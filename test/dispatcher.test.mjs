import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createDispatcher } from "../dist/dispatcher/server.js";
import { createDispatcherJobs } from "../dist/dispatcher/jobs.js";

const config = {
  DISPATCHER_PROFILE_ID: "lead",
  DISPATCHER_TOKEN: "test-dispatcher-token-test-dispatcher-token",
  DISPATCHER_PORT: 0,
  REVIEWER_MODEL_PROFILE: "fast",
  REVIEWER_PARENT_HOST_ID: "gpu-a",
  DISPATCHER_WORKERS: [
    {
      host_id: "gpu-b",
      agent_ids: ["reviewer"],
      model_profile: "fast",
      url: "https://reviewer.example.invalid",
      token: "synthetic-token",
    },
  ],
};
const busyWorker = {
  async probe({ host_id, agent_ids, model_profile }) {
    return {
      host_id,
      agent_ids,
      model_profile,
      instance_id: randomUUID(),
      state: "busy",
    };
  },
};

const headers = {
  authorization: `Bearer ${config.DISPATCHER_TOKEN}`,
  "content-type": "application/json",
  "x-delegation-profile": config.DISPATCHER_PROFILE_ID,
};
const review = {
  agent_id: "reviewer",
  request_key: "first",
  task: "Review this private excerpt.",
};

test("the loopback dispatcher authenticates before admission and shares one bounded queue", async (t) => {
  const messages = t.mock.method(console, "error", () => {});
  const { app, jobs, listen } = createDispatcher(config, busyWorker);
  t.after(() => app.close());
  const base = await listen();
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
  const submit = (body, options = headers) =>
    fetch(`${base}/v1/jobs`, {
      method: "POST",
      headers: options,
      body: JSON.stringify(body),
    });

  const unauthorized = await submit(review, {
    "content-type": "application/json",
  });
  assert.equal(unauthorized.status, 401);
  assert.equal((await unauthorized.json()).code, "UNAUTHORIZED");
  const forbidden = await submit(review, {
    ...headers,
    "x-delegation-profile": "other",
  });
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json()).code, "FORBIDDEN");
  for (const body of [
    { ...review, agent_id: "other" },
    { ...review, model_profile: "other" },
    { ...review, task: "\u00e9".repeat(8193) },
  ]) {
    const invalid = await submit(body);
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).code, "INVALID_INPUT");
  }
  assert.deepEqual(jobs.queued(), []);

  const concurrent = await Promise.all([submit(review), submit(review)]);
  assert.deepEqual(concurrent.map((r) => r.status).sort(), [200, 202]);
  const [accepted, replay] = await Promise.all(concurrent.map((r) => r.json()));
  assert.deepEqual(accepted, {
    job_id: accepted.job_id,
    agent_id: "reviewer",
    state: "queued",
  });
  assert.deepEqual(replay, accepted);

  const additional = await Promise.all(
    Array.from({ length: 10 }, (_, n) =>
      submit({ ...review, request_key: `client-${n}` }),
    ),
  );
  assert.equal(additional.filter((r) => r.status === 202).length, 9);
  assert.equal(additional.filter((r) => r.status === 429).length, 1);
  for (const r of additional) {
    const body = await r.json();
    if (r.status === 429) assert.equal(body.code, "QUEUE_FULL");
  }
  assert.equal(jobs.queued().length, 10);
  assert.equal(jobs.queued()[0].job_id, accepted.job_id);
  assert.equal((await (await submit(review)).json()).job_id, accepted.job_id);
  const conflict = await submit({ ...review, task: "Different content." });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, "CONFLICT");

  const read = (id, options = headers) =>
    fetch(`${base}/v1/jobs/${id}`, { headers: options });
  assert.equal((await read(accepted.job_id, {})).status, 401);
  assert.equal(
    (
      await read(accepted.job_id, {
        ...headers,
        "x-delegation-profile": "other",
      })
    ).status,
    403,
  );
  const missing = await read(randomUUID());
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, "NOT_FOUND_OR_EXPIRED");
  const status = await read(accepted.job_id);
  assert.equal(status.status, 200);
  const { submitted_at, ...snapshot } = await status.json();
  assert.equal(new Date(submitted_at).toISOString(), submitted_at);
  assert.deepEqual(snapshot, { ...accepted, model_profile: "fast" });

  const log = JSON.stringify(
    messages.mock.calls.map(({ arguments: args }) => args),
  );
  assert.match(log, new RegExp(accepted.job_id));
  assert.ok(!log.includes(review.task));
  assert.ok(!log.includes(config.DISPATCHER_TOKEN));
});

test("status wait returns a completed result without leaking input or changing the job ID", async (t) => {
  t.mock.method(console, "error", () => {});
  const { app, jobs } = createDispatcher(config, busyWorker);
  t.after(() => app.close());
  const { job_id } = jobs.submit(review).status;
  const path = `/v1/jobs/${job_id}`;
  assert.equal(
    (await app.inject({ url: `${path}?wait_ms=30001`, headers })).statusCode,
    400,
  );
  // The longest wait must be accepted, and must end as soon as the job does.
  const started = performance.now();
  const pending = app
    .inject({ url: `${path}?wait_ms=30000`, headers })
    .then((response) => response);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const work = jobs.beginDispatch(job_id);
  assert.equal(work.task, review.task);
  assert.deepEqual(jobs.queued(), []);
  const result = workerResult(job_id);
  jobs.recordWorkerStatus(result);
  const response = await pending;
  assert.equal(response.statusCode, 200);
  assert.ok(performance.now() - started < 10_000);
  const status = response.json();
  assert.equal(status.state, "succeeded");
  assert.equal(status.job_id, job_id);
  assert.deepEqual(status.result, result.result);
  assert.ok(!Object.hasOwn(status, "task"));
  assert.notEqual(status.submitted_at, result.submitted_at);
  assert.equal(jobs.submit(review).status.state, "succeeded");
});

test("the cancellation API removes queued work, retains its request key, and authenticates the operation", async (t) => {
  t.mock.method(console, "error", () => {});
  const { app, jobs, listen } = createDispatcher(config, busyWorker);
  t.after(() => app.close());
  const base = await listen();
  const { job_id } = jobs.submit(review).status;
  const { "content-type": _, ...auth } = headers;
  const cancel = (id = job_id, requestHeaders = auth) =>
    fetch(`${base}/v1/jobs/${id}/cancel`, {
      method: "POST",
      headers: requestHeaders,
    });
  assert.equal((await cancel(job_id, {})).status, 401);
  assert.equal(
    (await cancel(job_id, { ...auth, "x-delegation-profile": "other" })).status,
    403,
  );
  assert.equal((await cancel("invalid")).status, 400);
  assert.equal((await cancel(randomUUID())).status, 404);
  assert.equal(jobs.status(job_id).state, "queued");
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await cancel();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { job_id, state: "cancelled" });
  }
  const status = await fetch(`${base}/v1/jobs/${job_id}?wait_ms=5000`, {
    headers: auth,
    signal: AbortSignal.timeout(2000),
  });
  assert.equal((await status.json()).state, "cancelled");
  assert.equal(jobs.beginDispatch(job_id), undefined);
  assert.equal(jobs.submit(review).status.job_id, job_id);
  assert.equal(jobs.submit(review).status.state, "cancelled");
});

test("cancellation and terminal commits are serialized and never expose a cancelled result", (t) => {
  t.mock.method(console, "error", () => {});
  const jobs = createDispatcherJobs("fast");
  t.after(() => jobs.close());
  const job = (key) => {
    const { job_id } = jobs.submit({ ...review, request_key: key }).status;
    jobs.beginDispatch(job_id);
    return job_id;
  };
  const cancelled = job("cancel-first");
  const result = workerResult(cancelled);
  const { result: _, finished_at: __, ...execution } = result;
  assert.equal(jobs.cancel(cancelled).state, "cancel_requested");
  jobs.recordWorkerStatus({ ...execution, state: "running" });
  assert.equal(jobs.status(cancelled).state, "cancel_requested");
  assert.equal(jobs.status(cancelled).host_id, result.host_id);
  jobs.recordWorkerStatus(result);
  assert.equal(jobs.status(cancelled).state, "cancelled");
  assert.equal(jobs.status(cancelled).result, undefined);
  assert.equal(jobs.recordWorkerStatus(result), false);
  assert.deepEqual(jobs.cancel(cancelled), jobs.status(cancelled));

  const completed = job("result-first");
  jobs.recordWorkerStatus(workerResult(completed));
  assert.equal(jobs.cancel(completed).state, "succeeded");
  assert.deepEqual(
    jobs.status(completed).result,
    workerResult(completed).result,
  );
});

test("a fresh dispatcher does not recover or replay jobs from the previous process", async (t) => {
  t.mock.method(console, "error", () => {});
  const worker = { ...busyWorker, submit: t.mock.fn() };
  const first = createDispatcher(config, worker);
  await first.app.ready();
  const running = first.jobs.submit(review).status.job_id;
  first.jobs.beginDispatch(running);
  const queued = first.jobs.submit({ ...review, request_key: "queued" }).status
    .job_id;
  await first.app.close();
  const restarted = createDispatcher(config, worker);
  t.after(() => restarted.app.close());
  for (const id of [running, queued]) {
    const status = await restarted.app.inject({
      url: `/v1/jobs/${id}`,
      headers,
    });
    assert.equal(status.statusCode, 404);
  }
  assert.deepEqual(restarted.jobs.queued(), []);
  assert.equal(worker.submit.mock.callCount(), 0);
});

test("admission distinguishes no eligible binding from an eligible but unavailable worker", async (t) => {
  t.mock.method(console, "error", () => {});
  const matching = config.DISPATCHER_WORKERS[0];
  for (const [worker, code] of [
    [
      { ...matching, host_id: config.REVIEWER_PARENT_HOST_ID },
      "NO_ELIGIBLE_WORKER",
    ],
    [matching, "NO_HEALTHY_WORKER"],
  ]) {
    const { app, jobs } = createDispatcher(
      { ...config, DISPATCHER_WORKERS: [worker] },
      {
        async probe() {
          throw new Error("Offline");
        },
      },
    );
    t.after(() => app.close());
    const response = await app.inject({
      method: "POST",
      url: "/v1/jobs",
      headers,
      payload: review,
    });
    assert.equal(response.statusCode, 503);
    assert.equal(response.json().code, code);
    assert.deepEqual(jobs.queued(), []);
  }
});

function workerResult(id) {
  const time = "2026-01-01T00:00:00.000Z";
  return {
    job_id: id,
    agent_id: "reviewer",
    model_profile: "fast",
    model: "test-model",
    host_id: "gpu-b",
    submitted_at: time,
    started_at: time,
    finished_at: time,
    state: "succeeded",
    result: { text: "Looks good.", truncated: false },
  };
}

test("queue deadlines fail a job and time-based eviction releases its request key", (t) => {
  t.mock.method(console, "error", () => {});
  let now = 0;
  const jobs = createDispatcherJobs("fast", () => now);
  t.after(() => jobs.close());
  const { job_id } = jobs.submit(review).status;
  now = 59_999;
  assert.equal(jobs.status(job_id).state, "queued");
  now++;
  assert.equal(jobs.beginDispatch(job_id), undefined);
  assert.equal(jobs.status(job_id).failure.code, "QUEUE_TIMEOUT");
  assert.equal(jobs.submit(review).status.job_id, job_id);
  now += 30 * 60_000 - 1;
  assert.equal(jobs.status(job_id).state, "failed");
  now++;
  assert.equal(jobs.status(job_id), undefined);
  assert.notEqual(jobs.submit(review).status.job_id, job_id);
});

test("terminal retention evicts by finish order and cannot be overwritten by late results", (t) => {
  t.mock.method(console, "error", () => {});
  const jobs = createDispatcherJobs("fast");
  t.after(() => jobs.close());
  const first = jobs.submit(review).status.job_id;
  const secondRequest = { ...review, request_key: "second" };
  const second = jobs.submit(secondRequest).status.job_id;
  for (const id of [second, first]) {
    jobs.beginDispatch(id);
    jobs.recordWorkerStatus(workerResult(id));
  }
  assert.equal(
    jobs.recordWorkerStatus({
      ...workerResult(first),
      result: { text: "Late", truncated: false },
    }),
    false,
  );
  assert.equal(jobs.status(first).result.text, "Looks good.");
  for (let n = 0; n < 99; n++) {
    const id = jobs.submit({ ...review, request_key: `result-${n}` }).status
      .job_id;
    jobs.beginDispatch(id);
    jobs.recordWorkerStatus(workerResult(id));
  }
  assert.equal(jobs.status(second), undefined);
  assert.equal(jobs.status(first).state, "succeeded");
  assert.notEqual(jobs.submit(secondRequest).status.job_id, second);
});
