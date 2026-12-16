import { z } from "zod";
import type { WorkerBinding } from "../config.js";
import { errorSchema, JobError, jobStatus, readiness, type RunRequest } from "../contracts.js";

export const controlTimeoutMs = 2000;

export class WorkerRejected extends JobError {}

const rejections = new Map([
  ["INVALID_INPUT", 400], ["UNAUTHORIZED", 401], ["WORKER_BUSY", 409],
  ["NO_ELIGIBLE_WORKER", 409], ["NO_HEALTHY_WORKER", 503],
]);

async function request<S extends z.ZodType>(
  worker: WorkerBinding, path: string, schema: S, body?: RunRequest,
): Promise<z.infer<S>> {
  const response = await fetch(new URL(path, worker.url), {
    headers: {
      authorization: `Bearer ${worker.token}`,
      ...(body && { "content-type": "application/json" }),
    },
    method: body ? "POST" : "GET",
    ...(body && { body: JSON.stringify(body) }),
    redirect: "error",
    signal: AbortSignal.timeout(controlTimeoutMs),
  });
  const json: unknown = await response.json();
  if (!response.ok) {
    const error = errorSchema.safeParse(json);
    if (body && error.success && rejections.get(error.data.code) === response.status) {
      throw new WorkerRejected(error.data.code, "The configured worker rejected the job before execution.");
    }
    throw new JobError("WORKER_UNAVAILABLE", "Cannot read the configured worker response.");
  }
  return schema.parse(json);
}

export const workerControl = {
  probe: (worker: WorkerBinding) => request(worker, "/v1/status", readiness),
  submit: (worker: WorkerBinding, body: RunRequest) => request(worker, "/v1/jobs", jobStatus, body),
  status: (worker: WorkerBinding, id: string) => request(worker, `/v1/jobs/${id}`, jobStatus),
};
