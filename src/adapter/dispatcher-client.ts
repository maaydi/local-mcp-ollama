import { z } from "zod";
import type { AdapterConfig } from "../config.js";
import {
  appliedChanges,
  dispatcherCancellation,
  dispatcherJobStatus,
  dispatcherSubmission,
  errorSchema,
  jobChanges,
  JobError,
  type DispatcherSubmit,
  workersStatus,
} from "../contracts.js";
import { requestTimeoutMs } from "../limits.js";

// Applying runs git a few times and can take much longer than reading a status.
const applyWaitMs = 60_000;

function requireSameJob<T extends { job_id: string }>(id: string, response: T) {
  if (response.job_id === id) return response;
  throw new JobError(
    "DISPATCHER_PROTOCOL_ERROR",
    "The local dispatcher returned a different job ID.",
  );
}

export function createDispatcherClient(config: AdapterConfig) {
  async function request<S extends z.ZodType>(
    path: string,
    schema: S,
    options: {
      body?: object;
      method?: "GET" | "POST";
      waitMs?: number;
      signal?: AbortSignal;
      guidance?: string;
    } = {},
  ): Promise<z.infer<S>> {
    const {
      body,
      method = body ? "POST" : "GET",
      waitMs = 0,
      signal,
      guidance = body
        ? " If retrying against the same running dispatcher, reuse the request key and payload."
        : "",
    } = options;
    const deadline = AbortSignal.timeout(requestTimeoutMs + waitMs);
    let response: Response;
    let json: unknown;
    try {
      response = await fetch(new URL(path, config.DISPATCHER_URL), {
        method,
        headers: {
          authorization: `Bearer ${config.DISPATCHER_TOKEN}`,
          "x-delegation-profile": config.DISPATCHER_PROFILE_ID,
          ...(body && { "content-type": "application/json" }),
        },
        ...(body && { body: JSON.stringify(body) }),
        redirect: "error",
        signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
      });
      json = await response.json();
    } catch {
      signal?.throwIfAborted();
      throw new JobError(
        "DISPATCHER_UNAVAILABLE",
        `Cannot read the local dispatcher response. Check that it is running.${guidance}`,
        true,
      );
    }

    if (!response.ok) {
      const error = errorSchema.safeParse(json);
      if (error.success)
        throw new JobError(
          error.data.code,
          error.data.message,
          error.data.retryable,
        );
    } else {
      const parsed = schema.safeParse(json);
      if (parsed.success) return parsed.data;
    }
    throw new JobError(
      "DISPATCHER_PROTOCOL_ERROR",
      "The local dispatcher returned an invalid response.",
    );
  }

  return {
    submit(body: DispatcherSubmit, signal: AbortSignal) {
      return request("/v1/jobs", dispatcherSubmission, { body, signal });
    },
    async status(id: string, waitMs = 0, signal?: AbortSignal) {
      const job = await request(
        `/v1/jobs/${id}?wait_ms=${waitMs}`,
        dispatcherJobStatus,
        {
          waitMs,
          ...(signal && { signal }),
        },
      );
      return requireSameJob(id, job);
    },
    async changes(id: string, offset = 0, signal?: AbortSignal) {
      const page = await request(
        `/v1/jobs/${id}/changes?offset=${offset}`,
        jobChanges,
        { ...(signal && { signal }) },
      );
      return requireSameJob(id, page);
    },
    async apply(id: string, signal: AbortSignal) {
      const applied = await request(`/v1/jobs/${id}/apply`, appliedChanges, {
        method: "POST",
        waitMs: applyWaitMs,
        signal,
        guidance:
          " The changes may have been applied. Look for applied_at in delegate_changes before trying again.",
      });
      return requireSameJob(id, applied);
    },
    async cancel(id: string, signal: AbortSignal) {
      const cancellation = await request(
        `/v1/jobs/${id}/cancel`,
        dispatcherCancellation,
        { method: "POST", signal },
      );
      return requireSameJob(id, cancellation);
    },
    workers(signal: AbortSignal) {
      return request("/v1/workers", workersStatus, { signal });
    },
  };
}
