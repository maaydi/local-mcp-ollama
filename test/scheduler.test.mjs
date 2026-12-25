import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { payloadFingerprint } from "../dist/contracts.js";
import { createDispatcherJobs } from "../dist/dispatcher/jobs.js";
import { createScheduler } from "../dist/dispatcher/scheduler.js";
import {
  dispatchUnknown,
  workerControl,
  WorkerRejected,
} from "../dist/dispatcher/worker-client.js";

const submit = (jobs, key) =>
  jobs.submit({ agent_id: "reviewer", request_key: key, task: "Review this." })
    .status.job_id;
const worker = (host_id, model_profile = "fast") => ({
  host_id,
  model_profile,
  agent_ids: ["reviewer"],
  url: `https://${host_id}.example.invalid`,
  token: "synthetic-token",
});

function fixture(t, workers, queueFor = (jobs) => jobs) {
  t.mock.method(console, "error", () => {});
  const jobs = createDispatcherJobs("fast");
  const found = new Map(
    workers.map(({ url, ...entry }) => [
      entry.host_id,
      {
        host_id: entry.host_id,
        agent_ids: entry.agent_ids,
        model_profile: entry.model_profile,
        instance_id: randomUUID(),
        state: "ready",
        warm: false,
      },
    ]),
  );

  const probes = [];
  const sent = [];
  const active = new Map();
  const control = {
    async probe({ host_id }) {
      probes.push(host_id);
      const state = found.get(host_id);
      if (!state) throw new Error("Offline");
      return { ...state };
    },
    async submit(entry, request) {
      sent.push(request);
      const status = {
        job_id: request.job_id,
        host_id: entry.host_id,
        agent_id: request.agent_id,
        model_profile: entry.model_profile,
        model: "test-model",
        state: "running",
        submitted_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
      };
      active.set(request.job_id, status);
      return status;
    },
    async status(_entry, id) {
      return active.get(id);
    },
  };
  const scheduler = createScheduler("gpu-a", workers, queueFor(jobs), control);
  t.after(() => {
    scheduler.close();
    jobs.close();
  });
  return { jobs, scheduler, found, active, sent, probes, control };
}

test("parent and incompatible bindings are never selected; busy healthy workers still admit jobs", async (t) => {
  const { jobs, scheduler, found, sent, probes } = fixture(t, [
    worker("gpu-a"),
    worker("gpu-b"),
    worker("gpu-c", "slow"),
  ]);
  found.get("gpu-b").state = "busy";
  await scheduler.tick();
  assert.ok(!probes.includes("gpu-a"));
  assert.throws(() => scheduler.admit("reviewer", "unknown"), {
    code: "NO_ELIGIBLE_WORKER",
  });
  scheduler.admit("reviewer", "fast");
  const first = submit(jobs, "oldest");
  const second = submit(jobs, "newest");
  await scheduler.tick();
  assert.deepEqual(sent, []);
  found.get("gpu-b").state = "ready";
  await scheduler.tick();
  assert.deepEqual(
    sent.map(({ job_id, host_id, model_profile }) => [
      job_id,
      host_id,
      model_profile,
    ]),
    [[first, "gpu-b", "fast"]],
  );
  assert.equal(jobs.status(second).state, "queued");
});

test("an older job for a busy binding does not block the next compatible job", async (t) => {
  const slow = createDispatcherJobs("slow");
  t.after(() => slow.close());
  const { jobs, scheduler, found, sent } = fixture(
    t,
    [worker("gpu-b", "slow"), worker("gpu-c")],
    (fast) => ({
      ...fast,
      queued: () => [...slow.queued(), ...fast.queued()],
      beginDispatch: (id) =>
        slow.status(id) ? slow.beginDispatch(id) : fast.beginDispatch(id),
      recordWorkerStatus: (status) =>
        (slow.status(status.job_id) ? slow : fast).recordWorkerStatus(status),
      failDispatch: (id, error) =>
        (slow.status(id) ? slow : fast).failDispatch(id, error),
    }),
  );
  found.get("gpu-b").state = "busy";
  const oldest = submit(slow, "oldest");
  const compatible = submit(jobs, "compatible");
  await scheduler.tick();
  assert.deepEqual(
    sent.map(({ job_id, host_id }) => [job_id, host_id]),
    [[compatible, "gpu-c"]],
  );
  assert.equal(slow.status(oldest).state, "queued");
});

test("warm replicas win first, then least recently used, while locally assigned slots stay occupied", async (t) => {
  const { jobs, scheduler, found, active, sent } = fixture(t, [
    worker("gpu-b"),
    worker("gpu-c"),
  ]);
  found.get("gpu-c").warm = true;
  const first = submit(jobs, "first");
  await scheduler.tick();
  assert.equal(sent[0].host_id, "gpu-c");
  const second = submit(jobs, "second");
  await scheduler.tick();
  assert.equal(sent[1].host_id, "gpu-b");
  assert.equal(jobs.status(second).state, "running");
  found.get("gpu-b").warm = true;
  for (const id of [first, second]) {
    const result = {
      ...active.get(id),
      state: "succeeded",
      result: { text: "OK", truncated: false },
      finished_at: new Date().toISOString(),
    };
    active.set(id, result);
  }
  const third = submit(jobs, "third");
  await scheduler.tick();
  assert.equal(sent[2].job_id, third);
  assert.equal(sent[2].host_id, "gpu-c");
  assert.equal(jobs.status(first).result.text, "OK");
});

test("health probes withdraw after three misses and never dispatch using a failed or mismatched probe", async (t) => {
  const { jobs, scheduler, found, sent } = fixture(t, [worker("gpu-b")]);
  const healthy = found.get("gpu-b");
  await scheduler.tick();
  const id = submit(jobs, "queued");
  found.delete("gpu-b");
  for (let n = 0; n < 2; n++) {
    await scheduler.tick();
    scheduler.admit("reviewer", "fast");
  }
  await scheduler.tick();
  assert.throws(() => scheduler.admit("reviewer", "fast"), {
    code: "NO_HEALTHY_WORKER",
  });
  found.set("gpu-b", { ...healthy, host_id: "gpu-a" });
  await scheduler.tick();
  assert.equal(sent.length, 0);
  found.set("gpu-b", healthy);
  await scheduler.tick();
  assert.equal(sent[0].job_id, id);
});

test("reconciliation reserves the original slot without blocking unrelated work or replaying the job", async (t) => {
  const { jobs, scheduler, found, control, sent } = fixture(t, [
    worker("gpu-b"),
    worker("gpu-c"),
  ]);
  found.get("gpu-b").warm = true;
  const start = control.submit;
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  t.after(() => response.resolve());
  control.submit = async (entry, request) => {
    if (entry.host_id === "gpu-b") {
      sent.push(request);
      started.resolve();
      await response.promise;
      throw dispatchUnknown();
    }
    return start(entry, request);
  };
  const first = submit(jobs, "first");
  const pending = scheduler.tick();
  await started.promise;
  assert.equal(jobs.status(first).state, "dispatching");
  assert.equal(scheduler.workers().workers[0].active, 1);
  const second = submit(jobs, "second");
  await scheduler.tick();
  assert.equal(jobs.status(second).host_id, "gpu-c");
  response.resolve();
  await pending;
  assert.equal(jobs.status(first).failure.code, "DISPATCH_UNKNOWN");
  assert.deepEqual(scheduler.workers().workers[0], {
    host_id: "gpu-b",
    agent_ids: ["reviewer"],
    state: "draining",
    active: 1,
    slots: 1,
    parent_excluded: false,
  });
  assert.deepEqual(
    sent.map(({ job_id, host_id }) => [job_id, host_id]),
    [
      [first, "gpu-b"],
      [second, "gpu-c"],
    ],
  );
});

test("a confirmed pre-execution rejection reroutes the same job once to a compatible replica", async (t) => {
  const { jobs, scheduler, found, control, sent } = fixture(t, [
    worker("gpu-a"),
    worker("gpu-b"),
    worker("gpu-c"),
  ]);
  found.get("gpu-b").warm = true;
  const start = control.submit;
  control.submit = async (entry, request) => {
    if (entry.host_id === "gpu-b") {
      sent.push(request);
      throw new WorkerRejected("WORKER_BUSY", "The worker rejected the job.");
    }
    return start(entry, request);
  };
  const id = submit(jobs, "retry");
  await scheduler.tick();
  assert.deepEqual(
    sent.map(({ job_id, host_id }) => [job_id, host_id]),
    [
      [id, "gpu-b"],
      [id, "gpu-c"],
    ],
  );
  assert.equal(jobs.status(id).host_id, "gpu-c");
});

test("cancellation during dispatch prevents fallback after a confirmed rejection", async (t) => {
  const { jobs, scheduler, found, control, sent } = fixture(t, [
    worker("gpu-b"),
    worker("gpu-c"),
  ]);
  found.get("gpu-b").warm = true;
  control.submit = async (_entry, request) => {
    sent.push(request);
    assert.equal(jobs.cancel(request.job_id).state, "cancel_requested");
    throw new WorkerRejected("WORKER_BUSY", "The worker rejected the job.");
  };
  const id = submit(jobs, "cancel-during-dispatch");
  await scheduler.tick();
  assert.deepEqual(
    sent.map(({ job_id, host_id }) => [job_id, host_id]),
    [[id, "gpu-b"]],
  );
  assert.equal(jobs.status(id).state, "cancelled");
});

test("a cancellation with unconfirmed drainage fails and keeps its worker quarantined", async (t) => {
  const { jobs, scheduler, control, sent, found } = fixture(t, [
    worker("gpu-b"),
  ]);
  const id = submit(jobs, "ambiguous-drain");
  await scheduler.tick();
  assert.equal(jobs.cancel(id).state, "cancel_requested");
  control.cancel = async () => {
    throw new Error("Worker unreachable");
  };
  await scheduler.tick();
  assert.equal(jobs.status(id).state, "cancel_requested");
  assert.equal(scheduler.workers().workers[0].active, 1);
  const queued = submit(jobs, "keep-queued");
  found.get("gpu-b").instance_id = randomUUID();
  await scheduler.tick();
  assert.equal(jobs.status(id).failure.code, "DISPATCH_UNKNOWN");
  assert.equal(jobs.status(queued).state, "queued");
  assert.deepEqual(
    sent.map(({ job_id }) => job_id),
    [id],
  );
  assert.equal(scheduler.workers().workers[0].state, "draining");
});

test("a run timeout is not confirmation of cancellation, even when readiness reported an idle slot", async (t) => {
  const { jobs, scheduler, control, active, sent } = fixture(t, [
    worker("gpu-b"),
  ]);
  const id = submit(jobs, "timeout-during-drain");
  await scheduler.tick();
  jobs.cancel(id);
  control.cancel = async () => ({
    ...active.get(id),
    state: "failed",
    finished_at: new Date().toISOString(),
    failure: {
      code: "RUN_TIMEOUT",
      message: "Inference could not be confirmed stopped.",
    },
  });
  const queued = submit(jobs, "not-started");
  await scheduler.tick();
  await scheduler.tick();
  assert.equal(jobs.status(id).failure.code, "RUN_TIMEOUT");
  assert.equal(jobs.status(queued).state, "queued");
  assert.equal(scheduler.workers().workers[0].active, 1);
  assert.deepEqual(
    sent.map(({ job_id }) => job_id),
    [id],
  );
});

test("a worker must serve every agent in its inventory entry, and may serve more", async (t) => {
  const shared = { ...worker("gpu-b"), agent_ids: ["reviewer", "explorer"] };
  const { scheduler, found } = fixture(t, [shared]);
  found.get("gpu-b").agent_ids = ["reviewer"];
  await scheduler.tick();
  assert.throws(() => scheduler.admit("reviewer", "fast"), {
    code: "NO_HEALTHY_WORKER",
  });
  found.get("gpu-b").agent_ids = ["coder", "explorer", "reviewer"];
  await scheduler.tick();
  scheduler.admit("reviewer", "fast");
  scheduler.admit("explorer", "fast");
  assert.throws(() => scheduler.admit("coder", "fast"), {
    code: "NO_ELIGIBLE_WORKER",
  });
  assert.deepEqual(scheduler.workers().workers[0].agent_ids, [
    "reviewer",
    "explorer",
  ]);
});

async function workerEndpoint(t, answer) {
  const server = createServer(answer).listen(0, "127.0.0.1");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  await once(server, "listening");
  return {
    ...worker("gpu-b"),
    url: `http://127.0.0.1:${server.address().port}`,
  };
}

function jobRecords() {
  const request = {
    job_id: randomUUID(),
    instance_id: randomUUID(),
    host_id: "gpu-b",
    agent_id: "reviewer",
    model_profile: "fast",
    task: "Review this.",
    run_timeout_ms: 180_000,
  };
  const now = new Date().toISOString();
  const terminal = {
    job_id: request.job_id,
    host_id: request.host_id,
    agent_id: request.agent_id,
    model_profile: request.model_profile,
    model: "test-model",
    state: "succeeded",
    submitted_at: now,
    started_at: now,
    finished_at: now,
    result: { text: "OK", truncated: false },
  };
  return { request, terminal };
}

test(
  "worker client bounds a stalled submit body and recovers its job after an initial 404",
  { timeout: 8000 },
  async (t) => {
    const { request, terminal } = jobRecords();
    const observed = [];
    const endpoint = await workerEndpoint(t, (req, res) => {
      observed.push([
        req.method,
        req.url,
        req.headers["x-reviewer-instance"],
        req.headers["x-reviewer-payload"],
      ]);
      if (req.method === "POST") {
        req.resume();
        res.writeHead(202).write("{");
      } else if (observed.length === 2) {
        res
          .writeHead(404)
          .end(
            JSON.stringify({
              code: "NOT_FOUND_OR_EXPIRED",
              message: "Missing",
              retryable: false,
            }),
          );
      } else {
        res.end(JSON.stringify(terminal));
      }
    });
    const start = performance.now();
    assert.deepEqual(await workerControl.submit(endpoint, request), terminal);
    const elapsed = performance.now() - start;
    assert.ok(
      elapsed >= 1900 && elapsed < 4000,
      `expected a 2 s control timeout, recovered in ${elapsed} ms`,
    );
    const lookup = [
      "GET",
      `/v1/jobs/${request.job_id}`,
      request.instance_id,
      payloadFingerprint(request),
    ];
    assert.deepEqual(observed, [
      ["POST", "/v1/jobs", undefined, undefined],
      lookup,
      lookup,
    ]);
  },
);

test(
  "the reconciliation window expires without a replay even for an unrecognized 409",
  { timeout: 16_000 },
  async (t) => {
    const { request } = jobRecords();
    const methods = [];
    const endpoint = await workerEndpoint(t, (req, res) => {
      methods.push(req.method);
      req.resume();
      const submit = req.method === "POST";
      res.writeHead(submit ? 409 : 404).end(
        JSON.stringify({
          code: submit ? "CONFLICT" : "NOT_FOUND_OR_EXPIRED",
          message: "Not confirmed",
          retryable: false,
        }),
      );
    });
    const start = performance.now();
    await assert.rejects(workerControl.submit(endpoint, request), {
      code: "DISPATCH_UNKNOWN",
      retryable: false,
    });
    const elapsed = performance.now() - start;
    assert.ok(
      elapsed >= 9900 && elapsed < 12_500,
      `expected a 10 s reconciliation window, got ${elapsed} ms`,
    );
    assert.equal(methods.filter((method) => method === "POST").length, 1);
    assert.ok(methods.filter((method) => method === "GET").length > 1);
  },
);

test("the worker client does not reconcile a recognized pre-execution rejection", async (t) => {
  const { request } = jobRecords();
  const methods = [];
  const endpoint = await workerEndpoint(t, (req, res) => {
    methods.push(req.method);
    req.resume();
    res
      .writeHead(409)
      .end(
        JSON.stringify({
          code: "WORKER_BUSY",
          message: "Busy",
          retryable: true,
        }),
      );
  });
  await assert.rejects(workerControl.submit(endpoint, request), WorkerRejected);
  assert.deepEqual(methods, ["POST"]);
});

test("reconciliation cannot recover a job from a replacement worker instance", async (t) => {
  const { request } = jobRecords();
  const methods = [];
  const endpoint = await workerEndpoint(t, (req, res) => {
    methods.push(req.method);
    req.resume();
    if (req.method === "POST") return res.destroy();
    res.writeHead(409).end(
      JSON.stringify({
        code: "WORKER_INSTANCE_MISMATCH",
        message: "Worker replaced",
        retryable: false,
      }),
    );
  });
  await assert.rejects(workerControl.submit(endpoint, request), {
    code: "DISPATCH_UNKNOWN",
  });
  assert.deepEqual(methods, ["POST", "GET"]);
});
