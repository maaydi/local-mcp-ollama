import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Runs git without hooks, prompts, or GIT_* settings inherited from the environment. */
export function git(cwd: string, ...args: string[]) {
  return gitWith({}, cwd, ...args);
}

/** As git, with extra environment variables such as GIT_INDEX_FILE. */
export async function gitWith(
  extra: Record<string, string>,
  cwd: string,
  ...args: string[]
) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)),
  );
  const { stdout } = await run(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.longpaths=true",
      ...args,
    ],
    {
      cwd,
      env: { ...env, ...extra, GIT_TERMINAL_PROMPT: "0" },
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120_000,
      windowsHide: true,
    },
  );
  return stdout;
}

/**
 * Settings for gitWith that switch off the repository's filter programs, such as
 * Git LFS. A filter can be a script inside the project, which an agent could change.
 */
export async function withoutFilters(repository: string) {
  const names = await git(repository, "config", "--list", "--name-only", "-z");
  const filters = new Set(
    names
      .split("\0")
      .flatMap((name) => /^filter\.(.+)\.[^.]+$/s.exec(name)?.[1] ?? []),
  );
  const settings = Array.from(filters, (filter) => [
    [`filter.${filter}.clean`, ""],
    [`filter.${filter}.smudge`, ""],
    [`filter.${filter}.process`, ""],
    [`filter.${filter}.required`, "false"],
  ]).flat();
  return Object.fromEntries([
    ["GIT_CONFIG_COUNT", String(settings.length)],
    ...settings.flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ]) as Record<string, string>;
}
