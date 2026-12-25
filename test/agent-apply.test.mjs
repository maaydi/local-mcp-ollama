import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { recordFiles } from "../dist/agent/changes.js";
import { createPatchStore } from "../dist/agent/patches.js";
import { createContainers } from "../dist/agent/container.js";
import { createAgentRunner } from "../dist/agent/runner.js";
import { createCopies } from "../dist/agent/workspace.js";
import { JobError } from "../dist/contracts.js";

async function fixture(t, files, config = {}) {
  t.mock.method(console, "error", () => {});
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-apply-")));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  const repo = join(directory, "repo");
  const data = join(directory, "data");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" });
  git("init", "-q");
  const settings = { "user.name": "Test", "user.email": "test@example.invalid", "core.autocrlf": "false", ...config };
  for (const [name, value] of Object.entries(settings)) git("config", name, value);
  const writer = (root) => (name, content) => {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  };
  const put = writer(repo);
  for (const [name, content] of Object.entries(files)) put(name, content);
  git("add", ".");
  git("commit", "-qm", "base");
  const workspaces = new Map([["project", { id: "project", path: repo, agents: ["explorer", "coder"], commands: {} }]]);
  const copies = await createCopies(data, [repo]);
  const open = () => createPatchStore(data, workspaces);
  const store = await open();
  /** Saves a job in which change() edited the copy. */
  async function job(change) {
    const work = { job_id: randomUUID(), workspace: "project" };
    const copy = await copies.create(work.job_id, repo);
    const start = await recordFiles(repo, copy);
    change(writer(copy.root), copy.root);
    await store.save(work, repo, copy, start);
    await copies.remove(work.job_id, repo);
    return work.job_id;
  }
  const read = (name) => readFileSync(join(repo, name), "utf8");
  return { directory, repo, data, git, put, workspaces, copies, store, open, job, read };
}
const lines = (n, change = {}) => Array.from({ length: n }, (_, i) => `${change[i + 1] ?? `line ${i + 1}`}\n`).join("");

test("edits made in the meantime are kept, and a conflict changes nothing at all", async (t) => {
  const { store, job, put, read, repo, git } = await fixture(t, { "a.txt": lines(30), "b.txt": "b\n", "gone.txt": "gone\n" });
  const id = await job((write, root) => {
    write("a.txt", lines(30, { 25: "agent" }));
    write("b.txt", "agent\n");
    write("new.txt", "agent\n");
    rmSync(join(root, "gone.txt"));
  });
  const refused = async (conflicts) => {
    const before = git("status", "--porcelain", "-uall") + git("diff");
    await assert.rejects(store.apply(id), (error) => {
      assert.equal(error.code, "CHANGES_CONFLICT");
      assert.match(error.message, new RegExp(`^Nothing was changed.*Conflicts: ${conflicts}\\.`));
      return true;
    });
    assert.equal(git("status", "--porcelain", "-uall") + git("diff"), before);
  };
  put("b.txt", "mine\n");
  await refused("b\\.txt");
  put("new.txt", "mine\n");
  put("gone.txt", "mine\n");
  await refused("b\\.txt, gone\\.txt, new\\.txt");
  rmSync(join(repo, "new.txt"));
  put("gone.txt", "gone\n");
  put("b.txt", "b\n");
  // An edit elsewhere in the same file is no conflict.
  put("a.txt", lines(30, { 2: "mine" }));
  await store.apply(id);
  assert.equal(read("a.txt"), lines(30, { 2: "mine", 25: "agent" }));
  assert.equal(read("b.txt") + read("new.txt"), "agent\nagent\n");
  assert.equal(existsSync(join(repo, "gone.txt")), false);
  assert.equal(git("diff", "--cached"), "");
});

test("changes are applied once, also after a restart and when asked twice at the same time", async (t) => {
  const { store, open, job, put, read, workspaces } = await fixture(t, { "a.txt": "1\n" });
  const id = await job((write) => write("a.txt", "2\n"));
  const results = await Promise.allSettled([store.apply(id), store.apply(id)]);
  assert.deepEqual(results.map(({ status, reason }) => reason?.code ?? status), ["fulfilled", "ALREADY_APPLIED"]);
  put("a.txt", "1\n");
  const restarted = await open();
  assert.match((await restarted.read(id)).diff, /\n-1\n\+2\n$/);
  await assert.rejects(restarted.apply(id), { code: "ALREADY_APPLIED" });
  assert.equal(read("a.txt"), "1\n");

  const empty = await job(() => {});
  assert.equal((await store.read(empty)).diff, "");
  await assert.rejects(store.apply(empty), { code: "NO_CHANGES" });
  await assert.rejects(store.apply(randomUUID()), { code: "NOT_FOUND_OR_EXPIRED" });
  await assert.rejects(store.read(randomUUID()), { code: "NOT_FOUND_OR_EXPIRED" });
  const other = await job((write) => write("a.txt", "3\n"));
  workspaces.get("project").agents = ["explorer"];
  await assert.rejects(store.apply(other), { code: "UNKNOWN_WORKSPACE" });
  assert.equal(read("a.txt"), "1\n");
});

test("a write that fails partway is rolled back", { skip: process.platform !== "win32" }, async (t) => {
  const { store, job, read, repo, git } = await fixture(t, { "a.txt": "1\n", "deleted.txt": "keep\n", "z.txt": "1\n" });
  const id = await job((write, root) => {
    write("a.txt", "2\n");
    write("b/new.txt", "new\n");
    rmSync(join(root, "deleted.txt"));
    write("z.txt", "2\n");
  });
  // Another program that has z.txt open: git can read the file but not replace it.
  const holder = spawn("powershell.exe", ["-NoProfile", "-Command",
    `$f = [IO.File]::Open('${join(repo, "z.txt")}', 'Open', 'Read', 'Read'); 'open'; [Console]::In.ReadLine(); $f.Close()`]);
  try {
    await once(holder.stdout, "data");
    await assert.rejects(store.apply(id), { code: "APPLY_FAILED" });
    assert.equal(git("status", "--porcelain", "-uall"), "");
    assert.equal(read("a.txt") + read("deleted.txt") + read("z.txt"), "1\nkeep\n1\n");
  } finally {
    // The folder cannot be removed while the file is open.
    holder.kill();
    await once(holder, "exit");
  }
  await store.apply(id);
  assert.equal(read("a.txt") + read("b/new.txt") + read("z.txt"), "2\nnew\n2\n");
});

test("applying runs no filter from the patch, follows no link, and ignores whitespace settings", async (t) => {
  const { directory, store, job, repo, read, git } = await fixture(t,
    { "tools/filter.sh": "cat\n", ".gitattributes": "*.bin filter=tool\n", "z.bin": "1\n", "src/a.txt": "1\n" },
    { "filter.tool.smudge": "sh ./tools/filter.sh", "filter.tool.clean": "sh ./tools/filter.sh", "apply.whitespace": "fix" });
  const ran = join(directory, "ran.txt");
  const id = await job((write) => {
    write("tools/filter.sh", `echo ran >> '${ran.replaceAll("\\", "/")}'\ncat\n`);
    write("z.bin", "2\n");
    write("src/a.txt", "trailing  \n");
  });
  const outside = join(directory, "outside");
  renameSync(join(repo, "src"), outside);
  symlinkSync(outside, join(repo, "src"), "junction");
  await assert.rejects(store.apply(id), { code: "CHANGES_CONFLICT" });
  assert.equal(readFileSync(join(outside, "a.txt"), "utf8"), "1\n");
  assert.equal(read("z.bin"), "1\n");
  rmSync(join(repo, "src"));
  renameSync(outside, join(repo, "src"));

  await store.apply(id);
  assert.equal(read("z.bin") + read("src/a.txt"), "2\ntrailing  \n");
  assert.equal(existsSync(ran), false);
  git("config", "--remove-section", "filter.tool");
});

test("a project with CRLF files gets CRLF files back", async (t) => {
  const { store, job, read, git } = await fixture(t, { "a.txt": "1\r\n2\r\n" }, { "core.autocrlf": "true" });
  const id = await job((write) => { write("a.txt", "1\r\n3\r\n"); write("new.txt", "x\n"); });
  await store.apply(id);
  assert.equal(read("a.txt"), "1\r\n3\r\n");
  assert.equal(git("diff", "--numstat").trim(), "1\t1\ta.txt");
});

test("a large diff comes in pages that join up to the whole diff", async (t) => {
  const { data, store, job } = await fixture(t, { "a.txt": "1\n" });
  const id = await job((write) => {
    write("a.txt", lines(4000, { 7: "é€😀".repeat(20) }));
    write("wide.txt", "😀é".repeat(20_000));
  });
  let diff = "";
  let pages = 0;
  for (let offset = 0; offset !== undefined; pages++) {
    const page = await store.read(id, offset);
    assert.equal(page.files.length, 2);
    assert.ok(Buffer.byteLength(page.diff) <= 32 * 1024 && page.diff.length > 0);
    assert.ok(page.diff.isWellFormed());
    diff += page.diff;
    offset = page.next_offset;
  }
  assert.ok(pages > 4);
  assert.equal(diff, readFileSync(join(data, "changes", `${id}.patch`), "utf8"));
  await assert.rejects(store.read(id, diff.length), { code: "INVALID_INPUT" });
});

test("old changes are removed, and other files are left alone", async (t) => {
  const { data, store, open, job } = await fixture(t, { "a.txt": "1\n" });
  const [old, recent] = [await job((write) => write("a.txt", "2\n")), await job((write) => write("a.txt", "3\n"))];
  const folder = join(data, "changes");
  writeFileSync(join(folder, "notes.json"), "{}");
  const time = new Date(Date.now() - 8 * 24 * 60 * 60_000);
  for (const name of [`${old}.json`, `${old}.patch`, "notes.json"]) utimesSync(join(folder, name), time, time);
  await open();
  assert.deepEqual(readdirSync(folder).sort(), [`${recent}.json`, `${recent}.patch`, "notes.json"].sort());
  await assert.rejects(store.read(old), { code: "NOT_FOUND_OR_EXPIRED" });
});

test("a Coder run that fails still saves its work, and reports the original error", async (t) => {
  const { data, copies, workspaces, store, read } = await fixture(t, { "a.txt": "1\n" });
  const runner = createAgentRunner(workspaces, copies, store, createContainers(), { explorer: "", coder: "You code." });
  const run = async (last) => {
    const steps = [
      { name: "read_file", arguments: { path: "a.txt" } },
      { name: "edit_file", arguments: { path: "a.txt", old_text: "1", new_text: "2" } },
    ];
    const work = { job_id: randomUUID(), agent_id: "coder", workspace: "project", task: "Edit." };
    const saved = [];
    const failure = await runner.run(work, {
      checkpoint: () => {}, progress: () => {}, saved: (report) => saved.push(report),
      async turn() {
        const call = steps.shift();
        if (!call) return last(join(data, "copies", work.job_id));
        return { message: { role: "assistant", content: "", tool_calls: [call] }, truncated: false, tokens: { prompt: 1, output: 1, context_limit: 1000 } };
      },
    }).then(() => undefined, (error) => error);
    assert.deepEqual(readdirSync(join(data, "copies")), []);
    return { ...work, saved, failure };
  };
  const lost = () => { throw new JobError("WORKER_RESTARTED", "Restarted."); };
  const failed = await run(lost);
  assert.equal(failed.failure.code, "WORKER_RESTARTED");
  assert.deepEqual(failed.saved, [{ changed_files: 1 }]);
  assert.match((await store.read(failed.job_id)).diff, /\n-1\n\+2\n$/);

  // If the work cannot be saved either, the first error is still the useful one.
  const nested = (root) => {
    execFileSync("git", ["init", "-q", join(root, "nested")]);
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "x"], { cwd: join(root, "nested") });
  };
  const unsaved = await run((root) => { nested(root); return lost(); });
  assert.equal(unsaved.failure.code, "WORKER_RESTARTED");
  assert.deepEqual(unsaved.saved, []);
  const unsupported = await run((root) => {
    nested(root);
    return { message: { role: "assistant", content: "Done." }, truncated: false, tokens: { prompt: 1, output: 1, context_limit: 1000 } };
  });
  assert.equal(unsupported.failure.code, "CHANGES_UNSUPPORTED");
  assert.equal(read("a.txt"), "1\n");
});
