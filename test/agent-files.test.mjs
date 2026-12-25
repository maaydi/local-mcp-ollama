import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveInside, ToolError } from "../dist/agent/paths.js";
import { readTools } from "../dist/agent/tools/files.js";

function fixture(t) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-files-")));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  const root = join(directory, "copy");
  for (const folder of ["src/deep", ".git", "node_modules/dep"]) mkdirSync(join(root, folder), { recursive: true });
  mkdirSync(join(directory, "copy-sibling"));
  writeFileSync(join(directory, "copy-sibling", "secret.txt"), "SECRET");
  writeFileSync(join(root, ".git", "config"), "SECRET");
  writeFileSync(join(root, "node_modules", "dep", "index.js"), "needle");
  writeFileSync(join(root, "src", "a.ts"), "\ufeffone\r\nNeedle two\r\nthree\r\n");
  writeFileSync(join(root, "src", "deep", "b.ts"), "needle\n");
  writeFileSync(join(root, "logo.png"), Buffer.from([1, 0, 2]));
  writeFileSync(join(root, "empty.txt"), "");
  const tool = (name, args) => readTools.find((entry) => entry.name === name).run(root, args);
  return { directory, root, tool };
}

test("the path guard rejects every route out of the copy", async (t) => {
  const { directory, root } = fixture(t);
  symlinkSync(join(directory, "copy-sibling"), join(root, "escape"), "junction");
  symlinkSync(join(root, ".git"), join(root, "innocent"), "junction");
  symlinkSync(join(root, "src"), join(root, "alias"), "junction");
  const rejected = [
    "../copy-sibling/secret.txt", "..\\copy-sibling\\secret.txt", "src/../../copy-sibling/secret.txt",
    join(directory, "copy-sibling", "secret.txt"), "/etc/passwd", "\\Windows\\win.ini", "C:secret.txt",
    "\\\\server\\share\\file", "//server/share/file", "\\\\?\\C:\\Windows\\win.ini",
    "escape/secret.txt", "innocent/config",
    ".git/config", ".GIT/config", "src/../.git/config", ".git./config", ".git /config", "GIT~1/config", ".git::$INDEX_ALLOCATION/config",
    "src/a.ts::$DATA", "src/a.ts.", "NUL", "src/con.txt", "COM1", "a\0b", "x".repeat(2000), "missing.ts",
  ];
  for (const path of rejected) {
    await assert.rejects(resolveInside(root, path), ToolError, JSON.stringify(path));
  }
  assert.equal((await resolveInside(root, "./src//deep\\b.ts")).path, "src/deep/b.ts");
  assert.equal((await resolveInside(root, "alias/a.ts")).path, "src/a.ts");
  assert.equal((await resolveInside(root, ".")).path, "");
  if (process.platform === "win32") {
    assert.equal((await resolveInside(root, "SRC/A.TS")).path, "src/a.ts");
  }
});

test("listing and search skip git, dependencies, links, and binaries", async (t) => {
  const { directory, root, tool } = fixture(t);
  symlinkSync(join(directory, "copy-sibling"), join(root, "escape"), "junction");
  assert.equal(await tool("list_files", {}), "empty.txt\nlogo.png\nsrc/a.ts\nsrc/deep/b.ts");
  assert.equal(await tool("list_files", { path: "src/deep" }), "src/deep/b.ts");
  assert.equal(await tool("search", { query: "needle" }), "src/deep/b.ts:1: needle");
  assert.equal(await tool("search", { query: "needle", ignore_case: true }), "src/a.ts:2: Needle two\nsrc/deep/b.ts:1: needle");
  assert.equal(await tool("search", { query: "SECRET" }), "No matches.");
  assert.equal(await tool("search", { query: "n.*e" }), "No matches.");
});

test("reading numbers lines, pages, and explains what it cannot read", async (t) => {
  const { root, tool } = fixture(t);
  assert.equal(await tool("read_file", { path: "src/a.ts" }), "1\tone\n2\tNeedle two\n3\tthree");
  assert.equal(await tool("read_file", { path: "src/a.ts", offset: "2", limit: 1 }), "2\tNeedle two\n[1 more. Call again with offset=3.]");
  assert.equal(await tool("read_file", { path: "empty.txt" }), "The file is empty.");
  await assert.rejects(tool("read_file", { path: "src/a.ts", offset: 9 }), /past the end; there are 3/);
  await assert.rejects(tool("read_file", { path: "logo.png" }), /binary/);
  await assert.rejects(tool("read_file", { path: "src" }), /list_files/);
  await assert.rejects(tool("read_file", {}), /Invalid arguments: path/);

  writeFileSync(join(root, "big.txt"), "\u00e9".repeat(900).concat("\n").repeat(100));
  writeFileSync(join(root, "minified.js"), "a".repeat(100_000));
  const big = await tool("read_file", { path: "big.txt" });
  assert.ok(Buffer.byteLength(big) < 17 * 1024);
  assert.match(big, /\[\d+ more\. Call again with offset=10\.\]$/);
  assert.match(await tool("read_file", { path: "minified.js" }), /\[line cut, 100000 characters\]$/);
  assert.ok((await tool("search", { query: "aaa" })).length < 500);
});

test("tool definitions are plain JSON schemas the model can use", () => {
  assert.deepEqual(readTools.map(({ name }) => name), ["list_files", "read_file", "search"]);
  for (const { parameters, description } of readTools) {
    assert.equal(parameters.type, "object");
    assert.ok(description.length > 0);
    assert.equal("$schema" in parameters, false);
  }
  const { parameters } = readTools[1];
  assert.equal(parameters.properties.offset.type, "integer");
  assert.deepEqual(readTools.map(({ parameters }) => parameters.required), [undefined, ["path"], ["query"]]);
  assert.equal(parameters.properties.path.type, "string");
});
