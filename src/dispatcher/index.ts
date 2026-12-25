import { createCopies, defaultDataDirectory } from "../agent/workspace.js";
import { loadWorkspaces } from "../agent/workspaces.js";
import { readDispatcherConfig } from "../config.js";
import { createDispatcher } from "./server.js";

const config = readDispatcherConfig();
const workspaces = config.DISPATCHER_WORKSPACES_FILE
  ? await loadWorkspaces(config.DISPATCHER_WORKSPACES_FILE)
  : undefined;
const { listen } = createDispatcher(config);
const address = await listen();
console.error(`Dispatcher listening at ${address}`);
if (workspaces) {
  const copies = await createCopies(
    config.DISPATCHER_DATA_DIR ?? defaultDataDirectory(),
    Array.from(workspaces.values(), ({ path }) => path),
  );
  const removed = await copies.removeStale();
  console.error(
    `Loaded ${workspaces.size} workspaces; removed ${removed} old copies`,
  );
}
