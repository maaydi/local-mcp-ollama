import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { resolveForWriting, resolveInside, ToolError } from "../paths.js";
import { createReadFile, listFiles, path, search } from "./files.js";
import { defineTool, type AgentTool } from "./tool.js";

const toLf = (text: string) => text.replaceAll("\r\n", "\n");
const firstEol = (text: string) => /\r?\n/.exec(text)?.[0];
const lineCount = (text: string) =>
  text === "" ? 0 : text.replace(/\n$/, "").split("\n").length;

async function requireFile(file: { absolute: string; path: string }) {
  if (!(await stat(file.absolute)).isFile()) {
    throw new ToolError(`${file.path || "."} is a folder, not a file.`);
  }
}

/** Decodes a file so that encoding the result gives back the same bytes. */
async function readExact(file: { absolute: string; path: string }) {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      await readFile(file.absolute),
    );
  } catch {
    throw new ToolError(`${file.path} is not UTF-8 text and cannot be changed.`);
  }
}

/** Finds every place where text occurs, whichever line endings the file uses. */
function occurrences(content: string, text: string) {
  const pattern = toLf(text)
    .split("\n")
    .map((line) => line.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"))
    .join("\\r?\\n");
  const finder = new RegExp(pattern, "g");
  const found: { start: number; text: string }[] = [];
  for (let match; (match = finder.exec(content)); ) {
    found.push({ start: match.index, text: match[0] });
    // Overlapping places are ambiguous too, but \r\n and its \n are one place.
    finder.lastIndex = match.index + (match[0].startsWith("\r\n") ? 2 : 1);
  }
  return found;
}

/** The Coder's tools for one job. They share a record of the files the model has read. */
export function createCoderTools(): AgentTool[] {
  const read = new Set<string>();
  function requireRead(file: string) {
    if (!read.has(file)) {
      throw new ToolError(`Read ${file} with read_file before you change it.`);
    }
  }

  const editFile = defineTool(
    "edit_file",
    "Replace one piece of text in a file you have read. old_text must occur exactly once.",
    z.object({
      path,
      old_text: z
        .string()
        .min(1)
        .describe(
          "Text to replace, copied exactly with its indentation but without line numbers",
        ),
      new_text: z.string().describe("Text to put in its place"),
    }),
    async (root, args) => {
      const file = await resolveInside(root, args.path);
      await requireFile(file);
      requireRead(file.path);
      const content = await readExact(file);
      const lineAt = (index: number) =>
        content.slice(0, index).split("\n").length;
      const [match, ...others] = occurrences(content, args.old_text);
      if (!match) {
        throw new ToolError(
          "old_text was not found. Copy it exactly from read_file, without the line numbers.",
        );
      }
      if (others.length > 0) {
        const lines = [match, ...others.slice(0, 9)].map(({ start }) =>
          lineAt(start),
        );
        throw new ToolError(
          `old_text occurs ${others.length + 1} times, including at line ${lines.join(", ")}. Include more of the surrounding lines.`,
        );
      }
      const eol = firstEol(match.text) ?? firstEol(content) ?? "\n";
      const replacement = toLf(args.new_text).replaceAll("\n", eol);
      if (replacement === match.text) {
        throw new ToolError("old_text and new_text are the same.");
      }
      await writeFile(
        file.absolute,
        content.slice(0, match.start) +
          replacement +
          content.slice(match.start + match.text.length),
      );
      return `Edited ${file.path} at line ${lineAt(match.start)}.`;
    },
  );

  const writeFileTool = defineTool(
    "write_file",
    "Create a file, or replace the whole content of a file you have read. To change part of a file, use edit_file.",
    z.object({
      path,
      content: z.string().describe("The complete content of the file"),
    }),
    async (root, args) => {
      const file = await resolveForWriting(root, args.path);
      const content = toLf(args.content);
      if (!file.exists) {
        try {
          await mkdir(dirname(file.absolute), { recursive: true });
        } catch {
          throw new ToolError("Cannot create this folder. Check that no part of the path is a file.");
        }
        await writeFile(file.absolute, content, { flag: "wx" });
        read.add(file.path);
        return `Created ${file.path} with ${lineCount(content)} lines.`;
      }
      await requireFile(file);
      requireRead(file.path);
      const before = await readExact(file);
      const mark = before.startsWith("\ufeff") ? "\ufeff" : "";
      const after =
        mark +
        content
          .replace(/^\ufeff/, "")
          .replaceAll("\n", firstEol(before) ?? "\n");
      if (after === before) {
        throw new ToolError(`${file.path} already has this content.`);
      }
      await writeFile(file.absolute, after);
      // Both counts, so that the model notices when it dropped the rest of a file.
      return `Replaced ${file.path}: ${lineCount(before)} lines before, ${lineCount(after)} now.`;
    },
  );

  const deleteFile = defineTool(
    "delete_file",
    "Delete one file.",
    z.object({ path }),
    async (root, args) => {
      const file = await resolveInside(root, args.path);
      await requireFile(file);
      await rm(file.absolute);
      read.delete(file.path);
      return `Deleted ${file.path}.`;
    },
  );

  return [
    listFiles,
    createReadFile((file) => read.add(file)),
    search,
    { ...editFile, modifies: true },
    { ...writeFileTool, modifies: true },
    { ...deleteFile, modifies: true },
  ];
}
