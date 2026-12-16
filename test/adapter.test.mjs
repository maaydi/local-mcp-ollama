import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const adapter = fileURLToPath(new URL("../dist/adapter/index.js", import.meta.url));
const worker = fileURLToPath(new URL("../dist/worker/index.js", import.meta.url));
const dispatcher = fileURLToPath(new URL("../dist/dispatcher/index.js", import.meta.url));
const config = {
  REVIEWER_WORKER_HOST_ID: "gpu-b",
  REVIEWER_PARENT_HOST_ID: "gpu-a",
  REVIEWER_MODEL_PROFILE: "fast",
  REVIEWER_TOKEN: "test-token-test-token-test-token-test-token",
};
const adapterEnv = {
  DISPATCHER_URL: "http://127.0.0.1:8765",
  DISPATCHER_PROFILE_ID: "lead",
  DISPATCHER_TOKEN: "dispatcher-token-dispatcher-token-test",
};
const workerEnv = {
  ...process.env, ...config, REVIEWER_OLLAMA_MODEL: "test-model", REVIEWER_PORT: "0",
  REVIEWER_BIND_HOST: "127.0.0.1", REVIEWER_TRANSPORT: undefined,
  REVIEWER_TLS_KEY: undefined, REVIEWER_TLS_CERT: undefined,
};

async function connect(t, env = adapterEnv, options) {
  const client = new Client({ name: "adapter-test", version: "1.0.0" }, options);
  const transport = new StdioClientTransport({ command: process.execPath, args: [adapter], env });
  t.after(() => client.close());
  await client.connect(transport);
  return client;
}

function workerEndpoint(child, logs = [], prefix = "Reviewer worker listening at ") {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`Worker exited with ${code}: ${logs.join("\n")}`)));
    const lines = createInterface({ input: child.stderr });
    lines.on("line", (line) => {
      logs.push(line);
      if (line.startsWith(prefix)) {
        resolve(line.slice(prefix.length));
      }
    });
  });
}

async function stopWorker(child) {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
}

for (const mode of ["legacy", "modern"]) {
  test(`MCP adapter accepts a ${mode} stdio handshake`, { timeout: 10_000 }, async (t) => {
    const client = await connect(t, adapterEnv,
      mode === "modern" ? { versionNegotiation: { mode: "auto" } } : undefined,
    );

    assert.equal(client.getServerVersion()?.name, "local-mcp-ollama");
    assert.equal(client.getDiscoverResult() !== undefined, mode === "modern");
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(({ name }) => name).sort(), ["delegate_cancel", "delegate_reviewer", "delegate_status", "delegate_workers"]);
  });
}

test("the adapter refuses a non-loopback dispatcher endpoint", () => {
  assert.throws(() => execFileSync(process.execPath, [adapter], {
    env: { ...process.env, ...adapterEnv, DISPATCHER_URL: "http://192.0.2.1:8765" },
    stdio: "pipe", timeout: 5000,
  }), (error) => {
    assert.equal(error.status, 1);
    assert.match(error.stderr.toString(), /Missing or invalid configuration: DISPATCHER_URL/);
    return true;
  });
});

test("the Reviewer worker only allows certificate-free HTTP on loopback when explicitly enabled", () => {
  for (const [env, invalidField] of [
    [workerEnv, "REVIEWER_TLS_CERT"],
    [{ ...workerEnv, REVIEWER_TRANSPORT: "http", REVIEWER_BIND_HOST: "192.0.2.20" }, "REVIEWER_BIND_HOST"],
  ]) {
    assert.throws(() => execFileSync(process.execPath, [worker], { env, stdio: "pipe", timeout: 5000 }), (error) => {
      assert.equal(error.status, 1);
      assert.match(error.stderr.toString(), new RegExp(`Missing or invalid configuration: .*${invalidField}`));
      return true;
    });
  }
});

test("the loopback HTTP worker starts without certificates and still requires its bearer token", { timeout: 10_000 }, async (t) => {
  const fake = createServer((req, res) => {
    if (req.url === "/api/ps" && req.method === "GET") return res.end('{"models":[]}');
    res.statusCode = 404;
    res.end();
  });
  let child;
  t.after(async () => {
    await stopWorker(child);
    fake.closeAllConnections();
    if (fake.listening) await new Promise((resolve, reject) => fake.close((error) => error ? reject(error) : resolve()));
  });
  fake.listen(0, "127.0.0.1");
  await once(fake, "listening");

  child = spawn(process.execPath, [worker], {
    env: { ...workerEnv, REVIEWER_TRANSPORT: "http", REVIEWER_OLLAMA_PORT: String(fake.address().port) },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const endpoint = await workerEndpoint(child);
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+$/);
  const url = new URL("/v1/status", endpoint);
  const unauthorized = await fetch(url);
  assert.equal(unauthorized.status, 401);
  assert.equal((await unauthorized.json()).code, "UNAUTHORIZED");
  const authorized = await fetch(url, { headers: { authorization: `Bearer ${config.REVIEWER_TOKEN}` } });
  assert.equal(authorized.status, 200);
  const readiness = await authorized.json();
  assert.equal(readiness.state, "ready");
  const jobUrl = new URL(`/v1/jobs/${randomUUID()}`, endpoint);
  const status = (instance) => fetch(jobUrl, {
    headers: { authorization: `Bearer ${config.REVIEWER_TOKEN}`, "x-reviewer-instance": instance },
  });
  const stale = await status(randomUUID());
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "WORKER_INSTANCE_MISMATCH");
  assert.equal((await status(readiness.instance_id)).status, 404);
  const cancelUrl = new URL(`${jobUrl.pathname}/cancel`, endpoint);
  assert.equal((await fetch(cancelUrl, { method: "POST" })).status, 401);
  assert.equal((await fetch(cancelUrl, { method: "POST", headers: {
    authorization: `Bearer ${config.REVIEWER_TOKEN}`, "x-reviewer-instance": readiness.instance_id,
  } })).status, 404);
});

test("two MCP adapters share one dispatcher queue and get results from the authenticated HTTPS worker", { timeout: 35_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "reviewer-test-"));
  const cert = join(folder, "cert.pem");
  const key = join(folder, "key.pem");
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const received = [];
  let child;
  let dispatchProcess;
  const fake = createServer(async (req, res) => {
    if (req.url === "/api/ps" && req.method === "GET") {
      return res.end(JSON.stringify({ models: received.length ? [{ name: "test-model:latest" }] : [] }));
    }
    if (req.url !== "/api/chat" || req.method !== "POST") {
      res.statusCode = 404;
      return res.end();
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    received.push(body);
    markStarted();
    await gate;
    res.setHeader("content-type", "application/x-ndjson");
    if (JSON.parse(body.messages[1].content).task === "Incomplete stream") {
      return res.end('{"done":false,"message":{"content":"partial result"}}\n');
    }
    res.write('{"done":false,"message":{"content":"Review ');
    res.end('complete."}}\n{"done":true,"message":{"content":""}}\n');
  });
  t.after(async () => {
    release();
    await stopWorker(dispatchProcess);
    await stopWorker(child);
    fake.closeAllConnections();
    if (fake.listening) await new Promise((resolve, reject) => fake.close((error) => error ? reject(error) : resolve()));
    await rm(folder, { force: true, recursive: true });
  });

  const gitOpenSsl = "C:\\Program Files\\Git\\usr\\bin\\openssl.exe";
  const openssl = process.env.OPENSSL_BIN ?? (process.platform === "win32" && existsSync(gitOpenSsl) ? gitOpenSsl : "openssl");
  execFileSync(openssl, [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert,
  ], { stdio: "pipe" });
  fake.listen(0, "127.0.0.1");
  await once(fake, "listening");

  child = spawn(process.execPath, [worker], {
    env: {
      ...workerEnv, REVIEWER_OLLAMA_PORT: String(fake.address().port),
      REVIEWER_TLS_KEY: key, REVIEWER_TLS_CERT: cert,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const logs = [];
  const endpoint = await workerEndpoint(child, logs);

  const ca = await readFile(cert);
  const unauthorized = await new Promise((resolve, reject) => {
    const req = request(new URL("/v1/status", endpoint), { ca }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.once("error", reject);
    req.end();
  });
  assert.equal(unauthorized, 401);

  dispatchProcess = spawn(process.execPath, [dispatcher], {
    env: {
      ...process.env, ...adapterEnv, NODE_EXTRA_CA_CERTS: cert, DISPATCHER_PORT: "0",
      REVIEWER_PARENT_HOST_ID: config.REVIEWER_PARENT_HOST_ID,
      REVIEWER_MODEL_PROFILE: config.REVIEWER_MODEL_PROFILE,
      DISPATCHER_WORKERS: JSON.stringify([
        {
          host_id: config.REVIEWER_WORKER_HOST_ID, url: endpoint, token: config.REVIEWER_TOKEN,
          agent_id: "reviewer", model_profile: config.REVIEWER_MODEL_PROFILE,
        },
        {
          host_id: config.REVIEWER_PARENT_HOST_ID, url: "https://127.0.0.1:1", token: config.REVIEWER_TOKEN,
          agent_id: "reviewer", model_profile: config.REVIEWER_MODEL_PROFILE,
        },
      ]),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const dispatcherUrl = await workerEndpoint(dispatchProcess, [], "Dispatcher listening at ");
  const env = { ...adapterEnv, DISPATCHER_URL: dispatcherUrl };
  const client = await connect(t, env);
  const second = await connect(t, env, { versionNegotiation: { mode: "auto" } });
  const denied = await connect(t, { ...env, DISPATCHER_TOKEN: config.REVIEWER_TOKEN });
  const call = (name, args, via = client) => via.callTool({ name, ...(args && { arguments: args }) });
  const unauthorizedTool = await call("delegate_workers", undefined, denied);
  assert.equal(unauthorizedTool.isError, true);
  assert.equal(unauthorizedTool.structuredContent.code, "UNAUTHORIZED");
  assert.deepEqual((await call("delegate_workers")).structuredContent.workers, [
    { host_id: "gpu-b", state: "ready", agent_ids: ["reviewer"], active: 0, slots: 1, parent_excluded: false },
    { host_id: "gpu-a", state: "excluded", agent_ids: ["reviewer"], active: 0, slots: 1, parent_excluded: true },
  ]);

  const args = { request_key: "first", task: "Review this benign excerpt", context: [{ label: "example", text: "return 42;" }] };
  const initial = await call("delegate_reviewer", args);
  assert.equal(initial.structuredContent.state, "queued");
  const id = initial.structuredContent.job_id;
  assert.deepEqual(JSON.parse(initial.content[0].text), initial.structuredContent);
  await started;
  assert.equal((await call("delegate_reviewer", args, second)).structuredContent.job_id, id);
  assert.equal((await call("delegate_reviewer", { ...args, task: "different" }, second)).structuredContent.code, "CONFLICT");
  const queued = await call("delegate_reviewer", { request_key: "second", task: "Incomplete stream" }, second);
  const queuedId = queued.structuredContent.job_id;
  assert.equal((await call("delegate_status", { job_id: queuedId })).structuredContent.state, "queued");
  assert.deepEqual((await call("delegate_cancel", { job_id: queuedId }, second)).structuredContent,
    { job_id: queuedId, state: "cancelled" });
  const next = await call("delegate_reviewer", { request_key: "next", task: "Review after drainage" }, second);
  const failedJob = await call("delegate_reviewer", { request_key: "incomplete", task: "Incomplete stream" }, second);
  const cancellation = await call("delegate_cancel", { job_id: id }, second);
  assert.equal(cancellation.isError, undefined);
  assert.deepEqual(cancellation.structuredContent, { job_id: id, state: "cancel_requested" });
  assert.deepEqual(JSON.parse(cancellation.content[0].text), cancellation.structuredContent);
  const waitingForDrain = () => logs.some((line) => line.includes(id) && line.includes('"state":"cancel_requested"'));
  const deadline = performance.now() + 7000;
  while (!waitingForDrain() && performance.now() < deadline) await sleep(50);
  assert.ok(waitingForDrain(), "Dispatcher did not forward cancellation to the worker");
  assert.equal((await call("delegate_status", { job_id: id })).structuredContent.state, "cancel_requested");
  assert.equal((await call("delegate_status", { job_id: next.structuredContent.job_id })).structuredContent.state, "queued");
  assert.equal((await call("delegate_workers")).structuredContent.workers[0].active, 1);
  assert.equal(received.length, 1);

  release();
  async function terminal(job_id, via) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await call("delegate_status", { job_id, wait_ms: 5000 }, via);
      assert.notEqual(response.isError, true);
      if (["succeeded", "failed", "cancelled"].includes(response.structuredContent.state)) return response;
    }
    assert.fail(`Job ${job_id} did not finish in time`);
  }
  const cancelled = await terminal(id, second);
  assert.equal(cancelled.structuredContent.state, "cancelled");
  assert.equal(cancelled.structuredContent.result, undefined);
  assert.deepEqual((await call("delegate_cancel", { job_id: id })).structuredContent, { job_id: id, state: "cancelled" });
  const completed = await terminal(next.structuredContent.job_id, second);
  assert.equal(completed.structuredContent.host_id, "gpu-b");
  assert.deepEqual(completed.structuredContent.result, { text: "Review complete.", truncated: false });
  assert.equal(received[0].model, "test-model");
  assert.equal("tools" in received[0], false);
  assert.equal(received[0].messages[0].role, "system");
  assert.equal(JSON.parse(received[0].messages[1].content).task, args.task);
  const failed = await terminal(failedJob.structuredContent.job_id, client);
  assert.notEqual(failed.isError, true);
  assert.equal(failed.structuredContent.failure.code, "OLLAMA_ERROR");
  assert.equal(failed.structuredContent.result, undefined);
  const draining = await call("delegate_reviewer", { request_key: "draining", task: "Do not run" });
  assert.equal(draining.structuredContent.code, "NO_HEALTHY_WORKER");
  assert.equal(received.length, 3);
  assert.equal(logs.join("\n").includes(args.task), false);
  await stopWorker(dispatchProcess);
  const unavailable = await call("delegate_status", { job_id: id });
  assert.equal(unavailable.isError, true);
  assert.equal(unavailable.structuredContent.code, "DISPATCHER_UNAVAILABLE");
});
