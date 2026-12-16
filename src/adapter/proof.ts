import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { AdapterConfig } from "../config.js";
import { agentId, errorSchema, JobError, jobStatus, payloadFingerprint, readiness, runTimeoutMs, submitArgs } from "../contracts.js";

type Submit = z.infer<typeof submitArgs>;
const controlTimeout = 2000;

function stableJobId(...parts: string[]) {
  const hash = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export function createReviewerClient(config: AdapterConfig) {
  const host = config.REVIEWER_WORKER_HOST_ID;
  const profile = config.REVIEWER_MODEL_PROFILE;

  async function request<S extends z.ZodType>(
    path: string, schema: S, body?: unknown, timeout = controlTimeout, fingerprint?: string,
  ): Promise<z.infer<S>> {
    let response: Response;
    let json: unknown;
    try {
      response = await fetch(new URL(path, config.REVIEWER_WORKER_URL), {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${config.REVIEWER_TOKEN}`, "content-type": "application/json",
          ...(fingerprint !== undefined && { "x-reviewer-payload": fingerprint }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        redirect: "error", signal: AbortSignal.timeout(timeout),
      });
      json = await response.json();
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      throw new JobError("WORKER_UNAVAILABLE", "Cannot read the configured Reviewer worker response. Check HTTPS, credentials, and worker availability.", true);
    }

    if (!response.ok) {
      const error = errorSchema.safeParse(json);
      if (error.success && (response.status < 500 ||
          (response.status === 503 && error.data.code === "NO_HEALTHY_WORKER"))) {
        const messages = {
          UNAUTHORIZED: "Reviewer worker rejected the configured credentials.",
          INVALID_INPUT: "Reviewer rejected the request or its context size.",
          CONFLICT: "The request key was already used with different content.",
          WORKER_BUSY: "Reviewer is already running a job. Try again once it is idle.",
          NO_ELIGIBLE_WORKER: "The configured host does not provide the requested Reviewer profile.",
          NO_HEALTHY_WORKER: "Reviewer is draining and requires operator attention.",
          NOT_FOUND_OR_EXPIRED: "Job is unknown or has expired.",
        } as const;
        const code = error.data.code;
        if (Object.hasOwn(messages, code)) {
          throw new JobError(code, messages[code as keyof typeof messages], code === "WORKER_BUSY");
        }
      }
      throw new JobError("WORKER_UNAVAILABLE", "Reviewer worker did not return a usable response.", true);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new JobError("WORKER_PROTOCOL_ERROR", "Reviewer returned an invalid response.");
    return parsed.data;
  }

  async function verifyWorker() {
    const worker = await request("/v1/status", readiness);
    if (worker.host_id !== host || worker.host_id === config.REVIEWER_PARENT_HOST_ID ||
        worker.model_profile !== profile) {
      throw new JobError("NO_ELIGIBLE_WORKER", "The worker identity or model profile does not match the fixed Reviewer binding.");
    }
    return worker;
  }

  function verifyJob(job: z.infer<typeof jobStatus>, id: string) {
    if (job.host_id !== host || job.job_id !== id || job.model_profile !== profile) {
      throw new JobError("WORKER_PROTOCOL_ERROR", "Reviewer returned a job with mismatched execution metadata.");
    }
    return job;
  }

  async function getJob(id: string, timeout = controlTimeout, fingerprint?: string) {
    return verifyJob(await request(`/v1/jobs/${id}`, jobStatus, undefined, timeout, fingerprint), id);
  }

  return {
    async submit({ request_key, task, context }: Submit) {
      const worker = await verifyWorker();
      const id = stableJobId(config.REVIEWER_PARENT_HOST_ID, host, agentId, profile, request_key);
      try {
        const job = await request("/v1/jobs", jobStatus, {
          job_id: id, agent_id: agentId, model_profile: profile, host_id: host, instance_id: worker.instance_id,
          run_timeout_ms: runTimeoutMs, task, context,
        });
        return verifyJob(job, id);
      } catch (error) {
        if (!(error instanceof JobError) ||
            (error.code !== "WORKER_UNAVAILABLE" && error.code !== "WORKER_PROTOCOL_ERROR")) {
          throw error;
        }
        try {
          const current = await verifyWorker();
          if (current.instance_id === worker.instance_id) {
            return await getJob(id, controlTimeout, payloadFingerprint({ task, context }));
          }
        } catch (reconciliationError) {
          if (!(reconciliationError instanceof JobError) || reconciliationError.code === "CONFLICT") {
            throw reconciliationError;
          }
        }
        throw new JobError("DISPATCH_UNKNOWN",
          "Reviewer may have accepted the job. Check delegate_status with the returned job ID; do not submit again.", false, id);
      }
    },
    async status(id: string, waitMs = 0, signal?: AbortSignal) {
      await verifyWorker();
      const deadline = performance.now() + waitMs;
      let job = await getJob(id);
      while (job.state === "running") {
        const remaining = Math.floor(deadline - performance.now());
        if (remaining <= 250) break;
        await sleep(250, undefined, { signal });
        const budget = Math.floor(deadline - performance.now());
        if (budget <= 0) break;
        job = await getJob(id, Math.min(controlTimeout, budget));
      }
      return job;
    },
  };
}
