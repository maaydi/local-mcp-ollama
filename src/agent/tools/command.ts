import { z } from "zod";
import type { ContainerResult } from "../container.js";
import { describeEnd } from "../commands.js";
import { defineTool, type AgentTool } from "./tool.js";

/** The only way for a model to run anything: by the name the operator gave a command. */
export function createRunCommand(
  commands: Record<string, string[]>,
  execute: (name: string) => Promise<ContainerResult>,
): AgentTool {
  const list = Object.entries(commands)
    .map(([name, command]) => `${name} (${command.join(" ")})`)
    .join(", ");
  const tool = defineTool(
    "run_command",
    `Run one of the project's commands and get its exit code and output. There is no network. Commands: ${list}.`,
    z.object({
      name: z.enum(Object.keys(commands)).describe("Name of the command"),
    }),
    async (_root, { name }) => {
      const result = await execute(name);
      const end = `${name} ${describeEnd(result)}.`;
      if (result.problem === "not_run") {
        // Docker's own message can contain paths outside the copy.
        return `Error: ${end} Do not try it again. Finish the task without it and say so.`;
      }
      return `${end}\n${result.output || "It printed nothing."}`;
    },
  );
  // A command such as a formatter can change files.
  return { ...tool, modifies: true };
}
