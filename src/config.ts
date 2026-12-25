import { isAbsolute } from "node:path";
import { z } from "zod";
import { hostId } from "./contracts.js";

const token = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/);
const port = z
  .string()
  .regex(/^\d{1,5}$/)
  .transform(Number)
  .pipe(z.number().int().min(1).max(65535));
const listenerPort = z.union([z.literal("0").transform(() => 0), port]);
const workerUrl = z.url({ protocol: /^https$/ }).refine((value) => {
  const url = URL.parse(value);
  return (
    url !== null &&
    !url.username &&
    !url.password &&
    url.pathname === "/" &&
    !url.search &&
    !url.hash
  );
});
const workerInventory = z
  .array(
    z.strictObject({
      host_id: hostId,
      url: workerUrl,
      token,
      agent_id: hostId,
      model_profile: hostId,
    }),
  )
  .refine(
    (workers) =>
      new Set(workers.map(({ host_id }) => host_id)).size === workers.length &&
      new Set(workers.map(({ url }) => URL.parse(url)?.origin)).size ===
        workers.length,
    "Worker host IDs and HTTPS origins must be unique",
  );

const adapterConfig = z.object({
  DISPATCHER_URL: z
    .url()
    .transform((value) => new URL(value))
    .refine(
      (url) =>
        url.protocol === "http:" &&
        url.hostname === "127.0.0.1" &&
        !url.username &&
        !url.password &&
        url.pathname === "/" &&
        !url.search &&
        !url.hash,
    )
    .transform((url) => url.origin),
  DISPATCHER_PROFILE_ID: hostId,
  DISPATCHER_TOKEN: token,
});
const dispatcherConfig = z.object({
  DISPATCHER_PROFILE_ID: hostId,
  DISPATCHER_TOKEN: token,
  DISPATCHER_PORT: listenerPort.optional(),
  DISPATCHER_WORKSPACES_FILE: z.string().min(1).optional(),
  DISPATCHER_DATA_DIR: z.string().refine(isAbsolute).optional(),
  REVIEWER_MODEL_PROFILE: hostId,
  REVIEWER_PARENT_HOST_ID: hostId,
  DISPATCHER_WORKERS: z
    .string()
    .transform((value, ctx): unknown => {
      try {
        return JSON.parse(value);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        ctx.addIssue({
          code: "custom",
          message: "Expected a JSON worker inventory",
        });
        return z.NEVER;
      }
    })
    .pipe(workerInventory),
});
const workerFields = {
  REVIEWER_WORKER_HOST_ID: hostId,
  REVIEWER_MODEL_PROFILE: hostId,
  REVIEWER_TOKEN: token,
  REVIEWER_PORT: listenerPort.optional(),
  REVIEWER_OLLAMA_PORT: port.optional(),
  REVIEWER_OLLAMA_MODEL: z
    .string()
    .min(1)
    .refine((name) => !/(?:-cloud$|:cloud$)/i.test(name)),
};
const workerConfig = z.discriminatedUnion("REVIEWER_TRANSPORT", [
  z.object({
    ...workerFields,
    REVIEWER_TRANSPORT: z.literal("https"),
    REVIEWER_BIND_HOST: z
      .string()
      .min(1)
      .refine((host) => host !== "0.0.0.0" && host !== "::"),
    REVIEWER_TLS_CERT: z.string().min(1),
    REVIEWER_TLS_KEY: z.string().min(1),
  }),
  z.object({
    ...workerFields,
    REVIEWER_TRANSPORT: z.literal("http"),
    REVIEWER_BIND_HOST: z.literal("127.0.0.1"),
    REVIEWER_TLS_CERT: z.undefined().optional(),
    REVIEWER_TLS_KEY: z.undefined().optional(),
  }),
]);
export type AdapterConfig = z.infer<typeof adapterConfig>;
export type DispatcherConfig = z.infer<typeof dispatcherConfig>;
export type WorkerBinding = DispatcherConfig["DISPATCHER_WORKERS"][number];

function parse<S extends z.ZodType>(
  schema: S,
  env: NodeJS.ProcessEnv,
): z.infer<S> {
  const result = schema.safeParse(env);
  if (!result.success) {
    throw new Error(
      `Missing or invalid configuration: ${result.error.issues.map((issue) => issue.path.join(".")).join(", ")}`,
    );
  }
  return result.data;
}
export const readAdapterConfig = () => parse(adapterConfig, process.env);
export const readDispatcherConfig = () => parse(dispatcherConfig, process.env);
export const readWorkerConfig = () =>
  parse(workerConfig, {
    ...process.env,
    REVIEWER_TRANSPORT: process.env.REVIEWER_TRANSPORT ?? "https",
  });
