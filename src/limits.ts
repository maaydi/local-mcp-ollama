import { z } from "zod";

const limit = (fallback: number, min: number, max: number) =>
  z
    .string()
    .regex(/^\d{1,10}$/)
    .transform(Number)
    .pipe(z.number().min(min).max(max))
    .default(fallback);
const day = 24 * 60 * 60_000;

const parsed = z
  .object({
    // Must match on every process that uses them.
    DELEGATION_INPUT_BYTES: limit(16 * 1024, 1024, 1024 * 1024),
    DELEGATION_RUN_TIMEOUT_MS: limit(180_000, 1000, day),
    // Adapter
    DISPATCHER_REQUEST_TIMEOUT_MS: limit(2000, 100, 60_000),
    // Dispatcher
    DISPATCHER_WORKER_TIMEOUT_MS: limit(2000, 500, 60_000),
    DISPATCHER_QUEUE_LIMIT: limit(10, 1, 1000),
    DISPATCHER_QUEUE_TIMEOUT_MS: limit(60_000, 1000, day),
    DISPATCHER_RETENTION_LIMIT: limit(100, 1, 10_000),
    DISPATCHER_RETENTION_MS: limit(30 * 60_000, 1000, day),
    AGENT_QUEUE_TIMEOUT_MS: limit(30 * 60_000, 1000, day),
    EXPLORER_TURN_LIMIT: limit(20, 2, 1000),
    EXPLORER_RUN_TIMEOUT_MS: limit(5 * 60_000, 1000, day),
    CODER_TURN_LIMIT: limit(50, 2, 1000),
    CODER_RUN_TIMEOUT_MS: limit(20 * 60_000, 1000, day),
    CODER_SETUP_TIMEOUT_MS: limit(10 * 60_000, 1000, day),
    CODER_COMMAND_TIMEOUT_MS: limit(5 * 60_000, 1000, day),
    CODER_CONTAINER_MEMORY_MB: limit(2048, 64, 1024 * 1024),
    CODER_CONTAINER_CPUS: limit(2, 1, 1024),
    CODER_CONTAINER_PIDS: limit(512, 16, 1024 * 1024),
    CODER_CHANGES_DAYS: limit(7, 1, 365),
    CODER_DIFF_PAGE_BYTES: limit(32 * 1024, 1024, 1024 * 1024),
    AGENT_TOOL_OUTPUT_BYTES: limit(16 * 1024, 1024, 1024 * 1024),
    // Dispatcher and worker, with the same value
    AGENT_TURN_BYTES: limit(512 * 1024, 16 * 1024, 16 * 1024 * 1024),
    // Worker
    REVIEWER_OUTPUT_BYTES: limit(8 * 1024, 256, 1024 * 1024),
    REVIEWER_CONTEXT_TOKENS: limit(8192, 2048, 1024 * 1024),
    REVIEWER_OUTPUT_TOKENS: limit(768, 1, 128 * 1024),
    AGENT_OUTPUT_TOKENS: limit(4096, 1, 128 * 1024),
  })
  .safeParse(process.env);
if (!parsed.success) {
  throw new Error(
    `Invalid limits: ${parsed.error.issues.map((issue) => issue.path.join(".")).join(", ")}`,
  );
}

export const {
  DELEGATION_INPUT_BYTES: inputBytes,
  DELEGATION_RUN_TIMEOUT_MS: runTimeoutMs,
  DISPATCHER_REQUEST_TIMEOUT_MS: requestTimeoutMs,
  DISPATCHER_WORKER_TIMEOUT_MS: controlTimeoutMs,
  DISPATCHER_QUEUE_LIMIT: queueLimit,
  DISPATCHER_QUEUE_TIMEOUT_MS: queueTimeoutMs,
  DISPATCHER_RETENTION_LIMIT: retentionLimit,
  DISPATCHER_RETENTION_MS: retentionMs,
  AGENT_QUEUE_TIMEOUT_MS: agentQueueTimeoutMs,
  EXPLORER_TURN_LIMIT: explorerTurnLimit,
  EXPLORER_RUN_TIMEOUT_MS: explorerRunTimeoutMs,
  CODER_TURN_LIMIT: coderTurnLimit,
  CODER_RUN_TIMEOUT_MS: coderRunTimeoutMs,
  CODER_SETUP_TIMEOUT_MS: setupTimeoutMs,
  CODER_COMMAND_TIMEOUT_MS: commandTimeoutMs,
  CODER_CONTAINER_MEMORY_MB: containerMemoryMb,
  CODER_CONTAINER_CPUS: containerCpus,
  CODER_CONTAINER_PIDS: containerPids,
  CODER_CHANGES_DAYS: changesDays,
  CODER_DIFF_PAGE_BYTES: diffPageBytes,
  AGENT_TOOL_OUTPUT_BYTES: toolOutputBytes,
  AGENT_TURN_BYTES: turnBytes,
  REVIEWER_OUTPUT_BYTES: outputBytes,
  REVIEWER_CONTEXT_TOKENS: contextTokens,
  REVIEWER_OUTPUT_TOKENS: outputTokens,
  AGENT_OUTPUT_TOKENS: turnOutputTokens,
} = parsed.data;

// JSON can escape one input byte as six, plus room for the request envelope.
export const bodyLimit = 6 * inputBytes + 14 * 1024;
// A turn is measured as JSON, so only the envelope needs room.
export const turnBodyLimit = turnBytes + 14 * 1024;
