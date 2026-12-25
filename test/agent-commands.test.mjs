import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordFiles, saveChanges } from "../dist/agent/changes.js";
import { prepareCommands } from "../dist/agent/commands.js";
import { createRunCommand } from "../dist/agent/tools/command.js";
import { createCoderTools } from "../dist/agent/tools/edit.js";
import { createCopies } from "../dist/agent/workspace.js";
import { commandTimeoutMs, setupTimeoutMs } from "../dist/limits.js";

const ended = (exit_code, more = {}) => ({ exit_code, output: "", seconds: 1, ...more });

/** A job in a real copy, with a scripted stand-in for Docker. */
async function job(t, { onRun = () => ended(0), unavailable, checkpoint = () => {}, ...workspace } = {}) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-commands-")));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  const repo = join(directory, "repo");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" });
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "a.ts"), "1\n");
  writeFileSync(join(repo, ".gitignore"), "deps/\n*.log\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const copy = await (await createCopies(join(directory, "data"), [repo])).create(randomUUID(), repo);
  const write = (name, content) => writeFileSync(join(copy.root, name), content);
  const calls = [];
  const containers = {
    unavailable: async () => unavailable,
    async run(call) { calls.push(call); return onRun(call, copy.root); },
  };
  const commands = await prepareCommands(
    { id: "project", path: repo, agents: ["coder"], image: "example", commands: { test: ["npm", "test"], format: ["npm", "run", "format"] }, ...workspace },
    copy, containers, checkpoint,
  );
  const start = await recordFiles(repo, copy);
  return { root: copy.root, write, calls, commands, save: () => saveChanges(repo, copy, start, join(directory, "job.patch"), commands) };
}

test("only a run on the final files counts as current", async (t) => {
  const results = [ended(1), ended(0), ended(0), ended(null, { problem: "timed_out" })];
  const { write, commands, save } = await job(t, {
    onRun({ command }, root) {
      if (command.includes("format")) writeFileSync(join(root, "a.ts"), "formatted\n");
      return results.shift();
    },
  });
  await commands.execute("test", 60_000);
  write("a.ts", "2\n");
  await commands.execute("test", 60_000);
  const entry = (name, exit_code, files_changed_since, more = {}) => ({ name, exit_code, ...more, files_changed_since });
  assert.deepEqual((await save()).commands, [entry("test", 1, true), entry("test", 0, false)]);

  // A command that changes files itself also makes the earlier pass out of date.
  await commands.execute("format", 60_000);
  assert.deepEqual((await save()).commands.map((run) => run.files_changed_since), [true, true, true]);
  await commands.execute("test", 60_000);
  assert.deepEqual((await save()).commands.at(-1), entry("test", null, false, { problem: "timed_out" }));
  write("new.ts", "untested\n");
  assert.equal((await save()).commands.at(-1).files_changed_since, true);
});

test("setup runs first and alone gets a network, and its files are not the Coder's changes", async (t) => {
  const { root, write, calls, commands, save } = await job(t, {
    setup: ["npm", "ci"],
    onRun({ command }, copy) {
      if (command[1] === "ci") {
        mkdirSync(join(copy, "deps"));
        writeFileSync(join(copy, "deps", "lib.js"), "x\n");
        writeFileSync(join(copy, "a.ts"), "changed by setup\n");
      }
      return ended(0);
    },
  });
  await commands.execute("test", 60_000);
  await commands.execute("test", 1e9);
  assert.deepEqual(calls.map(({ command, network = false, timeoutMs }) => [command[1], network, timeoutMs]), [
    ["ci", true, setupTimeoutMs], ["test", false, 60_000], ["test", false, commandTimeoutMs],
  ]);
  write("debug.log", "x");
  const { files, ignored } = await save();
  assert.deepEqual(files, []);
  assert.deepEqual(ignored, { files: ["debug.log"], total: 1 });

  // Otherwise a test could pass here because of a change that is not in the patch.
  const tools = createCoderTools(commands.installed);
  const tool = (name, args) => tools.find((entry) => entry.name === name).run(root, args);
  await tool("read_file", { path: "deps/lib.js" });
  await assert.rejects(tool("edit_file", { path: "deps/lib.js", old_text: "x", new_text: "y" }), /setup/);
  await assert.rejects(tool("write_file", { path: "deps/sub/new.js", content: "y" }), /setup/);
  await assert.rejects(tool("delete_file", { path: "DEPS/lib.js" }), /setup|No such file/);
  assert.equal(readFileSync(join(root, "deps", "lib.js"), "utf8"), "x\n");
  assert.equal(existsSync(join(root, "deps", "sub")), false);
  await tool("write_file", { path: "deps-list.ts", content: "fine" });
});

test("without a working container there are no commands, and the reason is reported", async (t) => {
  const failedSetup = { setup: ["npm", "ci"], onRun: () => ended(1, { output: `${"x".repeat(5000)}\nno such package` }) };
  const cases = [
    [{ image: undefined }, /no container image/, 0],
    [{ unavailable: "Docker is not running." }, /^Docker is not running\.$/, 0],
    [failedSetup, /^Setup ended with exit code 1 after 1 s\. Its last output: x+\nno such package$/, 1],
  ];
  for (const [options, reason, runs] of cases) {
    const { calls, save } = await job(t, options);
    const report = await save();
    assert.deepEqual(report.commands, []);
    assert.match(report.commands_unavailable, reason);
    assert.ok(report.commands_unavailable.length < 1200);
    assert.equal(calls.length, runs);
  }
  const { commands, save } = await job(t, { commands: {} });
  assert.equal(commands, undefined);
  assert.equal("commands" in (await save()), false);
});

test("cancelling a job stops its setup or command", async (t) => {
  const cancelled = new Error("cancelled");
  const untilStopped = ({ signal }) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  await assert.rejects(job(t, { setup: ["npm", "ci"], onRun: untilStopped, checkpoint() { throw cancelled; } }), cancelled);
  let stop = false;
  const { commands } = await job(t, { onRun: untilStopped, checkpoint() { if (stop) throw cancelled; } });
  stop = true;
  await assert.rejects(commands.execute("test", 60_000), cancelled);
});

test("run_command offers only the operator's names and tells the model how a run ended", async () => {
  const results = [ended(0), ended(2, { output: "failed" }), ended(null, { problem: "timed_out", output: "partial" }),
    ended(137, { problem: "out_of_memory" }), ended(null, { problem: "not_run", output: "C:\\Users\\someone" })];
  const names = [];
  const tool = createRunCommand({ test: ["npm", "test"] }, async (name) => { names.push(name); return results.shift(); });
  assert.match(tool.description, /test \(npm test\)/);
  assert.deepEqual(tool.parameters.properties.name.enum, ["test"]);
  for (const args of [{ name: "rm" }, { name: "test; rm" }, {}]) await assert.rejects(tool.run(".", args), /Invalid arguments/);
  const run = () => tool.run(".", { name: "test" });
  assert.equal(await run(), "test ended with exit code 0 after 1 s.\nIt printed nothing.");
  assert.equal(await run(), "test ended with exit code 2 after 1 s.\nfailed");
  assert.match(await run(), /stopped after 1 s, because it took too long\.\npartial$/);
  assert.match(await run(), /exit code 137 after 1 s and ran out of memory/);
  assert.match(await run(), /^Error: test could not be started\. (?!.*Users)/);
  assert.deepEqual(names, Array(5).fill("test"));
});
