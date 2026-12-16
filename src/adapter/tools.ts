import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { agentId, JobError, jobId, jobStatus, statusArgs, submitArgs } from "../contracts.js";
import type { createReviewerClient } from "./proof.js";

function success<T extends Record<string, unknown>>(value: T) {
  return { structuredContent: value, content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

function failure(error: unknown) {
  if (!(error instanceof JobError)) throw error;
  const details = {
    ...error.toJSON(),
    ...(error.uncertainJobId && { job_id: error.uncertainJobId }),
  };
  return { ...success(details), isError: true };
}

export function registerReviewerTools(server: McpServer, reviewer: ReturnType<typeof createReviewerClient>) {
  server.registerTool("delegate_reviewer", {
    description: "Submit an advisory review to Reviewer on its dedicated GPU host. Send only authorized context. Use a unique request_key for each new request; use delegate_status to check the returned job ID.",
    inputSchema: submitArgs,
    outputSchema: z.strictObject({
      job_id: jobId, agent_id: z.literal(agentId), state: z.enum(["running", "succeeded", "failed"]),
    }),
  }, async (args) => {
    try {
      const { job_id, agent_id, state } = await reviewer.submit(args);
      return success({ job_id, agent_id, state });
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool("delegate_status", {
    description: "Get the state or result of an existing Reviewer job. If it is running, check this same job ID later rather than resubmitting.",
    inputSchema: statusArgs,
    outputSchema: jobStatus,
  }, async ({ job_id, wait_ms }, context) => {
    try {
      return success(await reviewer.status(job_id, wait_ms, context.mcpReq.signal));
    } catch (error) {
      return failure(error);
    }
  });
}
