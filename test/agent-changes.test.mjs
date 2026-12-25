import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { recordFiles, saveChanges } from "../dist/agent/changes.js";
import { createCoderTools } from "../dist/agent/tools/edit.js";
import { createCopies } from "../dist/agent/workspace.js";

/** A committed repository. start() makes a copy and records it, as a job does. */
function fixture(t, files, config = {}) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-changes-")));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  const repo = join(directory, "repo");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" });
  git("init", "-q");
  const settings = { "user.name": "Test", "user.email": "test@example.invalid", "core.autocrlf": "false", ...config };
  for (const [name, value] of Object.entries(settings)) git("config", name, value);
  const put = (root, name, content) => {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  };
  for (const [name, content] of Object.entries(files)) put(repo, name, content);
  git("add", ".");
  git("commit", "-qm", "base");
  const patch = join(directory, "data", "patches", "job.patch");
  async function start(prepare = () => {}) {
    const copies = await createCopies(join(directory, "data"), [repo]);
    const copy = await copies.create(randomUUID(), repo);
    const write = (name, content) => put(copy.root, name, content);
    prepare(write);
    const before = await recordFiles(repo, copy);
    return {
      root: copy.root,
      write,
      save: () => saveChanges(repo, copy, before, patch),
    };
  }
  return { directory, repo, git, put, patch, start };
}

test("the saved patch holds exactly the Coder's changes and applies to the workspace", async (t) => {
  const { repo, git, patch, start } = fixture(t, {
    "a.ts": "one\r\ntwo\r\nthree\r\n", "old.ts": "gone\n", "same.ts": "same\n", "mine.ts": "1\n",
    "latin1.txt": Buffer.from([0x63, 0xe9, 0x0a, 0x78, 0x0a]),
  });
  writeFileSync(join(repo, "mine.ts"), "my uncommitted edit\n");
  const before = git("status", "--porcelain");
  const job = await start();
  const tools = createCoderTools();
  const tool = (name, args) => tools.find((entry) => entry.name === name).run(job.root, args);
  await tool("read_file", { path: "a.ts" });
  await tool("edit_file", { path: "a.ts", old_text: "two", new_text: "2" });
  await tool("write_file", { path: "lib/new file é.ts", content: "new\n" });
  await tool("delete_file", { path: "old.ts" });
  job.write("latin1.txt", Buffer.from([0x63, 0xe9, 0x0a, 0x79, 0x0a]));

  assert.deepEqual(await job.save(), {
    files: [
      { path: "a.ts", change: "modified" },
      { path: "latin1.txt", change: "modified" },
      { path: "lib/new file é.ts", change: "added" },
      { path: "old.ts", change: "deleted" },
    ],
    ignored: { files: [], total: 0 },
  });
  assert.doesNotMatch(readFileSync(patch, "utf8"), /uncommitted|same\.ts/);
  assert.equal(git("status", "--porcelain"), before);
  assert.equal(git("diff", "--cached"), "");

  git("apply", patch);
  assert.equal(readFileSync(join(repo, "a.ts"), "utf8"), "one\r\n2\r\nthree\r\n");
  assert.equal(readFileSync(join(repo, "lib/new file é.ts"), "utf8"), "new\n");
  assert.deepEqual(readFileSync(join(repo, "latin1.txt")), Buffer.from([0x63, 0xe9, 0x0a, 0x79, 0x0a]));
  assert.equal(existsSync(join(repo, "old.ts")), false);
  assert.equal(readFileSync(join(repo, "mine.ts"), "utf8"), "my uncommitted edit\n");
});

test("a change is in the patch even if the user's file has the same size and time", async (t) => {
  // These settings make the match exact, so that the test does not depend on timing.
  const { repo, patch, start } = fixture(t, { "a.ts": "x\n" }, { "core.trustctime": "false", "core.checkStat": "minimal" });
  const job = await start();
  job.write("a.ts", "y\n");
  const time = new Date("2026-01-01T00:00:00Z");
  for (const root of [repo, job.root]) utimesSync(join(root, "a.ts"), time, time);
  assert.deepEqual((await job.save()).files, [{ path: "a.ts", change: "modified" }]);
  assert.match(readFileSync(patch, "utf8"), /\n-x\n\+y\n$/);
});

test("only changes after the start are saved, without line ending noise", async (t) => {
  const { patch, start } = fixture(t, { "a.ts": "one\ntwo\n", "b.ts": "same\n" }, { "core.autocrlf": "true" });
  const job = await start((write) => write("prepared.ts", "written before the agent started\n"));
  assert.equal(readFileSync(join(job.root, "a.ts"), "utf8"), "one\r\ntwo\r\n");
  assert.deepEqual((await job.save()).files, []);
  assert.equal(existsSync(patch), false);
  job.write("a.ts", "one\r\n2\r\n");
  // With the copy's own attributes, this would turn every file into a change.
  job.write(".gitattributes", "* -text\n");
  assert.deepEqual((await job.save()).files.map(({ path }) => path), [".gitattributes", "a.ts"]);
  assert.match(readFileSync(patch, "utf8"), /\n one\n-two\n\+2\n$/);
});

test("nothing in the copy or the user's diff settings can redirect git or hide a change", async (t) => {
  const { directory, repo, git, patch, start } = fixture(t, {
    "a.js": "one\n", "data.bin": "x\n", ".gitattributes": "*.bin filter=tool\n", "tools/filter.sh": "cat\n",
  });
  git("config", "filter.tool.clean", "sh ./tools/filter.sh");
  git("config", "filter.tool.smudge", "sed s/x/smudged/");
  git("config", "filter.tool.required", "true");
  git("config", "diff.external", "sh ./tools/filter.sh");
  git("config", "diff.noprefix", "true");
  git("config", "color.ui", "always");
  const job = await start();
  assert.equal(readFileSync(join(job.root, "data.bin"), "utf8"), "x\n");
  const ran = join(directory, "ran.txt").replaceAll("\\", "/");
  job.write("tools/filter.sh", `echo ran >> '${ran}'\ncat\n`);
  job.write(".gitattributes", "*.js -diff\n*.bin filter=tool\n");
  job.write("a.js", "hidden\n");
  job.write("data.bin", "y\n");
  const decoy = join(directory, "decoy");
  execFileSync("git", ["init", "-q", decoy]);
  rmSync(join(job.root, ".git"));
  job.write(".git", `gitdir: ${join(decoy, ".git")}\n`);

  const { files } = await job.save();
  assert.deepEqual(files.map(({ path }) => path), [".gitattributes", "a.js", "data.bin", "tools/filter.sh"]);
  assert.match(files[0].warnings[0], /how git treats files/);
  assert.match(readFileSync(patch, "utf8"), /^diff --git a\/a\.js b\/a\.js\n(?:.+\n)*-one\n\+hidden\n/m);
  assert.equal(existsSync(ran), false);
  assert.equal(existsSync(join(decoy, ".git", "index")), false);
  assert.equal(git("status", "--porcelain"), "");
});

test("files that can run code, binaries, and ignored files are pointed out", async (t) => {
  const { patch, start } = fixture(t, { ".gitignore": "*.log\nbuild/\n", "package.json": "{}\n", "src/app.ts": "1\n" });
  const job = await start();
  const flagged = {
    ".github/workflows/ci.yml": /in CI/, "sub/.husky/pre-commit": /git hook/, ".vscode/tasks.json": /IDE/, ".idea/workspace.xml": /IDE/,
    ".mcp.json": /AI agent/, "package.json": /installed/, "web/.npmrc": /installed/, "Makefile": /built/, "gradlew.bat": /built/,
    "build.gradle.kts": /built/, ".gitmodules": /git treats/,
  };
  for (const name of Object.keys(flagged)) job.write(name, "changed\n");
  job.write("logo.png", Buffer.from([1, 0, 2]));
  job.write("src/app.ts", "2\n");
  job.write("src/my-package.json.ts", "x\n");
  job.write("debug.log", "x\n");
  job.write("build/out.js", "x\n");
  const { files, ignored } = await job.save();
  for (const { path, warnings } of files) {
    if (path === "logo.png") assert.match(warnings[0], /Binary/);
    else if (flagged[path]) assert.match(warnings.join(), flagged[path], path);
    else assert.equal(warnings, undefined, path);
  }
  assert.equal(files.length, Object.keys(flagged).length + 3);
  assert.deepEqual(ignored, { files: ["build/", "debug.log"], total: 2 });
  assert.doesNotMatch(readFileSync(patch, "utf8"), /debug\.log|build\/out/);
});

test("links and submodules are refused, and no patch is saved", async (t) => {
  const { directory, git, patch, start } = fixture(t, { "a.ts": "1\n" });
  const link = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: join(directory, "repo"), input: "a.ts", encoding: "utf8" }).trim();
  git("update-index", "--add", "--cacheinfo", `120000,${link},link`);
  git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD").trim()},module`);
  git("commit", "-qm", "links");
  git("reset", "-q", "--hard");
  const outside = join(directory, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), "SECRET");

  // Links and submodules that were already there are no problem.
  const untouched = await start();
  untouched.write("a.ts", "2\n");
  assert.deepEqual((await untouched.save()).files.map(({ path }) => path), ["a.ts"]);
  rmSync(patch);

  const attempts = {
    link: (job) => { rmSync(join(job.root, "link")); job.write("link", "other"); },
    "module": (job) => job.write("module/.git/config", "[core]\n\tfsmonitor = echo ran\n"),
    "nested": (job) => {
      const nested = join(job.root, "nested");
      execFileSync("git", ["init", "-q", nested]);
      execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "x"], { cwd: nested });
    },
    "folder": (job) => symlinkSync(outside, join(job.root, "folder"), "junction"),
  };
  for (const [name, attempt] of Object.entries(attempts)) {
    const job = await start();
    attempt(job);
    await assert.rejects(job.save(), (error) => error.code === "CHANGES_UNSUPPORTED" && error.message.includes(name), name);
    assert.equal(existsSync(patch), false);
  }
  assert.deepEqual(readdirSync(outside), ["secret.txt"]);
});
