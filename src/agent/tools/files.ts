import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { resolveInside, ToolError } from "../paths.js";
import { clip, defineTool, page } from "./tool.js";

const maxFileBytes = 5 * 1024 * 1024;
const maxWalkedFiles = 50_000;
const skipped = new Set([".git", "node_modules", ".venv"]);

export const path = z.string().describe("Path relative to the project root");
const folder = path.default(".");
// Small models often send numbers as text.
const offset = z.coerce
  .number()
  .int()
  .min(1)
  .default(1)
  .describe("First entry to return, counted from 1");

/** Lists files below a folder in a stable order. Links are neither listed nor followed. */
async function walk(root: string, start: string) {
  const files: string[] = [];
  const pending = [start];
  for (;;) {
    const current = pending.pop();
    if (current === undefined) return files;
    const entries = await readdir(join(root, current), { withFileTypes: true });
    for (const entry of entries) {
      if (skipped.has(entry.name.toLowerCase())) continue;
      const child = current === "" ? entry.name : `${current}/${entry.name}`;
      if (entry.isDirectory()) pending.push(child);
      else if (entry.isFile()) files.push(child);
      if (files.length > maxWalkedFiles) {
        throw new ToolError("Too many files. Choose a smaller folder.");
      }
    }
  }
}

async function filesBelow(root: string, given: string) {
  const target = await resolveInside(root, given);
  if ((await stat(target.absolute)).isFile()) return [target.path];
  const files = await walk(root, target.path);
  return files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Returns a file's lines, or undefined if it is binary. */
async function readLines(absolute: string) {
  const bytes = await readFile(absolute);
  if (bytes.subarray(0, 8000).includes(0)) return undefined;
  // TextDecoder also drops a leading byte order mark.
  const lines = new TextDecoder().decode(bytes).split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export const listFiles = defineTool(
  "list_files",
  "List the files in a folder and its subfolders.",
  z.object({ path: folder, offset }),
  async (root, args) => {
    const files = await filesBelow(root, args.path);
    return files.length === 0
      ? "The folder has no files."
      : page(files, args.offset, 500);
  },
);

/** onRead receives the path of each file the model has read. */
export const createReadFile = (onRead: (path: string) => void = () => {}) =>
  defineTool(
    "read_file",
    "Read a text file. Each line starts with its line number and a tab, which are not part of the file.",
    z.object({
      path,
      offset: offset.describe("First line to return, counted from 1"),
      limit: z.coerce
        .number()
        .int()
        .min(1)
        .max(1000)
        .default(400)
        .describe("Most lines to return"),
    }),
    async (root, args) => {
      const file = await resolveInside(root, args.path);
      const info = await stat(file.absolute);
      if (!info.isFile()) {
        throw new ToolError(`${file.path || "."} is a folder. Use list_files.`);
      }
      if (info.size > maxFileBytes) {
        throw new ToolError(`${file.path} is too large to read. Use search.`);
      }
      const lines = await readLines(file.absolute);
      if (!lines) throw new ToolError(`${file.path} is a binary file.`);
      const text =
        lines.length === 0
          ? "The file is empty."
          : page(
              lines.map((line, index) => `${index + 1}\t${clip(line, 2000)}`),
              args.offset,
              args.limit,
            );
      onRead(file.path);
      return text;
    },
  );

export const search = defineTool(
  "search",
  "Find lines that contain exact text. This is not a pattern search. Results are path:line: text.",
  z.object({
    // Plain text only: a pattern from the model could block this process.
    query: z
      .string()
      .min(1)
      .max(500)
      .regex(/^[^\r\n]*$/, "Search for one line at a time")
      .describe("Text to find within one line"),
    path: folder.describe("File or folder to search"),
    ignore_case: z.boolean().default(false),
    offset,
  }),
  async (root, args) => {
    const fold = (value: string) =>
      args.ignore_case ? value.toLowerCase() : value;
    const query = fold(args.query);
    const matches: string[] = [];
    let tooLarge = 0;
    let more = false;
    const wanted = args.offset + 1000;
    for (const name of await filesBelow(root, args.path)) {
      const absolute = join(root, name);
      if ((await stat(absolute)).size > maxFileBytes) {
        tooLarge++;
        continue;
      }
      const lines = (await readLines(absolute)) ?? [];
      for (const [index, line] of lines.entries()) {
        if (!fold(line).includes(query)) continue;
        matches.push(`${name}:${index + 1}: ${clip(line.trim(), 300)}`);
      }
      if (matches.length > wanted) {
        more = true;
        break;
      }
    }
    const notes = [
      ...(more ? ["[Search stopped early. Use more specific text.]"] : []),
      ...(tooLarge > 0 ? [`[${tooLarge} very large files not searched.]`] : []),
    ];
    const found =
      matches.length === 0 ? "No matches." : page(matches, args.offset, 100);
    return [found, ...notes].join("\n");
  },
);

export const readTools = [listFiles, createReadFile(), search];
