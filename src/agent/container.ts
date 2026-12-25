import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify, stripVTControlCharacters } from "node:util";
import type { CommandRun } from "../contracts.js";
import {
  containerCpus,
  containerMemoryMb,
  containerPids,
  toolOutputBytes,
} from "../limits.js";
import { clip } from "./tools/tool.js";
import { isRunning } from "./workspace.js";

const execute = promisify(execFile);
const pidLabel = "local-mcp-ollama.pid";
const controlTimeoutMs = 30_000;
const detachTimeoutMs = 10_000;

export interface ContainerJob {
  /** The isolated copy: the only host folder the container can see. */
  root: string;
  image: string;
  command: string[];
  timeoutMs: number;
  /** Stops the container and makes run throw. */
  signal: AbortSignal;
  /** Only for setup, which runs before the model has written anything. */
  network?: boolean;
}
export type ContainerResult = Pick<CommandRun, "exit_code" | "problem"> & {
  output: string;
  seconds: number;
};
export type Containers = ReturnType<typeof createContainers>;

/** Keeps the start and the end of a stream, however much is written to it. */
export function collectOutput(limit: number) {
  const startLimit = Math.floor(limit / 4);
  // Errors and test summaries are mostly at the end.
  const endLimit = limit - startLimit;
  let start = Buffer.alloc(0);
  let end = Buffer.alloc(0);
  let total = 0;

  function clean(text: string) {
    return stripVTControlCharacters(text)
      .replaceAll("\r\n", "\n")
      .split("\n")
      .map((line) =>
        clip(
          line
            // A progress bar rewrites its line; only the last version matters.
            .slice(line.lastIndexOf("\r") + 1)
            .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ""),
          2000,
        ),
      )
      .join("\n")
      .trimEnd();
  }

  return {
    add(chunk: Buffer) {
      total += chunk.length;
      const room = startLimit - start.length;
      if (room > 0) start = Buffer.concat([start, chunk.subarray(0, room)]);
      const rest = chunk.subarray(Math.max(0, room));
      // Cut only now and then, because each cut copies the buffer.
      end = Buffer.concat([end, rest]);
      if (end.length > 4 * endLimit) end = Buffer.from(end.subarray(-endLimit));
    },
    text() {
      if (total <= limit) return clean(Buffer.concat([start, end]).toString());
      const first = start.toString();
      const last = end.subarray(-endLimit).toString();
      // Whole lines only, unless the output is one long line.
      const firstEnd = first.lastIndexOf("\n") + 1 || first.length;
      const lastStart = last.indexOf("\n") + 1;
      return [
        clean(first.slice(0, firstEnd)),
        `[About ${total - limit} bytes of output left out here.]`,
        clean(last.slice(lastStart)),
      ].join("\n");
    },
  };
}

/** Runs commands in throwaway Docker containers. Never runs anything on the host itself. */
export function createContainers(program = "docker") {
  async function docker(...args: string[]) {
    const { stdout } = await execute(program, args, {
      timeout: controlTimeoutMs,
      windowsHide: true,
    });
    return stdout.trim();
  }

  /** Kills and removes a container. Succeeds if it does not exist. */
  async function remove(name: string) {
    for (let attempt = 1; ; attempt++) {
      try {
        await docker("rm", "--force", "--volumes", name);
        return;
      } catch (error) {
        if (/no such container/i.test(String(error))) return;
        if (attempt === 3) {
          // The next dispatcher start tries again.
          console.error(
            JSON.stringify({ event: "container_cleanup_failed", name }),
          );
          return;
        }
        await sleep(1000);
      }
    }
  }

  async function create(name: string, job: ContainerJob) {
    const [entrypoint = "", ...args] = job.command;
    // Files in the copy must stay removable for the dispatcher's own user on Linux.
    const user = process.getuid?.() || 1000;
    const group = process.getgid?.() || 1000;
    await docker(
      "create",
      `--name=${name}`,
      `--label=${pidLabel}=${process.pid}`,
      "--pull=never",
      "--init",
      // Docker would otherwise keep a copy of the output on disk.
      "--log-driver=none",
      `--network=${job.network ? "bridge" : "none"}`,
      `--user=${user}:${group}`,
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--read-only",
      "--tmpfs=/tmp:rw,exec,nosuid,nodev",
      `--memory=${containerMemoryMb}m`,
      `--memory-swap=${containerMemoryMb}m`,
      `--cpus=${containerCpus}`,
      `--pids-limit=${containerPids}`,
      "--env=HOME=/tmp",
      // Test runners otherwise wait for file changes instead of ending.
      "--env=CI=true",
      "--env=NO_COLOR=1",
      // Quoted as CSV, because a path can contain a comma.
      `--mount=type=bind,"source=${job.root.replaceAll('"', '""')}",target=/workspace`,
      "--workdir=/workspace",
      `--entrypoint=${entrypoint}`,
      job.image,
      ...args,
    );
  }

  return {
    /** Explains why commands cannot run in this image, or returns undefined if they can. */
    async unavailable(image: string) {
      try {
        const os = await docker("image", "inspect", "--format={{.Os}}", image);
        return os === "linux"
          ? undefined
          : `The image ${image} is not a Linux image.`;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return "Docker is not installed, or not on the dispatcher's PATH.";
        }
        return /no such image/i.test(String(error))
          ? `The image ${image} is not on this computer. Run: docker pull ${image}`
          : "Docker is not running or does not respond.";
      }
    },

    /** Runs one command to its end. Throws only if signal stops it. */
    async run(job: ContainerJob): Promise<ContainerResult> {
      const { signal } = job;
      const name = `local-mcp-ollama-${randomUUID()}`;
      const output = collectOutput(toolOutputBytes);
      const started = performance.now();
      const result = (
        exit_code: number | null,
        problem?: ContainerResult["problem"],
      ) => ({
        exit_code,
        ...(problem && { problem }),
        output: output.text(),
        seconds: Math.round((performance.now() - started) / 1000),
      });
      signal.throwIfAborted();
      try {
        await create(name, job);
        signal.throwIfAborted();
        const timedOut = await attach(name, job, output.add);
        signal.throwIfAborted();
        if (timedOut) return result(null, "timed_out");
        const state = JSON.parse(
          await docker("inspect", "--format={{json .State}}", name),
        ) as { ExitCode: number; OOMKilled: boolean; StartedAt: string };
        // Docker's "never": the program does not exist, or the copy cannot be mounted.
        if (state.StartedAt.startsWith("0001-")) return result(null, "not_run");
        return result(
          state.ExitCode,
          state.OOMKilled ? "out_of_memory" : undefined,
        );
      } catch {
        signal.throwIfAborted();
        return result(null, "not_run");
      } finally {
        await remove(name);
      }
    },

    /** Removes containers left by a dispatcher that is no longer running. */
    async removeStale() {
      let listed: string;
      try {
        listed = await docker(
          "ps",
          "--all",
          `--filter=label=${pidLabel}`,
          `--format={{.ID}} {{.Label "${pidLabel}"}}`,
        );
      } catch {
        return 0; // Without Docker, nothing of ours is running.
      }
      let removed = 0;
      for (const line of listed.split("\n").filter(Boolean)) {
        const [id = "", pid] = line.trim().split(" ");
        if (isRunning(Number(pid))) continue;
        await remove(id);
        removed++;
      }
      return removed;
    },
  };

  /** Starts a container and passes on its output. Returns whether the time limit stopped it. */
  async function attach(
    name: string,
    { timeoutMs, signal }: ContainerJob,
    onOutput: (chunk: Buffer) => void,
  ) {
    const client = spawn(program, ["start", "--attach", name], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    client.stdout.on("data", onOutput);
    client.stderr.on("data", onOutput);
    let timedOut = false;
    let detach: NodeJS.Timeout | undefined;
    const stop = () => {
      void remove(name).then(() => {
        // Normally the client ends with its container.
        if (client.exitCode === null)
          detach = setTimeout(() => client.kill(), detachTimeoutMs).unref();
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    signal.addEventListener("abort", stop, { once: true });
    try {
      await new Promise((resolve, reject) => {
        client.once("error", reject);
        client.once("close", resolve);
      });
      return timedOut;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      clearTimeout(detach);
    }
  }
}
