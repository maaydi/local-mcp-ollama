import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { WorkerBinding } from "../config.js";
import {
  errorSchema, JobError, jobStatus, payloadFingerprint, readiness, turnFingerprint, turnStatus,
  type JobStatus, type RunRequest, type TurnRequest, type TurnStatus,
} from "../contracts.js";
import { controlTimeoutMs } from "../limits.js";

const reconcileTimeoutMs = 5 * controlTimeoutMs;
const reconcileIntervalMs = 250;

export class WorkerRejected extends JobError {}

export function dispatchUnknown() {
  return new JobError("DISPATCH_UNKNOWN",
    "The worker may have run this job. Check worker logs; the dispatcher will not replay it.");
}

const rejections = new Map([
  ["INVALID_INPUT", 400], ["UNAUTHORIZED", 401], ["WORKER_BUSY", 409],
  ["NO_ELIGIBLE_WORKER", 409], ["NO_HEALTHY_WORKER", 503],
]);

interface RequestOptions {
  body?: RunRequest | TurnRequest;
  method?: "GET" | "POST";
  instance?: string;
  fingerprint?: string;
  timeout?: number;
}

function unavailable() {
  return new JobError("WORKER_UNAVAILABLE", "Cannot read the configured worker response.");
}

async function request<S extends z.ZodType>(
  worker: WorkerBinding, path: string, schema: S,
  { body, method = body ? "POST" : "GET", instance, fingerprint, timeout = controlTimeoutMs }: RequestOptions = {},
): Promise<z.infer<S>> {
  const url = new URL(path, worker.url);
  const init: RequestInit = {
    headers: {
      authorization: `Bearer ${worker.token}`,
      ...(body && { "content-type": "application/json" }),
      ...(instance && { "x-reviewer-instance": instance }),
      ...(fingerprint && { "x-reviewer-payload": fingerprint }),
    },
    method,
    ...(body && { body: JSON.stringify(body) }),
    redirect: "error",
    signal: AbortSignal.timeout(timeout),
  };
  let response: Response;
  let json: unknown;
  try {
    response = await fetch(url, init);
    json = await response.json();
  } catch (error) {
    if (!(error instanceof TypeError || error instanceof SyntaxError || error instanceof DOMException)) throw error;
    throw unavailable();
  }
  if (!response.ok) {
    const error = errorSchema.safeParse(json);
    if (error.success) {
      const { code } = error.data;
      if (body && rejections.get(code) === response.status) {
        throw new WorkerRejected(code, "The configured worker rejected the job before execution.");
      }
      if (instance && response.status === 409 && code === "WORKER_INSTANCE_MISMATCH") {
        throw new JobError(code, "The original worker instance no longer serves this job.");
      }
    }
    throw unavailable();
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success || (response.status !== 200 && !(body && response.status === 202))) {
    throw new JobError("WORKER_PROTOCOL_ERROR", "The worker returned an invalid response.");
  }
  return parsed.data;
}

type AnyStatus = JobStatus | TurnStatus;

function verifyJob<T extends AnyStatus>(worker: WorkerBinding, id: string, status: T) {
  if (status.job_id !== id || status.host_id !== worker.host_id ||
      !worker.agent_ids.includes(status.agent_id) || status.model_profile !== worker.model_profile) {
    throw new JobError("WORKER_PROTOCOL_ERROR", "Job status does not match the assigned worker.");
  }
  return status;
}

async function readJob<T extends AnyStatus>(worker: WorkerBinding, schema: z.ZodType<T>, id: string, instance: string, options?: RequestOptions) {
  return verifyJob(worker, id, await request(worker, `/v1/jobs/${id}`, schema, { instance, ...options }));
}

async function cancelJob<T extends AnyStatus>(worker: WorkerBinding, schema: z.ZodType<T>, id: string, instance: string) {
  return verifyJob(worker, id, await request(worker, `/v1/jobs/${id}/cancel`, schema, { method: "POST", instance }));
}

async function submitJob<T extends AnyStatus>(
  worker: WorkerBinding, path: string, schema: z.ZodType<T>, body: RunRequest | TurnRequest, fingerprint: string,
) {
  try {
    return verifyJob(worker, body.job_id, await request(worker, path, schema, { body }));
  } catch (error) {
    if (!(error instanceof JobError) || error instanceof WorkerRejected) throw error;
  }

  const deadline = performance.now() + reconcileTimeoutMs;
  for (;;) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) break;
    try {
      return await readJob(worker, schema, body.job_id, body.instance_id, { fingerprint, timeout: Math.min(controlTimeoutMs, remaining) });
    } catch (error) {
      if (!(error instanceof JobError)) throw error;
      if (error.code === "WORKER_INSTANCE_MISMATCH") break;
    }
    const pause = Math.min(reconcileIntervalMs, deadline - performance.now());
    if (pause > 0) await sleep(pause);
  }
  throw dispatchUnknown();
}

export const workerControl = {
  probe: (worker: WorkerBinding) => request(worker, "/v1/status", readiness),
  submit: (worker: WorkerBinding, body: RunRequest) =>
    submitJob(worker, "/v1/jobs", jobStatus, body, payloadFingerprint(body)),
  status: (worker: WorkerBinding, id: string, instance: string) => readJob(worker, jobStatus, id, instance),
  cancel: (worker: WorkerBinding, id: string, instance: string) => cancelJob(worker, jobStatus, id, instance),
  submitTurn: (worker: WorkerBinding, body: TurnRequest) =>
    submitJob(worker, "/v1/turns", turnStatus, body, turnFingerprint(body)),
  turnStatus: (worker: WorkerBinding, id: string, instance: string) => readJob(worker, turnStatus, id, instance),
  cancelTurn: (worker: WorkerBinding, id: string, instance: string) => cancelJob(worker, turnStatus, id, instance),
};
