import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  agentId,
  agentSubmitArgs,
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

export function registerTools(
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
        return success(
          await dispatcher.submit(
            { ...args, agent_id: agentId },
            context.mcpReq.signal,
          ),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "delegate_explorer",
    {
      description:
        "Ask a local agent a question about a registered project. It searches and reads an isolated copy, including uncommitted changes to tracked files, and answers with file and line references. It cannot change files. Ask one specific question; do not paste code it can read itself. Use a unique request_key for each new request. It can take several minutes: poll delegate_status with the returned job ID.",
      inputSchema: agentSubmitArgs,
      outputSchema: dispatcherSubmission,
      annotations: { readOnlyHint: true },
    },
    async (args, context) => {
      try {
        return success(
          await dispatcher.submit(
            { ...args, agent_id: "explorer" },
            context.mcpReq.signal,
          ),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "delegate_status",
    {
      description:
        "Get the state, progress, or result of an existing job. Set wait_ms to 30000 to wait for the job to finish; the call returns as soon as it does. If it is not terminal, check this same job ID again rather than resubmitting. If the result has stopped_by, a limit ended the run early and the answer may be incomplete.",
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
        "Cancel an existing job. If it returns cancel_requested, check delegate_status for confirmation that inference stopped.",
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
