import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  JobError,
  type ChangedFile,
  type Changes,
  type CommandReport,
} from "../contracts.js";
import type { JobCommands } from "./commands.js";
import { git, gitWith, withoutFilters } from "./git.js";
import { resolveInside } from "./paths.js";
import type { Copy } from "./workspace.js";

const ignoredLimit = 50;
const linkModes = new Set(["120000", "160000"]);

// Files that can run code before anyone runs the changed program on purpose.
const sensitive: [pattern: RegExp, warning: string][] = [
  [
    /(?:^|\/)(?:(?:\.github|\.gitlab|\.circleci|\.buildkite|\.husky|\.githooks)\/|(?:\.gitlab-ci\.yml|\.travis\.yml|azure-pipelines[^/]*\.ya?ml|bitbucket-pipelines\.yml|jenkinsfile|\.pre-commit-config\.yaml|lefthook\.ya?ml)$)/i,
    "Can run code in CI or in a git hook.",
  ],
  [
    /(?:^|\/)(?:(?:\.vscode|\.idea|\.vs|\.run|\.devcontainer|\.claude|\.cursor)\/|(?:\.devcontainer\.json|\.mcp\.json|\.envrc|[^/]+\.code-workspace)$)/i,
    "Can run code when the project is opened in an IDE or by an AI agent.",
  ],
  [
    /(?:^|\/)(?:(?:\.yarn|\.mvn|gradle|buildSrc)\/|(?:package\.json|\.npmrc|\.yarnrc(?:\.yml)?|\.pnpmfile\.cjs|pnpm-workspace\.yaml|binding\.gyp|makefile|justfile|taskfile\.ya?ml|pyproject\.toml|setup\.(?:py|cfg)|conftest\.py|pom\.xml|mvnw(?:\.cmd)?|gradlew(?:\.bat)?|[^/]+\.gradle(?:\.kts)?|gradle\.properties|build\.rs|composer\.json|[^/]+\.(?:cs|fs|vb)proj|directory\.build\.(?:props|targets))$)/i,
    "Can run code when packages are installed, or when the project is built or tested.",
  ],
  [
    /(?:^|\/)\.git(?:attributes|modules)$/i,
    "Changes how git treats files in this project.",
  ],
];

type Run = (...args: string[]) => Promise<string>;
const fields = (output: string) => output.split("\0").filter(Boolean);

function unsupported(path: string) {
  return new JobError(
    "CHANGES_UNSUPPORTED",
    `The changes include a link, a submodule, or a path that is not allowed: ${path}`,
  );
}

/**
 * Records the files in a copy as a git tree and passes it to use. Every path is
 * explicit and attributes come from the snapshot, so that nothing in the copy can
 * redirect git, make it run a program, or hide a change from the diff.
 */
async function withTree<T>(
  repository: string,
  copy: Copy,
  use: (tree: string, run: Run, compareTrees: Run) => Promise<T>,
) {
  const directory = await mkdtemp(join(tmpdir(), "local-mcp-ollama-"));
  try {
    const gitDirectory = (
      await git(repository, "rev-parse", "--absolute-git-dir")
    ).trim();
    const settings = await withoutFilters(repository);
    const withIndex =
      (name: string): Run =>
      (...args) =>
        gitWith(
          { ...settings, GIT_INDEX_FILE: join(directory, name) },
          repository,
          `--git-dir=${gitDirectory}`,
          `--work-tree=${copy.root}`,
          `--attr-source=${copy.base}`,
          "-c",
          "core.safecrlf=false",
          ...args,
        );
    const run = withIndex("index");
    await run("read-tree", copy.base);
    // Submodules are empty in a copy. If one is not, git would run inside it with
    // the settings stored there.
    for (const entry of fields(await run("ls-files", "--stage", "-z"))) {
      if (!entry.startsWith("160000 ")) continue;
      const path = entry.slice(entry.indexOf("\t") + 1);
      const content = await readdir(join(copy.root, path)).catch(() => []);
      if (content.length > 0) throw unsupported(path);
    }
    await run("add", "--all");
    const tree = (await run("write-tree")).trim();
    // When the index says that a file on disk matches, git may read that file instead
    // of the tree, and here it would read the user's own file. This index is empty.
    return await use(tree, run, withIndex("empty"));
  } catch (error) {
    if (error instanceof JobError) throw error;
    throw new JobError(
      "CHANGES_UNAVAILABLE",
      "Cannot read the changes from the isolated copy.",
    );
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** Records a copy's files. Call it before the agent starts, and pass the result to saveChanges. */
export function recordFiles(repository: string, copy: Copy) {
  return withTree(repository, copy, async (tree) => tree);
}

/** Lists new files that git ignores. A folder with only such files is one entry, ending with a slash. */
async function ignoredFiles(run: Run) {
  return fields(
    await run(
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--directory",
      "-z",
    ),
  );
}
export function listIgnored(repository: string, copy: Copy) {
  return withTree(repository, copy, (_tree, run) => ignoredFiles(run));
}

/** Compares each run with the job's final files, so that an old pass cannot look current. */
function reportCommands(
  { runs, unavailable }: Pick<JobCommands, "runs" | "unavailable">,
  finalTree: string,
): CommandReport {
  return {
    commands: runs.map(({ tree, ...run }) => ({
      ...run,
      files_changed_since: tree !== finalTree,
    })),
    ...(unavailable && { commands_unavailable: unavailable }),
  };
}

/**
 * Writes everything that changed since start to patchFile, and lists the changed
 * files. Writes no patch if nothing changed or if a change is not supported.
 */
export function saveChanges(
  repository: string,
  copy: Copy,
  start: string,
  patchFile: string,
  commands?: JobCommands,
): Promise<Changes> {
  return withTree(repository, copy, async (end, run, compareTrees) => {
    const compare = (...options: string[]) =>
      compareTrees("diff-tree", "-r", "--no-renames", ...options, start, end);

    const binary = new Set(
      fields(await compare("--numstat", "-z"))
        .filter((entry) => entry.startsWith("-\t-\t"))
        .map((entry) => entry.slice(4)),
    );
    const files: ChangedFile[] = [];
    const raw = fields(await compare("--raw", "-z"));
    for (let index = 0; index < raw.length; index += 2) {
      const [oldMode = "", newMode = "", , , status] = raw[index]!
        .slice(1)
        .split(" ");
      const path = raw[index + 1]!;
      if (linkModes.has(oldMode) || linkModes.has(newMode)) {
        throw unsupported(path);
      }
      if (status !== "D") await requirePlainPath(copy.root, path);
      const warnings = sensitive
        .filter(([pattern]) => pattern.test(path))
        .map(([, warning]) => warning);
      if (binary.has(path)) {
        warnings.push("Binary file: the diff does not show what changed.");
      }
      files.push({
        path,
        change:
          status === "A" ? "added" : status === "D" ? "deleted" : "modified",
        ...(warnings.length > 0 && { warnings }),
      });
    }

    const installed = new Set(commands?.installed);
    const ignored = (await ignoredFiles(run)).filter(
      (path) => !installed.has(path),
    );
    if (files.length > 0) {
      await mkdir(dirname(patchFile), { recursive: true });
      // Git writes the file itself, because a patch is not always valid UTF-8.
      await compare(
        "--patch",
        "--binary",
        "--full-index",
        "--no-ext-diff",
        "--no-textconv",
        `--output=${patchFile}`,
      );
    }
    return {
      files,
      ignored: { files: ignored.slice(0, ignoredLimit), total: ignored.length },
      ...(commands && reportCommands(commands, end)),
    };
  });
}

/** Rejects a file that git reached through a linked folder, which Windows allows. */
async function requirePlainPath(root: string, path: string) {
  let actual: string;
  try {
    actual = (await resolveInside(root, path)).path;
  } catch {
    throw unsupported(path);
  }
  // Git keeps the old spelling when only the case of a name changes.
  if (actual.toLowerCase() !== path.toLowerCase()) throw unsupported(path);
}
