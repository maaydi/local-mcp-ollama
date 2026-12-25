import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readDispatcherConfig } from "../dist/config.js";
import { turnFingerprint, turnRequest } from "../dist/contracts.js";
import { turnBytes } from "../dist/limits.js";
import { workerControl } from "../dist/dispatcher/worker-client.js";

const workerPath = fileURLToPath(
  new URL("../dist/worker/index.js", import.meta.url),
);
const token = "test-token-test-token-test-token-test-token";
const marker = "synthetic-private-marker";
const readFileTool = {
  name: "read_file",
  description: "Read a file.",
  parameters: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
};
const thinkingModel = {
  capabilities: ["completion", "tools", "thinking"],
  thinking: { values: ["low", "high", "xhigh"], default: "xhigh" },
};
const event = (message, rest = {}) =>
  `${JSON.stringify({ done: false, ...rest, message: { role: "assistant", content: "", ...message } })}\n`;
const finalCounts = {
  done: true,
  done_reason: "stop",
  prompt_eval_count: 120,
  eval_count: 30,
};

async function listen(t, handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  await once(server, "listening");
  return server.address().port;
}

/** A fake Ollama that, like the real one, does not list a loading model. */
async function fakeOllama(t, chat, details = thinkingModel) {
  const ollama = { chats: [], unloads: 0, loaded: false, stuck: false };
  ollama.port = await listen(t, async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    if (req.url === "/api/ps") {
      const models = ollama.loaded ? [{ name: "test-model:latest" }] : [];
      return res.end(JSON.stringify({ models }));
    }
    if (req.url === "/api/show") return res.end(JSON.stringify(details));
    if (req.url === "/api/generate") {
      assert.equal(body.keep_alive, 0);
      ollama.unloads++;
      if (!ollama.stuck) ollama.loaded = false;
      return res.end('{"done":true,"done_reason":"unload"}');
    }
    ollama.chats.push(body);
    await chat(res, body, ollama);
  });
  return ollama;
}

function spawnWorker(t, ollama, env = {}) {
  const logs = [];
  const child = spawn(process.execPath, [workerPath], {
    env: {
      ...process.env,
      REVIEWER_WORKER_HOST_ID: "gpu-b",
      REVIEWER_MODEL_PROFILE: "fast",
      REVIEWER_TOKEN: token,
      REVIEWER_OLLAMA_MODEL: "test-model",
      REVIEWER_OLLAMA_PORT: String(ollama.port),
      REVIEWER_TRANSPORT: "http",
      REVIEWER_BIND_HOST: "127.0.0.1",
      REVIEWER_PORT: "0",
      WORKER_AGENTS: "reviewer,explorer",
      EXPLORER_THINK: "low",
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill();
    await once(child, "exit");
  });
  const ready = new Promise((resolve, reject) => {
    const prefix = "Reviewer worker listening at ";
    child.once("exit", () => reject(new Error(logs.join("\n"))));
    createInterface({ input: child.stderr }).on("line", (line) => {
      logs.push(line);
      if (line.startsWith(prefix)) resolve(line.slice(prefix.length));
    });
  });
  return { ready, logs };
}

async function startWorker(t, ollama, env) {
  const { ready, logs } = spawnWorker(t, ollama, env);
  const binding = {
    host_id: "gpu-b",
    url: await ready,
    token,
    agent_ids: ["reviewer", "explorer"],
    model_profile: "fast",
  };
  const { instance_id } = await workerControl.probe(binding);
  const turn = (overrides) => ({
    job_id: randomUUID(),
    agent_id: "explorer",
    model_profile: "fast",
    host_id: "gpu-b",
    instance_id,
    run_timeout_ms: Number(env?.DELEGATION_RUN_TIMEOUT_MS ?? 180_000),
    messages: [{ role: "user", content: marker }],
    tools: [readFileTool],
    ...overrides,
  });
  const finished = async (id) => {
    for (let n = 0; n < 100; n++) {
      const status = await workerControl.turnStatus(binding, id, instance_id);
      if ("finished_at" in status) return status;
      await sleep(50);
    }
    assert.fail("The turn did not finish in time");
  };
  const state = async () => (await workerControl.probe(binding)).state;
  const reaches = async (expected) => {
    for (let n = 0; n < 100; n++) {
      if ((await state()) === expected) return;
      await sleep(50);
    }
    assert.fail(`The worker did not become ${expected}`);
  };
  return { binding, instance_id, turn, finished, state, reaches, logs };
}

test("a worker runs a turn with tools and returns every streamed call with token counts", async (t) => {
  const ollama = await fakeOllama(t, async (res, body, self) => {
    self.loaded = true;
    if (!body.tools) {
      return res.end(event({ content: "Looks good." }) + event({}, finalCounts));
    }
    const text =
      event({ thinking: "Look at " }) +
      event({ thinking: "both." }) +
      event({
        tool_calls: [
          { id: "call_1", function: { index: 0, name: "read_file", arguments: { path: "a.ts" } } },
        ],
      });
    res.write(text.slice(0, 50));
    await sleep(20);
    // Ollama 0.40.26 sends the last call together with the final event.
    res.end(
      text.slice(50) +
        event(
          { tool_calls: [{ function: { index: 1, name: "read_file", arguments: { path: "b.ts" } } }] },
          finalCounts,
        ),
    );
  });
  const { binding, instance_id, turn, finished, reaches, logs } =
    await startWorker(t, ollama);
  const messages = [
    { role: "system", content: "You explore code." },
    { role: "user", content: marker },
    {
      role: "assistant",
      content: "",
      thinking: "List first.",
      tool_calls: [{ id: "call_0", name: "list_files", arguments: { path: "." } }],
    },
    { role: "tool", tool_name: "list_files", tool_call_id: "call_0", content: "a.ts\nb.ts" },
  ];
  const request = turn({ messages });

  // Lose the first acceptance: the client must reconcile instead of resending.
  const traffic = [];
  const port = await listen(t, (req, res) => {
    traffic.push(req.method);
    const upstream = httpRequest(
      new URL(req.url, binding.url),
      { method: req.method, headers: req.headers },
      (response) => {
        if (req.method === "POST") return void (response.resume(), res.destroy());
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
      },
    );
    req.pipe(upstream);
  });
  const accepted = await workerControl.submitTurn(
    { ...binding, url: `http://127.0.0.1:${port}` },
    request,
  );
  assert.equal(accepted.job_id, request.job_id);
  assert.deepEqual(traffic, ["POST", "GET"]);

  const { result, state } = await finished(request.job_id);
  assert.equal(state, "succeeded");
  assert.deepEqual(result, {
    message: {
      role: "assistant",
      content: "",
      thinking: "Look at both.",
      tool_calls: [
        { id: "call_1", name: "read_file", arguments: { path: "a.ts" } },
        { name: "read_file", arguments: { path: "b.ts" } },
      ],
    },
    truncated: false,
    tokens: { prompt: 120, output: 30, context_limit: 8192 },
  });

  const [sent] = ollama.chats;
  assert.equal(sent.think, "low");
  assert.equal(sent.truncate, false);
  assert.equal(sent.shift, false);
  assert.deepEqual(sent.options, { num_ctx: 8192, num_predict: 4096 });
  assert.deepEqual(sent.tools, [{ type: "function", function: readFileTool }]);
  assert.deepEqual(sent.messages, [
    messages[0],
    messages[1],
    {
      ...messages[2],
      tool_calls: [
        { id: "call_0", function: { index: 0, name: "list_files", arguments: { path: "." } } },
      ],
    },
    messages[3],
  ]);

  // Same ID and content replays; different content or an unserved agent does not run.
  await workerControl.submitTurn(binding, request);
  const post = (body) =>
    fetch(new URL("/v1/turns", binding.url), {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const conflict = await post({ ...request, tools: [] });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, "CONFLICT");
  assert.equal((await post(turn({ agent_id: "reviewer" }))).status, 400);
  await assert.rejects(workerControl.submitTurn(binding, turn({ agent_id: "coder" })), {
    code: "NO_ELIGIBLE_WORKER",
  });
  assert.equal(ollama.chats.length, 1);

  // A review uses the same slot and context size, and has no tools.
  await reaches("ready");
  const { messages: _, tools: __, ...review } = turn({ agent_id: "reviewer" });
  await workerControl.submit(binding, { ...review, task: "Review this." });
  await reaches("ready");
  const done = await workerControl.status(binding, review.job_id, instance_id);
  assert.equal(done.result.text, "Looks good.");
  assert.equal("tools" in ollama.chats[1], false);
  assert.equal("think" in ollama.chats[1], false);
  assert.equal(ollama.chats[1].options.num_ctx, 8192);

  assert.ok(logs.some((l) => l.includes("explorer_job") && l.includes('"prompt":120')));
  assert.ok(logs.some((l) => /REVIEWER_THINK is not set.*xhigh/.test(l)));
  assert.doesNotMatch(logs.join("\n"), new RegExp(`${marker}|a\\.ts|Look at`));
});

test("after a failed turn the worker resumes only once Ollama stops listing the model", async (t) => {
  let mode = "break";
  const ollama = await fakeOllama(t, (res, _body, self) => {
    self.loaded = true;
    if (mode === "overflow") {
      return res.writeHead(400).end('{"error":"request (9000 tokens) exceeds the available context size (8192 tokens), try increasing it"}');
    }
    if (mode === "length") {
      return res.end(event({ content: "Partial" }, { ...finalCounts, done_reason: "length" }));
    }
    res.end(event({ content: marker }));
  });
  ollama.stuck = true;
  const { binding, turn, finished, state, reaches, logs } = await startWorker(t, ollama);

  const broken = turn();
  await workerControl.submitTurn(binding, broken);
  assert.equal((await finished(broken.job_id)).failure.code, "OLLAMA_ERROR");
  assert.equal(await state(), "busy");
  await assert.rejects(workerControl.submitTurn(binding, turn()), { code: "WORKER_BUSY" });
  ollama.stuck = false;
  await reaches("ready");
  assert.ok(logs.some((l) => l.includes("worker_recovery") && l.includes('"ready"')));

  // Ollama refuses an oversized prompt before generating, so nothing is unloaded.
  const { unloads } = ollama;
  mode = "overflow";
  const oversized = turn();
  await workerControl.submitTurn(binding, oversized);
  assert.equal((await finished(oversized.job_id)).failure.code, "CONTEXT_EXCEEDED");
  assert.equal(await state(), "ready");
  assert.equal(ollama.unloads, unloads);

  mode = "length";
  const long = turn();
  await workerControl.submitTurn(binding, long);
  assert.equal((await finished(long.job_id)).result.truncated, true);
  assert.doesNotMatch(logs.join("\n"), new RegExp(marker));
});

test("a turn that times out while the model may still be loading leaves the worker draining", async (t) => {
  const ollama = await fakeOllama(t, () => {});
  const { binding, turn, finished, reaches } = await startWorker(t, ollama, {
    DELEGATION_RUN_TIMEOUT_MS: "1000",
  });
  const slow = turn();
  await workerControl.submitTurn(binding, slow);
  assert.equal((await finished(slow.job_id)).failure.code, "RUN_TIMEOUT");
  await reaches("draining");
  assert.equal(ollama.unloads, 0);
  await assert.rejects(workerControl.submitTurn(binding, turn()), { code: "NO_HEALTHY_WORKER" });
});

test("the worker refuses thinking levels and agents that its model cannot serve", async (t) => {
  const never = () => assert.fail("No inference may start");
  const thinker = await fakeOllama(t, never);
  const plain = await fakeOllama(t, never, { capabilities: ["completion"] });
  await Promise.all([
    assert.rejects(spawnWorker(t, thinker, { EXPLORER_THINK: "medium" }).ready, /EXPLORER_THINK is not supported.*Available: false, low, high, xhigh/),
    assert.rejects(spawnWorker(t, plain).ready, /does not support tools/),
    assert.rejects(spawnWorker(t, plain, { WORKER_AGENTS: "reviewer", REVIEWER_THINK: "true" }).ready, /REVIEWER_THINK is not supported/),
    assert.rejects(spawnWorker(t, thinker, { AGENT_OUTPUT_TOKENS: "8000" }).ready, /leaves no room for an agent turn/),
    assert.rejects(spawnWorker(t, thinker, { WORKER_AGENTS: "reviewer,other" }).ready, /WORKER_AGENTS/),
    spawnWorker(t, thinker, { EXPLORER_THINK: "false" }).ready,
  ]);
});

test("turn requests are bounded as JSON and hashed the same way on both ends", () => {
  const ids = { job_id: randomUUID(), instance_id: randomUUID() };
  const build = (content) => ({
    ...ids,
    agent_id: "coder",
    model_profile: "fast",
    host_id: "gpu-b",
    run_timeout_ms: 180_000,
    messages: [{ role: "user", content }],
    tools: [readFileTool],
  });
  const overhead = Buffer.byteLength(
    JSON.stringify({ messages: build("").messages, tools: [readFileTool] }),
  );
  assert.ok(turnRequest.safeParse(build("a".repeat(turnBytes - overhead))).success);
  assert.ok(!turnRequest.safeParse(build("a".repeat(turnBytes - overhead + 1))).success);
  const tools = Array.from({ length: 21 }, () => readFileTool);
  assert.ok(!turnRequest.safeParse({ ...build("a"), tools }).success);

  const turn = build("a");
  const reordered = {
    tools: turn.tools,
    messages: [{ content: "a", role: "user", tool_calls: undefined }],
  };
  delete reordered.messages[0].tool_calls;
  assert.equal(turnFingerprint(turn), turnFingerprint(reordered));
  assert.notEqual(turnFingerprint(turn), turnFingerprint(build("b")));
});

test("the worker inventory accepts the v1 format and several agents per worker", (t) => {
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  const read = (agents) => {
    process.env = {
      ...saved,
      DISPATCHER_PROFILE_ID: "lead",
      DISPATCHER_TOKEN: token,
      REVIEWER_MODEL_PROFILE: "fast",
      REVIEWER_PARENT_HOST_ID: "gpu-a",
      DISPATCHER_WORKERS: JSON.stringify([
        { host_id: "gpu-b", url: "https://worker.example.invalid", token, model_profile: "fast", ...agents },
      ]),
    };
    return readDispatcherConfig().DISPATCHER_WORKERS[0].agent_ids;
  };
  assert.deepEqual(read({ agent_id: "reviewer" }), ["reviewer"]);
  assert.deepEqual(read({ agent_ids: ["reviewer", "explorer", "coder"] }), ["reviewer", "explorer", "coder"]);
  for (const invalid of [
    {},
    { agent_ids: [] },
    { agent_ids: ["explorer", "explorer"] },
    { agent_ids: ["other"] },
    { agent_id: "reviewer", agent_ids: ["explorer"] },
  ]) {
    assert.throws(() => read(invalid), /DISPATCHER_WORKERS\.0/);
  }
});
