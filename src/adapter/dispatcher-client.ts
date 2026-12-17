import { z } from "zod";
import type { AdapterConfig } from "../config.js";
import {
  agentId,
  dispatcherCancellation,
  dispatcherJobStatus,
  dispatcherSubmission,
  errorSchema,
  JobError,
  submitArgs,
  workersStatus,
} from "../contracts.js";
// TODO move this to config file .env
const requestTimeoutMs = 2000;

export function createDispatcherClient(config: AdapterConfig) {
  async function request<S extends z.ZodType>(
    path: string,
    schema: S,
    options: {
      body?: object;
      method?: "GET" | "POST";
      waitMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<z.infer<S>> {
    const {
      body,
      method = body ? "POST" : "GET",
      waitMs = 0,
      signal,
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
      const guidance = body
        ? " If retrying against the same running dispatcher, reuse the request key and payload."
        : "";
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
    submit(args: z.infer<typeof submitArgs>, signal: AbortSignal) {
      return request("/v1/jobs", dispatcherSubmission, {
        body: { ...args, agent_id: agentId },
        signal,
      });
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
      if (job.job_id !== id) {
        throw new JobError(
          "DISPATCHER_PROTOCOL_ERROR",
          "The local dispatcher returned a different job ID.",
        );
      }
      return job;
    },
    async cancel(id: string, signal: AbortSignal) {
      const cancellation = await request(
        `/v1/jobs/${id}/cancel`,
        dispatcherCancellation,
        { method: "POST", signal },
      );
      if (cancellation.job_id !== id) {
        throw new JobError(
          "DISPATCHER_PROTOCOL_ERROR",
          "The local dispatcher returned a different job ID.",
        );
      }
      return cancellation;
    },
    workers(signal: AbortSignal) {
      return request("/v1/workers", workersStatus, { signal });
    },
  };
}
