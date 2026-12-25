import Fastify from "fastify";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { AgentRunner } from "../agent/runner.js";
import { bearerTokenMatches } from "../auth.js";
import type { DispatcherConfig } from "../config.js";
import {
  changesArgs,
  dispatcherSubmit,
  JobError,
  jobId,
  statusArgs,
} from "../contracts.js";
import { bodyLimit } from "../limits.js";
import { createDispatcherJobs } from "./jobs.js";
import { createScheduler } from "./scheduler.js";
import { workerControl } from "./worker-client.js";

const statusQuery = z.strictObject({
  wait_ms: z
    .string()
    .regex(/^\d{1,5}$/)
    .transform(Number)
    .pipe(statusArgs.shape.wait_ms.unwrap())
    .optional(),
});
const changesQuery = z.strictObject({
  offset: z
    .string()
    .regex(/^\d{1,10}$/)
    .transform(Number)
    .pipe(changesArgs.shape.offset.unwrap())
    .optional(),
});
const errorStatus = new Map([
  ["INVALID_INPUT", 400],
  ["UNKNOWN_WORKSPACE", 400],
  ["NOT_FOUND_OR_EXPIRED", 404],
  ["CONFLICT", 409],
  ["CHANGES_NOT_READY", 409],
  ["CHANGES_CONFLICT", 409],
  ["ALREADY_APPLIED", 409],
  ["NO_CHANGES", 409],
  ["APPLY_FAILED", 500],
  ["APPLY_INCOMPLETE", 500],
  ["QUEUE_FULL", 429],
  ["NO_ELIGIBLE_WORKER", 503],
  ["NO_HEALTHY_WORKER", 503],
]);

export function createDispatcher(
  config: DispatcherConfig,
  control = workerControl,
  agents?: AgentRunner,
) {
  const jobs = createDispatcherJobs(config.REVIEWER_MODEL_PROFILE);
  const scheduler = createScheduler(
    config.REVIEWER_PARENT_HOST_ID,
    config.DISPATCHER_WORKERS,
    jobs,
    control,
    agents,
  );
  const app = Fastify({ bodyLimit });
  const authorized = bearerTokenMatches(config.DISPATCHER_TOKEN);

  app.addHook("onRequest", async (request, reply) => {
    if (!authorized(request.headers.authorization)) {
      return reply
        .code(401)
        .send(
          new JobError(
            "UNAUTHORIZED",
            "Valid dispatcher credentials are required.",
          ).toJSON(),
        );
    }
    if (
      request.headers["x-delegation-profile"] !== config.DISPATCHER_PROFILE_ID
    ) {
      return reply
        .code(403)
        .send(
          new JobError(
            "FORBIDDEN",
            "A configured delegation profile is required.",
          ).toJSON(),
        );
    }
  });
  app.addHook("onReady", async () => scheduler.start());
  let closing = false;
  // Runs before Fastify waits for open requests, so that agents stop at once.
  app.addHook("preClose", async () => {
    closing = true;
    await scheduler.close();
  });
  app.addHook("onClose", async () => jobs.close());
  app.setErrorHandler((error: unknown, _request, reply) => {
    if (error instanceof JobError) {
      const status = errorStatus.get(error.code);
      if (status !== undefined) return reply.code(status).send(error.toJSON());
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
        .send(
          new JobError("INVALID_INPUT", "Invalid dispatcher request.").toJSON(),
        );
    }
    console.error("Dispatcher failed to handle a request");
    return reply
      .code(500)
      .send(
        new JobError(
          "DISPATCHER_ERROR",
          "Dispatcher could not handle the request.",
        ).toJSON(),
      );
  });
  app.setNotFoundHandler((_request, reply) =>
    reply
      .code(404)
      .send(
        new JobError(
          "NOT_FOUND_OR_EXPIRED",
          "Dispatcher route was not found.",
        ).toJSON(),
      ),
  );

  app.post("/v1/jobs", async (request, reply) => {
    const parsed = dispatcherSubmit.safeParse(request.body);
    if (!parsed.success)
      throw new JobError(
        "INVALID_INPUT",
        "Invalid task, agent binding, or input limits.",
      );
    const submission = parsed.data;
    const { status, replay } = jobs.submit(submission, () => {
      if ("workspace" in submission) {
        if (!agents)
          throw new JobError(
            "UNKNOWN_WORKSPACE",
            "The dispatcher has no workspaces configured.",
          );
        agents.admit(submission);
      }
      scheduler.admit(submission.agent_id, config.REVIEWER_MODEL_PROFILE);
    });
    const { job_id, agent_id, state } = status;
    if (!replay) scheduler.schedule();
    return reply.code(replay ? 200 : 202).send({ job_id, agent_id, state });
  });
  app.get<{ Params: { job_id: string } }>(
    "/v1/jobs/:job_id",
    async (request, reply) => {
      const id = jobId.safeParse(request.params.job_id);
      const query = statusQuery.safeParse(request.query);
      if (!id.success || !query.success)
        throw new JobError("INVALID_INPUT", "Invalid job ID or status wait.");
      const deadline = performance.now() + (query.data.wait_ms ?? 0);
      for (;;) {
        const status = jobs.status(id.data);
        if (!status)
          throw new JobError(
            "NOT_FOUND_OR_EXPIRED",
            "Job is unknown or has expired.",
          );
        const remaining = deadline - performance.now();
        // An idle connection would otherwise keep the dispatcher from stopping.
        if (closing) return reply.header("connection", "close").send(status);
        if (remaining <= 0 || "finished_at" in status) return status;
        await sleep(Math.min(100, remaining));
        if (reply.raw.destroyed) return reply;
      }
    },
  );
  app.post<{ Params: { job_id: string } }>(
    "/v1/jobs/:job_id/cancel",
    async (request) => {
      const id = jobId.safeParse(request.params.job_id);
      if (!id.success) throw new JobError("INVALID_INPUT", "Invalid job ID.");
      const status = jobs.cancel(id.data);
      if (!status)
        throw new JobError(
          "NOT_FOUND_OR_EXPIRED",
          "Job is unknown or has expired.",
        );
      return { job_id: status.job_id, state: status.state };
    },
  );
  /** Finds the saved changes of a job, which can outlive the job itself. */
  function changesOf(param: string) {
    const id = jobId.safeParse(param);
    if (!id.success) throw new JobError("INVALID_INPUT", "Invalid job ID.");
    const status = jobs.status(id.data);
    if (status?.agent_id === "coder" && !("finished_at" in status)) {
      throw new JobError(
        "CHANGES_NOT_READY",
        "The job has not finished. Wait for it with delegate_status.",
        true,
      );
    }
    if (!agents)
      throw new JobError(
        "UNKNOWN_WORKSPACE",
        "The dispatcher has no workspaces configured.",
      );
    return { id: id.data, changes: agents.changes };
  }
  app.get<{ Params: { job_id: string } }>(
    "/v1/jobs/:job_id/changes",
    async (request) => {
      const { id, changes } = changesOf(request.params.job_id);
      const query = changesQuery.safeParse(request.query);
      if (!query.success)
        throw new JobError("INVALID_INPUT", "Invalid diff offset.");
      return changes.read(id, query.data.offset);
    },
  );
  app.post<{ Params: { job_id: string } }>(
    "/v1/jobs/:job_id/apply",
    async (request) => {
      const { id, changes } = changesOf(request.params.job_id);
      return changes.apply(id);
    },
  );
  app.get("/v1/workers", async () => scheduler.workers());
  const listen = () =>
    app.listen({ host: "127.0.0.1", port: config.DISPATCHER_PORT ?? 8765 });
  return { app, jobs, listen };
}
