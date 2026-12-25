import type { CommandRun } from "../contracts.js";
import { commandTimeoutMs, setupTimeoutMs } from "../limits.js";
import { listIgnored, recordFiles } from "./changes.js";
import type { ContainerJob, ContainerResult, Containers } from "./container.js";
import type { Copy } from "./workspace.js";
import type { Workspace } from "./workspaces.js";

const pollMs = 500;
const setupOutputLength = 1000;

/** A finished command, and the files it started with as a git tree. */
export type RecordedRun = Omit<CommandRun, "files_changed_since"> & {
  tree: string;
};
export interface JobCommands {
  runs: RecordedRun[];
  /** Why no command can run in this job. */
  unavailable?: string;
  /** Git-ignored files and folders that setup created. Folders end with a slash. */
  installed: string[];
  /** Runs one named command and records it. */
  execute(name: string, remainingMs: number): Promise<ContainerResult>;
}

/** Passes a signal to use that aborts as soon as checkpoint throws, such as on cancel. */
async function interruptible<T>(
  checkpoint: () => void,
  use: (signal: AbortSignal) => Promise<T>,
) {
  const controller = new AbortController();
  const timer = setInterval(() => {
    try {
      checkpoint();
    } catch (error) {
      controller.abort(error);
    }
  }, pollMs);
  try {
    return await use(controller.signal);
  } finally {
    clearInterval(timer);
  }
}

export function describeEnd({ exit_code, problem, seconds }: ContainerResult) {
  if (problem === "not_run") return "could not be started";
  if (problem === "timed_out") return `was stopped after ${seconds} s, because it took too long`;
  const memory = problem === "out_of_memory" ? " and ran out of memory" : "";
  return `ended with exit code ${exit_code} after ${seconds} s${memory}`;
}

/**
 * Gets a Coder's copy ready to run the workspace's commands, before the model has
 * written anything. Returns undefined if the workspace has no commands.
 */
export async function prepareCommands(
  { path, image, setup, commands }: Workspace,
  copy: Copy,
  containers: Containers,
  checkpoint: () => void,
): Promise<JobCommands | undefined> {
  if (Object.keys(commands).length === 0) return undefined;
  const runs: RecordedRun[] = [];
  const run = (job: Omit<ContainerJob, "root" | "image" | "signal">) =>
    interruptible(checkpoint, (signal) =>
      containers.run({ ...job, root: copy.root, image: image!, signal }),
    );

  async function findProblem() {
    if (!image) return "The workspace has commands but no container image.";
    const problem = await containers.unavailable(image);
    if (problem || !setup) return problem;
    const result = await run({
      command: setup,
      timeoutMs: setupTimeoutMs,
      network: true,
    });
    if (result.exit_code === 0) return undefined;
    const output = result.output.slice(-setupOutputLength).trim();
    return `Setup ${describeEnd(result)}.${output && ` Its last output: ${output}`}`;
  }

  const unavailable = await findProblem();
  checkpoint();
  return {
    runs,
    ...(unavailable && { unavailable }),
    installed: setup && !unavailable ? await listIgnored(path, copy) : [],
    async execute(name, remainingMs) {
      const tree = await recordFiles(path, copy);
      const result = await run({
        command: commands[name]!,
        timeoutMs: Math.max(1000, Math.min(commandTimeoutMs, remainingMs)),
      });
      const { exit_code, problem } = result;
      runs.push({ name, exit_code, ...(problem && { problem }), tree });
      return result;
    },
  };
}
