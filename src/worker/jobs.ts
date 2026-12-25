import { randomUUID } from "node:crypto";
import {
  JobError,
  payloadFingerprint,
  turnFingerprint,
  type AgentName,
  type JobStatus,
  type RunRequest,
  type TurnRequest,
  type TurnResult,
  type TurnStatus,
} from "../contracts.js";

interface Runner {
  prepare(request: RunRequest): string;
  run(body: string): Promise<{ text: string; truncated: boolean }>;
  prepareTurn(request: TurnRequest): string;
  runTurn(body: string): Promise<TurnResult>;
  unload(): Promise<boolean>;
}
type Status = JobStatus | TurnStatus;

export function createJobs(
  host: string,
  modelProfile: string,
  model: string,
  agents: AgentName[],
  runner: Runner,
) {
  const jobs = new Map<string, { fingerprint: string; status: Status }>();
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

  function log(status: Status) {
    console.error(
      JSON.stringify({
        event: `${status.agent_id}_job`,
        job_id: status.job_id,
        host_id: host,
        agent_id: status.agent_id,
        model,
        state: status.state,
        ...(status.state === "failed" && { code: status.failure.code }),
        ...(status.state === "succeeded" &&
          "tokens" in status.result && { tokens: status.result.tokens }),
      }),
    );
  }

  // Turns have no side effects, so a failed one only has to leave Ollama idle.
  async function recover(id: string) {
    state = (await runner.unload()) ? "ready" : "draining";
    console.error(
      JSON.stringify({
        event: "worker_recovery",
        job_id: id,
        host_id: host,
        state,
      }),
    );
  }

  function submit(request: RunRequest | TurnRequest) {
    evict();
    if (
      request.host_id !== host ||
      request.instance_id !== instanceId ||
      request.model_profile !== modelProfile ||
      !agents.includes(request.agent_id)
    ) {
      throw new JobError(
        "NO_ELIGIBLE_WORKER",
        "Worker host, instance, agent, or model profile does not match.",
      );
    }
    const fingerprint =
      "messages" in request
        ? turnFingerprint(request)
        : payloadFingerprint(request);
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
          ? "Worker is already running a job."
          : "Worker is draining and requires operator attention.",
        state === "busy",
      );
    }

    const isTurn = "messages" in request;
    const body = isTurn
      ? runner.prepareTurn(request)
      : runner.prepare(request);
    const now = new Date().toISOString();
    const running = {
      job_id: request.job_id,
      agent_id: request.agent_id,
      host_id: host,
      model_profile: modelProfile,
      model,
      submitted_at: now,
      started_at: now,
      state: "running",
    } as Extract<Status, { state: "running" }>;
    const entry: { fingerprint: string; status: Status } = {
      fingerprint,
      status: running,
    };
    state = "busy";
    jobs.set(request.job_id, entry);
    log(running);
    void complete();
    return { status: running, replay: false };

    async function complete() {
      let unload = false;
      try {
        const result = await (isTurn
          ? runner.runTurn(body)
          : runner.run(body));
        state = "ready";
        const finished_at = new Date().toISOString();
        entry.status =
          entry.status.state === "cancel_requested"
            ? { ...running, state: "cancelled", finished_at }
            : ({
                ...running,
                state: "succeeded",
                result,
                finished_at,
              } as Status);
      } catch (error) {
        const failure =
          error instanceof JobError
            ? error
            : new JobError(
                "OLLAMA_ERROR",
                "Local inference failed; check the worker and dedicated Ollama instance.",
              );
        if (!isTurn) state = "draining";
        // Ollama refused the prompt before it started generating.
        else if (failure.code === "CONTEXT_EXCEEDED") state = "ready";
        else unload = true;
        entry.status = {
          ...running,
          state: "failed",
          finished_at: new Date().toISOString(),
          failure: { code: failure.code, message: failure.message },
        };
      }
      log(entry.status);
      evict();
      // The slot stays busy until Ollama confirms that nothing is loaded.
      if (unload) await recover(request.job_id);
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
      agent_ids: agents,
      model_profile: modelProfile,
      state,
    }),
  };
}
