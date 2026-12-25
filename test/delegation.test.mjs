import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer, request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { payloadFingerprint } from "../dist/contracts.js";

const adapter = fileURLToPath(
  new URL("../dist/adapter/index.js", import.meta.url),
);
const worker = fileURLToPath(
  new URL("../dist/worker/index.js", import.meta.url),
);
const dispatcher = fileURLToPath(
  new URL("../dist/dispatcher/index.js", import.meta.url),
);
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
  ...process.env,
  ...config,
  REVIEWER_OLLAMA_MODEL: "test-model",
  REVIEWER_PORT: "0",
  REVIEWER_BIND_HOST: "127.0.0.1",
  REVIEWER_TRANSPORT: undefined,
  REVIEWER_TLS_KEY: undefined,
  REVIEWER_TLS_CERT: undefined,
};

async function connect(t, env, options) {
  const client = new Client(
    { name: "delegation-test", version: "1.0.0" },
    options,
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [adapter],
    env,
  });
  t.after(() => client.close());
  await client.connect(transport);
  return client;
}

function workerEndpoint(
  child,
  logs = [],
  prefix = "Reviewer worker listening at ",
) {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) =>
      reject(new Error(`Worker exited with ${code}: ${logs.join("\n")}`)),
    );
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

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function closeServer(server) {
  if (!server?.listening) return;
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
}

async function waitFor(check, message) {
  const deadline = performance.now() + 7000;
  do {
    if (await check()) return;
    await sleep(50);
  } while (performance.now() < deadline);
  assert.fail(message);
}

test("the Reviewer worker only allows certificate-free HTTP on loopback when explicitly enabled", () => {
  for (const [env, invalidField] of [
    [workerEnv, "REVIEWER_TLS_CERT"],
    [
      {
        ...workerEnv,
        REVIEWER_TRANSPORT: "http",
        REVIEWER_BIND_HOST: "192.0.2.20",
      },
      "REVIEWER_BIND_HOST",
    ],
  ]) {
    assert.throws(
      () =>
        execFileSync(process.execPath, [worker], {
          env,
          stdio: "pipe",
          timeout: 5000,
        }),
      (error) => {
        assert.equal(error.status, 1);
        assert.match(
          error.stderr.toString(),
          new RegExp(`Missing or invalid configuration: .*${invalidField}`),
        );
        return true;
      },
    );
  }
});

test(
  "the loopback HTTP worker starts without certificates and still requires its bearer token",
  { timeout: 10_000 },
  async (t) => {
    const fake = createServer((req, res) => {
      if (req.url === "/api/ps" && req.method === "GET")
        return res.end('{"models":[]}');
      res.statusCode = 404;
      res.end();
    });
    let child;
    t.after(async () => {
      await stopWorker(child);
      await closeServer(fake);
    });
    const ollamaPort = await listen(fake);

    child = spawn(process.execPath, [worker], {
      env: {
        ...workerEnv,
        REVIEWER_TRANSPORT: "http",
        REVIEWER_OLLAMA_PORT: String(ollamaPort),
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const endpoint = await workerEndpoint(child);
    assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+$/);
    const url = new URL("/v1/status", endpoint);
    const unauthorized = await fetch(url);
    assert.equal(unauthorized.status, 401);
    assert.equal((await unauthorized.json()).code, "UNAUTHORIZED");
    const authorized = await fetch(url, {
      headers: { authorization: `Bearer ${config.REVIEWER_TOKEN}` },
    });
    assert.equal(authorized.status, 200);
    const readiness = await authorized.json();
    assert.equal(readiness.state, "ready");
    const jobUrl = new URL(`/v1/jobs/${randomUUID()}`, endpoint);
    const status = (instance) =>
      fetch(jobUrl, {
        headers: {
          authorization: `Bearer ${config.REVIEWER_TOKEN}`,
          "x-reviewer-instance": instance,
        },
      });
    const stale = await status(randomUUID());
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, "WORKER_INSTANCE_MISMATCH");
    assert.equal((await status(readiness.instance_id)).status, 404);
    const cancelUrl = new URL(`${jobUrl.pathname}/cancel`, endpoint);
    assert.equal((await fetch(cancelUrl, { method: "POST" })).status, 401);
    assert.equal(
      (
        await fetch(cancelUrl, {
          method: "POST",
          headers: {
            authorization: `Bearer ${config.REVIEWER_TOKEN}`,
            "x-reviewer-instance": readiness.instance_id,
          },
        })
      ).status,
      404,
    );
  },
);

test(
  "two MCP adapters share a queue, recover lost acceptance, and preserve the worker slot through drainage",
  { timeout: 90_000 },
  async (t) => {
    const folder = await mkdtemp(join(tmpdir(), "reviewer-test-"));
    const cert = join(folder, "cert.pem");
    const key = join(folder, "key.pem");
    const gate = Promise.withResolvers();
    const started = Promise.withResolvers();
    const received = [];
    const assignmentTraffic = [];
    const workerLogs = [];
    const dispatcherLogs = [];
    const parentToken = "parent-token-parent-token-parent-token-test";
    const answerMarker = "synthetic-review::";
    const boundedAnswer =
      answerMarker +
      "\u00e9".repeat((8192 - Buffer.byteLength(answerMarker)) / 2);
    let lostAcceptance = false;
    let parentRequests = 0;
    let proxy;
    let parent;
    let child;
    let dispatchProcess;
    const fake = createServer(async (req, res) => {
      if (req.url === "/api/ps" && req.method === "GET") {
        return res.end(
          JSON.stringify({
            models: received.length ? [{ name: "test-model:latest" }] : [],
          }),
        );
      }
      if (req.url !== "/api/chat" || req.method !== "POST") {
        res.statusCode = 404;
        return res.end();
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      received.push(body);
      started.resolve();
      await gate.promise;
      res.setHeader("content-type", "application/x-ndjson");
      if (JSON.parse(body.messages[1].content).task === "Incomplete stream") {
        return res.end(
          '{"done":false,"message":{"content":"partial result"}}\n',
        );
      }
      const event = JSON.stringify({
        done: false,
        message: { content: boundedAnswer + "\u{1f642}" },
      });
      res.write(event.slice(0, 20));
      res.end(event.slice(20) + '\n{"done":true,"message":{"content":""}}\n');
    });
    t.after(async () => {
      gate.resolve();
      await stopWorker(dispatchProcess);
      await closeServer(proxy);
      await closeServer(parent);
      await stopWorker(child);
      await closeServer(fake);
      await rm(folder, { force: true, recursive: true });
    });

    const gitOpenSsl = "C:\\Program Files\\Git\\usr\\bin\\openssl.exe";
    const openssl =
      process.env.OPENSSL_BIN ??
      (process.platform === "win32" && existsSync(gitOpenSsl)
        ? gitOpenSsl
        : "openssl");
    execFileSync(
      openssl,
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { stdio: "pipe" },
    );
    const ollamaPort = await listen(fake);

    child = spawn(process.execPath, [worker], {
      env: {
        ...workerEnv,
        REVIEWER_OLLAMA_PORT: String(ollamaPort),
        REVIEWER_TLS_KEY: key,
        REVIEWER_TLS_CERT: cert,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const endpoint = await workerEndpoint(child, workerLogs);

    const ca = await readFile(cert);
    const tls = { cert: ca, key: await readFile(key) };
    const workerRequest = (path, options = {}) =>
      new Promise((resolve, reject) => {
        const { method = "GET", headers, body } = options;
        const req = request(
          new URL(path, endpoint),
          { ca, method, headers },
          async (res) => {
            try {
              const chunks = [];
              for await (const chunk of res) chunks.push(chunk);
              resolve({
                status: res.statusCode,
                data: JSON.parse(Buffer.concat(chunks).toString()),
              });
            } catch (error) {
              reject(error);
            }
          },
        );
        req.once("error", reject);
        req.end(body === undefined ? undefined : JSON.stringify(body));
      });
    assert.equal((await workerRequest("/v1/status")).status, 401);
    assert.equal(
      (await workerRequest("/v1/jobs", { method: "POST" })).status,
      401,
    );
    const workerAuth = { authorization: `Bearer ${config.REVIEWER_TOKEN}` };
    const { data: readiness } = await workerRequest("/v1/status", {
      headers: workerAuth,
    });
    assert.equal(readiness.state, "ready");
    const submitToWorker = (task, context) =>
      workerRequest("/v1/jobs", {
        method: "POST",
        headers: { ...workerAuth, "content-type": "application/json" },
        body: {
          job_id: randomUUID(),
          instance_id: readiness.instance_id,
          host_id: readiness.host_id,
          agent_id: "reviewer",
          model_profile: "fast",
          run_timeout_ms: 180_000,
          task,
          ...(context && { context }),
        },
      });
    const overBudget = await submitToWorker("Review this.", [
      { label: "budget", text: "a".repeat(8192) },
    ]);
    assert.equal(overBudget.status, 400);
    assert.equal(overBudget.data.code, "INVALID_INPUT");
    assert.equal(received.length, 0);

    proxy = createHttpsServer(tls, (req, res) => {
      const { method, url, headers } = req;
      assignmentTraffic.push({
        method,
        url,
        instance: headers["x-reviewer-instance"],
        fingerprint: headers["x-reviewer-payload"],
      });
      const upstream = request(
        new URL(url, endpoint),
        { ca, method, headers },
        (response) => {
          if (
            !lostAcceptance &&
            method === "POST" &&
            url === "/v1/jobs" &&
            response.statusCode === 202
          ) {
            lostAcceptance = true;
            response.resume();
            res.destroy();
            return;
          }
          res.writeHead(response.statusCode, response.headers);
          response.pipe(res);
        },
      );
      upstream.once("error", (error) => res.destroy(error));
      req.pipe(upstream);
    });
    const workerUrl = `https://127.0.0.1:${await listen(proxy)}`;
    parent = createHttpsServer(tls, (_req, res) => {
      parentRequests++;
      res.writeHead(503).end();
    });
    const parentUrl = `https://127.0.0.1:${await listen(parent)}`;
    const inventory = [
      {
        host_id: config.REVIEWER_WORKER_HOST_ID,
        url: workerUrl,
        token: config.REVIEWER_TOKEN,
      },
      {
        host_id: config.REVIEWER_PARENT_HOST_ID,
        url: parentUrl,
        token: parentToken,
      },
    ].map((entry) => ({
      ...entry,
      agent_id: "reviewer",
      model_profile: config.REVIEWER_MODEL_PROFILE,
    }));
    async function startDispatcher() {
      dispatchProcess = spawn(process.execPath, [dispatcher], {
        env: {
          ...process.env,
          ...adapterEnv,
          NODE_EXTRA_CA_CERTS: cert,
          DISPATCHER_PORT: "0",
          REVIEWER_PARENT_HOST_ID: config.REVIEWER_PARENT_HOST_ID,
          REVIEWER_MODEL_PROFILE: config.REVIEWER_MODEL_PROFILE,
          DISPATCHER_WORKERS: JSON.stringify(inventory),
        },
        stdio: ["ignore", "ignore", "pipe"],
      });
      return workerEndpoint(
        dispatchProcess,
        dispatcherLogs,
        "Dispatcher listening at ",
      );
    }
    const dispatcherUrl = await startDispatcher();
    const env = { ...adapterEnv, DISPATCHER_URL: dispatcherUrl };
    const client = await connect(t, env);
    const second = await connect(t, env, {
      versionNegotiation: { mode: "auto" },
    });
    const denied = await connect(t, {
      ...env,
      DISPATCHER_TOKEN: config.REVIEWER_TOKEN,
    });
    const call = (name, args, via = client) =>
      via.callTool({ name, ...(args && { arguments: args }) });
    const unauthorizedTool = await call("delegate_workers", undefined, denied);
    assert.equal(unauthorizedTool.isError, true);
    assert.equal(unauthorizedTool.structuredContent.code, "UNAUTHORIZED");
    assert.deepEqual(
      (await call("delegate_workers")).structuredContent.workers,
      [
        {
          host_id: "gpu-b",
          state: "ready",
          agent_ids: ["reviewer"],
          active: 0,
          slots: 1,
          parent_excluded: false,
        },
        {
          host_id: "gpu-a",
          state: "excluded",
          agent_ids: ["reviewer"],
          active: 0,
          slots: 1,
          parent_excluded: true,
        },
      ],
    );

    const oversized = await fetch(new URL("/v1/jobs", dispatcherUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${adapterEnv.DISPATCHER_TOKEN}`,
        "x-delegation-profile": adapterEnv.DISPATCHER_PROFILE_ID,
      },
      body: JSON.stringify({
        request_key: "oversized",
        agent_id: "reviewer",
        task: "ok",
        context: [{ label: "x", text: "\u00e9".repeat(8191) }],
      }),
    });
    assert.equal(oversized.status, 400);
    assert.equal((await oversized.json()).code, "INVALID_INPUT");
    assert.equal(
      assignmentTraffic.filter(({ method }) => method === "POST").length,
      0,
    );

    const args = {
      request_key: "first",
      task: "Synthetic private review request",
      context: [
        {
          label: "Synthetic private label",
          text: "return 42; // Synthetic private excerpt",
        },
      ],
    };
    const initial = await call("delegate_reviewer", args);
    assert.equal(initial.structuredContent.state, "queued");
    const id = initial.structuredContent.job_id;
    assert.deepEqual(
      JSON.parse(initial.content[0].text),
      initial.structuredContent,
    );
    await started.promise;
    await waitFor(
      async () =>
        (await call("delegate_status", { job_id: id }, second))
          .structuredContent.state === "running",
      "The dispatcher did not recover the accepted job",
    );
    assert.equal(lostAcceptance, true);
    const reconciled = assignmentTraffic.find(
      ({ url, fingerprint }) => url === `/v1/jobs/${id}` && fingerprint,
    );
    assert.deepEqual(reconciled, {
      method: "GET",
      url: `/v1/jobs/${id}`,
      instance: readiness.instance_id,
      fingerprint: payloadFingerprint(args),
    });
    assert.equal(
      (await call("delegate_reviewer", args, second)).structuredContent.job_id,
      id,
    );
    assert.equal(
      (await call("delegate_reviewer", { ...args, task: "different" }, second))
        .structuredContent.code,
      "CONFLICT",
    );
    const busyWorker = await submitToWorker(
      "Worker must reject this while busy.",
    );
    assert.equal(busyWorker.status, 409);
    assert.equal(busyWorker.data.code, "WORKER_BUSY");
    const queued = await call(
      "delegate_reviewer",
      { request_key: "second", task: "Cancel this before dispatch" },
      second,
    );
    const queuedId = queued.structuredContent.job_id;
    assert.equal(
      (await call("delegate_status", { job_id: queuedId })).structuredContent
        .state,
      "queued",
    );
    assert.deepEqual(
      (await call("delegate_cancel", { job_id: queuedId }, second))
        .structuredContent,
      { job_id: queuedId, state: "cancelled" },
    );
    const next = await call(
      "delegate_reviewer",
      { request_key: "next", task: "Review after drainage" },
      second,
    );
    const failedJob = await call(
      "delegate_reviewer",
      { request_key: "incomplete", task: "Incomplete stream" },
      second,
    );
    const cancellation = await call("delegate_cancel", { job_id: id }, second);
    assert.equal(cancellation.isError, undefined);
    assert.deepEqual(cancellation.structuredContent, {
      job_id: id,
      state: "cancel_requested",
    });
    assert.deepEqual(
      JSON.parse(cancellation.content[0].text),
      cancellation.structuredContent,
    );
    await waitFor(
      () =>
        workerLogs.some(
          (line) =>
            line.includes(id) && line.includes('"state":"cancel_requested"'),
        ),
      "Dispatcher did not forward cancellation to the worker",
    );
    assert.equal(
      (await call("delegate_status", { job_id: id })).structuredContent.state,
      "cancel_requested",
    );
    assert.equal(
      (await call("delegate_status", { job_id: next.structuredContent.job_id }))
        .structuredContent.state,
      "queued",
    );
    const busy = await call("delegate_workers");
    assert.equal(busy.structuredContent.workers[0].state, "busy");
    assert.equal(busy.structuredContent.workers[0].active, 1);
    assert.equal(received.length, 1);
    assert.equal(
      assignmentTraffic.filter(
        ({ method, url }) => method === "POST" && url === "/v1/jobs",
      ).length,
      1,
    );

    gate.resolve();
    async function terminal(job_id, via) {
      for (let attempt = 0; attempt < 4; attempt++) {
        const response = await call(
          "delegate_status",
          { job_id, wait_ms: 5000 },
          via,
        );
        assert.notEqual(response.isError, true);
        if (
          ["succeeded", "failed", "cancelled"].includes(
            response.structuredContent.state,
          )
        )
          return response;
      }
      assert.fail(`Job ${job_id} did not finish in time`);
    }
    const cancelled = await terminal(id, second);
    assert.equal(cancelled.structuredContent.state, "cancelled");
    assert.equal(cancelled.structuredContent.result, undefined);
    assert.deepEqual(
      (await call("delegate_cancel", { job_id: id })).structuredContent,
      { job_id: id, state: "cancelled" },
    );
    const completed = await terminal(next.structuredContent.job_id, second);
    assert.equal(completed.structuredContent.host_id, "gpu-b");
    assert.deepEqual(completed.structuredContent.result, {
      text: boundedAnswer,
      truncated: true,
    });
    assert.equal(
      Buffer.byteLength(completed.structuredContent.result.text),
      8192,
    );
    assert.equal(received[0].model, "test-model");
    assert.equal("tools" in received[0], false);
    assert.equal(received[0].messages[0].role, "system");
    assert.deepEqual(JSON.parse(received[0].messages[1].content), {
      task: args.task,
      context: args.context,
    });
    const failed = await terminal(failedJob.structuredContent.job_id, client);
    assert.notEqual(failed.isError, true);
    assert.equal(failed.structuredContent.failure.code, "OLLAMA_ERROR");
    assert.equal(failed.structuredContent.result, undefined);
    const draining = await call("delegate_reviewer", {
      request_key: "draining",
      task: "Do not run",
    });
    assert.equal(draining.structuredContent.code, "NO_HEALTHY_WORKER");
    assert.deepEqual(
      received.map(({ messages }) => JSON.parse(messages[1].content).task),
      [args.task, "Review after drainage", "Incomplete stream"],
    );
    const drainingDiagnostics = await call("delegate_workers");
    assert.equal(
      drainingDiagnostics.structuredContent.workers[0].state,
      "draining",
    );
    await stopWorker(dispatchProcess);
    const unavailable = await call("delegate_status", { job_id: id });
    assert.equal(unavailable.isError, true);
    assert.equal(unavailable.structuredContent.code, "DISPATCHER_UNAVAILABLE");

    await closeServer(proxy);
    const freshClient = await connect(t, {
      ...adapterEnv,
      DISPATCHER_URL: await startDispatcher(),
    });
    const offline = await call("delegate_workers", undefined, freshClient);
    assert.deepEqual(
      offline.structuredContent.workers.map(({ state }) => state),
      ["offline", "excluded"],
    );
    const offlineSubmit = await call(
      "delegate_reviewer",
      { request_key: "offline", task: "Do not run" },
      freshClient,
    );
    assert.equal(offlineSubmit.isError, true);
    assert.equal(offlineSubmit.structuredContent.code, "NO_HEALTHY_WORKER");
    assert.equal(parentRequests, 0);
    assert.equal(received.length, 3);

    assert.ok(
      workerLogs.some((line) => line.includes(id)),
      "worker logs should correlate by job ID",
    );
    assert.ok(
      dispatcherLogs.some((line) => line.includes(id)),
      "dispatcher logs should correlate by job ID",
    );
    const diagnostics = JSON.stringify([
      busy,
      drainingDiagnostics,
      offline,
      workerLogs,
      dispatcherLogs,
    ]);
    for (const value of [
      args.task,
      args.context[0].label,
      args.context[0].text,
      answerMarker,
      config.REVIEWER_TOKEN,
      adapterEnv.DISPATCHER_TOKEN,
      parentToken,
    ]) {
      assert.ok(
        !diagnostics.includes(value),
        "Diagnostics must omit prompts, excerpts, results, and credentials",
      );
    }
  },
);
