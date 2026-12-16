import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createReviewerClient } from "../dist/adapter/proof.js";

const adapter = fileURLToPath(new URL("../dist/adapter/index.js", import.meta.url));
const worker = fileURLToPath(new URL("../dist/worker/index.js", import.meta.url));
const dispatcher = fileURLToPath(new URL("../dist/dispatcher/index.js", import.meta.url));
const config = {
  REVIEWER_WORKER_URL: "https://127.0.0.1:9443",
  REVIEWER_WORKER_HOST_ID: "gpu-b",
  REVIEWER_PARENT_HOST_ID: "gpu-a",
  REVIEWER_MODEL_PROFILE: "fast",
  REVIEWER_TOKEN: "test-token-test-token-test-token-test-token",
};
const workerEnv = {
  ...process.env, ...config, REVIEWER_OLLAMA_MODEL: "test-model", REVIEWER_PORT: "0",
  REVIEWER_BIND_HOST: "127.0.0.1", REVIEWER_TRANSPORT: undefined,
  REVIEWER_TLS_KEY: undefined, REVIEWER_TLS_CERT: undefined,
};

async function connect(t, env = config, options) {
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
    const client = await connect(t, config,
      mode === "modern" ? { versionNegotiation: { mode: "auto" } } : undefined,
    );

    assert.equal(client.getServerVersion()?.name, "local-mcp-ollama");
    assert.equal(client.getDiscoverResult() !== undefined, mode === "modern");
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(({ name }) => name).sort(), ["delegate_reviewer", "delegate_status"]);
  });
}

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
  assert.equal((await authorized.json()).state, "ready");
});

test("both the fixed-host proof and the dispatcher reach the authenticated HTTPS worker", { timeout: 30_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "reviewer-test-"));
  const cert = join(folder, "cert.pem");
  const key = join(folder, "key.pem");
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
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

  const env = { ...config, REVIEWER_WORKER_URL: endpoint, NODE_EXTRA_CA_CERTS: cert };
  const client = await connect(t, env);
  const wrongHost = await connect(t, { ...env, REVIEWER_WORKER_HOST_ID: "gpu-other" });
  const call = (name, args, via = client) => via.callTool({ name, arguments: args });
  const args = { request_key: "first", task: "Review this benign excerpt", context: [{ label: "example", text: "return 42;" }] };
  const rejected = await call("delegate_reviewer", args, wrongHost);
  assert.equal(rejected.isError, true);
  assert.equal(rejected.structuredContent.code, "NO_ELIGIBLE_WORKER");
  assert.equal(received.length, 0);

  const initial = await call("delegate_reviewer", args);
  assert.equal(initial.structuredContent.state, "running");
  const id = initial.structuredContent.job_id;
  assert.equal((await call("delegate_reviewer", args)).structuredContent.job_id, id);
  assert.equal((await call("delegate_reviewer", { ...args, task: "different" })).structuredContent.code, "CONFLICT");
  assert.equal((await call("delegate_reviewer", { ...args, request_key: "busy" })).structuredContent.code, "WORKER_BUSY");
  assert.equal((await call("delegate_status", { job_id: id })).structuredContent.state, "running");

  release();
  const completed = await call("delegate_status", { job_id: id, wait_ms: 5000 });
  assert.equal(completed.structuredContent.host_id, "gpu-b");
  assert.equal(completed.structuredContent.state, "succeeded");
  assert.deepEqual(completed.structuredContent.result, { text: "Review complete.", truncated: false });
  assert.equal(received.length, 1);
  assert.equal(received[0].model, "test-model");
  assert.equal("tools" in received[0], false);
  assert.equal(received[0].messages[0].role, "system");
  assert.equal(JSON.parse(received[0].messages[1].content).task, args.task);
  const warm = await new Promise((resolve, reject) => {
    const req = request(new URL("/v1/status", endpoint), {
      ca, headers: { authorization: `Bearer ${config.REVIEWER_TOKEN}` },
    }, async (res) => {
      try {
        assert.equal(res.statusCode, 200);
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve(JSON.parse(Buffer.concat(chunks).toString()).warm);
      } catch (error) {
        reject(error);
      }
    });
    req.once("error", reject);
    req.end();
  });
  assert.equal(warm, true);

  dispatchProcess = spawn(process.execPath, [dispatcher], {
    env: {
      ...process.env, NODE_EXTRA_CA_CERTS: cert, DISPATCHER_PORT: "0", DISPATCHER_PROFILE_ID: "lead",
      DISPATCHER_TOKEN: config.REVIEWER_TOKEN, REVIEWER_PARENT_HOST_ID: config.REVIEWER_PARENT_HOST_ID,
      REVIEWER_MODEL_PROFILE: config.REVIEWER_MODEL_PROFILE,
      DISPATCHER_WORKERS: JSON.stringify([{
        host_id: config.REVIEWER_WORKER_HOST_ID, url: endpoint, token: config.REVIEWER_TOKEN,
        agent_id: "reviewer", model_profile: config.REVIEWER_MODEL_PROFILE,
      }]),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const dispatcherUrl = await workerEndpoint(dispatchProcess, [], "Dispatcher listening at ");
  const headers = {
    authorization: `Bearer ${config.REVIEWER_TOKEN}`, "x-delegation-profile": "lead", "content-type": "application/json",
  };
  const accepted = await fetch(`${dispatcherUrl}/v1/jobs`, {
    method: "POST", headers, body: JSON.stringify({ ...args, agent_id: "reviewer" }),
  });
  assert.equal(accepted.status, 202);
  const dispatched = await accepted.json();
  let result;
  for (let attempt = 0; attempt < 2; attempt++) {
    const status = await fetch(`${dispatcherUrl}/v1/jobs/${dispatched.job_id}?wait_ms=5000`, { headers });
    assert.equal(status.status, 200);
    result = await status.json();
    if (result.state === "succeeded" || result.state === "failed") break;
  }
  assert.equal(result.state, "succeeded");
  assert.equal(result.host_id, "gpu-b");
  assert.deepEqual(result.result, completed.structuredContent.result);
  assert.equal(received.length, 2);

  const oversized = await call("delegate_reviewer", { request_key: "big", task: "x".repeat(8192) });
  assert.equal(oversized.isError, true);
  assert.equal(oversized.structuredContent.code, "INVALID_INPUT");
  assert.equal(received.length, 2);
  const incomplete = await call("delegate_reviewer", { request_key: "incomplete", task: "Incomplete stream" });
  const failed = await call("delegate_status", { job_id: incomplete.structuredContent.job_id, wait_ms: 5000 });
  assert.notEqual(failed.isError, true);
  assert.equal(failed.structuredContent.failure.code, "OLLAMA_ERROR");
  assert.equal(failed.structuredContent.result, undefined);
  const draining = await call("delegate_reviewer", { request_key: "draining", task: "Do not run" });
  assert.equal(draining.structuredContent.code, "NO_HEALTHY_WORKER");
  assert.equal(received.length, 3);
  assert.equal(logs.join("\n").includes(args.task), false);
});

test("lost submission is reconciled on the same worker without another POST", async (t) => {
  let submitted;
  let attempts = 0;
  let uncertain = false;
  const workerState = {
    host_id: "gpu-b", agent_id: "reviewer", model_profile: "fast", state: "ready",
    instance_id: "c516278a-518e-43e4-8c8a-602458dad6a3",
  };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url.origin, config.REVIEWER_WORKER_URL);
    if (url.pathname === "/v1/status") return Response.json(workerState);
    if (options.method === "POST") {
      submitted = JSON.parse(options.body);
      assert.equal(submitted.instance_id, workerState.instance_id);
      attempts++;
      throw new TypeError("Connection closed after acceptance");
    }
    assert.equal(url.pathname, `/v1/jobs/${submitted.job_id}`);
    assert.match(options.headers["x-reviewer-payload"], /^[a-f0-9]{64}$/);
    if (uncertain) {
      return Response.json({
        code: "NOT_FOUND_OR_EXPIRED", message: "Job not present", retryable: false,
      }, { status: 404 });
    }
    const now = new Date().toISOString();
    return Response.json({
      job_id: submitted.job_id, host_id: "gpu-b", agent_id: "reviewer", model_profile: "fast",
      model: "test-model", state: "running", submitted_at: now, started_at: now,
    });
  });
  const reviewer = createReviewerClient(config);
  const args = { request_key: "lost-ack", task: "Review this example" };
  assert.equal((await reviewer.submit(args)).job_id, submitted.job_id);
  assert.equal(attempts, 1);
  uncertain = true;
  await assert.rejects(reviewer.submit({ ...args, request_key: "another" }), (error) => {
    assert.equal(error.code, "DISPATCH_UNKNOWN");
    assert.equal(error.uncertainJobId, submitted.job_id);
    return true;
  });
  assert.equal(attempts, 2);
});
