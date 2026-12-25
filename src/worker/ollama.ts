import { request as httpRequest, type IncomingMessage } from "node:http";
import { z } from "zod";
import { JobError, type RunRequest } from "../contracts.js";
import {
  contextTokens,
  outputBytes,
  outputTokens,
  runTimeoutMs,
} from "../limits.js";

const templateReserve = 1024;
const streamEvent = z.object({
  done: z.boolean(),
  done_reason: z.string().optional(),
  message: z.object({ content: z.string() }),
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

export function createOllama(
  port: number,
  model: string,
  instructions: string,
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
      options: { num_ctx: contextTokens, num_predict: outputTokens },
      messages: [
        { role: "system", content: instructions },
        { role: "user", content: user },
      ],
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

  async function isWarm() {
    const name = model.slice(model.lastIndexOf("/") + 1).includes(":")
      ? model
      : `${model}:latest`;
    return (await loadedModels(1000)).some(
      (loaded) => loaded.name === model || loaded.name === name,
    );
  }

  async function run(body: string) {
    const signal = AbortSignal.timeout(runTimeoutMs);
    try {
      const response = await postJson(`${origin}/api/chat`, body, signal);
      if (response.statusCode !== 200) {
        response.destroy();
        throw new Error("Ollama rejected the request");
      }

      const decoder = new TextDecoder("utf-8", { fatal: true });
      let pending = "";
      let text = "";
      let bytes = 0;
      let truncated = false;
      function consume(line: string) {
        if (line.length === 0) return false;
        if (line.length > 64 * 1024)
          throw new Error("Ollama event exceeds the size limit");
        const event = streamEvent.parse(JSON.parse(line));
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
        return event.done;
      }

      for await (const chunk of response) {
        const lines = (pending + decoder.decode(chunk, { stream: true })).split(
          "\n",
        );
        pending = lines.pop() ?? "";
        for (const line of lines) {
          if (consume(line.trim())) return finish();
        }
        if (pending.length > 64 * 1024)
          throw new Error("Ollama event exceeds the size limit");
      }
      if (consume((pending + decoder.decode()).trim())) return finish();
      throw new Error("Ollama stream ended without a terminal event");

      function finish() {
        if (!text.trim()) throw new Error("Ollama returned no review");
        return { text, truncated };
      }
    } catch (error) {
      if (signal.aborted) {
        throw new JobError(
          "RUN_TIMEOUT",
          "Local inference timed out; restart the dedicated Ollama instance before resuming.",
        );
      }
      if (error instanceof Error) {
        throw new JobError(
          "OLLAMA_ERROR",
          "Local inference did not complete successfully; check Ollama and restart the dedicated instance before resuming.",
        );
      }
      throw error;
    }
  }

  return { prepare, run, checkUnloaded, isWarm };
}
