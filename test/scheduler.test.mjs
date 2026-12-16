import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createDispatcherJobs } from "../dist/dispatcher/jobs.js";
import { createScheduler } from "../dist/dispatcher/scheduler.js";

const submit = (jobs, key) => jobs.submit({ agent_id: "reviewer", request_key: key, task: "Review this." }).status.job_id;
const worker = (host_id, model_profile = "fast") => ({
  host_id, model_profile, agent_id: "reviewer", url: `https://${host_id}.example.invalid`, token: "synthetic-token",
});

function fixture(t, workers, queueFor = (jobs) => jobs) {
  t.mock.method(console, "error", () => {});
  const jobs = createDispatcherJobs("fast");
  const found = new Map(workers.map(({ url, ...entry }) => [entry.host_id, {
    host_id: entry.host_id, agent_id: entry.agent_id, model_profile: entry.model_profile,
    instance_id: randomUUID(), state: "ready", warm: false,
  }]));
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
        job_id: request.job_id, host_id: entry.host_id, agent_id: entry.agent_id,
        model_profile: entry.model_profile, model: "test-model", state: "running",
        submitted_at: new Date().toISOString(), started_at: new Date().toISOString(),
      };
      active.set(request.job_id, status);
      return status;
    },
    async status(_entry, id) { return active.get(id); },
  };
  const scheduler = createScheduler("gpu-a", workers, queueFor(jobs), control);
  t.after(() => { scheduler.close(); jobs.close(); });
  return { jobs, scheduler, found, active, sent, probes, control };
}

test("parent and incompatible bindings are never selected; busy healthy workers still admit jobs", async (t) => {
  const { jobs, scheduler, found, sent, probes } = fixture(t, [worker("gpu-a"), worker("gpu-b"), worker("gpu-c", "slow")]);
  found.get("gpu-b").state = "busy";
  await scheduler.tick();
  assert.ok(!probes.includes("gpu-a"));
  assert.throws(() => scheduler.admit("reviewer", "unknown"), { code: "NO_ELIGIBLE_WORKER" });
  scheduler.admit("reviewer", "fast");
  const first = submit(jobs, "oldest");
  const second = submit(jobs, "newest");
  await scheduler.tick();
  assert.deepEqual(sent, []);
  found.get("gpu-b").state = "ready";
  await scheduler.tick();
  assert.deepEqual(sent.map(({ job_id, host_id, model_profile }) => [job_id, host_id, model_profile]), [
    [first, "gpu-b", "fast"],
  ]);
  assert.equal(jobs.status(second).state, "queued");
});

test("an older job for a busy binding does not block the next compatible job", async (t) => {
  const slow = createDispatcherJobs("slow");
  t.after(() => slow.close());
  const { jobs, scheduler, found, sent } = fixture(t, [worker("gpu-b", "slow"), worker("gpu-c")], (fast) => ({
    ...fast,
    queued: () => [...slow.queued(), ...fast.queued()],
    beginDispatch: (id) => slow.status(id) ? slow.beginDispatch(id) : fast.beginDispatch(id),
    recordWorkerStatus: (status) => (slow.status(status.job_id) ? slow : fast).recordWorkerStatus(status),
    failDispatch: (id, error) => (slow.status(id) ? slow : fast).failDispatch(id, error),
  }));
  found.get("gpu-b").state = "busy";
  const oldest = submit(slow, "oldest");
  const compatible = submit(jobs, "compatible");
  await scheduler.tick();
  assert.deepEqual(sent.map(({ job_id, host_id }) => [job_id, host_id]), [[compatible, "gpu-c"]]);
  assert.equal(slow.status(oldest).state, "queued");
});

test("warm replicas win first, then least recently used, while locally assigned slots stay occupied", async (t) => {
  const { jobs, scheduler, found, active, sent } = fixture(t, [worker("gpu-b"), worker("gpu-c")]);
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
    const result = { ...active.get(id), state: "succeeded", result: { text: "OK", truncated: false }, finished_at: new Date().toISOString() };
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
  assert.throws(() => scheduler.admit("reviewer", "fast"), { code: "NO_HEALTHY_WORKER" });
  found.set("gpu-b", { ...healthy, host_id: "gpu-a" });
  await scheduler.tick();
  assert.equal(sent.length, 0);
  found.set("gpu-b", healthy);
  await scheduler.tick();
  assert.equal(sent[0].job_id, id);
});

test("ambiguous acceptance is not replayed or routed to another replica", async (t) => {
  const { jobs, scheduler, found, control, sent } = fixture(t, [worker("gpu-b"), worker("gpu-c")]);
  found.get("gpu-b").warm = true;
  const start = control.submit;
  control.submit = async (entry, request) => {
    if (entry.host_id === "gpu-b") {
      sent.push(request);
      throw new Error("Lost response");
    }
    return start(entry, request);
  };
  const first = submit(jobs, "first");
  await scheduler.tick();
  assert.equal(jobs.status(first).failure.code, "DISPATCH_UNKNOWN");
  const second = submit(jobs, "second");
  await scheduler.tick();
  assert.deepEqual(sent.map(({ job_id, host_id }) => [job_id, host_id]), [[first, "gpu-b"], [second, "gpu-c"]]);
});
