import {
  JobError,
  type StopReason,
  type ToolCall,
  type TurnMessage,
  type TurnRequest,
  type TurnResult,
} from "../contracts.js";
import { turnBytes } from "../limits.js";
import { ToolError } from "./paths.js";
import type { AgentTool } from "./tools/tool.js";

// Shares of the context window. The gap between them keeps shortening rare,
// because every change to old messages discards Ollama's prompt cache.
const shortenAbove = 0.75;
const shortenTo = 0.5;
// Leaves time for one last turn in which the model writes its answer.
const wrapUpAfter = 0.75;
const sameCallLimit = 3;

const removed =
  "[Result removed to save space. Call the tool again if you still need it.]";
const repeated =
  "You already made this exact call. Use the earlier result, try something else, or give your answer.";
const emptyReply =
  "Your reply was empty. Call a tool, or give your answer as text.";
const cutOff =
  "Your reply was cut off because it was too long. Take a smaller step, such as one short edit.";
const wrapUp =
  "Stop now and do not call any more tools. Answer with what you have found or changed so far, and say what is unfinished or not confirmed.";

const stopErrors: Record<StopReason, [code: string, message: string]> = {
  turn_limit: [
    "AGENT_TURN_LIMIT",
    "The agent used all its turns without giving an answer.",
  ],
  time_limit: [
    "AGENT_TIME_LIMIT",
    "The agent ran out of time without giving an answer.",
  ],
  repeated_calls: [
    "AGENT_STUCK",
    "The agent kept repeating the same tool call and gave no answer.",
  ],
};

export type TurnInput = Pick<TurnRequest, "messages" | "tools">;
export interface LoopHooks {
  turn(input: TurnInput): Promise<TurnResult>;
  /** Called before every turn and tool call; throws to end the run. */
  checkpoint(): void;
  progress(value: { turns: number; last_tool?: string }): void;
}
interface LoopOptions extends LoopHooks {
  root: string;
  tools: AgentTool[];
  instructions: string;
  request: string;
  turnLimit: number;
  timeoutMs: number;
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** Alternates model turns and tool calls until the model answers or a limit is reached. */
export async function runLoop({
  root,
  tools,
  instructions,
  request,
  turnLimit,
  timeoutMs,
  ...hooks
}: LoopOptions) {
  const started = performance.now();
  const elapsed = () => performance.now() - started;
  const definitions = tools.map(({ name, description, parameters }) => ({
    name,
    description,
    parameters,
  }));
  const messages: TurnMessage[] = [
    { role: "system", content: instructions },
    { role: "user", content: request },
  ];
  const seen = new Map<string, number>();
  let tokensPerByte = 0;
  let contextLimit = Infinity;
  let turns = 0;
  let stuck = false;
  let stoppedBy: StopReason | undefined;
  let lastTool: string | undefined;

  const report = () =>
    hooks.progress({ turns, ...(lastTool && { last_tool: lastTool }) });

  /** The share of the context window, or of the request size limit, now in use. */
  function used() {
    const bytes = jsonBytes({ messages, tools: definitions });
    return Math.max((bytes * tokensPerByte) / contextLimit, bytes / turnBytes);
  }

  /** Replaces the oldest tool results until target is reached. Keeps the newest one. */
  function shorten(target: number) {
    const results = messages.filter((message) => message.role === "tool");
    let changed = false;
    for (const result of results.slice(0, -1)) {
      if (used() <= target) break;
      if (result.content.length <= removed.length) continue;
      result.content = removed;
      changed = true;
    }
    // The model may need to repeat a call whose result is gone.
    if (changed) seen.clear();
    return changed;
  }

  async function takeTurn() {
    for (;;) {
      hooks.checkpoint();
      const input = { messages, tools: definitions };
      const bytes = jsonBytes(input);
      try {
        const result = await hooks.turn(input);
        // Measured per turn, because the ratio depends on the model and the text.
        tokensPerByte = result.tokens.prompt / bytes;
        contextLimit = result.tokens.context_limit;
        return result;
      } catch (error) {
        const tooLong =
          error instanceof JobError && error.code === "CONTEXT_EXCEEDED";
        if (!tooLong || !shorten(0)) throw error;
      }
    }
  }

  async function execute(call: ToolCall) {
    if (elapsed() >= timeoutMs) return "Error: The time limit was reached.";
    const key = JSON.stringify([call.name, call.arguments]);
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    if (count >= sameCallLimit) stuck = true;
    if (count > 1) return repeated;
    const tool = tools.find(({ name }) => name === call.name);
    if (!tool) {
      return `Error: Unknown tool. Available tools: ${tools.map(({ name }) => name).join(", ")}`;
    }
    lastTool = tool.name;
    report();
    try {
      const result = await tool.run(root, call.arguments);
      if (tool.modifies) {
        // Reading a file again is now useful. Repeating this same change is not.
        seen.clear();
        seen.set(key, count);
      }
      return result;
    } catch (error) {
      // Other errors can contain paths outside the copy.
      return error instanceof ToolError
        ? `Error: ${error.message}`
        : "Error: The tool could not complete this request.";
    }
  }

  function stopReason(): StopReason | undefined {
    if (stuck) return "repeated_calls";
    if (turns >= turnLimit - 1) return "turn_limit";
    if (elapsed() >= wrapUpAfter * timeoutMs) return "time_limit";
    return undefined;
  }

  for (;;) {
    const { message, truncated } = await takeTurn();
    turns++;
    report();
    const calls = message.tool_calls ?? [];
    const answered = message.content.trim() !== "";
    if (answered && (calls.length === 0 || stoppedBy)) {
      return {
        text: message.content,
        truncated,
        ...(stoppedBy && { stopped_by: stoppedBy }),
      };
    }
    if (stoppedBy) throw new JobError(...stopErrors[stoppedBy]);

    messages.push(message);
    for (const call of calls) {
      hooks.checkpoint();
      messages.push({
        role: "tool",
        tool_name: call.name,
        ...(call.id && { tool_call_id: call.id }),
        content: await execute(call),
      });
    }
    stoppedBy = stopReason();
    if (stoppedBy) messages.push({ role: "user", content: wrapUp });
    else if (calls.length === 0)
      messages.push({ role: "user", content: truncated ? cutOff : emptyReply });
    if (used() > shortenAbove) shorten(shortenTo);
  }
}
