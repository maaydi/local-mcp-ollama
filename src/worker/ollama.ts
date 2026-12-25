import { request as httpRequest, type IncomingMessage } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { ThinkLevel } from "../config.js";
import {
  JobError,
  type AgentName,
  type RunRequest,
  type ToolCall,
  type TurnMessage,
  type TurnRequest,
  type TurnResult,
} from "../contracts.js";
import {
  contextTokens,
  outputBytes,
  outputTokens,
  runTimeoutMs,
  turnBytes,
  turnOutputTokens,
} from "../limits.js";

const templateReserve = 1024;
const reviewEventLimit = 64 * 1024;
const unloadTimeoutMs = 60_000;
const unloadPollMs = 500;
const streamEvent = z.object({
  done: z.boolean(),
  done_reason: z.string().optional(),
  message: z.object({ content: z.string() }),
});
const turnEvent = streamEvent.extend({
  message: z.object({
    content: z.string().default(""),
    thinking: z.string().default(""),
    tool_calls: z
      .array(
        z.object({
          id: z.string().optional(),
          function: z.object({
            name: z.string(),
            arguments: z.record(z.string(), z.unknown()).default({}),
          }),
        }),
      )
      .default([]),
  }),
  prompt_eval_count: z.number().optional(),
  eval_count: z.number().default(0), // Ollama leaves out a zero
});
const modelDetails = z.object({
  capabilities: z.array(z.string()).default([]),
  thinking: z
    .object({
      values: z.array(z.union([z.string(), z.boolean()])),
      default: z.union([z.string(), z.boolean()]).optional(),
    })
    .optional(),
});

// fetch stops waiting for response headers after 300 s, and Ollama sends none
// while it loads a model. node:http leaves the deadline to the caller's signal.
function postJson(url: string, body: string, signal: AbortSignal) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    httpRequest(
      url,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
        signal,
      },
      resolve,
    )
      .on("error", reject)
      .end(body);
  });
}

async function rejectResponse(response: IncomingMessage): Promise<never> {
  let text = "";
  for await (const chunk of response) {
    text += chunk;
    if (text.length > 4096) break;
  }
  if (
    response.statusCode === 400 &&
    text.includes("exceeds the available context size")
  ) {
    throw new JobError(
      "CONTEXT_EXCEEDED",
      "The conversation does not fit the configured model context.",
    );
  }
  throw new Error("Ollama rejected the request");
}

/** Passes each streamed event to onEvent until it returns a result. */
async function readEvents<T>(
  response: IncomingMessage,
  eventLimit: number,
  onEvent: (event: unknown) => T | undefined,
): Promise<T> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  function consume(line: string) {
    if (line.length === 0) return undefined;
    if (line.length > eventLimit)
      throw new Error("Ollama event exceeds the size limit");
    return onEvent(JSON.parse(line));
  }

  for await (const chunk of response) {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split(
      "\n",
    );
    pending = lines.pop() ?? "";
    for (const line of lines) {
      const result = consume(line.trim());
      if (result !== undefined) return result;
    }
    if (pending.length > eventLimit)
      throw new Error("Ollama event exceeds the size limit");
  }
  const result = consume((pending + decoder.decode()).trim());
  if (result !== undefined) return result;
  throw new Error("Ollama stream ended without a terminal event");
}

function toOllamaMessage(message: TurnMessage) {
  if (message.role !== "assistant" || !message.tool_calls) return message;
  return {
    ...message,
    tool_calls: message.tool_calls.map(({ id, name, arguments: args }, index) => ({
      id,
      function: { index, name, arguments: args },
    })),
  };
}

export function createOllama(
  port: number,
  model: string,
  instructions: string,
  think: Partial<Record<AgentName, ThinkLevel | undefined>> = {},
) {
  const origin = `http://127.0.0.1:${port}`;
  const promptBudget =
    contextTokens -
    outputTokens -
    templateReserve -
    Buffer.byteLength(instructions);
  if (promptBudget <= 0) {
    throw new Error(
      "Invalid limits: REVIEWER_CONTEXT_TOKENS leaves no room for a task",
    );
  }

  // Only sent when set, because models without thinking may reject it.
  const thinkOption = (agent: AgentName) =>
    think[agent] !== undefined && { think: think[agent] };

  function prepare(request: RunRequest) {
    const user = JSON.stringify({
      task: request.task,
      context: request.context ?? [],
    });
    if (Buffer.byteLength(user) > promptBudget) {
      throw new JobError(
        "INVALID_INPUT",
        "Task and excerpts exceed the configured model context budget.",
      );
    }
    return JSON.stringify({
      model,
      stream: true,
      ...thinkOption(request.agent_id),
      options: { num_ctx: contextTokens, num_predict: outputTokens },
      messages: [
        { role: "system", content: instructions },
        { role: "user", content: user },
      ],
    });
  }

  function prepareTurn(request: TurnRequest) {
    return JSON.stringify({
      model,
      stream: true,
      ...thinkOption(request.agent_id),
      // Fail instead of silently dropping the oldest messages.
      truncate: false,
      shift: false,
      // Same num_ctx as reviews, because a different value reloads the model.
      options: { num_ctx: contextTokens, num_predict: turnOutputTokens },
      messages: request.messages.map(toOllamaMessage),
      tools: request.tools.map((tool) => ({ type: "function", function: tool })),
    });
  }

  async function loadedModels(timeout: number) {
    const response = await fetch(`${origin}/api/ps`, {
      redirect: "error",
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) throw new Error("Cannot verify local Ollama readiness");
    const { models } = z
      .object({ models: z.array(z.object({ name: z.string() })) })
      .parse(await response.json());
    return models;
  }

  async function checkUnloaded() {
    if ((await loadedModels(2000)).length !== 0) {
      throw new Error(
        "Restart the dedicated Ollama instance before starting the Reviewer worker",
      );
    }
  }

  /**
   * Refuses settings the model cannot follow. Ollama would ignore an unknown
   * thinking level and use the model's default, which can be its slowest.
   */
  async function checkModel(agents: AgentName[]) {
    const usesTools = agents.some((agent) => agent !== "reviewer");
    if (!usesTools && agents.every((agent) => think[agent] === undefined))
      return;
    const response = await fetch(`${origin}/api/show`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok)
      throw new Error("Ollama cannot describe REVIEWER_OLLAMA_MODEL");
    const { capabilities, thinking } = modelDetails.parse(
      await response.json(),
    );
    if (usesTools && !capabilities.includes("tools")) {
      throw new Error("REVIEWER_OLLAMA_MODEL does not support tools");
    }
    if (usesTools && contextTokens <= turnOutputTokens + templateReserve) {
      throw new Error(
        "Invalid limits: REVIEWER_CONTEXT_TOKENS leaves no room for an agent turn",
      );
    }
    // Models without this list only support thinking on or off.
    const levels =
      thinking?.values ?? (capabilities.includes("thinking") ? [true] : []);
    for (const agent of agents) {
      const level = think[agent];
      if (level === undefined) {
        if (thinking?.default !== undefined) {
          console.error(
            `${agent.toUpperCase()}_THINK is not set; using the model's default thinking level, ${thinking.default}`,
          );
        }
      } else if (level !== false && !levels.includes(level)) {
        throw new Error(
          `${agent.toUpperCase()}_THINK is not supported by the model. Available: ${[...new Set([false, ...levels])].join(", ")}`,
        );
      }
    }
  }

  async function isWarm() {
    const name = model.slice(model.lastIndexOf("/") + 1).includes(":")
      ? model
      : `${model}:latest`;
    return (await loadedModels(1000)).some(
      (loaded) => loaded.name === model || loaded.name === name,
    );
  }

  async function chat<T>(
    body: string,
    eventLimit: number,
    advice: string,
    onEvent: (event: unknown) => T | undefined,
  ) {
    const signal = AbortSignal.timeout(runTimeoutMs);
    try {
      const response = await postJson(`${origin}/api/chat`, body, signal);
      if (response.statusCode !== 200) await rejectResponse(response);
      return await readEvents(response, eventLimit, onEvent);
    } catch (error) {
      if (signal.aborted) {
        throw new JobError(
          "RUN_TIMEOUT",
          `Local inference timed out; ${advice}`,
        );
      }
      if (error instanceof JobError) throw error;
      if (error instanceof Error) {
        throw new JobError(
          "OLLAMA_ERROR",
          `Local inference did not complete successfully; ${advice}`,
        );
      }
      throw error;
    }
  }

  async function run(body: string) {
    let text = "";
    let bytes = 0;
    let truncated = false;
    return chat(
      body,
      reviewEventLimit,
      "check Ollama and restart the dedicated instance before resuming.",
      (json) => {
        const event = streamEvent.parse(json);
        if (!truncated) {
          for (const point of event.message.content) {
            const size = Buffer.byteLength(point);
            if (bytes + size > outputBytes) {
              truncated = true;
              break;
            }
            text += point;
            bytes += size;
          }
        }
        if (event.done_reason === "length") truncated = true;
        if (!event.done) return undefined;
        if (!text.trim()) throw new Error("Ollama returned no review");
        return { text, truncated };
      },
    );
  }

  async function runTurn(body: string): Promise<TurnResult> {
    let content = "";
    let thinking = "";
    let size = 0;
    const calls: ToolCall[] = [];
    return chat(
      body,
      turnBytes,
      "the worker resumes once Ollama confirms that the model is unloaded. If it stays draining, restart the dedicated Ollama instance and the worker.",
      (json) => {
        const event = turnEvent.parse(json);
        const { message } = event;
        size += Buffer.byteLength(JSON.stringify(message));
        if (size > turnBytes) throw new Error("Ollama turn is too large");
        content += message.content;
        thinking += message.thinking;
        // The final event can carry tool calls too.
        for (const { id, function: call } of message.tool_calls) {
          calls.push({ ...(id && { id }), ...call });
        }
        if (!event.done) return undefined;
        if (event.prompt_eval_count === undefined)
          throw new Error("Ollama returned no token count");
        return {
          message: {
            role: "assistant" as const,
            content,
            ...(thinking && { thinking }),
            ...(calls.length > 0 && { tool_calls: calls }),
          },
          truncated: event.done_reason === "length",
          tokens: {
            prompt: event.prompt_eval_count,
            output: event.eval_count,
            context_limit: contextTokens,
          },
        };
      },
    );
  }

  /**
   * Unloads the model and returns true once Ollama has stopped listing it.
   * Ollama does not list a model that is still loading, so an empty list proves
   * nothing unless the model was listed first.
   */
  async function unload() {
    const deadline = performance.now() + unloadTimeoutMs;
    let listed = false;
    while (performance.now() < deadline) {
      try {
        listed ||= (await loadedModels(2000)).length !== 0;
        if (!listed) return false;
        const response = await fetch(`${origin}/api/generate`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, keep_alive: 0 }),
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        });
        await response.body?.cancel();
        if (response.ok && (await loadedModels(2000)).length === 0) return true;
      } catch {
        // Ollama may be restarting; try again until the deadline.
      }
      await sleep(unloadPollMs);
    }
    return false;
  }

  return {
    prepare,
    prepareTurn,
    run,
    runTurn,
    checkUnloaded,
    checkModel,
    isWarm,
    unload,
  };
}
