import { createHash } from "node:crypto";
import { z } from "zod";
import { inputBytes, runTimeoutMs, turnBytes } from "./limits.js";

export const agentId = "reviewer";
/** Agents whose loop runs in the dispatcher, one model turn per worker job. */
export const turnAgent = z.enum(["explorer", "coder"]);
export const agentName = z.enum([agentId, ...turnAgent.options]);
export type AgentName = z.infer<typeof agentName>;
export const hostId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
export const jobId = z.uuid();
const payload = {
  task: z
    .string()
    .max(inputBytes)
    .refine((value) => value.trim().length > 0),
  context: z
    .array(
      z.strictObject({
        label: z.string().min(1).max(256),
        text: z.string().max(inputBytes),
      }),
    )
    .max(8)
    .optional(),
};
function withinByteLimit(value: {
  task: string;
  context?: { label: string; text: string }[] | undefined;
}) {
  const bytes =
    Buffer.byteLength(value.task) +
    (value.context ?? []).reduce(
      (sum, item) =>
        sum + Buffer.byteLength(item.label) + Buffer.byteLength(item.text),
      0,
    );
  return bytes <= inputBytes;
}

export const submitArgs = z
  .strictObject({
    request_key: z.string().min(1).max(64),
    ...payload,
  })
  .refine(withinByteLimit, "Task and excerpts exceed the UTF-8 byte limit");
export const agentSubmitArgs = submitArgs.safeExtend({
  workspace: hostId.describe("ID of a project the operator registered"),
});
export const dispatcherSubmit = z.discriminatedUnion("agent_id", [
  submitArgs.safeExtend({ agent_id: z.literal(agentId) }),
  agentSubmitArgs.safeExtend({ agent_id: turnAgent }),
]);
export type DispatcherSubmit = z.infer<typeof dispatcherSubmit>;
export type AgentSubmission = Omit<
  Extract<DispatcherSubmit, { workspace: string }>,
  "request_key"
>;
export const cancelArgs = z.strictObject({ job_id: jobId });
export const statusArgs = cancelArgs.extend({
  wait_ms: z.number().int().min(0).max(30_000).optional(),
});
export const changesArgs = cancelArgs.extend({
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("next_offset from the previous page of the same diff"),
});
export const applyArgs = cancelArgs;
export const runRequest = z
  .strictObject({
    job_id: jobId,
    agent_id: z.literal(agentId),
    model_profile: hostId,
    host_id: hostId,
    instance_id: z.uuid(),
    run_timeout_ms: z.literal(runTimeoutMs),
    ...payload,
  })
  .refine(withinByteLimit, "Task and excerpts exceed the UTF-8 byte limit");
export type RunRequest = z.infer<typeof runRequest>;
export function payloadFingerprint({
  task,
  context,
}: Pick<RunRequest, "task" | "context">) {
  const excerpts = (context ?? []).map(({ label, text }) => [label, text]);
  return createHash("sha256")
    .update(JSON.stringify([task, excerpts]))
    .digest("hex");
}

const dispatcherJobFields = {
  job_id: jobId,
  agent_id: z.literal(agentId),
  model_profile: hostId,
  submitted_at: z.iso.datetime(),
};
const executionFields = {
  host_id: hostId,
  model: z.string().min(1),
  started_at: z.iso.datetime(),
};
const jobFields = { ...dispatcherJobFields, ...executionFields };
const running = z.strictObject({ ...jobFields, state: z.literal("running") });
const cancelRequestedFields = { state: z.literal("cancel_requested") };
const cancelledFields = {
  state: z.literal("cancelled"),
  finished_at: z.iso.datetime(),
};
const succeeded = z.strictObject({
  ...jobFields,
  state: z.literal("succeeded"),
  finished_at: z.iso.datetime(),
  result: z.strictObject({ text: z.string(), truncated: z.boolean() }),
});
const failureFields = {
  state: z.literal("failed"),
  finished_at: z.iso.datetime(),
  failure: z.strictObject({ code: z.string(), message: z.string() }),
};
export const jobStatus = z.discriminatedUnion("state", [
  running,
  z.strictObject({ ...jobFields, ...cancelRequestedFields }),
  z.strictObject({ ...jobFields, ...cancelledFields }),
  succeeded,
  z.strictObject({ ...jobFields, ...failureFields }),
]);
export type JobStatus = z.infer<typeof jobStatus>;

const toolCall = z.strictObject({
  id: z.string().max(256).optional(),
  // Not checked against the tool list: the loop reports unknown names to the model.
  name: z.string().max(256),
  arguments: z.record(z.string(), z.unknown()),
});
export type ToolCall = z.infer<typeof toolCall>;
const assistantMessage = z.strictObject({
  role: z.literal("assistant"),
  content: z.string(),
  thinking: z.string().optional(),
  tool_calls: z.array(toolCall).optional(),
});
const turnMessage = z.discriminatedUnion("role", [
  z.strictObject({ role: z.enum(["system", "user"]), content: z.string() }),
  assistantMessage,
  z.strictObject({
    role: z.literal("tool"),
    tool_name: z.string().max(256),
    tool_call_id: z.string().max(256).optional(),
    content: z.string(),
  }),
]);
export type TurnMessage = z.infer<typeof turnMessage>;
const turnPayload = z.object({
  messages: z.array(turnMessage).min(1),
  tools: z
    .array(
      z.strictObject({
        name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
        description: z.string(),
        parameters: z.record(z.string(), z.unknown()),
      }),
    )
    .max(20),
});
export const turnRequest = z
  .strictObject({
    job_id: jobId,
    agent_id: turnAgent,
    model_profile: hostId,
    host_id: hostId,
    instance_id: z.uuid(),
    run_timeout_ms: z.literal(runTimeoutMs),
    ...turnPayload.shape,
  })
  .refine(
    ({ messages, tools }) =>
      Buffer.byteLength(JSON.stringify({ messages, tools })) <= turnBytes,
    "Messages and tools exceed the turn byte limit",
  );
export type TurnRequest = z.infer<typeof turnRequest>;
export function turnFingerprint(turn: Pick<TurnRequest, "messages" | "tools">) {
  // Parsing puts the keys in one order, so both ends hash the same text.
  return createHash("sha256")
    .update(JSON.stringify(turnPayload.parse(turn)))
    .digest("hex");
}

const turnResult = z.strictObject({
  message: assistantMessage,
  /** The model stopped at a token limit, so the message may be incomplete. */
  truncated: z.boolean(),
  tokens: z.strictObject({
    prompt: z.number().int().min(0),
    output: z.number().int().min(0),
    context_limit: z.number().int().min(1),
  }),
});
export type TurnResult = z.infer<typeof turnResult>;
const turnFields = { ...jobFields, agent_id: turnAgent };
export const turnStatus = z.discriminatedUnion("state", [
  z.strictObject({ ...turnFields, state: z.literal("running") }),
  z.strictObject({ ...turnFields, ...cancelRequestedFields }),
  z.strictObject({ ...turnFields, ...cancelledFields }),
  z.strictObject({
    ...turnFields,
    state: z.literal("succeeded"),
    finished_at: z.iso.datetime(),
    result: turnResult,
  }),
  z.strictObject({ ...turnFields, ...failureFields }),
]);
export type TurnStatus = z.infer<typeof turnStatus>;

const stopReason = z.enum(["turn_limit", "time_limit", "repeated_calls"]);
export type StopReason = z.infer<typeof stopReason>;
const reviewResult = succeeded.shape.result;
const agentResult = reviewResult.extend({
  /** Set when a limit ended the run early and the answer may be incomplete. */
  stopped_by: stopReason.optional(),
  /** Files the agent could not see, because git does not track them. */
  untracked: z
    .strictObject({ files: z.array(z.string()), total: z.number().int() })
    .optional(),
});
export type AgentResult = z.infer<typeof agentResult>;
const progress = z.strictObject({
  turns: z.number().int().min(0),
  last_tool: z.string().optional(),
});
export type AgentProgress = z.infer<typeof progress>;

const commandRun = z.strictObject({
  name: hostId,
  /** Null if the command did not run to its end. */
  exit_code: z.number().int().nullable(),
  problem: z.enum(["not_run", "timed_out", "out_of_memory"]).optional(),
  /** The job's final files differ from the files this command started with. */
  files_changed_since: z.boolean(),
});
export type CommandRun = z.infer<typeof commandRun>;
/** What the dispatcher itself saw. Without both fields, the workspace has no commands. */
const commandReport = z.strictObject({
  commands: z.array(commandRun).optional(),
  commands_unavailable: z.string().optional(),
});
export type CommandReport = z.infer<typeof commandReport>;

// workspace and progress are only set for agents that use a workspace.
const dispatcherFields = {
  ...dispatcherJobFields,
  agent_id: agentName,
  workspace: hostId.optional(),
  progress: progress.optional(),
  /** Set once a Coder job has saved its changes, also if the job then failed. */
  changed_files: z.number().int().min(0).optional(),
  ...commandReport.shape,
};
const dispatcherOptionalExecutionFields = {
  ...dispatcherFields,
  ...z.object(executionFields).partial().shape,
};
export const dispatcherJobStatus = z.discriminatedUnion("state", [
  z.strictObject({
    ...dispatcherFields,
    state: z.enum(["queued", "dispatching"]),
  }),
  z.strictObject({
    ...dispatcherFields,
    ...executionFields,
    state: z.literal("running"),
  }),
  z.strictObject({
    ...dispatcherFields,
    ...executionFields,
    state: z.literal("succeeded"),
    finished_at: z.iso.datetime(),
    result: agentResult,
  }),
  z.strictObject({ ...dispatcherOptionalExecutionFields, ...failureFields }),
  z.strictObject({
    ...dispatcherOptionalExecutionFields,
    ...cancelRequestedFields,
  }),
  z.strictObject({ ...dispatcherOptionalExecutionFields, ...cancelledFields }),
]);
/** What a Coder job reports when its changes are saved. */
export type SavedReport = CommandReport & { changed_files: number };
export type DispatcherJobStatus = z.infer<typeof dispatcherJobStatus>;
export const dispatcherSubmission = z.strictObject({
  job_id: jobId,
  agent_id: agentName,
  state: z.enum([
    "queued",
    "dispatching",
    "running",
    "cancel_requested",
    "succeeded",
    "failed",
    "cancelled",
  ]),
});
export const dispatcherCancellation = cancelArgs.extend({
  state: z.enum(["cancel_requested", "succeeded", "failed", "cancelled"]),
});
const changedFile = z.strictObject({
  path: z.string(),
  change: z.enum(["added", "modified", "deleted"]),
  warnings: z.array(z.string()).optional(),
});
export type ChangedFile = z.infer<typeof changedFile>;
export const changes = z.strictObject({
  files: z.array(changedFile),
  /** New files left out of the patch because the project's git settings ignore them. */
  ignored: z.strictObject({ files: z.array(z.string()), total: z.number().int() }),
  ...commandReport.shape,
});
export type Changes = z.infer<typeof changes>;
export const jobChanges = changes.extend({
  job_id: jobId,
  workspace: hostId,
  applied_at: z.iso.datetime().optional(),
  diff: z.string(),
  /** Set if the diff continues on another page. */
  next_offset: z.number().int().optional(),
});
export type JobChanges = z.infer<typeof jobChanges>;
export const appliedChanges = z.strictObject({
  job_id: jobId,
  workspace: hostId,
  applied_at: z.iso.datetime(),
  files: z.array(changedFile),
});
export type AppliedChanges = z.infer<typeof appliedChanges>;

export const workersStatus = z.strictObject({
  workers: z.array(
    z.strictObject({
      host_id: hostId,
      state: z.enum(["ready", "busy", "draining", "offline", "excluded"]),
      agent_ids: z.array(hostId),
      active: z.number().int().min(0).max(1),
      slots: z.literal(1),
      parent_excluded: z.boolean(),
    }),
  ),
});
export type WorkersStatus = z.infer<typeof workersStatus>;

export const readiness = z.strictObject({
  host_id: hostId,
  instance_id: z.uuid(),
  agent_ids: z.array(agentName).min(1),
  model_profile: hostId,
  state: z.enum(["ready", "busy", "draining"]),
  warm: z.boolean().optional(),
});
export const errorSchema = z.strictObject({
  code: z.string(),
  message: z.string(),
  retryable: z.boolean(),
});

export class JobError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
  toJSON() {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
    };
  }
}
