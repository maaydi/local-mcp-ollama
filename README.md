# Local MCP Ollama

[![Node.js >=22](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-7.0.2-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Fastify](https://img.shields.io/badge/Fastify-5.12.9-000000?logo=fastify&logoColor=white)](https://fastify.dev/)
[![MCP](https://img.shields.io/badge/MCP-Server%20SDK-4A5568)](https://modelcontextprotocol.io/)

Local MCP Ollama lets the assistant in your IDE hand work to agents that run on your own GPU host with Ollama:

- **Reviewer** gives advice on text you send.
- **Explorer** answers questions about a registered project, with file and line references.
- **Coder** carries out one small change in an isolated copy of a project. You review the diff before anything is applied.

A shared dispatcher on your workstation queues the jobs and sends them to an authenticated worker on the GPU host. Version 2 is not released yet: the [benchmark](documentation/benchmark.md) has what was tested, and the [verification steps](documentation/verification-v2.md) have what is still open.

## Key Features

- Eight MCP stdio tools for submitting work, following jobs, reviewing diffs, and applying them
- Isolated copies: agents never edit your open files, and only `delegate_apply` changes your project
- Named commands, such as tests, that run in a Docker container without network access
- Shared dispatcher for multiple IDE sessions, bounded queueing, idempotency, and job retention
- Physical-host routing that excludes the configured parent host and never substitutes another model or agent
- Authenticated private-HTTP or private-HTTPS worker communication
- Loopback-only Ollama access on the GPU host
- One active job per physical worker slot with bounded inference and explicit cancellation states
- Zod-validated configuration and payload limits across adapter, dispatcher, and worker
- Payload-free diagnostics. Prompts and answers stay in memory; the diffs of Coder jobs are kept on the workstation for 7 days

## Architecture

```mermaid
flowchart LR
    VS["VS Code / Copilot"] -->|"MCP stdio"| A["MCP adapter"]
    IJ["IntelliJ / Copilot"] -->|"MCP stdio"| A2["MCP adapter"]
    A -->|"Bearer-authenticated loopback"| D["Dispatcher"]
    A2 -->|"Bearer-authenticated loopback"| D
    D -->|"Authenticated private HTTP or HTTPS"| W["GPU worker"]
    D -->|"Explorer and Coder tools"| C["Isolated copy of the project"]
    D -->|"Named commands"| K["Docker container"]
    K --- C
    W -->|"Loopback"| O["Ollama /api/chat"]
```

The adapter is launched by the IDE and exposes eight MCP tools. Each submit tool is bound to one agent. The dispatcher maintains the queue and routes only to workers declared in `DISPATCHER_WORKERS`. The worker has one slot and calls Ollama over loopback.

For Explorer and Coder, the dispatcher also runs the agent loop: the worker only generates the next model turn, and the dispatcher carries out the tool calls on the workstation. See the [architecture](documentation/ARCHITECTURE.md#explorer-and-coder).

```text
config/
  adapter.env.example       Adapter environment template
  dispatcher.env.example    Dispatcher environment and worker inventory template
  worker.env.example        Worker, Ollama, and TLS environment template
  workspaces.example.json   Projects that Explorer and Coder may use
  agents/                   Instructions for Reviewer, Explorer, and Coder
.github/agents/
  lead.agent.md             Lead: tells Copilot when to delegate and to ask before applying
notebooks/
  worker-ngrok.ipynb        GPU worker on Kaggle, exposed through ngrok
documentation/
  README.md                 Detailed deployment and operating guide
  ARCHITECTURE.md           Architecture decisions and topology
  SPECIFICATION.md          Contracts and acceptance requirements
  plan-v2.md                Plan and status of Explorer and Coder
  benchmark.md              Measurements and live checks
  verification-v2.md        Live checks that are still to be run
scripts/
  model-trial.mjs           Synthetic local Ollama coding-model trial
src/
  adapter/                  MCP stdio server and dispatcher client
  dispatcher/               HTTP API, queue, scheduler, and worker client
  agent/                    Agent loop, isolated copies, file tools, diffs, and containers
  worker/                   Authenticated HTTP worker and Ollama runner
  contracts.ts              Shared Zod schemas and job contracts
  config.ts                 Process configuration validation
  limits.ts                 Shared operational limits
test/                       Node test suite
```

## Primitives and Services

- **MCP adapter:** stdio process, started by each IDE
- **Dispatcher:** one loopback HTTP process on the workstation; also runs the agent loop
- **Worker:** one Fastify process per GPU host
- **Ollama:** dedicated local instance on each worker host

## Prerequisites

- Node.js 22 or newer
- npm
- Git 2.41 or later
- Ollama with a locally installed model; Explorer and Coder need one that supports tools
- Docker with Linux containers, only if Coder should run commands such as tests
- A private LAN or VPN for dispatcher-to-worker traffic
- TLS certificate and key for the default worker HTTPS transport
- OpenSSL on `PATH`, the default Git for Windows OpenSSL location, or `OPENSSL_BIN` for HTTPS integration tests

The TypeScript package is private and is not published to npm.

## Quick Start

Run all build and service commands from the repository root.

```bash
git clone https://github.com/maaydi/local-mcp-ollama.git
cd local-mcp-ollama
npm ci
npm run build
```

### 1. Configure and start the worker

On the GPU host, keep Ollama on loopback and stop any tunnel exposing Ollama directly. The worker refuses to start if Ollama reports any loaded model.

Copy the example configuration:

```bash
mkdir -p config/local
cp config/worker.env.example config/local/worker.env
```

Set `REVIEWER_WORKER_HOST_ID`, `REVIEWER_MODEL_PROFILE`, `REVIEWER_OLLAMA_MODEL`, `REVIEWER_TOKEN`, listener fields, and TLS paths in `config/local/worker.env`. `REVIEWER_TRANSPORT` defaults to `https`; HTTPS requires `REVIEWER_BIND_HOST`, `REVIEWER_TLS_CERT`, and `REVIEWER_TLS_KEY`. HTTP is restricted to `127.0.0.1` and is intended for a local tunnel that terminates HTTPS.

```bash
node --env-file=config/local/worker.env dist/worker/index.js
```

### 2. Configure and start the dispatcher

On the workstation, copy the dispatcher template:

```bash
mkdir -p config/local
cp config/dispatcher.env.example config/local/dispatcher.env
```

Set the dispatcher token, profile, parent host ID, and one worker inventory entry per physical host. The inventory is JSON assigned to `DISPATCHER_WORKERS`.

```bash
node --env-file=config/local/dispatcher.env dist/dispatcher/index.js
```

The dispatcher listens on `127.0.0.1:8765` by default.

### 3. Configure an IDE adapter

Copy the adapter template on the workstation:

```bash
mkdir -p config/local
cp config/adapter.env.example config/local/adapter.env
```

Set `DISPATCHER_URL`, `DISPATCHER_PROFILE_ID`, and `DISPATCHER_TOKEN` to match the dispatcher.

For VS Code, register a stdio MCP server in user configuration:

```json
{
  "servers": {
    "local-reviewer": {
      "type": "stdio",
      "command": "node",
      "args": [
        "--env-file=/absolute/path/to/local-mcp-ollama/config/local/adapter.env",
        "/absolute/path/to/local-mcp-ollama/dist/adapter/index.js"
      ]
    }
  }
}
```

For IntelliJ Copilot, configure the same `node --env-file=... dist/adapter/index.js` command and arguments as a stdio MCP server.

### 4. Optional: enable Explorer and Coder

1. Set `WORKER_AGENTS=reviewer,explorer,coder` on the worker, and list the same agents in `agent_ids` of its `DISPATCHER_WORKERS` entry.
2. Copy `config/workspaces.example.json` to `config/local/workspaces.json`, register your projects, and point `DISPATCHER_WORKSPACES_FILE` in `dispatcher.env` to it. Register only projects whose code may be sent to the GPU host.
3. Raise the limits for a [cloud or slow GPU host](documentation/README.md#cloud-hosted-or-slow-gpu-host) if needed, then restart the worker and the dispatcher.
4. Install the [Lead agent](documentation/README.md#lead-instructions-for-both-ides) in your IDE. Without it, the assistant may do the work itself instead of delegating.

The [operating guide](documentation/README.md#workspaces-for-explorer-and-coder) explains workspaces, the container setup, and what to check in a diff.

## MCP Tools

| Tool | Input | Purpose |
|---|---|---|
| `delegate_reviewer` | `request_key`, `task`, optional `context` | Submit or replay an asynchronous review |
| `delegate_explorer` | As above, plus `workspace` | Ask a question about a registered project |
| `delegate_coder` | As above, plus `workspace` | Request one small change in an isolated copy |
| `delegate_changes` | `job_id`, optional `offset` | Read the diff, warnings, and command results of a finished Coder job |
| `delegate_apply` | `job_id` | **Changes your files:** apply the whole diff or nothing, without committing |
| `delegate_status` | `job_id`, optional `wait_ms` | Poll or wait briefly for a job state |
| `delegate_cancel` | `job_id` | Cancel a queued job or request cancellation of a running job |
| `delegate_workers` | No arguments | Inspect logical worker IDs and readiness |

Example tool arguments:

```json
{
  "request_key": "review-2026-12-25-001",
  "task": "Review this change for correctness and actionable test gaps.",
  "context": [
    {
      "label": "snippet",
      "text": "export function clamp(value, min, max) {\n  return value < min ? min : value > max ? max : value;\n}"
    }
  ]
}
```

Use a unique `request_key` for each new task. Retry the same key and payload only against the same running dispatcher to recover an uncertain submission. Poll `delegate_status` with the returned `job_id`; do not submit a duplicate job unless the intent is a new task.

## Dispatcher HTTP API

The dispatcher accepts loopback requests only and requires `Authorization: Bearer <DISPATCHER_TOKEN>` plus `X-Delegation-Profile: <DISPATCHER_PROFILE_ID>`.

Submit a job:

```bash
curl --fail-with-body \
  -H 'Authorization: Bearer REPLACE_ME' \
  -H 'X-Delegation-Profile: lead' \
  -H 'Content-Type: application/json' \
  -d '{
    "request_key": "review-api-001",
    "task": "Review this function for edge cases.",
    "context": [{"label":"code","text":"export function add(a, b) { return a + b; }"}],
    "agent_id": "reviewer"
  }' \
  http://127.0.0.1:8765/v1/jobs
```

Expected response shape:

```json
{
  "job_id": "00000000-0000-4000-8000-000000000000",
  "agent_id": "reviewer",
  "state": "queued"
}
```

Replace the example UUID with the value returned by submission:

```bash
curl --fail-with-body \
  -H 'Authorization: Bearer REPLACE_ME' \
  -H 'X-Delegation-Profile: lead' \
  'http://127.0.0.1:8765/v1/jobs/JOB_ID?wait_ms=5000'
```

A Coder job also has `GET /v1/jobs/JOB_ID/changes` and `POST /v1/jobs/JOB_ID/apply`.

Worker diagnostics:

```bash
curl --fail-with-body \
  -H 'Authorization: Bearer REPLACE_ME' \
  -H 'X-Delegation-Profile: lead' \
  http://127.0.0.1:8765/v1/workers
```

## Configuration

These tables list the main settings. The [limits](documentation/README.md#limits) section has all of them, including those for Explorer and Coder.

### Adapter

| Variable | Required | Default | Description |
|---|---:|---|---|
| `DISPATCHER_URL` | Yes | `http://127.0.0.1:8765` in the example | Loopback dispatcher origin |
| `DISPATCHER_PROFILE_ID` | Yes | `lead` in the example | Delegation profile and dispatcher header value |
| `DISPATCHER_TOKEN` | Yes | None | 32–128 character bearer token |
| `DELEGATION_INPUT_BYTES` | No | `16384` | Maximum UTF-8 task and excerpt bytes |
| `DISPATCHER_REQUEST_TIMEOUT_MS` | No | `2000` | Adapter request timeout |

### Dispatcher

| Variable | Required | Default | Description |
|---|---:|---|---|
| `DISPATCHER_PROFILE_ID` | Yes | `lead` in the example | Dispatcher profile ID |
| `DISPATCHER_TOKEN` | Yes | None | Loopback API bearer token |
| `DISPATCHER_PORT` | No | `8765` | Dispatcher loopback port |
| `REVIEWER_MODEL_PROFILE` | Yes | `fast` in the example | Pinned Reviewer model profile |
| `REVIEWER_PARENT_HOST_ID` | Yes | `gpu-a` in the example | Physical parent host to exclude |
| `DISPATCHER_WORKERS` | Yes | None | JSON array of `{host_id,url,token,agent_ids,model_profile}` worker entries |
| `DISPATCHER_WORKSPACES_FILE` | For Explorer and Coder | None | JSON file with the registered projects |
| `DISPATCHER_DATA_DIR` | No | `%LOCALAPPDATA%\local-mcp-ollama` on Windows | Absolute path for isolated copies and saved diffs |
| `DELEGATION_INPUT_BYTES` | No | `16384` | Maximum UTF-8 task and excerpt bytes; must match adapter and worker |
| `DELEGATION_RUN_TIMEOUT_MS` | No | `180000` | Worker Ollama run deadline; must match worker |
| `DISPATCHER_WORKER_TIMEOUT_MS` | No | `2000` | Per-worker control request timeout |
| `DISPATCHER_QUEUE_LIMIT` | No | `10` | Maximum queued jobs |
| `DISPATCHER_QUEUE_TIMEOUT_MS` | No | `60000` | Maximum queue residence time |
| `DISPATCHER_RETENTION_LIMIT` | No | `100` | Maximum retained terminal jobs |
| `DISPATCHER_RETENTION_MS` | No | `1800000` | Maximum terminal job retention period |

### Worker

| Variable | Required | Default | Description |
|---|---:|---|---|
| `REVIEWER_WORKER_HOST_ID` | Yes | `gpu-b` in the example | Logical physical worker host ID |
| `REVIEWER_MODEL_PROFILE` | Yes | `fast` in the example | Model profile this worker serves |
| `REVIEWER_OLLAMA_MODEL` | Yes | None | Locally installed Ollama model name |
| `REVIEWER_TOKEN` | Yes | None | 32–128 character dispatcher-to-worker bearer token |
| `WORKER_AGENTS` | No | `reviewer` | Comma-separated agents this worker serves |
| `REVIEWER_THINK`, `EXPLORER_THINK`, `CODER_THINK` | No | The model's default | `true`, `false`, or a level the model supports |
| `REVIEWER_TRANSPORT` | No | `https` | `https` or `http` |
| `REVIEWER_BIND_HOST` | HTTPS: Yes; HTTP: fixed | None | Private worker interface; wildcard addresses are rejected |
| `REVIEWER_PORT` | No | `9443` | Worker listener port |
| `REVIEWER_OLLAMA_PORT` | No | `11434` | Loopback Ollama API port |
| `REVIEWER_TLS_CERT` | HTTPS only | None | TLS certificate path |
| `REVIEWER_TLS_KEY` | HTTPS only | None | TLS private-key path |
| `DELEGATION_INPUT_BYTES` | No | `16384` | Maximum UTF-8 task and excerpt bytes; must match adapter and dispatcher |
| `DELEGATION_RUN_TIMEOUT_MS` | No | `180000` | Ollama run deadline; must match dispatcher |
| `REVIEWER_CONTEXT_TOKENS` | No | `8192` | Ollama `num_ctx` value for every agent; use at least `32768` for Explorer and Coder |
| `REVIEWER_OUTPUT_TOKENS` | No | `768` | Ollama `num_predict` value for a review |
| `AGENT_OUTPUT_TOKENS` | No | `4096` | Ollama `num_predict` value for one Explorer or Coder turn |
| `REVIEWER_OUTPUT_BYTES` | No | `8192` | Maximum returned answer bytes |

The worker accepts HTTP only on `127.0.0.1` and no TLS fields. Other worker bind addresses require HTTPS. `NODE_EXTRA_CA_CERTS` may be set before starting the dispatcher when it needs to trust the worker certificate.

## Testing and Development

Build TypeScript:

```bash
npm run build
```

Run without emitting files:

```bash
npm run type-check
```

Run the complete test suite, including the build:

```bash
npm test
```

The suite uses Node's built-in test runner and includes adapter, dispatcher, scheduler, delegation, agent, limits, and fake-Ollama model-trial tests. It does not verify live IDE behavior or GPU placement.

Run a model trial against an Ollama host:

```bash
node scripts/model-trial.mjs --model MODEL_NAME --ctx 32768 --predict 4096
```

Use `--task TASK_NAME` to select one of the script's named tasks, or omit it to run all tasks.

## Contributing

1. Create a focused branch.
2. Run `npm run type-check` and `npm test`.
3. Keep configuration changes reflected in the relevant `*.env.example` file and documentation.
4. Use focused commits and open a pull request describing the routing, configuration, or protocol impact.

Do not commit `config/local/` files, tokens, TLS private keys, or local tunnel configuration.

## License

No `LICENSE` file or SPDX license declaration is currently present in this repository. No license grant is stated by this README.
