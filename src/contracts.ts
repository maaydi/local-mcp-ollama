import { createHash } from "node:crypto";
import { z } from "zod";

export const agentId = "reviewer";
export const runTimeoutMs = 180_000;
export const inputBytes = 16 * 1024;
export const outputBytes = 8 * 1024;
export const hostId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
export const jobId = z.uuid();
const payload = {
  task: z.string().max(inputBytes).refine((value) => value.trim().length > 0),
  context: z.array(z.strictObject({
    label: z.string().min(1).max(256),
    text: z.string().max(inputBytes),
  })).max(8).optional(),
};
function withinByteLimit(value: { task: string; context?: { label: string; text: string }[] | undefined }) {
  const bytes = Buffer.byteLength(value.task) + (value.context ?? []).reduce(
    (sum, item) => sum + Buffer.byteLength(item.label) + Buffer.byteLength(item.text), 0,
  );
  return bytes <= inputBytes;
}

export const submitArgs = z.strictObject({
  request_key: z.string().min(1).max(64),
  ...payload,
}).refine(withinByteLimit, "Task and excerpts exceed the UTF-8 byte limit");
export const dispatcherSubmit = submitArgs.safeExtend({ agent_id: z.literal(agentId) });
export type DispatcherSubmit = z.infer<typeof dispatcherSubmit>;
export const statusArgs = z.strictObject({
  job_id: jobId,
  wait_ms: z.number().int().min(0).max(5000).optional(),
});
export const runRequest = z.strictObject({
  job_id: jobId,
  agent_id: z.literal(agentId),
  model_profile: hostId,
  host_id: hostId,
  instance_id: z.uuid(),
  run_timeout_ms: z.literal(runTimeoutMs),
  ...payload,
}).refine(withinByteLimit, "Task and excerpts exceed the UTF-8 byte limit");
export type RunRequest = z.infer<typeof runRequest>;
export function payloadFingerprint({ task, context }: Pick<RunRequest, "task" | "context">) {
  const excerpts = (context ?? []).map(({ label, text }) => [label, text]);
  return createHash("sha256").update(JSON.stringify([task, excerpts])).digest("hex");
}

const jobFields = {
  job_id: jobId,
  agent_id: z.literal(agentId),
  host_id: hostId,
  model_profile: hostId,
  model: z.string().min(1),
  submitted_at: z.iso.datetime(),
  started_at: z.iso.datetime(),
};
export const jobStatus = z.discriminatedUnion("state", [
  z.strictObject({ ...jobFields, state: z.literal("running") }),
  z.strictObject({
    ...jobFields, state: z.literal("succeeded"), finished_at: z.iso.datetime(),
    result: z.strictObject({ text: z.string(), truncated: z.boolean() }),
  }),
  z.strictObject({
    ...jobFields, state: z.literal("failed"), finished_at: z.iso.datetime(),
    failure: z.strictObject({ code: z.string(), message: z.string() }),
  }),
]);
export type JobStatus = z.infer<typeof jobStatus>;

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
    readonly uncertainJobId?: string,
  ) {
    super(message);
  }
  toJSON() {
    return { code: this.code, message: this.message, retryable: this.retryable };
  }
}
