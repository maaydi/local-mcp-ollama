import { createHash } from "node:crypto";
import { z } from "zod";

export const agentId = "reviewer";
export const runTimeoutMs = 180_000; // TODO 3 same this should be configurable
export const inputBytes = 16 * 1024; // TODO make this configurable 16Kb is good for small model context but it could be 32K, 64K, 128Kb and more.
export const outputBytes = 8 * 1024; // TODO same here this should be configurable based on model context size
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
export const dispatcherSubmit = submitArgs.safeExtend({
  agent_id: z.literal(agentId),
});
export type DispatcherSubmit = z.infer<typeof dispatcherSubmit>;
export const cancelArgs = z.strictObject({ job_id: jobId });
export const statusArgs = cancelArgs.extend({
  wait_ms: z.number().int().min(0).max(5000).optional(),
});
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

const dispatcherOptionalExecutionFields = {
  ...dispatcherJobFields,
  ...z.object(executionFields).partial().shape,
};
export const dispatcherJobStatus = z.discriminatedUnion("state", [
  z.strictObject({
    ...dispatcherJobFields,
    state: z.enum(["queued", "dispatching"]),
  }),
  running,
  succeeded,
  z.strictObject({ ...dispatcherOptionalExecutionFields, ...failureFields }),
  z.strictObject({
    ...dispatcherOptionalExecutionFields,
    ...cancelRequestedFields,
  }),
  z.strictObject({ ...dispatcherOptionalExecutionFields, ...cancelledFields }),
]);
export type DispatcherJobStatus = z.infer<typeof dispatcherJobStatus>;
export const dispatcherSubmission = z.strictObject({
  job_id: jobId,
  agent_id: z.literal(agentId),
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
  agent_id: z.literal(agentId),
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
