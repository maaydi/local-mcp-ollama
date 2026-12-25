import { readFile } from "node:fs/promises";
import { createAgentRunner } from "../agent/runner.js";
import { createCopies, defaultDataDirectory } from "../agent/workspace.js";
import { loadWorkspaces } from "../agent/workspaces.js";
import { readDispatcherConfig } from "../config.js";
import { createDispatcher } from "./server.js";

const config = readDispatcherConfig();

async function loadAgents(file: string) {
  const workspaces = await loadWorkspaces(file);
  const copies = await createCopies(
    config.DISPATCHER_DATA_DIR ?? defaultDataDirectory(),
    Array.from(workspaces.values(), ({ path }) => path),
  );
  const removed = await copies.removeStale();
  console.error(
    `Loaded ${workspaces.size} workspaces; removed ${removed} old copies`,
  );
  const explorer = await readFile(
    new URL("../../config/agents/explorer.md", import.meta.url),
    "utf8",
  );
  return createAgentRunner(workspaces, copies, { explorer });
}

const agents = config.DISPATCHER_WORKSPACES_FILE
  ? await loadAgents(config.DISPATCHER_WORKSPACES_FILE)
  : undefined;
const { listen } = createDispatcher(config, undefined, agents);
const address = await listen();
console.error(`Dispatcher listening at ${address}`);
