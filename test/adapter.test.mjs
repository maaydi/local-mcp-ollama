import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const adapter = fileURLToPath(new URL("../dist/adapter/index.js", import.meta.url));

for (const mode of ["legacy", "modern"]) {
  test(`MCP adapter accepts a ${mode} stdio handshake`, { timeout: 10_000 }, async (t) => {
    const client = new Client(
      { name: "adapter-test", version: "1.0.0" },
      mode === "modern" ? { versionNegotiation: { mode: "auto" } } : undefined,
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [adapter],
    });
    t.after(() => client.close());

    await client.connect(transport);

    assert.equal(client.getServerVersion()?.name, "local-mcp-ollama");
    assert.equal(client.getDiscoverResult() !== undefined, mode === "modern");
  });
}
