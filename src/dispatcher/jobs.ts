import { createHash, randomUUID } from "node:crypto";
import {
  JobError,
  payloadFingerprint,
  type AgentProgress,
  type AgentResult,
  type DispatcherJobStatus,
  type DispatcherSubmit,
  type JobStatus,
  type SavedReport,
} from "../contracts.js";
import {
  agentQueueTimeoutMs,
  queueLimit,
  queueTimeoutMs,
  retentionLimit,
  retentionMs,
} from "../limits.js";

type TerminalStatus = Extract<DispatcherJobStatus, { finished_at: string }>;
type WithoutKey<T> = T extends unknown ? Omit<T, "request_key"> : never;
type Submission = WithoutKey<DispatcherSubmit>;
type Execution = Pick<JobStatus, "host_id" | "model" | "started_at">;
interface Entry {
  requestKey: string;
  fingerprint: string;
  status: DispatcherJobStatus;
}

function fingerprintOf(submission: Submission) {
  const payload = payloadFingerprint(submission);
  if (!("workspace" in submission)) return payload;
  return createHash("sha256")
    .update(
      JSON.stringify([submission.agent_id, submission.workspace, payload]),
    )
    .digest("hex");
}

export function createDispatcherJobs(
  modelProfile: string,
  now = () => performance.now(),
) {
  const jobs = new Map<string, Entry>();
  const requests = new Map<string, Entry>();
  const queue = new Map<Entry, { submission: Submission; deadline: number }>();
  const terminal = new Map<Entry, number>();
  let timer: NodeJS.Timeout | undefined;

  function log(status: DispatcherJobStatus) {
    console.error(
      JSON.stringify({
        event: "dispatcher_job",
        job_id: status.job_id,
        agent_id: status.agent_id,
        state: status.state,
        ...("host_id" in status && {
          host_id: status.host_id,
          model: status.model,
        }),
        ...(status.state === "failed" && { code: status.failure.code }),
      }),
    );
  }

  function finish(entry: Entry, status: TerminalStatus, time: number) {
    entry.status = status;
    terminal.set(entry, time + retentionMs);
    log(status);
  }

  function finishCancelled(entry: Entry | undefined) {
    if (!entry) return;
    const { status } = entry;
    if (status.state !== "queued" && status.state !== "cancel_requested")
      return;
    finish(
      entry,
      { ...status, state: "cancelled", finished_at: new Date().toISOString() },
      now(),
    );
    maintain();
  }

  function maintain() {
    clearTimeout(timer);
    const time = now();
    for (const [entry, work] of queue) {
      // Agents have different deadlines, so the queue is not in deadline order.
      if (work.deadline > time) continue;
      queue.delete(entry);
      finish(
        entry,
        {
          ...entry.status,
          state: "failed",
          finished_at: new Date().toISOString(),
          failure: {
            code: "QUEUE_TIMEOUT",
            message: "No worker slot opened before the queue deadline.",
          },
        },
        time,
      );
    }
    for (const [entry, deadline] of terminal) {
      if (deadline > time && terminal.size <= retentionLimit) break;
      terminal.delete(entry);
      jobs.delete(entry.status.job_id);
      requests.delete(entry.requestKey);
    }
    const next = Math.min(
      ...Array.from(queue.values(), ({ deadline }) => deadline),
      terminal.values().next().value ?? Infinity,
    );
    timer = Number.isFinite(next)
      ? setTimeout(maintain, Math.max(1, Math.ceil(next - time))).unref()
      : undefined;
  }

  return {
    submit(
      { request_key, ...submission }: DispatcherSubmit,
      admit?: () => void,
    ) {
      maintain();
      const fingerprint = fingerprintOf(submission);
      const existing = requests.get(request_key);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw new JobError(
            "CONFLICT",
            "The request key was already used with different content.",
          );
        }
        return { status: existing.status, replay: true };
      }
      admit?.();
      if (queue.size >= queueLimit) {
        throw new JobError(
          "QUEUE_FULL",
          "The queue is full. Try again after a slot opens.",
          true,
        );
      }
      const status = {
        job_id: randomUUID(),
        agent_id: submission.agent_id,
        ...("workspace" in submission && { workspace: submission.workspace }),
        state: "queued",
        model_profile: modelProfile,
        submitted_at: new Date().toISOString(),
      } as const;
      const entry = { requestKey: request_key, fingerprint, status };
      jobs.set(status.job_id, entry);
      requests.set(request_key, entry);
      const wait =
        "workspace" in submission ? agentQueueTimeoutMs : queueTimeoutMs;
      queue.set(entry, { submission, deadline: now() + wait });
      maintain();
      log(status);
      return { status, replay: false };
    },
    status(id: string) {
      maintain();
      return jobs.get(id)?.status;
    },
    cancel(id: string) {
      maintain();
      const entry = jobs.get(id);
      if (!entry) return undefined;
      const { status } = entry;
      if (status.state === "queued") {
        queue.delete(entry);
        finishCancelled(entry);
      } else if (status.state === "dispatching" || status.state === "running") {
        entry.status = { ...status, state: "cancel_requested" };
        log(entry.status);
      }
      return entry.status;
    },
    confirmUnstartedCancellation(id: string) {
      const entry = jobs.get(id);
      if (entry?.status.state !== "cancel_requested") return false;
      finishCancelled(entry);
      return true;
    },
    queued() {
      maintain();
      return Array.from(
        queue.keys(),
        ({ status: { job_id, agent_id, model_profile } }) => ({
          job_id,
          agent_id,
          model_profile,
        }),
      );
    },
    beginDispatch(id: string) {
      maintain();
      const entry = jobs.get(id);
      if (!entry || entry.status.state !== "queued") return undefined;
      const work = queue.get(entry);
      if (!work) throw new Error("Queued job has no work.");
      queue.delete(entry);
      const status = { ...entry.status, state: "dispatching" } as const;
      entry.status = status;
      maintain();
      log(status);
      return {
        job_id: id,
        model_profile: status.model_profile,
        ...work.submission,
      };
    },
    /** Records where an agent runs, once its first model turn was accepted. */
    recordStart(id: string, { host_id, model, started_at }: Execution) {
      const entry = jobs.get(id);
      const state = entry?.status.state;
      if (!entry || (state !== "dispatching" && state !== "cancel_requested"))
        return;
      entry.status = {
        ...entry.status,
        state: state === "dispatching" ? "running" : state,
        host_id,
        model,
        started_at,
      };
      if (state === "dispatching") log(entry.status);
    },
    recordProgress(id: string, progress: AgentProgress) {
      const entry = jobs.get(id);
      if (entry && !("finished_at" in entry.status))
        entry.status = { ...entry.status, progress };
    },
    recordChanges(id: string, report: SavedReport) {
      const entry = jobs.get(id);
      if (entry && !("finished_at" in entry.status))
        entry.status = { ...entry.status, ...report };
    },
    completeRun(id: string, result: AgentResult) {
      const entry = jobs.get(id);
      if (entry?.status.state !== "running") return finishCancelled(entry);
      finish(
        entry,
        {
          ...entry.status,
          state: "succeeded",
          finished_at: new Date().toISOString(),
          result,
        },
        now(),
      );
      maintain();
    },
    recordWorkerStatus(report: JobStatus) {
      const entry = jobs.get(report.job_id);
      if (
        !entry ||
        entry.status.state === "queued" ||
        "finished_at" in entry.status
      )
        return false;
      const current = entry.status;
      if (
        report.agent_id !== current.agent_id ||
        report.model_profile !== current.model_profile ||
        ("host_id" in current &&
          current.host_id !== undefined &&
          (report.host_id !== current.host_id ||
            report.model !== current.model))
      ) {
        throw new JobError(
          "WORKER_PROTOCOL_ERROR",
          "Worker status does not match the dispatched job.",
        );
      }
      const status = { ...report, submitted_at: current.submitted_at };
      if (!("finished_at" in status)) {
        const state =
          current.state === "cancel_requested"
            ? "cancel_requested"
            : status.state;
        if (
          state !== current.state ||
          !("host_id" in current) ||
          current.host_id === undefined
        ) {
          entry.status = { ...status, state };
          log(entry.status);
        }
      } else {
        if (
          current.state === "cancel_requested" &&
          status.state === "succeeded"
        ) {
          const { result: _, ...metadata } = status;
          finish(entry, { ...metadata, state: "cancelled" }, now());
        } else {
          finish(entry, status, now());
        }
        maintain();
      }
      return true;
    },
    failDispatch(id: string, error: JobError) {
      const entry = jobs.get(id);
      if (
        !entry ||
        entry.status.state === "queued" ||
        "finished_at" in entry.status
      )
        return;
      finish(
        entry,
        {
          ...entry.status,
          state: "failed",
          finished_at: new Date().toISOString(),
          failure: { code: error.code, message: error.message },
        },
        now(),
      );
      maintain();
    },
    close() {
      clearTimeout(timer);
      queue.clear();
      terminal.clear();
      requests.clear();
      jobs.clear();
    },
  };
}
