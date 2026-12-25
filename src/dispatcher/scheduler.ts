import type { WorkerBinding } from "../config.js";
import { JobError, type JobStatus, type WorkersStatus } from "../contracts.js";
import { controlTimeoutMs, runTimeoutMs } from "../limits.js";
import type { createDispatcherJobs } from "./jobs.js";
import { dispatchUnknown, WorkerRejected, workerControl } from "./worker-client.js";

const probeIntervalMs = 5000;
const failedProbeLimit = 3;
type Control = typeof workerControl;
type Readiness = Awaited<ReturnType<Control["probe"]>>;
type Jobs = Pick<ReturnType<typeof createDispatcherJobs>,
  "queued" | "status" | "beginDispatch" | "recordWorkerStatus" | "failDispatch" | "confirmUnstartedCancellation">;
type Work = NonNullable<ReturnType<Jobs["beginDispatch"]>>;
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

export function createScheduler(parent: string, inventory: WorkerBinding[], jobs: Jobs, control = workerControl) {
  const configured: Replica[] = inventory.map((binding) => ({
    binding, observed: undefined, active: undefined, quarantinedInstance: undefined, failures: 0, lastUsed: 0,
  }));
  const replicas = configured.filter(({ binding }) => binding.host_id !== parent);
  let order = 0;
  let timer: NodeJS.Timeout | undefined;
  let refreshing: Promise<void> | undefined;
  let closed = false;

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
      if (work) submissions.push(send(target, work));
    }
    await Promise.all(submissions);
  }

  async function send(target: NonNullable<ReturnType<typeof select>>, work: Work) {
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
        // Only a new probe may make a just-used slot selectable again.
        if (replica.observed?.state === "ready") replica.observed = { ...replica.observed, state: "busy" };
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
    close() {
      closed = true;
      clearInterval(timer);
    },
  };
}
