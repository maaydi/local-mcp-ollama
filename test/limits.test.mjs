import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const names = [
  "DELEGATION_INPUT_BYTES",
  "DELEGATION_RUN_TIMEOUT_MS",
  "DISPATCHER_QUEUE_TIMEOUT_MS",
  "REVIEWER_CONTEXT_TOKENS",
];
function load(overrides, script) {
  const env = { ...process.env };
  for (const name of names) delete env[name];
  return spawnSync(
    process.execPath,
    ["--input-type=module", "--eval", script],
    {
      cwd: new URL("..", import.meta.url),
      env: { ...env, ...overrides },
      encoding: "utf8",
    },
  );
}
const print = `
  const limits = await import("./dist/limits.js");
  const { submitArgs } = await import("./dist/contracts.js");
  const task = "a".repeat(20 * 1024);
  console.log(JSON.stringify({ ...limits, accepts20KiB: submitArgs.safeParse({ request_key: "k", task }).success }));
`;

test("limits keep the documented defaults and follow operator overrides", () => {
  const defaults = JSON.parse(load({}, print).stdout);
  assert.equal(defaults.inputBytes, 16 * 1024);
  assert.equal(defaults.runTimeoutMs, 180_000);
  assert.equal(defaults.queueTimeoutMs, 60_000);
  assert.equal(defaults.contextTokens, 8192);
  assert.equal(defaults.bodyLimit, 110 * 1024);
  assert.equal(defaults.accepts20KiB, false);

  const raised = JSON.parse(
    load(
      { DELEGATION_INPUT_BYTES: "32768", DELEGATION_RUN_TIMEOUT_MS: "600000" },
      print,
    ).stdout,
  );
  assert.equal(raised.accepts20KiB, true);
  assert.equal(raised.runTimeoutMs, 600_000);
  assert.ok(raised.bodyLimit > 6 * 32768);
});

test("an invalid limit stops startup and names only the variable", () => {
  const result = load({ DELEGATION_INPUT_BYTES: "lots" }, print);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Invalid limits: DELEGATION_INPUT_BYTES/);
  assert.doesNotMatch(result.stderr, /lots/);
});

test("a context window too small for the output budget is refused", () => {
  const result = load(
    { REVIEWER_CONTEXT_TOKENS: "2048", REVIEWER_OUTPUT_TOKENS: "2000" },
    `const { createOllama } = await import("./dist/worker/ollama.js"); createOllama(11434, "m", "role");`,
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /REVIEWER_CONTEXT_TOKENS leaves no room/);
});
