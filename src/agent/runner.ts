import {
  JobError,
  type AgentResult,
  type AgentSubmission,
} from "../contracts.js";
import { explorerRunTimeoutMs, explorerTurnLimit } from "../limits.js";
import { runLoop, type LoopHooks } from "./loop.js";
import { readTools } from "./tools/files.js";
import type { createCopies } from "./workspace.js";
import type { Workspace } from "./workspaces.js";

export type AgentWork = AgentSubmission & { job_id: string };
export interface AgentRunner {
  /** Throws if this agent may not use the workspace. */
  admit(submission: Pick<AgentSubmission, "agent_id" | "workspace">): void;
  run(work: AgentWork, hooks: LoopHooks): Promise<AgentResult>;
}

export function createAgentRunner(
  workspaces: Map<string, Workspace>,
  copies: Pick<
    Awaited<ReturnType<typeof createCopies>>,
    "create" | "remove"
  >,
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

  return {
    admit: (submission) => void find(submission),
    async run(work, hooks) {
      const { path } = find(work);
      hooks.checkpoint();
      const copy = await copies.create(work.job_id, path);
      try {
        const { untracked } = copy;
        const result = await runLoop({
          ...hooks,
          root: copy.root,
          tools: readTools,
          instructions: instructions[work.agent_id],
          request: JSON.stringify({
            task: work.task,
            context: work.context ?? [],
            ...(untracked.total > 0 && {
              files_not_available: untracked.files,
            }),
          }),
          turnLimit: explorerTurnLimit,
          timeoutMs: explorerRunTimeoutMs,
        });
        return { ...result, ...(untracked.total > 0 && { untracked }) };
      } finally {
        try {
          await copies.remove(work.job_id, path);
        } catch {
          // The next dispatcher start removes it.
          console.error(
            JSON.stringify({
              event: "workspace_cleanup_failed",
              job_id: work.job_id,
            }),
          );
        }
      }
    },
  };
}
