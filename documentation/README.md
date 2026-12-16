# Local MCP Ollama

The fixed-host proof exposes `delegate_reviewer` and `delegate_status` over MCP stdio. The IDE adapter still sends work directly to one authenticated Reviewer worker on host B; a busy worker rejects new work on that path. The standalone dispatcher can queue and route jobs to configured Reviewer replicas. IDE cutover and cancellation are not implemented yet.

## Local development

Use Node.js 24 LTS, npm, and OpenSSL for the HTTPS integration test. The test uses OpenSSL on `PATH`, Git for Windows' bundled OpenSSL in its default location, or the executable specified by `OPENSSL_BIN`. From the project root:

```powershell
npm ci
npm run type-check
npm test
```

The tests build the project, exercise the dispatcher API, and launch the adapter and worker with a local Ollama stand-in and a temporary certificate. They do not verify physical GPU placement.

## Host B: run Reviewer

1. Confirm A and B are different physical hosts and Lead's model provider points to A if you want Lead inference there. Workstation and GPU host A need not be the same machine.
2. On B, stop any tunnel exposing raw Ollama. Keep a **dedicated** Ollama instance bound to `127.0.0.1:11434`, set `OLLAMA_NO_CLOUD=1` and `OLLAMA_NUM_PARALLEL=1` in its service environment, and install a local model. Do not send other inference traffic to this instance. Verify the model fits the target GPU/context with `ollama ps` and `nvidia-smi`, then restart the dedicated Ollama so no model is loaded before starting the worker.
3. Give B a TLS certificate whose SAN matches the private DNS name or IP used by the adapter. Restrict its listener to the private LAN/VPN interface and limit access to the workstation. Generate a shared token with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`; do not paste it in chat or commit it.
4. Build the project on B with `npm ci` and `npm run build`. Copy [the worker example](../config/worker.env.example) into ignored `config/local/worker.env`. Replace the IP, model, TLS paths, and token with real values.

```powershell
node --env-file=config\local\worker.env dist\worker\index.js
```

The worker refuses to start if its dedicated Ollama already has a model loaded. If inference fails without a confirmed completion, the worker stops accepting new work. Investigate Ollama locally, then restart the dedicated Ollama instance and the worker. Restarting the worker clears in-memory jobs and idempotency records.

### Optional: run behind an HTTPS tunnel on B

When ngrok runs on the same host as the worker, it can terminate public HTTPS without any worker certificate files. In `worker.env`, set `REVIEWER_TRANSPORT=http` and `REVIEWER_BIND_HOST=127.0.0.1`. Remove `REVIEWER_TLS_CERT` and `REVIEWER_TLS_KEY` entirely, and keep `REVIEWER_TOKEN`. Without an explicit `http` setting, the worker defaults to HTTPS and requires both TLS files.

Start the worker as above. Tunnel the worker port, not Ollama:

```powershell
ngrok http http://127.0.0.1:9443 --inspect=false --traffic-policy-file=reviewer-policy.yml
```

Configure the policy to [allow only the workstation's public egress IPs](https://ngrok.com/docs/gateway/traffic-policy/actions/restrict-ips). The worker still requires the bearer token. Do not send sensitive excerpts if ngrok must not see them; use the private HTTPS setup instead.

## Workstation: configure Lead to use Reviewer

Build the project. Copy [the adapter example](../config/adapter.env.example) into ignored `config/local/adapter.env`. Use the same token, worker ID, and model profile as B. Set `REVIEWER_WORKER_URL` to B's private HTTPS origin or the tunnel's public HTTPS origin, with no API path. Set the distinct parent host ID for A.

In VS Code, register a local command MCP server in your **user** configuration. Launch Node directly so npm's output cannot enter the MCP protocol stream:

```json
{
  "servers": {
    "local-reviewer": {
      "type": "stdio",
      "command": "node",
      "args": [
        "--env-file=C:\\path\\to\\local-mcp-ollama\\config\\local\\adapter.env",
        "C:\\path\\to\\local-mcp-ollama\\dist\\adapter\\index.js"
      ],
      "env": {
        "NODE_EXTRA_CA_CERTS": "C:\\path\\to\\private-ca.pem"
      }
    }
  }
}
```

Replace the paths. Omit `NODE_EXTRA_CA_CERTS` if Node already trusts the issuing CA. Do not disable certificate validation.

1. Select **Lead** in VS Code chat and enable `delegate_reviewer` and `delegate_status` in its tools. For this check, do not use a native subagent.
2. Ask: “Use `delegate_reviewer` to review only this benign excerpt. Use `delegate_status` with the returned job ID and summarize the result here.”
3. Verify both MCP calls, match the job ID and host ID in B's stderr log, and check GPU activity on B. Confirm no delegated inference ran on A. IntelliJ can register the same stdio command; verify its actual tool calls independently.

Use a unique `request_key` for each new task. While a job is running, poll its existing job ID. If submission reports `DISPATCH_UNKNOWN`, use the returned ID to check status; do not submit again. A repeated key with different text is rejected; replay protection is in-memory and expires.

## Workstation: run the dispatcher independently

After building, copy [the dispatcher example](../config/dispatcher.env.example) into ignored `config/local/dispatcher.env`. Generate a separate `DISPATCHER_TOKEN` for the loopback API. Set `REVIEWER_PARENT_HOST_ID` to A and `REVIEWER_MODEL_PROFILE` to the approved profile. In `DISPATCHER_WORKERS`, list each worker's physical host ID, private HTTPS origin, worker bearer token, agent ID, and model profile. Use one entry per physical host. The values for B must match its worker setup. If needed, set `NODE_EXTRA_CA_CERTS` before starting Node so it trusts the worker certificate. Start the dispatcher:

```powershell
node --env-file=config\local\dispatcher.env dist\dispatcher\index.js
```

Send requests to `http://127.0.0.1:8765` (or the configured port) with `Authorization: Bearer <dispatcher-token>` and `X-Delegation-Profile: lead` (or the configured profile ID). Send `POST /v1/jobs` with `Content-Type: application/json` and a body such as `{"agent_id":"reviewer","request_key":"demo-1","task":"Review 1 + 1."}`. A new job returns `202`; an identical replay returns `200` and the same job ID. Use `GET /v1/jobs/{job_id}` to read its status; add `?wait_ms=5000` to wait briefly for a terminal state.

The dispatcher probes worker readiness every five seconds. It never uses the parent host or substitutes a different model profile. If all matching workers are busy, up to ten jobs can queue for at most 60 seconds. If no eligible worker is configured or none is healthy, submission returns an explicit `503` error. The dispatcher keeps up to 100 terminal records for at most 30 minutes; restart clears jobs and replay keys. If a submission response is lost, the dispatcher currently reports `DISPATCH_UNKNOWN` without replaying the job. Check worker logs before restarting the dedicated worker and Ollama; same-job reconciliation is planned separately.

- [Architecture](./ARCHITECTURE.md)
- [MVP specification](./SPECIFICATION.md)
- [Implementation plan](./plan.md)
