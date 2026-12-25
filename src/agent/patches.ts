import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  changes,
  hostId,
  JobError,
  jobId,
  type AppliedChanges,
  type JobChanges,
} from "../contracts.js";
import { changesDays, diffPageBytes } from "../limits.js";
import { saveChanges } from "./changes.js";
import type { JobCommands } from "./commands.js";
import { gitWith, withoutFilters } from "./git.js";
import { resolveForWriting } from "./paths.js";
import type { Copy } from "./workspace.js";
import type { Workspace } from "./workspaces.js";

const savedChanges = changes.extend({
  job_id: jobId,
  workspace: hostId,
  repository: z.string().min(1),
  applied_at: z.iso.datetime().optional(),
});
type SavedChanges = z.infer<typeof savedChanges>;

const notFound = () =>
  new JobError(
    "NOT_FOUND_OR_EXPIRED",
    "There are no saved changes for this job. Only Coder jobs have them, for a limited time.",
  );

/** Returns the part of the diff that starts at offset, ending at a line break if possible. */
function pageOf(diff: string, offset: number) {
  if (offset > 0 && offset >= diff.length) {
    throw new JobError("INVALID_INPUT", "The offset is past the end of the diff.");
  }
  let end = offset;
  let bytes = 0;
  // Iterating a string never splits a character that takes two code units.
  for (const point of diff.slice(offset, offset + diffPageBytes)) {
    bytes += Buffer.byteLength(point);
    if (bytes > diffPageBytes) break;
    end += point.length;
  }
  if (end >= diff.length) return { diff: diff.slice(offset) };
  const lineEnd = diff.lastIndexOf("\n", end - 1) + 1;
  if (lineEnd > offset) end = lineEnd;
  return { diff: diff.slice(offset, end), next_offset: end };
}

const readOrMissing = (path: string) =>
  readFile(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });

/** Remembers files as they are now. The returned function puts them back. */
async function backUp(paths: string[]) {
  const before = await Promise.all(
    paths.map(async (path) => {
      const content = await readOrMissing(path);
      return { path, content, mode: content && (await stat(path)).mode };
    }),
  );
  return async () => {
    for (const { path, content, mode } of before) {
      const now = await readOrMissing(path);
      if (content === undefined) {
        if (now !== undefined) await rm(path);
      } else if (now === undefined || !now.equals(content)) {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, content, { mode });
      }
    }
  };
}

/** Changes a repository's working tree to match a patch, or leaves it as it was. */
async function applyPatch(repository: string, files: string[], patch: string) {
  const targets: string[] = [];
  for (const path of files) {
    const target = await resolveForWriting(repository, path).catch(() => undefined);
    // Another path means that a folder is now a link, possibly to outside the project.
    if (target?.path.toLowerCase() !== path.toLowerCase()) {
      throw conflict([path]);
    }
    targets.push(target.absolute);
  }

  // The patch can contain a changed filter script, which must not run here.
  const settings = await withoutFilters(repository);
  const apply = (...options: string[]) =>
    gitWith(
      { ...settings, LC_ALL: "C" },
      repository,
      "apply",
      "--whitespace=nowarn",
      "--no-ignore-whitespace",
      ...options,
      patch,
    );
  try {
    await apply("--check");
  } catch (error) {
    const lines = String((error as { stderr?: unknown }).stderr).split(/\r?\n/);
    throw conflict(
      files.filter((path) =>
        lines.some((line) => line.startsWith(`error: ${path}: `)),
      ),
    );
  }

  const restore = await backUp(targets);
  try {
    await apply();
  } catch {
    try {
      await restore();
    } catch {
      throw new JobError(
        "APPLY_INCOMPLETE",
        "Applying failed partway and some files could not be restored. Check the project with git status and git diff.",
      );
    }
    throw new JobError(
      "APPLY_FAILED",
      "The changes could not be written, so every file was put back. Check that no program has these files locked, then try again.",
      true,
    );
  }
}

function conflict(files: string[]) {
  const where = files.length > 0 ? ` Conflicts: ${files.join(", ")}.` : "";
  return new JobError(
    "CHANGES_CONFLICT",
    `Nothing was changed, because the project no longer matches what the agent started from.${where} Submit the task again to work from the current files.`,
  );
}

/** Keeps finished changes on disk, so that they outlive the job record and a restart. */
export async function createPatchStore(
  dataDirectory: string,
  workspaces: Map<string, Workspace>,
) {
  const directory = join(dataDirectory, "changes");
  await mkdir(directory, { recursive: true });
  const patchOf = (id: string) => join(directory, `${id}.patch`);
  const recordOf = (id: string) => join(directory, `${id}.json`);
  let lastApply: Promise<unknown> = Promise.resolve();

  const write = (record: SavedChanges) =>
    writeFile(recordOf(record.job_id), JSON.stringify(record));

  async function find(id: string) {
    const text = (await readOrMissing(recordOf(jobId.parse(id))))?.toString();
    if (text === undefined) throw notFound();
    return savedChanges.parse(JSON.parse(text));
  }

  async function removeOld() {
    const oldest = Date.now() - changesDays * 24 * 60 * 60_000;
    for (const name of await readdir(directory)) {
      if (!jobId.safeParse(name.replace(/\.(?:json|patch)$/, "")).success) continue;
      const path = join(directory, name);
      if ((await stat(path)).mtimeMs < oldest) await rm(path, { force: true });
    }
  }

  async function apply(id: string): Promise<AppliedChanges> {
    const record = await find(id);
    const { job_id, workspace, repository, files, applied_at } = record;
    if (applied_at) {
      throw new JobError(
        "ALREADY_APPLIED",
        `These changes were already applied at ${applied_at}. Nothing was changed now.`,
      );
    }
    if (files.length === 0) {
      throw new JobError("NO_CHANGES", "This job did not change any files.");
    }
    const entry = workspaces.get(workspace);
    if (entry?.path !== repository || !entry.agents.includes("coder")) {
      throw new JobError(
        "UNKNOWN_WORKSPACE",
        "The project of this job is no longer registered for Coder.",
      );
    }
    if (!(await readOrMissing(patchOf(id)))) throw notFound();
    await applyPatch(
      repository,
      files.map(({ path }) => path),
      patchOf(id),
    );
    const applied = { job_id, workspace, applied_at: new Date().toISOString(), files };
    await write({ ...record, ...applied });
    console.error(
      JSON.stringify({ event: "changes_applied", job_id, files: files.length }),
    );
    return applied;
  }

  await removeOld();
  return {
    /** Saves what changed in a copy since start, as returned by recordFiles. */
    async save(
      job: { job_id: string; workspace: string },
      repository: string,
      copy: Copy,
      start: string,
      commands?: JobCommands,
    ) {
      await removeOld();
      const saved = await saveChanges(
        repository,
        copy,
        start,
        patchOf(job.job_id),
        commands,
      );
      await write({
        job_id: job.job_id,
        workspace: job.workspace,
        repository,
        ...saved,
      });
      return saved;
    },
    async read(id: string, offset = 0): Promise<JobChanges> {
      const { repository: _, ...record } = await find(id);
      const patch = await readOrMissing(patchOf(id));
      if (!patch && record.files.length > 0) throw notFound();
      return { ...record, ...pageOf(patch?.toString() ?? "", offset) };
    },
    /** Applies one job at a time, so that two requests cannot apply the same changes. */
    apply(id: string) {
      const result = lastApply.then(() => apply(id));
      lastApply = result.catch(() => {});
      return result;
    },
  };
}
export type PatchStore = Awaited<ReturnType<typeof createPatchStore>>;
