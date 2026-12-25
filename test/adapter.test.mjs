import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const adapter = fileURLToPath(
  new URL("../dist/adapter/index.js", import.meta.url),
);
const lead = readFileSync(
  new URL("../.github/agents/lead.agent.md", import.meta.url),
  "utf8",
);
const env = {
  DISPATCHER_URL: "http://127.0.0.1:8765",
  DISPATCHER_PROFILE_ID: "lead",
  DISPATCHER_TOKEN: "dispatcher-token-dispatcher-token-test",
};

for (const mode of ["legacy", "modern"]) {
  test(
    `MCP adapter accepts a ${mode} stdio handshake`,
    { timeout: 10_000 },
    async (t) => {
      const client = new Client(
        { name: "adapter-test", version: "1.0.0" },
        mode === "modern"
          ? { versionNegotiation: { mode: "auto" } }
          : undefined,
      );
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [adapter],
        env,
      });
      t.after(() => client.close());
      await client.connect(transport);

      assert.equal(client.getServerVersion()?.name, "local-mcp-ollama");
      assert.equal(client.getDiscoverResult() !== undefined, mode === "modern");
      const { tools } = await client.listTools();
      // At most 12: IDEs share a limit of 128 tools between all servers.
      assert.deepEqual(tools.map(({ name }) => name).sort(), [
        "delegate_apply",
        "delegate_cancel",
        "delegate_changes",
        "delegate_coder",
        "delegate_explorer",
        "delegate_reviewer",
        "delegate_status",
        "delegate_workers",
      ]);
      // The Lead instructions must not name a tool that no longer exists.
      const named = new Set(lead.match(/\bdelegate_[a-z]+/g));
      assert.ok(named.has("delegate_apply"));
      for (const name of named)
        assert.ok(tools.some((tool) => tool.name === name), name);
      const hints = Object.fromEntries(tools.map(({ name, annotations }) => [name, annotations]));
      assert.equal(hints.delegate_changes.readOnlyHint, true);
      assert.equal(hints.delegate_apply.readOnlyHint, false);
      assert.equal(hints.delegate_apply.destructiveHint, true);
    },
  );
}

test("the adapter refuses a non-loopback dispatcher endpoint", () => {
  assert.throws(
    () =>
      execFileSync(process.execPath, [adapter], {
        env: {
          ...process.env,
          ...env,
          DISPATCHER_URL: "http://192.0.2.1:8765",
        },
        stdio: "pipe",
        timeout: 5000,
      }),
    (error) => {
      assert.equal(error.status, 1);
      assert.match(
        error.stderr.toString(),
        /Missing or invalid configuration: DISPATCHER_URL/,
      );
      return true;
    },
  );
});
