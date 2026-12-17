import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  cancelArgs,
  dispatcherCancellation,
  dispatcherJobStatus,
  dispatcherSubmission,
  JobError,
  statusArgs,
  submitArgs,
  workersStatus,
} from "../contracts.js";
import type { createDispatcherClient } from "./dispatcher-client.js";

function success<T extends Record<string, unknown>>(value: T) {
  return {
    structuredContent: value,
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  };
}

function failure(error: unknown) {
  if (!(error instanceof JobError)) throw error;
  return { ...success(error.toJSON()), isError: true };
}

export function registerReviewerTools(
  server: McpServer,
  dispatcher: ReturnType<typeof createDispatcherClient>,
) {
  server.registerTool(
    "delegate_reviewer",
    {
      description:
        "Queue an advisory review for Reviewer on a configured non-parent GPU host. Send only authorized context. Use a unique request_key for each new request; use delegate_status to check the returned job ID.",
      inputSchema: submitArgs,
      outputSchema: dispatcherSubmission,
    },
    async (args, context) => {
      try {
        return success(await dispatcher.submit(args, context.mcpReq.signal));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "delegate_status",
    {
      description:
        "Get the state or result of an existing Reviewer job. If it is not terminal, check this same job ID later rather than resubmitting.",
      inputSchema: statusArgs,
      outputSchema: dispatcherJobStatus,
    },
    async ({ job_id, wait_ms }, context) => {
      try {
        return success(
          await dispatcher.status(job_id, wait_ms, context.mcpReq.signal),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "delegate_cancel",
    {
      description:
        "Cancel an existing Reviewer job. If it returns cancel_requested, check delegate_status for confirmation that inference stopped.",
      inputSchema: cancelArgs,
      outputSchema: dispatcherCancellation,
    },
    async ({ job_id }, context) => {
      try {
        return success(await dispatcher.cancel(job_id, context.mcpReq.signal));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "delegate_workers",
    {
      description:
        "Show logical worker IDs, readiness, and slot usage for the configured delegation profile.",
      inputSchema: z.strictObject({}),
      outputSchema: workersStatus,
    },
    async (_args, context) => {
      try {
        return success(await dispatcher.workers(context.mcpReq.signal));
      } catch (error) {
        return failure(error);
      }
    },
  );
}
