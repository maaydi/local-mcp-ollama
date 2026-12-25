import { mkdir, readdir, readFile, realpath, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { JobError, jobId } from "../contracts.js";
import { git, gitWith, withoutFilters } from "./git.js";

const untrackedLimit = 50;
const manifest = z.strictObject({
  job_id: jobId,
  repository: z.string().min(1),
  pid: z.number().int().positive(),
});

export function defaultDataDirectory() {
  const base =
    process.platform === "win32"
      ? (process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"))
      : (process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"));
  return join(base, "local-mcp-ollama");
}

function contains(parent: string, child: string) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path.split(sep)[0] !== "..";
}

export function isRunning(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Removes the links below a folder, never what they lead to. On Windows, a container's
 * link to a folder can only be removed as a folder, which rm does not try.
 */
async function removeLinks(folder: string) {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) await removeLinks(path);
    else if (entry.isSymbolicLink()) {
      await unlink(path)
        .catch(() => rmdir(path))
        .catch(() => {});
    }
  }
}

export interface Copy {
  root: string;
  /** The snapshot commit the copy started from. */
  base: string;
  /** Files the copy lacks because git does not track them. Ignored files are not listed. */
  untracked: { files: string[]; total: number };
}

/** Manages isolated copies: detached git worktrees in a folder of our own. */
export async function createCopies(
  dataDirectory: string,
  repositories: Iterable<string>,
) {
  await mkdir(join(dataDirectory, "copies"), { recursive: true });
  const directory = await realpath(join(dataDirectory, "copies"));
  for (const repository of repositories) {
    if (contains(repository, directory)) {
      throw new Error("The data directory must be outside every workspace");
    }
  }
  const rootOf = (id: string) => join(directory, id);
  const manifestOf = (id: string) => join(directory, `${id}.json`);
  const lastSnapshots = new Map<string, Promise<unknown>>();

  /**
   * Returns a commit with the current state of all tracked files. Takes one snapshot of
   * a repository at a time, because git fails if another process has locked the index.
   */
  function takeSnapshot(repository: string) {
    const previous = lastSnapshots.get(repository) ?? Promise.resolve();
    const result = previous.then(async () => {
      // Without this, stash fails if a file was saved again with the same content.
      await git(repository, "update-index", "-q", "--refresh");
      // Records uncommitted changes to tracked files without touching them or the stash list.
      const snapshot = (await git(repository, "stash", "create")).trim();
      return snapshot || (await git(repository, "rev-parse", "HEAD")).trim();
    });
    lastSnapshots.set(repository, result.catch(() => {}));
    return result;
  }

  async function discard(id: string, repository: string) {
    // Delete the files first. Git then only has to drop its own record, and a
    // changed .git file in the copy cannot redirect it.
    if (process.platform === "win32") await removeLinks(rootOf(id));
    await rm(rootOf(id), { recursive: true, force: true, maxRetries: 5 });
    try {
      await git(repository, "worktree", "remove", "--force", rootOf(id));
    } catch {
      // Already gone from git, or the repository was moved. Nothing of ours is left.
    }
    await rm(manifestOf(id), { force: true });
  }

  return {
    async create(id: string, repository: string): Promise<Copy> {
      jobId.parse(id);
      await writeFile(
        manifestOf(id),
        JSON.stringify({ job_id: id, repository, pid: process.pid }),
        { flag: "wx" },
      );
      try {
        const base = await takeSnapshot(repository);
        await gitWith(
          await withoutFilters(repository),
          repository,
          "worktree",
          "add",
          "--detach",
          rootOf(id),
          base,
        );
        const others = (
          await git(
            repository,
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
          )
        )
          .split("\0")
          .filter(Boolean);
        return {
          root: rootOf(id),
          base,
          untracked: {
            files: others.slice(0, untrackedLimit),
            total: others.length,
          },
        };
      } catch {
        await discard(id, repository);
        throw new JobError(
          "WORKSPACE_UNAVAILABLE",
          "Cannot copy the workspace. Check that it has no unresolved merge and enough disk space.",
        );
      }
    },
    remove: discard,
    /** Removes copies left by a dispatcher that is no longer running. Other files are left alone. */
    async removeStale() {
      let removed = 0;
      for (const name of await readdir(directory)) {
        const id = jobId.safeParse(name.replace(/\.json$/, ""));
        if (!name.endsWith(".json") || !id.success) continue;
        let json: unknown;
        try {
          json = JSON.parse(await readFile(join(directory, name), "utf8"));
        } catch {
          continue;
        }
        const entry = manifest.safeParse(json);
        if (!entry.success || entry.data.job_id !== id.data) continue;
        if (isRunning(entry.data.pid)) continue;
        await discard(id.data, entry.data.repository);
        removed++;
      }
      return removed;
    },
  };
}
