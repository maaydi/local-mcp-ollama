import { readDispatcherConfig } from "../config.js";
import { createDispatcher } from "./server.js";

const { listen } = createDispatcher(readDispatcherConfig());
const address = await listen();
console.error(`Dispatcher listening at ${address}`);
