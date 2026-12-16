import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { readFileSync } from "node:fs";
import { readAdapterConfig } from "../config.js";
import { createReviewerClient } from "./proof.js";
import { registerReviewerTools } from "./tools.js";

const manifest: unknown = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
);
if (
  typeof manifest !== "object" ||
  manifest === null ||
  !("version" in manifest) ||
  typeof manifest.version !== "string"
) {
  throw new Error("Missing package version in package.json");
}

const version = manifest.version;
const reviewer = createReviewerClient(readAdapterConfig());
serveStdio(() => {
  const server = new McpServer({ name: "local-mcp-ollama", version });
  registerReviewerTools(server, reviewer);
  return server;
});
