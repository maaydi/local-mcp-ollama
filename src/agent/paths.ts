import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

/** An error whose message is safe and useful to return to the model. */
export class ToolError extends Error {}

const reserved =
  /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?:\..*)?$/i;

function isGitDirectory(segment: string) {
  return /^(?:\.git|git~\d+)$/i.test(segment);
}

function segmentsOf(path: string) {
  // The same rules apply on every platform, so a job behaves the same everywhere.
  if (path.length > 1024 || /[\u0000-\u001f:]/.test(path)) {
    throw new ToolError(
      "Invalid path. Use a path relative to the project root, without drive letters.",
    );
  }
  const segments = path.split(/[\\/]/);
  if (segments[0] === "" && segments.length > 1) {
    throw new ToolError("Use a path relative to the project root.");
  }
  const kept = segments.filter((segment) => segment !== "" && segment !== ".");
  for (const segment of kept) {
    if (segment === "..") {
      throw new ToolError("Paths cannot contain '..'.");
    }
    // Windows drops trailing dots and spaces, so ".git." would open ".git".
    if (/[. ]$/.test(segment) || reserved.test(segment)) {
      throw new ToolError("The path contains a name that is not allowed.");
    }
    if (isGitDirectory(segment)) {
      throw new ToolError("Git's internal files are not available.");
    }
  }
  return kept;
}

/**
 * Resolves a model-supplied path to an existing file or folder inside root.
 * Links are followed first, so what is checked is what will be opened.
 */
export async function resolveInside(root: string, path: string) {
  const segments = segmentsOf(path);
  const realRoot = await realpath(root);
  let absolute: string;
  try {
    absolute = await realpath(join(realRoot, ...segments));
  } catch {
    throw new ToolError(`No such file or folder: ${segments.join("/")}`);
  }
  const inside = relative(realRoot, absolute);
  const actual = inside === "" ? [] : inside.split(sep);
  if (isAbsolute(inside) || actual[0] === "..") {
    throw new ToolError("The path leads outside the project.");
  }
  if (actual.some(isGitDirectory)) {
    throw new ToolError("Git's internal files are not available.");
  }
  return { absolute, path: actual.join("/") };
}

/**
 * Resolves a model-supplied path that may not exist yet. The part that does exist
 * goes through resolveInside, so a link cannot lead a new file out of root.
 */
export async function resolveForWriting(root: string, path: string) {
  const segments = segmentsOf(path);
  let existing = segments.length;
  while (existing > 0) {
    try {
      // Unlike realpath, this also finds a link whose target is missing.
      await lstat(join(root, ...segments.slice(0, existing)));
      break;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      // Windows cannot read a link made in a container, but it does exist.
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw new ToolError("Part of this path cannot be accessed.");
      }
      existing--;
    }
  }
  const parent = await resolveInside(root, segments.slice(0, existing).join("/"));
  const added = segments.slice(existing);
  return {
    absolute: join(parent.absolute, ...added),
    path: [parent.path, ...added].filter(Boolean).join("/"),
    exists: added.length === 0,
  };
}
