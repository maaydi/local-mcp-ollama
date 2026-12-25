import { readFile } from "node:fs/promises";
import { createPatchStore } from "../agent/patches.js";
import { createAgentRunner } from "../agent/runner.js";
import { createCopies, defaultDataDirectory } from "../agent/workspace.js";
import { loadWorkspaces } from "../agent/workspaces.js";
import { readDispatcherConfig } from "../config.js";
import { createDispatcher } from "./server.js";

const config = readDispatcherConfig();

async function loadAgents(file: string) {
  const workspaces = await loadWorkspaces(file);
  const dataDirectory = config.DISPATCHER_DATA_DIR ?? defaultDataDirectory();
  const copies = await createCopies(
    dataDirectory,
    Array.from(workspaces.values(), ({ path }) => path),
  );
  const removed = await copies.removeStale();
  console.error(
    `Loaded ${workspaces.size} workspaces; removed ${removed} old copies`,
  );
  const instructions = (agent: string) =>
    readFile(
      new URL(`../../config/agents/${agent}.md`, import.meta.url),
      "utf8",
    );
  return createAgentRunner(
    workspaces,
    copies,
    await createPatchStore(dataDirectory, workspaces),
    { explorer: await instructions("explorer"), coder: await instructions("coder") },
  );
}

const agents = config.DISPATCHER_WORKSPACES_FILE
  ? await loadAgents(config.DISPATCHER_WORKSPACES_FILE)
  : undefined;
const { listen } = createDispatcher(config, undefined, agents);
const address = await listen();
console.error(`Dispatcher listening at ${address}`);
