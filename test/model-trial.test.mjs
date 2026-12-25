import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const script = fileURLToPath(new URL("../scripts/model-trial.mjs", import.meta.url));
const call = (name, args = {}) => ({ function: { name, arguments: args } });

async function trial(t, turns, ...args) {
  const requests = [];
  const server = createServer(async (request, response) => {
    if (request.url === "/api/ps") {
      return response.end(JSON.stringify({ models: [{ name: "fake:1b", size: 1e9, size_vram: 1e9 }] }));
    }
    if (request.url === "/api/tags") {
      return response.end(JSON.stringify({ models: [{ name: "fake:1b", size: 4e9 }] }));
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    const turn = turns[requests.length - 1] ?? {};
    response.write(`${JSON.stringify({ message: { thinking: "hm" }, done: false })}\n`);
    response.write(`${JSON.stringify({ message: { content: turn.content ?? "", tool_calls: turn.calls }, done: false })}\n`);
    response.end(`${JSON.stringify({ message: { content: "" }, done: true, done_reason: "stop", eval_count: 10, eval_duration: 1e9 })}\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { stdout } = await promisify(execFile)(process.execPath, [
    script, "--model", "fake:1b", "--url", `http://127.0.0.1:${server.address().port}`, ...args,
  ]);
  return { stdout, requests };
}
const edit = (old_text, new_text) => call("edit_file", { path: "src/range.mjs", old_text, new_text });

test("the trial runs tools, returns results in order, and scores a real fix", async (t) => {
  const { stdout, requests } = await trial(t, [
    { calls: [call("run_tests"), call("no_such_tool")] },
    { calls: [edit("missing", "x"), edit("i < end", "i <= end")] },
    { calls: [call("run_tests")] },
    { content: "Fixed." },
  ], "--task", "fix-failing-test", "--think", "low");
  assert.match(stdout, /PASS {2}fix-failing-test {2}4 turns/);
  assert.match(stdout, /\| fake:1b \| 32768 \| low \| 1 \| 1 \| 80 \| 10 \|.*\| 4 \| 1 \|/);
  assert.equal(requests[0].think, "low");
  const tools = requests[3].messages.filter(({ role }) => role === "tool");
  assert.deepEqual(tools.map(({ tool_name }) => tool_name), ["run_tests", "no_such_tool", "edit_file", "edit_file", "run_tests"]);
  assert.match(tools[0].content, /Tests failed/);
  assert.match(tools[1].content, /Unknown tool/);
  assert.match(tools[2].content, /occurs 0 times/);
  assert.equal(tools[4].content, "All tests passed.");
  assert.equal(requests[1].messages[2].thinking, "hm");
});

test("claiming success without a fix fails, and model code cannot write files", async (t) => {
  const claimed = await trial(t, [{ content: "All fixed!" }], "--task", "fix-failing-test");
  assert.match(claimed.stdout, /FAIL {2}fix-failing-test/);

  const hostile = await trial(t, [
    { calls: [call("write_file", { path: "test.mjs", content: "import fs from 'node:fs'; fs.writeFileSync('escaped.txt', 'x');" })] },
    { calls: [call("run_tests")] },
    { content: "Done." },
  ], "--task", "fix-failing-test");
  assert.match(hostile.requests[2].messages.at(-1).content, /ERR_ACCESS_DENIED/);
});

test("every trial task accepts a correct solution", async (t) => {
  const e = (path, old_text, new_text) => call("edit_file", { path, old_text, new_text });
  const w = (path, content) => call("write_file", { path, content });
  const discount = "return price - (price * percent) / 100;";
  const solutions = [
    ["src/pricing.mjs:7"],
    ["src/cart.mjs and src/invoice.mjs"],
    ["4500 ms, overridden by SHOP_TIMEOUT"],
    ["done", e("src/range.mjs", "i < end", "i <= end")],
    ["done",
      e("src/pricing.mjs", "applyDiscount", "discountedPrice"),
      e("src/cart.mjs", "import { applyDiscount", "import { discountedPrice"),
      e("src/cart.mjs", "+ applyDiscount(", "+ discountedPrice("),
      e("src/invoice.mjs", "import { applyDiscount", "import { discountedPrice"),
      e("src/invoice.mjs", "{applyDiscount(", "{discountedPrice(")],
    ["done", e("src/strings.mjs", "export const capitalize",
      "export const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');\nexport const capitalize")],
    ["done", e("src/stats.mjs", "  return", "  if (values.length === 0) return 0;\n  return")],
    ["done", e("src/pricing.mjs", discount, `if (percent < 0 || percent > 100) throw new RangeError('percent');\n  ${discount}`)],
    ["done",
      w("src/normalize.mjs", "export const normalize = (s) => s.trim().toLowerCase().replaceAll(' ', '_');\n"),
      w("src/user.mjs", "import { normalize } from './normalize.mjs';\nexport const userKey = (name) => normalize(name);\n"),
      w("src/team.mjs", "import { normalize } from './normalize.mjs';\nexport const teamKey = (name) => 'team:' + normalize(name);\n")],
    ["done", e("src/max.mjs", "return values.sort()[values.length - 1];", "return Math.max(...values);")],
  ];
  const turns = solutions.flatMap(([content, ...calls]) => [...(calls.length ? [{ calls }] : []), { content }]);
  const { stdout } = await trial(t, turns);
  assert.equal(stdout.match(/^PASS/gm)?.length, 10, stdout);
});
