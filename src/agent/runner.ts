import {
  JobError,
  type AgentResult,
  type AgentSubmission,
} from "../contracts.js";
import {
  coderRunTimeoutMs,
  coderTurnLimit,
  explorerRunTimeoutMs,
  explorerTurnLimit,
} from "../limits.js";
import { recordFiles } from "./changes.js";
import { runLoop, type LoopHooks } from "./loop.js";
import type { PatchStore } from "./patches.js";
import { createCoderTools } from "./tools/edit.js";
import { readTools } from "./tools/files.js";
import type { createCopies } from "./workspace.js";
import type { Workspace } from "./workspaces.js";

export type AgentWork = AgentSubmission & { job_id: string };
export interface RunHooks extends LoopHooks {
  /** Called when the job's changes are saved, before the run ends or fails. */
  saved(changedFiles: number): void;
}
export interface AgentRunner {
  /** Throws if this agent may not use the workspace. */
  admit(submission: Pick<AgentSubmission, "agent_id" | "workspace">): void;
  run(work: AgentWork, hooks: RunHooks): Promise<AgentResult>;
  changes: Pick<PatchStore, "read" | "apply">;
}

const settings = {
  explorer: {
    tools: () => readTools,
    turnLimit: explorerTurnLimit,
    timeoutMs: explorerRunTimeoutMs,
  },
  coder: {
    tools: createCoderTools,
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

  return {
    changes: patches,
    admit: (submission) => void find(submission),
    async run(work, { saved, ...hooks }) {
      const { path } = find(work);
      hooks.checkpoint();
      const copy = await copies.create(work.job_id, path);
      try {
        const { untracked } = copy;
        const { tools, ...limits } = settings[work.agent_id];
        const start =
          work.agent_id === "coder" ? await recordFiles(path, copy) : undefined;
        const save = async () => {
          if (start === undefined) return;
          const { files } = await patches.save(work, path, copy, start);
          saved(files.length);
        };
        const result = await runLoop({
          ...hooks,
          ...limits,
          root: copy.root,
          tools: tools(),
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
