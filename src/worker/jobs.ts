import { randomUUID } from "node:crypto";
import {
  agentId,
  JobError,
  payloadFingerprint,
  type JobStatus,
  type RunRequest,
} from "../contracts.js";

interface Runner {
  prepare(request: RunRequest): string;
  run(body: string): Promise<{ text: string; truncated: boolean }>;
}

export function createJobs(
  host: string,
  modelProfile: string,
  model: string,
  runner: Runner,
) {
  const jobs = new Map<string, { fingerprint: string; status: JobStatus }>();
  const instanceId = randomUUID();
  let state: "ready" | "busy" | "draining" = "ready";

  function evict() {
    const cutoff = Date.now() - 30 * 60_000;
    const terminal = [...jobs].filter(([, job]) => "finished_at" in job.status);
    let excess = terminal.length - 100;
    for (const [id, job] of terminal) {
      if (
        "finished_at" in job.status &&
        (excess > 0 || Date.parse(job.status.finished_at) <= cutoff)
      ) {
        jobs.delete(id);
        excess--;
      }
    }
  }

  setInterval(evict, 60_000).unref();

  function log(status: JobStatus) {
    console.error(
      JSON.stringify({
        event: "reviewer_job",
        job_id: status.job_id,
        host_id: host,
        agent_id: agentId,
        model,
        state: status.state,
        ...(status.state === "failed" && { code: status.failure.code }),
      }),
    );
  }

  function submit(request: RunRequest) {
    evict();
    if (
      request.host_id !== host ||
      request.instance_id !== instanceId ||
      request.model_profile !== modelProfile
    ) {
      throw new JobError(
        "NO_ELIGIBLE_WORKER",
        "Reviewer host, instance, or model profile does not match.",
      );
    }
    const fingerprint = payloadFingerprint(request);
    const existing = jobs.get(request.job_id);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new JobError(
          "CONFLICT",
          "The request key was already used with different content.",
        );
      }
      return { status: existing.status, replay: true };
    }
    if (state !== "ready") {
      throw new JobError(
        state === "busy" ? "WORKER_BUSY" : "NO_HEALTHY_WORKER",
        state === "busy"
          ? "Reviewer is already running a job."
          : "Reviewer is draining and requires operator attention.",
        state === "busy",
      );
    }

    const body = runner.prepare(request);
    const now = new Date().toISOString();
    const running = {
      job_id: request.job_id,
      agent_id: agentId,
      host_id: host,
      model_profile: modelProfile,
      model,
      submitted_at: now,
      started_at: now,
      state: "running",
    } satisfies JobStatus;
    const entry: { fingerprint: string; status: JobStatus } = {
      fingerprint,
      status: running,
    };
    state = "busy";
    jobs.set(request.job_id, entry);
    log(running);
    void complete();
    return { status: running, replay: false };

    async function complete() {
      try {
        const result = await runner.run(body);
        state = "ready";
        const finished_at = new Date().toISOString();
        entry.status =
          entry.status.state === "cancel_requested"
            ? { ...running, state: "cancelled", finished_at }
            : { ...running, state: "succeeded", result, finished_at };
      } catch (error) {
        state = "draining";
        const failure =
          error instanceof JobError
            ? error
            : new JobError(
                "OLLAMA_ERROR",
                "Local inference failed; check the worker and dedicated Ollama instance.",
              );
        entry.status = {
          ...running,
          state: "failed",
          finished_at: new Date().toISOString(),
          failure: { code: failure.code, message: failure.message },
        };
      }
      log(entry.status);
      evict();
    }
  }

  return {
    submit,
    status(id: string, fingerprint?: string) {
      evict();
      const job = jobs.get(id);
      if (job && fingerprint !== undefined && job.fingerprint !== fingerprint) {
        throw new JobError(
          "CONFLICT",
          "The request key was already used with different content.",
        );
      }
      return job?.status;
    },
    cancel(id: string) {
      evict();
      const job = jobs.get(id);
      if (job?.status.state === "running") {
        job.status = { ...job.status, state: "cancel_requested" };
        log(job.status);
      }
      return job?.status;
    },
    readiness: () => ({
      host_id: host,
      instance_id: instanceId,
      agent_id: agentId,
      model_profile: modelProfile,
      state,
    }),
  };
}
