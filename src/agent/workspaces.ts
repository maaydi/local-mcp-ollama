import { readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { hostId, turnAgent } from "../contracts.js";
import { git } from "./git.js";

const argument = z
  .string()
  .min(1)
  .refine((value) => !value.includes("\0"));
const commandLine = z.array(argument).min(1);
const workspace = z.strictObject({
  id: hostId,
  path: z.string().refine(isAbsolute, "Use an absolute path"),
  agents: z.array(turnAgent).min(1),
  /** The local container image that commands and setup run in. */
  image: z
    .string()
    .max(255)
    .regex(/^[a-z0-9][A-Za-z0-9_.\/:@-]*$/)
    .optional(),
  /** Runs once per job with network access, before the agent's first turn. */
  setup: commandLine.optional(),
  /** Named commands for run_command, each as an argument list and never a shell string. */
  commands: z.record(hostId, commandLine).default({}),
}).refine(({ image, setup }) => image !== undefined || setup === undefined, {
  message: "setup needs an image",
  path: ["image"],
});
const workspacesFile = z.strictObject({ workspaces: z.array(workspace).min(1) });
export type Workspace = z.infer<typeof workspace>;

/** Reads the operator's workspace list and checks that every entry is a usable git repository. */
export async function loadWorkspaces(file: string) {
  let json: unknown;
  try {
    json = JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw new Error("Cannot read the workspace file as JSON");
  }
  const parsed = workspacesFile.safeParse(json);
  if (!parsed.success) {
    throw new Error(
      `Invalid workspace file: ${parsed.error.issues.map((issue) => `${issue.path.join(".")} (${issue.message})`).join(", ")}`,
    );
  }

  const workspaces = new Map<string, Workspace>();
  const paths = new Set<string>();
  for (const entry of parsed.data.workspaces) {
    const path = await repositoryRoot(entry);
    if (workspaces.has(entry.id) || paths.has(path)) {
      throw new Error(`Workspace ${entry.id} is listed more than once`);
    }
    paths.add(path);
    workspaces.set(entry.id, { ...entry, path });
  }
  return workspaces;
}

async function repositoryRoot({ id, path }: Workspace) {
  try {
    const real = realpathSync.native(path);
    const top = (await git(real, "rev-parse", "--show-toplevel")).trim();
    if (realpathSync.native(top) !== real) throw new Error("Not the root");
    await git(real, "rev-parse", "--verify", "--quiet", "HEAD^{commit}");
    return real;
  } catch {
    throw new Error(
      `Workspace ${id} must be the root folder of a git repository with at least one commit`,
    );
  }
}
