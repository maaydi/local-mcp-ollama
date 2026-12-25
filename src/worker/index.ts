import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { readFile } from "node:fs/promises";
import { bearerTokenMatches } from "../auth.js";
import { readWorkerConfig } from "../config.js";
import { JobError, jobId, runRequest, turnRequest } from "../contracts.js";
import { bodyLimit, turnBodyLimit } from "../limits.js";
import { createJobs } from "./jobs.js";
import { createOllama } from "./ollama.js";

const config = readWorkerConfig();
const [instructions, tls] = await Promise.all([
  readFile(new URL("../../config/agents/reviewer.md", import.meta.url), "utf8"),
  config.REVIEWER_TRANSPORT === "https"
    ? Promise.all([
        readFile(config.REVIEWER_TLS_KEY),
        readFile(config.REVIEWER_TLS_CERT),
      ])
    : undefined,
]);
const ollama = createOllama(
  config.REVIEWER_OLLAMA_PORT ?? 11434,
  config.REVIEWER_OLLAMA_MODEL,
  instructions,
  {
    reviewer: config.REVIEWER_THINK,
    explorer: config.EXPLORER_THINK,
    coder: config.CODER_THINK,
  },
);
await ollama.checkUnloaded();
await ollama.checkModel(config.WORKER_AGENTS);
const jobs = createJobs(
  config.REVIEWER_WORKER_HOST_ID,
  config.REVIEWER_MODEL_PROFILE,
  config.REVIEWER_OLLAMA_MODEL,
  config.WORKER_AGENTS,
  ollama,
);
const app = Fastify({
  ...(tls && { https: { key: tls[0], cert: tls[1] } }),
  bodyLimit,
});
const authorized = bearerTokenMatches(config.REVIEWER_TOKEN);

app.addHook("onRequest", async (request, reply) => {
  if (!authorized(request.headers.authorization)) {
    return reply
      .code(401)
      .send(
        new JobError(
          "UNAUTHORIZED",
          "Valid worker credentials are required.",
        ).toJSON(),
      );
  }
});
app.setErrorHandler((error: unknown, _request, reply) => {
  if (error instanceof JobError) {
    const status =
      error.code === "INVALID_INPUT"
        ? 400
        : error.code === "NO_HEALTHY_WORKER"
          ? 503
          : 409;
    return reply.code(status).send(error.toJSON());
  }
  if (
    error instanceof Error &&
    "statusCode" in error &&
    typeof error.statusCode === "number" &&
    error.statusCode >= 400 &&
    error.statusCode < 500
  ) {
    return reply
      .code(error.statusCode)
      .send(new JobError("INVALID_INPUT", "Invalid worker request.").toJSON());
  }
  console.error("Reviewer worker failed to handle a request");
  return reply
    .code(500)
    .send(
      new JobError(
        "WORKER_ERROR",
        "Reviewer worker could not handle the request.",
      ).toJSON(),
    );
});
app.get("/v1/status", async () => {
  const before = jobs.readiness();
  if (before.state !== "ready") return before;
  const warm = await ollama.isWarm();
  const current = jobs.readiness();
  return { ...current, warm: current.state === "ready" && warm };
});
app.post("/v1/jobs", async (request, reply) => {
  const parsed = runRequest.safeParse(request.body);
  if (!parsed.success)
    throw new JobError(
      "INVALID_INPUT",
      "Invalid review, agent binding, or input limits.",
    );
  const { status, replay } = jobs.submit(parsed.data);
  return reply.code(replay ? 200 : 202).send(status);
});
app.post(
  "/v1/turns",
  { bodyLimit: turnBodyLimit },
  async (request, reply) => {
    const parsed = turnRequest.safeParse(request.body);
    if (!parsed.success)
      throw new JobError(
        "INVALID_INPUT",
        "Invalid model turn, agent binding, or input limits.",
      );
    const { status, replay } = jobs.submit(parsed.data);
    return reply.code(replay ? 200 : 202).send(status);
  },
);
type JobRequest = FastifyRequest<{ Params: { job_id: string } }>;

function checkedJobId(request: JobRequest) {
  const id = jobId.safeParse(request.params.job_id);
  if (!id.success) throw new JobError("INVALID_INPUT", "Invalid job ID.");
  const instance = request.headers["x-reviewer-instance"];
  if (instance !== undefined) {
    const expected = jobId.safeParse(instance);
    if (!expected.success)
      throw new JobError("INVALID_INPUT", "Invalid worker instance ID.");
    if (expected.data !== jobs.readiness().instance_id) {
      throw new JobError(
        "WORKER_INSTANCE_MISMATCH",
        "This worker is not the expected worker instance.",
      );
    }
  }
  return id.data;
}

function sendJobStatus(
  reply: FastifyReply,
  status: ReturnType<typeof jobs.status>,
) {
  return (
    status ??
    reply
      .code(404)
      .send(
        new JobError(
          "NOT_FOUND_OR_EXPIRED",
          "Job is unknown or has expired.",
        ).toJSON(),
      )
  );
}

app.get<{ Params: { job_id: string } }>(
  "/v1/jobs/:job_id",
  async (request, reply) => {
    const id = checkedJobId(request);
    const fingerprint = request.headers["x-reviewer-payload"];
    if (
      fingerprint !== undefined &&
      (typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint))
    ) {
      throw new JobError(
        "INVALID_INPUT",
        "Invalid reconciliation fingerprint.",
      );
    }
    return sendJobStatus(reply, jobs.status(id, fingerprint));
  },
);
app.post<{ Params: { job_id: string } }>(
  "/v1/jobs/:job_id/cancel",
  async (request, reply) => {
    return sendJobStatus(reply, jobs.cancel(checkedJobId(request)));
  },
);

const address = await app.listen({
  host: config.REVIEWER_BIND_HOST,
  port: config.REVIEWER_PORT ?? 9443,
});
console.error(`Reviewer worker listening at ${address}`);
