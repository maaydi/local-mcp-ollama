import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runLoop } from "../dist/agent/loop.js";
import { ToolError } from "../dist/agent/paths.js";
import { createCoderTools } from "../dist/agent/tools/edit.js";

function fixture(t, files = {}) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-edit-")));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  const root = join(directory, "copy");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, ".git"));
  mkdirSync(join(directory, "outside"));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content);
  const tools = createCoderTools();
  const tool = (name, args) => tools.find((entry) => entry.name === name).run(root, args);
  const edit = async (path, old_text, new_text) => {
    await tool("read_file", { path });
    return tool("edit_file", { path, old_text, new_text });
  };
  return { directory, root, tools, tool, edit, bytes: (name) => readFileSync(join(root, name)) };
}

test("an edit changes only the matched text and keeps encoding and line endings", async (t) => {
  const { edit, bytes } = fixture(t, {
    "crlf.ts": "\ufeffone\r\ntwo\r\n\r\nthree",
    "mixed.ts": "a\r\nb\nc\r\nd\n",
    "price.ts": "cost\n",
  });
  assert.equal(await edit("crlf.ts", "one\ntwo", "uno\ndos\ntrès"), "Edited crlf.ts at line 1.");
  assert.deepEqual(bytes("crlf.ts"), Buffer.from("\ufeffuno\r\ndos\r\ntrès\r\n\r\nthree"));
  // Starting with a line break must not count \r\n and \n as two places.
  assert.equal(await edit("crlf.ts", "\nthree", "\nfour\n"), "Edited crlf.ts at line 4.");
  assert.deepEqual(bytes("crlf.ts"), Buffer.from("\ufeffuno\r\ndos\r\ntrès\r\n\r\nfour\r\n"));
  await edit("mixed.ts", "b\nc", "b\nx\nc");
  assert.deepEqual(bytes("mixed.ts"), Buffer.from("a\r\nb\nx\nc\r\nd\n"));
  await edit("price.ts", "cost", "$& $1 \\n (.*)");
  assert.deepEqual(bytes("price.ts"), Buffer.from("$& $1 \\n (.*)\n"));
});

test("an edit that is unread, missing, ambiguous, or lossy is refused and changes nothing", async (t) => {
  const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
  const files = { "a.ts": "x = 1;\ny.z\nx = 1;\n", "aaa.txt": "aaa\n", "latin1.txt": latin1 };
  const { tool, edit, bytes } = fixture(t, files);
  await assert.rejects(tool("edit_file", { path: "a.ts", old_text: "y", new_text: "z" }), /Read a\.ts with read_file before/);
  await assert.rejects(tool("write_file", { path: "a.ts", content: "" }), /Read a\.ts with read_file before/);
  await assert.rejects(edit("a.ts", "x = 1;", "x = 2;"), /occurs 2 times, including at line 1, 3\./);
  await assert.rejects(edit("aaa.txt", "aa", "b"), /occurs 2 times/);
  await assert.rejects(edit("a.ts", "y.*", "z"), /not found/);
  await assert.rejects(edit("a.ts", "2\ty.z", "z"), /without the line numbers/);
  await assert.rejects(edit("a.ts", "y.z", "y.z"), /are the same/);
  await assert.rejects(edit("latin1.txt", "caf", "the"), /not UTF-8/);
  await assert.rejects(tool("write_file", { path: "latin1.txt", content: "tea" }), /not UTF-8/);
  await assert.rejects(tool("edit_file", { path: "src", old_text: "a", new_text: "b" }), /is a folder/);
  await assert.rejects(tool("edit_file", { path: "a.ts", new_text: "b" }), /Invalid arguments: old_text/);
  for (const [name, content] of Object.entries(files)) assert.deepEqual(bytes(name), Buffer.from(content));
});

test("files can be created, replaced, and deleted", async (t) => {
  const { root, tool, bytes } = fixture(t, { "a.ts": "\ufeffone\r\ntwo\r\n" });
  assert.equal(await tool("write_file", { path: "new/deep/b.ts", content: "1\n2\n" }), "Created new/deep/b.ts with 2 lines.");
  // The model knows what it wrote, so it may edit the file without reading it.
  await tool("edit_file", { path: "new/deep/b.ts", old_text: "2", new_text: "3" });
  assert.deepEqual(bytes("new/deep/b.ts"), Buffer.from("1\n3\n"));

  await tool("read_file", { path: "a.ts" });
  assert.equal(await tool("write_file", { path: "a.ts", content: "uno\n" }), "Replaced a.ts: 2 lines before, 1 now.");
  assert.deepEqual(bytes("a.ts"), Buffer.from("\ufeffuno\r\n"));
  await assert.rejects(tool("write_file", { path: "a.ts", content: "uno\n" }), /already has this content/);
  await assert.rejects(tool("write_file", { path: "a.ts/b.ts", content: "" }), /Cannot create this folder/);
  await assert.rejects(tool("write_file", { path: "src", content: "" }), /is a folder/);

  assert.equal(await tool("delete_file", { path: "a.ts" }), "Deleted a.ts.");
  assert.equal(existsSync(join(root, "a.ts")), false);
  await assert.rejects(tool("delete_file", { path: "a.ts" }), /No such file/);
  await assert.rejects(tool("delete_file", { path: "src" }), /is a folder/);
  await assert.rejects(tool("delete_file", { path: "." }), /is a folder/);
});

test("changes cannot leave the copy or reach git's files", async (t) => {
  const { directory, root, tools, tool } = fixture(t);
  const outside = join(directory, "outside");
  writeFileSync(join(outside, "keep.txt"), "keep");
  symlinkSync(outside, join(root, "escape"), "junction");
  symlinkSync(join(directory, "missing"), join(root, "dangling"), "junction");
  symlinkSync(join(root, ".git"), join(root, "innocent"), "junction");
  const paths = [
    "../outside/new.txt", "escape/new.txt", "escape/new/deep.txt", "escape/keep.txt", "dangling", "dangling/new.txt",
    join(outside, "new.txt"), "C:new.txt", "//server/share/new.txt", ".git/hooks/post-checkout", ".GIT/config", "GIT~1/config",
    "innocent/config", "src/.git/config", "src/new.ts:stream", "src/new.ts.", "NUL", "", ".",
  ];
  for (const path of paths) {
    for (const { name } of tools.filter(({ modifies }) => modifies)) {
      const args = { path, content: "x", old_text: "keep", new_text: "x" };
      await assert.rejects(tool(name, args), ToolError, `${name} ${JSON.stringify(path)}`);
    }
  }
  assert.deepEqual(readdirSync(outside), ["keep.txt"]);
  assert.equal(readFileSync(join(outside, "keep.txt"), "utf8"), "keep");
  assert.deepEqual(readdirSync(join(root, ".git")), []);
  assert.deepEqual(readdirSync(join(root, "src")), []);
  assert.equal(existsSync(join(directory, "missing")), false);
});

test("after a change the model can read a file again, but not repeat the same change", async (t) => {
  const { root, bytes } = fixture(t, { "a.ts": "import a;\n" });
  const read = { name: "read_file", arguments: { path: "a.ts" } };
  const insert = { name: "edit_file", arguments: { path: "a.ts", old_text: "import a;", new_text: "import a;\nimport b;" } };
  const steps = [read, read, insert, read, insert];
  const results = [];
  const result = await runLoop({
    root, tools: createCoderTools(), instructions: "You code.", request: "Import b.", turnLimit: 20, timeoutMs: 60_000,
    checkpoint: () => {}, progress: () => {},
    async turn({ messages }) {
      if (messages.at(-1).role === "tool") results.push(messages.at(-1).content);
      const call = steps[results.length];
      return {
        message: { role: "assistant", content: call ? "" : "Done.", ...(call && { tool_calls: [call] }) },
        truncated: false, tokens: { prompt: 100, output: 10, context_limit: 32_768 },
      };
    },
  });
  assert.deepEqual(result, { text: "Done.", truncated: false });
  assert.equal(results[0], "1\timport a;");
  assert.match(results[1], /already made this exact call/);
  assert.equal(results[3], "1\timport a;\n2\timport b;");
  assert.match(results[4], /already made this exact call/);
  assert.equal(bytes("a.ts").toString(), "import a;\nimport b;\n");
});

test("the Coder has the planned tools, within the tool budget", () => {
  const tools = createCoderTools();
  assert.deepEqual(tools.map(({ name }) => name), ["list_files", "read_file", "search", "edit_file", "write_file", "delete_file"]);
  assert.deepEqual(tools.filter(({ modifies }) => modifies).map(({ name }) => name), ["edit_file", "write_file", "delete_file"]);
});
