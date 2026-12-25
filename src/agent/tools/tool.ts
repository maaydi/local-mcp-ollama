import { z } from "zod";
import { toolOutputBytes } from "../../limits.js";
import { ToolError } from "../paths.js";

export interface AgentTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** The tool changes files, so earlier results may be out of date after it. */
  modifies?: boolean;
  /** Validates the model's arguments, then runs the tool inside root. */
  run(root: string, args: unknown): Promise<string>;
}

export function defineTool<S extends z.ZodObject>(
  name: string,
  description: string,
  schema: S,
  execute: (root: string, args: z.infer<S>) => Promise<string>,
): AgentTool {
  // The input form leaves arguments with a default optional.
  const { $schema: _, ...parameters } = z.toJSONSchema(schema, { io: "input" });
  return {
    name,
    description,
    parameters,
    async run(root, args) {
      const parsed = schema.safeParse(args ?? {});
      if (!parsed.success) {
        throw new ToolError(
          `Invalid arguments: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "arguments"}: ${issue.message}`).join("; ")}`,
        );
      }
      return execute(root, parsed.data);
    },
  };
}

/** Shortens one line so that a minified file cannot fill the whole result. */
export function clip(line: string, limit: number) {
  return line.length <= limit
    ? line
    : `${line.slice(0, limit)} [line cut, ${line.length} characters]`;
}

/**
 * Returns as many items as fit, starting at a 1-based offset, and tells the
 * model how to get the rest.
 */
export function page(items: string[], offset: number, limit: number) {
  if (offset > items.length) {
    throw new ToolError(
      `offset ${offset} is past the end; there are ${items.length} entries.`,
    );
  }
  const shown: string[] = [];
  let bytes = 0;
  for (const item of items.slice(offset - 1, offset - 1 + limit)) {
    bytes += Buffer.byteLength(item) + 1;
    if (shown.length > 0 && bytes > toolOutputBytes) break;
    shown.push(item);
  }
  const next = offset + shown.length;
  if (next <= items.length) {
    shown.push(
      `[${items.length - next + 1} more. Call again with offset=${next}.]`,
    );
  }
  return shown.join("\n");
}
