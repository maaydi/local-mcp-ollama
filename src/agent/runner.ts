import {
  JobError,
  type AgentResult,
  type AgentSubmission,
  type SavedReport,
} from "../contracts.js";
import {
  coderRunTimeoutMs,
  coderTurnLimit,
  explorerRunTimeoutMs,
  explorerTurnLimit,
} from "../limits.js";
import { recordFiles } from "./changes.js";
import { prepareCommands, type JobCommands } from "./commands.js";
import type { Containers } from "./container.js";
import { runLoop, type LoopHooks } from "./loop.js";
import type { PatchStore } from "./patches.js";
import { createRunCommand } from "./tools/command.js";
import { createCoderTools } from "./tools/edit.js";
import { readTools } from "./tools/files.js";
import type { AgentTool } from "./tools/tool.js";
import type { createCopies } from "./workspace.js";
import type { Workspace } from "./workspaces.js";

export type AgentWork = AgentSubmission & { job_id: string };
export interface RunHooks extends LoopHooks {
  /** Called when the job's changes are saved, before the run ends or fails. */
  saved(report: SavedReport): void;
}
export interface AgentRunner {
  /** Throws if this agent may not use the workspace. */
  admit(submission: Pick<AgentSubmission, "agent_id" | "workspace">): void;
  run(work: AgentWork, hooks: RunHooks): Promise<AgentResult>;
  changes: Pick<PatchStore, "read" | "apply">;
}

const limits = {
  explorer: {
    turnLimit: explorerTurnLimit,
    timeoutMs: explorerRunTimeoutMs,
  },
  coder: {
    turnLimit: coderTurnLimit,
    timeoutMs: coderRunTimeoutMs,
  },
};

export function createAgentRunner(
  workspaces: Map<string, Workspace>,
  copies: Pick<
    Awaited<ReturnType<typeof createCopies>>,
    "create" | "remove"
  >,
  patches: PatchStore,
  containers: Containers,
  instructions: Record<AgentSubmission["agent_id"], string>,
): AgentRunner {
  function find({
    agent_id,
    workspace,
  }: Pick<AgentSubmission, "agent_id" | "workspace">) {
    const entry = workspaces.get(workspace);
    if (entry?.agents.includes(agent_id)) return entry;
    const available = [...workspaces.values()]
      .filter(({ agents }) => agents.includes(agent_id))
      .map(({ id }) => id);
    throw new JobError(
      "UNKNOWN_WORKSPACE",
      `This agent cannot use that workspace. Available: ${available.join(", ") || "none"}.`,
    );
  }

  function report(event: string, job_id: string) {
    console.error(JSON.stringify({ event, job_id }));
  }

  function coderTools(
    { commands }: Workspace,
    session: JobCommands | undefined,
    timeoutMs: number,
  ): AgentTool[] {
    const files = createCoderTools(session?.installed);
    if (!session || session.unavailable) return files;
    const deadline = performance.now() + timeoutMs;
    const execute = (name: string) =>
      session.execute(name, deadline - performance.now());
    return [...files, createRunCommand(commands, execute)];
  }

  return {
    changes: patches,
    admit: (submission) => void find(submission),
    async run(work, { saved, ...hooks }) {
      const workspace = find(work);
      const { path } = workspace;
      const coding = work.agent_id === "coder";
      hooks.checkpoint();
      const copy = await copies.create(work.job_id, path);
      try {
        const { untracked } = copy;
        if (coding && workspace.setup) {
          hooks.progress({ turns: 0, last_tool: "setup" });
        }
        const commands = coding
          ? await prepareCommands(workspace, copy, containers, hooks.checkpoint)
          : undefined;
        // After setup, so that the patch holds only what the agent changed.
        const start = coding ? await recordFiles(path, copy) : undefined;
        const save = async () => {
          if (start === undefined) return;
          const { files, ignored: _, ...report } = await patches.save(
            work,
            path,
            copy,
            start,
            commands,
          );
          saved({ changed_files: files.length, ...report });
        };
        const { turnLimit, timeoutMs } = limits[work.agent_id];
        const result = await runLoop({
          ...hooks,
          turnLimit,
          timeoutMs,
          root: copy.root,
          tools: coding ? coderTools(workspace, commands, timeoutMs) : readTools,
          instructions: instructions[work.agent_id],
          request: JSON.stringify({
            task: work.task,
            context: work.context ?? [],
            ...(untracked.total > 0 && {
              files_not_available: untracked.files,
            }),
          }),
        }).catch(async (error: unknown) => {
          // Keep the work done so far, and still report why the run failed.
          await save().catch(() => report("changes_not_saved", work.job_id));
          throw error;
        });
        await save();
        return { ...result, ...(untracked.total > 0 && { untracked }) };
      } finally {
        try {
          await copies.remove(work.job_id, path);
        } catch {
          // The next dispatcher start removes it.
          report("workspace_cleanup_failed", work.job_id);
        }
      }
    },
  };
}
