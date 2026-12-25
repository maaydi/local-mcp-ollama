import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createCopies } from "../dist/agent/workspace.js";
import { loadWorkspaces } from "../dist/agent/workspaces.js";

function fixture(t) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-workspace-")));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  const repo = join(directory, "repo");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(repo, "app.txt"), "committed\n");
  writeFileSync(join(repo, ".gitignore"), ".env\n");
  git("add", ".");
  git("commit", "-qm", "base");
  return { directory, repo, git, data: join(directory, "data") };
}

test("a copy includes uncommitted edits, reports untracked files, and leaves the workspace alone", async (t) => {
  const { repo, git, data } = fixture(t);
  writeFileSync(join(repo, "app.txt"), "edited\n");
  writeFileSync(join(repo, "new.txt"), "untracked\n");
  writeFileSync(join(repo, ".env"), "SECRET=1\n");
  writeFileSync(join(repo, ".git", "hooks", "post-checkout"), "#!/bin/sh\ntouch hook-ran\n", { mode: 0o755 });
  const before = git("status", "--porcelain");

  const copies = await createCopies(data, [repo]);
  const id = randomUUID();
  const copy = await copies.create(id, repo);
  assert.equal(readFileSync(join(copy.root, "app.txt"), "utf8"), "edited\n");
  assert.equal(existsSync(join(copy.root, ".env")), false);
  assert.equal(existsSync(join(copy.root, "new.txt")), false);
  assert.equal(existsSync(join(copy.root, "hook-ran")), false);
  assert.deepEqual(copy.untracked, { files: ["new.txt"], total: 1 });
  assert.equal(git("status", "--porcelain"), before);
  assert.equal(git("stash", "list"), "");

  rmSync(join(copy.root, ".git"));
  writeFileSync(join(copy.root, ".git"), "gitdir: /nonexistent\n");
  await copies.remove(id, repo);
  assert.equal(existsSync(copy.root), false);
  assert.equal(git("worktree", "list").split("\n").length, 1);
  assert.equal(readFileSync(join(repo, "app.txt"), "utf8"), "edited\n");
});

test("a file that was saved again without changes does not prevent a copy", async (t) => {
  const { repo, data } = fixture(t);
  const copies = await createCopies(data, [repo]);
  utimesSync(join(repo, "app.txt"), new Date(0), new Date(0));
  const { root } = await copies.create(randomUUID(), repo);
  assert.equal(readFileSync(join(root, "app.txt"), "utf8"), "committed\n");
  utimesSync(join(repo, "app.txt"), new Date(1e6), new Date(1e6));
  writeFileSync(join(repo, ".gitignore"), "edited\n");
  const copy = await copies.create(randomUUID(), repo);
  assert.equal(readFileSync(join(copy.root, ".gitignore"), "utf8"), "edited\n");
});

test("jobs that start at the same time in one workspace each get a copy", async (t) => {
  const { repo, git, data } = fixture(t);
  const copies = await createCopies(data, [repo]);
  writeFileSync(join(repo, "app.txt"), "edited\n");
  const made = await Promise.all(Array.from({ length: 8 }, () => copies.create(randomUUID(), repo)));
  for (const { root } of made) assert.equal(readFileSync(join(root, "app.txt"), "utf8"), "edited\n");
  assert.equal(git("worktree", "list").split("\n").length, 9);
});

test("removing a copy does not follow a link out of it", async (t) => {
  const { directory, repo, data } = fixture(t);
  const outside = join(directory, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep.txt"), "keep");
  const copies = await createCopies(data, [repo]);
  const id = randomUUID();
  const { root } = await copies.create(id, repo);
  symlinkSync(outside, join(root, "link"), "junction");
  await copies.remove(id, repo);
  assert.equal(existsSync(root), false);
  assert.equal(readFileSync(join(outside, "keep.txt"), "utf8"), "keep");
});

test("stale cleanup removes only copies whose dispatcher has stopped", async (t) => {
  const { directory, repo, git, data } = fixture(t);
  git("worktree", "add", "-q", "--detach", join(directory, "users-own"));
  const copies = await createCopies(data, [repo]);
  const [stale, live] = [randomUUID(), randomUUID()];
  await copies.create(stale, repo);
  await copies.create(live, repo);
  const { pid } = spawnSync(process.execPath, ["--eval", ""]);
  const manifest = join(data, "copies", `${stale}.json`);
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), pid }));
  const unknown = join(data, "copies", randomUUID());
  mkdirSync(unknown);
  writeFileSync(join(data, "copies", "notes.json"), "{}");

  assert.equal(await copies.removeStale(), 1);
  assert.equal(existsSync(join(data, "copies", stale)), false);
  assert.equal(existsSync(join(data, "copies", live)), true);
  assert.equal(existsSync(unknown), true);
  assert.equal(existsSync(join(data, "copies", "notes.json")), true);
  assert.equal(git("worktree", "list").split("\n").length, 3);
});

test("a failed copy leaves nothing behind, and data cannot live inside a workspace", async (t) => {
  const { directory, repo, data } = fixture(t);
  const copies = await createCopies(data, [repo]);
  const id = randomUUID();
  await assert.rejects(copies.create(id, join(directory, "missing")), { code: "WORKSPACE_UNAVAILABLE" });
  assert.equal(existsSync(join(data, "copies", `${id}.json`)), false);
  for (const name of ["data", "..data"]) {
    await assert.rejects(createCopies(join(repo, name), [repo]), /outside every workspace/);
  }
});

test("the workspace file is strict and accepts only repository roots", async (t) => {
  const { directory, repo } = fixture(t);
  const file = join(directory, "workspaces.json");
  const load = (...workspaces) => {
    writeFileSync(file, JSON.stringify({ workspaces }));
    return loadWorkspaces(file);
  };
  const valid = { id: "demo", path: repo, agents: ["explorer"] };
  const loaded = await load({ ...valid, commands: { test: ["npm", "test"] } });
  assert.deepEqual(loaded.get("demo"), { ...valid, commands: { test: ["npm", "test"] } });
  assert.deepEqual((await load(valid)).get("demo").commands, {});

  await assert.rejects(load({ ...valid, commands: { test: "npm test" } }), /commands\.test/);
  await assert.rejects(load({ ...valid, agents: ["admin"] }), /agents/);
  await assert.rejects(load({ ...valid, path: "repo" }), /absolute path/);
  await assert.rejects(load({ ...valid, extra: true }), /Invalid workspace file/);
  await assert.rejects(load(valid, valid), /more than once/);
  await assert.rejects(load(valid, { ...valid, id: "other" }), /more than once/);
  mkdirSync(join(repo, "sub"));
  await assert.rejects(load({ ...valid, path: join(repo, "sub") }), /root folder of a git repository/);
  await assert.rejects(load({ ...valid, path: directory }), /root folder of a git repository/);
});

test("commands need an image to be runnable, and setup cannot be set without one", async (t) => {
  const { directory, repo } = fixture(t);
  const file = join(directory, "workspaces.json");
  const load = (more) => {
    writeFileSync(file, JSON.stringify({ workspaces: [{ id: "demo", path: repo, agents: ["coder"], ...more }] }));
    return loadWorkspaces(file);
  };
  const image = "registry.example.invalid:5000/team/node:24-bookworm@sha256:abc";
  assert.equal((await load({ image, setup: ["npm", "ci"] })).get("demo").image, image);
  await assert.rejects(load({ setup: ["npm", "ci"] }), /setup needs an image/);
  await assert.rejects(load({ image, setup: "npm ci" }), /setup/);
  for (const bad of ["--privileged", "node 24", ""]) await assert.rejects(load({ image: bad }), /image/);
});
