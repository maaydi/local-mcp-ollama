import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { TurnInput } from "../agent/loop.js";
import type { AgentRunner } from "../agent/runner.js";
import type { WorkerBinding } from "../config.js";
import { JobError, type JobStatus, type TurnStatus, type WorkersStatus } from "../contracts.js";
import { controlTimeoutMs, runTimeoutMs } from "../limits.js";
import type { createDispatcherJobs } from "./jobs.js";
import { dispatchUnknown, WorkerRejected, workerControl } from "./worker-client.js";

const probeIntervalMs = 5000;
const failedProbeLimit = 3;
const firstTurnPollMs = 100;
const turnPollLimitMs = 2000;
type Control = typeof workerControl;
type Readiness = Awaited<ReturnType<Control["probe"]>>;
type Jobs = Pick<ReturnType<typeof createDispatcherJobs>,
  "queued" | "status" | "beginDispatch" | "recordWorkerStatus" | "failDispatch" | "confirmUnstartedCancellation" |
  "recordStart" | "recordProgress" | "recordChanges" | "completeRun">;
type Work = NonNullable<ReturnType<Jobs["beginDispatch"]>>;
type AgentWork = Extract<Work, { workspace: string }>;
type Review = Exclude<Work, AgentWork>;
interface Assignment {
  id: string;
  instance: string;
  deadline: number;
  accepted: boolean;
}
interface Replica {
  binding: WorkerBinding;
  observed: Readiness | undefined;
  active: Assignment | undefined;
  quarantinedInstance: string | undefined;
  failures: number;
  lastUsed: number;
}

type Target = { replica: Replica; instance: string };

export function createScheduler(parent: string, inventory: WorkerBinding[], jobs: Jobs, control = workerControl,
  agents?: Pick<AgentRunner, "run">) {
  const configured: Replica[] = inventory.map((binding) => ({
    binding, observed: undefined, active: undefined, quarantinedInstance: undefined, failures: 0, lastUsed: 0,
  }));
  const replicas = configured.filter(({ binding }) => binding.host_id !== parent);
  let order = 0;
  let timer: NodeJS.Timeout | undefined;
  let refreshing: Promise<void> | undefined;
  let closed = false;
  const runs = new Set<Promise<void>>();

  const matches = ({ binding }: Replica, agent: string, profile: string) =>
    binding.agent_ids.includes(agent) && binding.model_profile === profile;
  const healthy = ({ observed, quarantinedInstance, failures }: Replica) =>
    observed !== undefined && observed.state !== "draining" && quarantinedInstance === undefined && failures < failedProbeLimit;

  function reportProbeFailure(replica: Replica, code: string) {
    console.error(JSON.stringify({
      event: "dispatcher_probe", host_id: replica.binding.host_id, code, failures: replica.failures,
    }));
  }

  function unknown(replica: Replica, assignment: Assignment, error = dispatchUnknown()) {
    replica.quarantinedInstance = assignment.instance;
    replica.active = undefined;
    jobs.failDispatch(assignment.id, error);
  }

  async function refresh(replica: Replica) {
    let response: Readiness | undefined;
    try {
      response = await control.probe(replica.binding);
    } catch {
      if (closed) return;
      replica.failures = Math.min(failedProbeLimit, replica.failures + 1);
      reportProbeFailure(replica, "WORKER_UNAVAILABLE");
    }
    if (closed) return;
    if (response) {
      if (response.host_id !== replica.binding.host_id || response.model_profile !== replica.binding.model_profile ||
          !replica.binding.agent_ids.every((agent) => response?.agent_ids.some((served) => served === agent))) {
        replica.observed = undefined;
        replica.failures = failedProbeLimit;
        reportProbeFailure(replica, "WORKER_IDENTITY_MISMATCH");
        response = undefined;
      } else {
        replica.observed = response;
        replica.failures = 0;
        if (replica.quarantinedInstance !== response.instance_id) replica.quarantinedInstance = undefined;
      }
    }
    const assignment = replica.active;
    if (!assignment?.accepted) return;
    if (response && response.instance_id !== assignment.instance) {
      unknown(replica, assignment);
      return;
    }
    if (response) {
      const cancel = jobs.status(assignment.id)?.state === "cancel_requested";
      try {
        const status = await (cancel ? control.cancel : control.status)(replica.binding, assignment.id, assignment.instance);
        if (closed) return;
        record(replica, assignment, status);
        if ("finished_at" in status) return;
      } catch (error) {
        if (closed) return;
        if (error instanceof JobError && error.code === "WORKER_INSTANCE_MISMATCH") {
          unknown(replica, assignment);
          return;
        }
        reportProbeFailure(replica, cancel ? "JOB_CANCEL_UNAVAILABLE" : "JOB_STATUS_UNAVAILABLE");
      }
    }
    if (performance.now() >= assignment.deadline) unknown(replica, assignment);
  }

  function record(replica: Replica, assignment: Assignment, status: JobStatus) {
    if (status.job_id !== assignment.id || status.host_id !== replica.binding.host_id ||
        !matches(replica, status.agent_id, status.model_profile)) {
      throw new JobError("WORKER_PROTOCOL_ERROR", "Job status does not match the assigned worker.");
    }
    jobs.recordWorkerStatus(status);
    if ("finished_at" in status) {
      if (status.state === "failed") replica.quarantinedInstance = assignment.instance;
      replica.active = undefined;
    }
  }

  function select(work: Pick<Work, "agent_id" | "model_profile">, rejected?: Set<Replica>) {
    const replica = replicas.filter((candidate) =>
      matches(candidate, work.agent_id, work.model_profile) && healthy(candidate) && candidate.failures === 0 &&
      candidate.observed?.state === "ready" && !candidate.active && !rejected?.has(candidate),
    ).sort((a, b) => Number(b.observed?.warm === true) - Number(a.observed?.warm === true) || a.lastUsed - b.lastUsed)[0];
    return replica?.observed && { replica, instance: replica.observed.instance_id };
  }

  async function dispatch() {
    const submissions = [];
    for (const queued of jobs.queued()) {
      const target = select(queued);
      if (!target) continue;
      const work = jobs.beginDispatch(queued.job_id);
      if (!work) continue;
      if ("workspace" in work) {
        // Takes minutes, so the scheduling pass does not wait for it.
        const run = runAgent(target, work).finally(() => runs.delete(run));
        runs.add(run);
      } else submissions.push(send(target, work));
    }
    await Promise.all(submissions);
  }

  // Only a new probe may make a just-used slot selectable again.
  function awaitProbe(replica: Replica) {
    if (replica.observed?.state === "ready") replica.observed = { ...replica.observed, state: "busy" };
  }

  /** Keeps the worker reserved for every turn of one agent job. */
  async function runAgent({ replica, instance }: Target, work: AgentWork) {
    // Never marked accepted: refresh() must not look up the agent job on the worker.
    const assignment: Assignment = { id: work.job_id, instance, deadline: Infinity, accepted: false };
    replica.active = assignment;
    replica.lastUsed = ++order;
    const cancelled = () => jobs.status(work.job_id)?.state === "cancel_requested";
    try {
      if (!agents) throw new Error("No agent runner is configured");
      const result = await agents.run(work, {
        checkpoint() {
          if (closed || cancelled()) throw new JobError("CANCELLED", "The job was cancelled.");
        },
        progress: (value) => jobs.recordProgress(work.job_id, value),
        saved: (changedFiles) => jobs.recordChanges(work.job_id, changedFiles),
        turn: (input) => runTurn(replica, instance, work, input),
      });
      if (!closed) jobs.completeRun(work.job_id, result);
    } catch (error) {
      if (closed) return;
      if (error instanceof JobError && error.code === "DISPATCH_UNKNOWN") {
        unknown(replica, assignment, error);
      } else if (!jobs.confirmUnstartedCancellation(work.job_id)) {
        if (!(error instanceof JobError)) reportSchedulerError();
        jobs.failDispatch(work.job_id, error instanceof JobError ? error :
          new JobError("AGENT_ERROR", "The agent run failed on the workstation. Check the dispatcher."));
      }
    } finally {
      // A failed turn needs no quarantine: the worker reports itself when it is ready again.
      replica.active = undefined;
      awaitProbe(replica);
    }
  }

  async function runTurn({ binding }: Replica, instance: string, work: AgentWork, input: TurnInput) {
    const id = randomUUID();
    let status: TurnStatus = await control.submitTurn(binding, {
      ...input, job_id: id, agent_id: work.agent_id, model_profile: work.model_profile,
      host_id: binding.host_id, instance_id: instance, run_timeout_ms: runTimeoutMs,
    });
    jobs.recordStart(work.job_id, status);
    const deadline = performance.now() + runTimeoutMs + controlTimeoutMs;
    let pause = firstTurnPollMs;
    while (!("finished_at" in status)) {
      if (closed || performance.now() >= deadline) throw dispatchUnknown();
      await sleep(pause);
      pause = Math.min(turnPollLimitMs, pause * 1.5);
      try {
        status = await control.turnStatus(binding, id, instance);
      } catch (error) {
        if (!(error instanceof JobError)) throw error;
        if (error.code === "WORKER_INSTANCE_MISMATCH") {
          throw new JobError("WORKER_RESTARTED", "The worker restarted during the job. Submit it again with a new request key.");
        }
      }
    }
    if (status.state === "succeeded") return status.result;
    if (status.state === "failed") throw new JobError(status.failure.code, status.failure.message);
    throw new JobError("WORKER_PROTOCOL_ERROR", "The worker cancelled a turn that was not cancelled here.");
  }

  async function send(target: Target, work: Review) {
    const rejected = new Set<Replica>();
    for (;;) {
      const { replica, instance } = target;
      const assignment: Assignment = {
        id: work.job_id, instance,
        deadline: performance.now() + runTimeoutMs + controlTimeoutMs, accepted: false,
      };
      replica.active = assignment;
      replica.lastUsed = ++order;
      let rejection: WorkerRejected;
      try {
        const status = await control.submit(replica.binding, {
          ...work, host_id: replica.binding.host_id, instance_id: instance, run_timeout_ms: runTimeoutMs,
        });
        if (closed) return;
        record(replica, assignment, status);
        assignment.accepted = true;
        return;
      } catch (error) {
        if (closed) return;
        if (!(error instanceof WorkerRejected)) {
          if (error instanceof JobError && error.code === "DISPATCH_UNKNOWN") {
            unknown(replica, assignment, error);
          } else {
            reportSchedulerError();
            unknown(replica, assignment);
          }
          return;
        }
        rejection = error;
        replica.active = undefined;
        rejected.add(replica);
      } finally {
        awaitProbe(replica);
      }

      if (jobs.confirmUnstartedCancellation(assignment.id)) return;
      const next = select(work, rejected);
      if (!next) {
        jobs.failDispatch(assignment.id, rejection);
        return;
      }
      target = next;
    }
  }

  async function tick() {
    if (closed) return;
    refreshing ??= (async () => {
      try {
        await Promise.all(replicas.map(refresh));
      } finally {
        refreshing = undefined;
      }
    })();
    await refreshing;
    if (!closed) await dispatch();
  }

  function schedule() {
    if (!closed && !refreshing) void dispatch().catch(reportSchedulerError);
  }

  function reportSchedulerError() {
    console.error("Dispatcher scheduler could not finish a scheduling pass");
  }

  return {
    workers(): WorkersStatus {
      return {
        workers: configured.map(({ binding, observed, active, failures, quarantinedInstance }) => {
          const parent_excluded = binding.host_id === parent;
          const offline = !observed || failures >= failedProbeLimit;
          const reserved = active !== undefined || quarantinedInstance !== undefined;
          const busy = reserved || (!offline && observed.state === "busy");
          const state = parent_excluded ? "excluded" : quarantinedInstance ? "draining" :
            offline ? "offline" : observed.state === "draining" ? "draining" : busy ? "busy" : "ready";
          return {
            host_id: binding.host_id, agent_ids: binding.agent_ids, state, active: busy ? 1 : 0,
            slots: 1, parent_excluded,
          };
        }),
      };
    },
    admit(agent: string, profile: string) {
      const eligible = replicas.filter((replica) => matches(replica, agent, profile));
      if (eligible.length === 0) {
        throw new JobError("NO_ELIGIBLE_WORKER", "No non-parent worker is configured for this agent and model profile.");
      }
      if (!eligible.some(healthy)) {
        throw new JobError("NO_HEALTHY_WORKER", "No configured worker can currently serve this agent and model profile.", true);
      }
    },
    async start() {
      timer = setInterval(() => { void tick().catch(reportSchedulerError); }, probeIntervalMs).unref();
      await tick();
    },
    schedule,
    tick,
    /** Resolves once running agents have stopped and removed their copies. */
    async close() {
      closed = true;
      clearInterval(timer);
      await Promise.all(runs);
    },
  };
}
