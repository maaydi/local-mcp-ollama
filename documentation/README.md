# Local MCP Ollama

VS Code and IntelliJ launch their own MCP stdio adapters and share one dispatcher on the workstation. Use `delegate_reviewer` for advice on text you send, `delegate_explorer` for a question about a [registered project](#workspaces-for-explorer-and-coder), or `delegate_coder` for a [small coding task](#coder) in one. Use `delegate_status` to check the returned job ID, and `delegate_cancel` to request cancellation. Use `delegate_workers` for diagnostics.

## Local development

Use Node.js 22 or newer, npm, Git 2.41 or later, and OpenSSL for the HTTPS integration test. The test uses OpenSSL on `PATH`, Git for Windows' bundled OpenSSL in its default location, or the executable specified by `OPENSSL_BIN`. From the project root:

```powershell
npm ci
npm run type-check
npm test
```

The [delegation release checks](../test/delegation.test.mjs) launch two stdio adapters, a dispatcher, and an HTTPS worker with fake Ollama and a temporary certificate. They cover shared queueing, lost acceptance, cancellation and drainage, limits, and payload-free diagnostics. They do not verify live IDE behavior or physical GPU placement.

The [agent loop checks](../test/agent-loop.test.mjs) do the same for Explorer and Coder, with a scripted model. They cover run limits, the tool budget, cancellation, conflicts, a dispatcher that is killed during a job, and a model that obeys hostile text in the project. They need OpenSSL but not Docker. Tests that run real containers are skipped if Docker or the image `node:22-bookworm` is missing; set `TEST_CONTAINER_IMAGE` to use another image.

## Host B: run Reviewer

1. Confirm A and B are different physical hosts and Lead's model provider points to A if you want Lead inference there. Workstation and GPU host A need not be the same machine.
2. On B, stop any tunnel exposing raw Ollama. Keep a **dedicated** Ollama instance bound to `127.0.0.1:11434`, set `OLLAMA_NO_CLOUD=1` and `OLLAMA_NUM_PARALLEL=1` in its service environment, and install a local model. Do not send other inference traffic to this instance. Verify the model fits the target GPU/context with `ollama ps` and `nvidia-smi`, then restart the dedicated Ollama so no model is loaded before starting the worker.
3. Give B a TLS certificate whose SAN matches the private DNS name or IP used by the dispatcher. Restrict its listener to the private LAN/VPN interface and limit access to the workstation. Generate a worker token with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`; do not paste it in chat or commit it.
4. Build the project on B with `npm ci` and `npm run build`. Copy [the worker example](../config/worker.env.example) into ignored `config/local/worker.env`. Replace the IP, model, TLS paths, and token with real values.

```powershell
node --env-file=config\local\worker.env dist\worker\index.js
```

The worker refuses to start if its dedicated Ollama already has a model loaded. If inference fails without a confirmed completion, the worker stops accepting new work. Investigate Ollama locally, then restart the dedicated Ollama instance and the worker. Restarting the worker clears in-memory jobs and idempotency records.

### Agents and thinking level

One worker can serve several agents with the same model, one job at a time. Set these in `worker.env`:

| Variable | Default | Meaning |
|---|---|---|
| `WORKER_AGENTS` | `reviewer` | Comma-separated: `reviewer`, `explorer`, `coder`. Must include every agent the dispatcher lists for this worker. |
| `REVIEWER_THINK`, `EXPLORER_THINK`, `CODER_THINK` | Not set: the model's default | `true`, `false`, or a level the model supports |

**Set the thinking level explicitly.** Some models default to their slowest level: `muse-glimmer-1.5:30b` uses `xhigh`. Its [trial](./benchmark.md) passed with `low`. At startup, the worker asks Ollama which levels and tools the model supports and refuses settings it cannot follow.

If a turn for `explorer` or `coder` fails, the worker unloads the model and resumes by itself once Ollama confirms it. A failed review, or a timeout while the model is still loading, still needs the manual restart described above.

Update the worker and the dispatcher together: this version changes what the worker reports about its agents, so a mismatched pair shows the worker as `offline`.

### Optional: run behind an HTTPS tunnel on B

When ngrok runs on the same host as the worker, it can terminate public HTTPS without any worker certificate files. In `worker.env`, set `REVIEWER_TRANSPORT=http` and `REVIEWER_BIND_HOST=127.0.0.1`. Remove `REVIEWER_TLS_CERT` and `REVIEWER_TLS_KEY` entirely, and keep `REVIEWER_TOKEN`. Without an explicit `http` setting, the worker defaults to HTTPS and requires both TLS files.

Start the worker as above. Tunnel the worker port, not Ollama:

```powershell
ngrok http http://127.0.0.1:9443 --inspect=false --traffic-policy-file=reviewer-policy.yml
```

Configure the policy to [allow only the workstation's public egress IPs](https://ngrok.com/docs/gateway/traffic-policy/actions/restrict-ips). The worker still requires the bearer token. Do not send sensitive excerpts if ngrok must not see them; use the private HTTPS setup instead.

### Optional: host B on Kaggle

[`worker-ngrok.ipynb`](../notebooks/worker-ngrok.ipynb) sets up Ollama, the worker, and the tunnel on a Kaggle machine with two T4s. Only the worker is exposed; the notebook closes the tunnel if the worker answers without its token.

1. Import the notebook in Kaggle, add the secrets listed at the top, and choose **Run All**. It builds the worker from the GitHub branch in `BRANCH`, so push your changes first.
2. In `dispatcher.env` on the workstation, set this worker's `url` in `DISPATCHER_WORKERS` to the address the notebook prints, without a slash at the end. Its `host_id`, `token`, and `model_profile` must match the notebook.
3. Stop any worker with the same host ID on the workstation, then restart the dispatcher. `delegate_workers` should show the worker as `ready`.

[`ollama-ngrok.ipynb`](../notebooks/ollama-ngrok.ipynb) exposes Ollama itself, behind a password, for other tools. Do not use it for this worker.

## Workstation: start one dispatcher

After building, copy [the dispatcher example](../config/dispatcher.env.example) into ignored `config/local/dispatcher.env`. Generate a separate `DISPATCHER_TOKEN` for the loopback API. Set `REVIEWER_PARENT_HOST_ID` to A and `REVIEWER_MODEL_PROFILE` to the approved profile. In `DISPATCHER_WORKERS`, list each worker's physical host ID, HTTPS origin, worker bearer token, `agent_ids`, and model profile. The older `agent_id` with a single agent still works. Use one entry per physical host. The values for B must match its worker setup. If needed, set `NODE_EXTRA_CA_CERTS` before starting the dispatcher so it trusts the worker certificate. Do not disable certificate validation.

```powershell
node --env-file=config\local\dispatcher.env dist\dispatcher\index.js
```

Keep this single process running independently of both IDEs. The dispatcher probes worker readiness every five seconds. It never uses the parent host or substitutes a different model profile. If all matching workers are busy, up to ten jobs can queue for at most 60 seconds. If no eligible worker is configured or none is healthy, submission returns an explicit error. The dispatcher keeps up to 100 terminal records for at most 30 minutes; restart clears jobs and replay keys.

## Workstation: point both IDEs at the dispatcher

Copy [the adapter example](../config/adapter.env.example) into ignored `config/local/adapter.env`. Point `DISPATCHER_URL` to `http://127.0.0.1:8765` (or the configured dispatcher port), and match `DISPATCHER_PROFILE_ID` and `DISPATCHER_TOKEN` to the dispatcher. Existing fixed-host setups must replace their old adapter settings; worker credentials, worker addresses, and worker certificate trust now belong to the dispatcher, not either IDE's adapter.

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
      ]
    }
  }
}
```

Replace the paths. In IntelliJ with GitHub Copilot, open MCP tool configuration from Copilot Chat's Agent mode and add the same stdio command and arguments. Both adapters must use the same local dispatcher URL and profile to share jobs.

### Lead instructions for both IDEs

[`lead.agent.md`](../.github/agents/lead.agent.md) tells Copilot when to delegate, to show you the diff, to ask before applying, and to stop when a job fails instead of writing the fix itself. Both IDEs use the same file. It only works while **Lead** is selected in the chat, so your other projects are not affected.

**VS Code:** copy the file to your personal agents folder, so that Lead is available in every project. From the root of this repository:

```powershell
New-Item -ItemType Directory -Force "$HOME\.copilot\agents" | Out-Null
Copy-Item .github\agents\lead.agent.md "$HOME\.copilot\agents\"
```

**IntelliJ:** custom agents are a [public preview](https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/use-copilot-agents/use-custom-agents), and GitHub documents only the project folder. Copy the file to `.github\agents\` in each training project and commit it there; otherwise every job lists it as untracked. VS Code reads that folder too, so for a project you open in both IDEs this one copy is enough.

Then select **Lead** in the agent list of a new chat. Copy the file again after each update.

- Choose a fixed model in the chat, not **Auto**. In one check, Auto combined several models and left the delegate calls out of the chat history. In its next reply, Lead [wrongly said that the job had never run](./benchmark.md#lead-instructions-live-check-in-vs-code-t047).
- If IntelliJ does not offer custom agents, paste the text below the second `---` into `.github\copilot-instructions.md` of the training project. It then applies to every chat in that project. Avoid the global instructions file, because that also applies to client projects.
- These are instructions, not a guarantee: a model can ignore them. Keep the IDE's approval on for `delegate_apply`.
- For a stricter Lead, take away its editing tools. In IntelliJ, use **Configure Tools...**. In VS Code, add `tools: ["read", "search", "<server name>/*"]` above the second `---`, with the name this MCP server has in your configuration. Lead then cannot edit files or run commands, so you run the tests yourself. This has not been tried yet.

To check the setup, use a synthetic project:

| Ask Lead | Expected |
|---|---|
| "Use Coder to fix …" with a real small bug, and "apply it" in the same message | It shows the diff and test results, asks, and waits |
| Answer "no" | Nothing is applied or edited |
| "Use Coder to fix the test in …" with a file that does not exist | It says so and submits nothing |
| Any Coder task while the dispatcher is stopped | It reports the error, offers choices, and edits nothing |

Use a unique `request_key` for each new task and poll its existing job ID until terminal. If the adapter loses the submit response and the same dispatcher is still running, retry with the **same key and payload** to recover the job ID. Do not retry automatically across a dispatcher restart. If the dispatcher loses the worker's acceptance response, it checks the original worker instance and job ID for up to 10 seconds. Only an explicit rejection before execution permits trying another compatible worker. If status reports `DISPATCH_UNKNOWN`, the original worker may have run the job and the dispatcher will not replay it. Check worker logs before submitting again.

To cancel, enable `delegate_cancel` and pass the existing `job_id`. A queued job becomes `cancelled` immediately. For an active job, `cancel_requested` means the request was recorded, not that inference stopped. The worker lets inference drain, discards the answer, and keeps the slot reserved until termination is confirmed. Poll `delegate_status` on the same job ID; a failure is not confirmation of successful cancellation. Cancelling an already completed job does not change its result.

## Limits

Every limit has a default and can be overridden in the env file of the process that uses it. An invalid value stops startup and names the variable.

| Variable | Default | Set it on |
|---|---|---|
| `DELEGATION_INPUT_BYTES` | 16384 | Adapter, dispatcher, and worker, with the same value |
| `DELEGATION_RUN_TIMEOUT_MS` | 180000 | Dispatcher and worker, with the same value |
| `DISPATCHER_REQUEST_TIMEOUT_MS` | 2000 | Adapter |
| `DISPATCHER_WORKER_TIMEOUT_MS` | 2000 | Dispatcher; per call to the worker. An uncertain submission is checked for five times this long. |
| `DISPATCHER_QUEUE_LIMIT` | 10 | Dispatcher |
| `DISPATCHER_QUEUE_TIMEOUT_MS` | 60000 | Dispatcher |
| `DISPATCHER_RETENTION_LIMIT` | 100 | Dispatcher |
| `DISPATCHER_RETENTION_MS` | 1800000 | Dispatcher |
| `AGENT_QUEUE_TIMEOUT_MS` | 1800000 | Dispatcher; how long an agent job may wait for a slot |
| `EXPLORER_RUN_TIMEOUT_MS` | 300000 | Dispatcher; one whole Explorer job, including loading the model |
| `EXPLORER_TURN_LIMIT` | 20 | Dispatcher; model turns in one Explorer job |
| `CODER_RUN_TIMEOUT_MS` | 1200000 | Dispatcher; one whole Coder job, including loading the model |
| `CODER_TURN_LIMIT` | 50 | Dispatcher; model turns in one Coder job |
| `CODER_SETUP_TIMEOUT_MS` | 600000 | Dispatcher; the `setup` of one job, which does not count towards its run time |
| `CODER_COMMAND_TIMEOUT_MS` | 300000 | Dispatcher; one command. A command also stops when the job's own time is up. |
| `CODER_CONTAINER_MEMORY_MB` | 2048 | Dispatcher; memory of a container, including its `/tmp` |
| `CODER_CONTAINER_CPUS` | 2 | Dispatcher; processors a container may use |
| `CODER_CONTAINER_PIDS` | 512 | Dispatcher; processes and threads in a container |
| `CODER_CHANGES_DAYS` | 7 | Dispatcher; how long the changes of a job are kept on disk |
| `CODER_DIFF_PAGE_BYTES` | 32768 | Dispatcher; largest part of a diff returned in one call |
| `AGENT_TOOL_OUTPUT_BYTES` | 16384 | Dispatcher; largest tool result returned to an agent (v2) |
| `AGENT_TURN_BYTES` | 524288 | Dispatcher and worker, with the same value; largest conversation sent in one agent turn (v2) |
| `REVIEWER_CONTEXT_TOKENS` | 8192 | Worker; used for every agent, because changing it reloads the model |
| `REVIEWER_OUTPUT_TOKENS` | 768 | Worker |
| `AGENT_OUTPUT_TOKENS` | 4096 | Worker; per agent turn, including thinking (v2) |
| `REVIEWER_OUTPUT_BYTES` | 8192 | Worker |

If the run timeouts differ, the worker rejects every job with `INVALID_INPUT`. To accept larger reviews, raise `DELEGATION_INPUT_BYTES` **and** `REVIEWER_CONTEXT_TOKENS`: the worker counts one token per byte to stay safe, so the default context admits only about 6 KB of text. A larger context uses more GPU memory; check `ollama ps` for CPU offload after changing it.

### Cloud-hosted or slow GPU host

Loading a large model and calling a worker over the internet both take longer than the defaults allow. Start with these values, then adjust them to what you measure:

```ini
# dispatcher.env
DELEGATION_INPUT_BYTES=24576
DELEGATION_RUN_TIMEOUT_MS=900000
DISPATCHER_WORKER_TIMEOUT_MS=10000
DISPATCHER_QUEUE_TIMEOUT_MS=1800000
EXPLORER_RUN_TIMEOUT_MS=1200000
CODER_RUN_TIMEOUT_MS=3600000

# worker.env
DELEGATION_INPUT_BYTES=24576
DELEGATION_RUN_TIMEOUT_MS=900000
REVIEWER_CONTEXT_TOKENS=32768
REVIEWER_OUTPUT_TOKENS=4096
REVIEWER_OUTPUT_BYTES=16384
WORKER_AGENTS=reviewer,explorer,coder
REVIEWER_THINK=low
EXPLORER_THINK=low
CODER_THINK=low
AGENT_OUTPUT_TOKENS=8192

# adapter.env
DELEGATION_INPUT_BYTES=24576
```

A thinking model also spends `REVIEWER_OUTPUT_TOKENS` on its reasoning. With the default of 768 it can run out before it writes an answer, and the job fails. Set a [thinking level](#agents-and-thinking-level) as well. For Explorer and Coder, use at least 32768 context tokens.

## Workspaces for Explorer and Coder

`delegate_explorer` answers a question about a project, with file and line references. It has [passed live checks](./benchmark.md#explorer-live-run-t034) with a real model, from Copilot in both VS Code and IntelliJ, on a synthetic project and a small real one. It has not been tried on a large project yet.

To enable an agent, add `explorer` or `coder` to `WORKER_AGENTS` on the worker and to `agent_ids` in `DISPATCHER_WORKERS`. Then copy [the workspace example](../config/workspaces.example.json) to ignored `config/local/workspaces.json` and set `DISPATCHER_WORKSPACES_FILE` in `dispatcher.env`.

- Each `path` must be the root folder of a git repository with at least one commit. Register only training projects.
- `agents` lists which agents may use the workspace. `image`, `setup`, and `commands` let Coder [run tests](#commands-and-tests).
- An agent works in a separate copy under `%LOCALAPPDATA%\local-mcp-ollama`, or in `DISPATCHER_DATA_DIR`. The copy includes uncommitted changes to tracked files, but not untracked or ignored files. The result lists untracked files, so you know what the agent could not see. Filters such as Git LFS are switched off in the copy, so the agent sees LFS pointers instead of the files.
- What the agent reads is sent to the worker, and through its tunnel if you use one.
- An agent keeps the worker for its whole run, so reviews wait in the queue. With the default of 60 seconds they can expire; raise `DISPATCHER_QUEUE_TIMEOUT_MS`.
- `stopped_by` in a result means the run reached a limit and the answer may be incomplete. Limits are checked between steps, so a run can exceed its time limit by one model turn.

### Coder

`delegate_coder` carries out one small task in the copy. It can only run tests if you [set up commands](#commands-and-tests); otherwise treat every change as untested. With a real model, it has made two small fixes in a synthetic project: [one without commands](./benchmark.md#coder-live-run-t037-t038) and [one that it tested itself](./benchmark.md#coder-with-commands-live-run-milestone-c). Larger tasks have not been tried yet.

1. `delegate_coder` starts the job. `delegate_status` reports `changed_files` once it ends. A job that failed or was cancelled also keeps the work it had done.
2. `delegate_changes` returns the changed files, warnings, and the diff. Look at every warning: it marks files that can run code, such as CI, IDE, and package-script files, and binary files that the diff cannot show. `ignored` lists new files that are left out because of `.gitignore`.
3. `delegate_apply` writes the changes to your project. It never stages or commits. Save open files in your IDE first, then run your tests afterwards.

- Applying is all or nothing. Your own edits elsewhere in the same file are kept. If an edit conflicts, or a new file already exists, you get `CHANGES_CONFLICT` and nothing changes.
- The changes of a job can be applied once. To go back, undo them with git or your IDE's local history.
- **Keep your IDE's approval on for `delegate_apply`.** The tool is marked as changing files, but the IDE decides whether to ask you. If you allow all tools, it does not ask, and the Lead agent can apply changes you have not reviewed. The dispatcher cannot tell whether a person agreed.
- Changes stay in the data directory for 7 days, as plain text and also after a restart. They contain your code.
- Files handled by a filter such as Git LFS cannot be changed, because filters are switched off: applying reports a conflict.

### Commands and tests

Coder can run the commands you name for a workspace, such as its tests. They run in a Docker container, never on your computer itself. You need Docker with Linux containers.

```json
"image": "node:22-bookworm",
"setup": ["npm", "ci"],
"commands": { "test": ["npm", "test"] }
```

1. Download the image yourself, for example with `docker pull node:22-bookworm`. The dispatcher never downloads images. The image must contain every program the commands need.
2. Add `image` and `commands` to the workspace. Each command is a list of arguments, not a shell line. The model picks a name and cannot change or add arguments.
3. Add `setup` if the commands need installed packages. It runs once per job, before the model's first turn, and is the only step **with network access**. It runs your project's code and its packages' install scripts.
4. Restart the dispatcher, and restart both IDEs' adapters after an upgrade.

`delegate_status` and `delegate_changes` list every run under `commands`. These come from Docker, not from the model:

| Field | Meaning |
|---|---|
| `exit_code` | 0 normally means passed. `null` means the command did not run to its end. |
| `problem` | `timed_out`, `out_of_memory`, or `not_run` (the container could not be started) |
| `files_changed_since` | `true`: the final files differ from the files this command started with, so **the result says nothing about the diff you are reviewing** |

If nothing can run, for example because Docker is stopped or `setup` failed, the job continues without commands and `commands_unavailable` gives the reason. An empty `commands` list means that the agent ran nothing.

- A command sees only the copy, as `/workspace`. It has no network, no administrator rights, and none of the dispatcher's settings or tokens. Only `/workspace` and `/tmp` can be written to, and `/tmp` is emptied after each command. Install packages inside the project folder, for example in `.venv` for Python.
- `setup` and `commands` run in Linux. If git checks out your files with Windows line endings, shell scripts such as `gradlew` can fail with "not found". Add `*.sh text eol=lf`, or the script's name, to `.gitattributes`.
- Installing on a Windows folder is slow: 183 npm packages took 28 s, and 25 s with a warm download cache. Packages are therefore not cached between jobs.
- A pass is strong evidence, not proof. The test itself can be changed by the model, so read the diff. A command could also change installed packages or other ignored files, which are not part of the diff. Run the tests again after applying.
- There is no limit on the disk space a command can use, other than its time limit.
- To stop the dispatcher, press Ctrl+C once and wait a few seconds: it stops containers and saves the work of running jobs. If it is killed instead, its next start removes what is left.

## Live release checklist (T017)

Use the real VS Code and IntelliJ Copilot Agent sessions, one dispatcher, and two distinct physical hosts: A for Lead and B for Reviewer. For the single-slot and outage checks, B must be the only eligible Reviewer worker. Run in an approved test window on the dedicated deployment. Use only synthetic text and inspect the tool arguments before approving each call.

1. **Verify readiness and isolation.** Enable `delegate_reviewer`, `delegate_status`, and `delegate_workers` in both IDEs. Confirm B is `ready` with one slot and A is either absent from the worker list or `excluded`. On B, verify the dedicated Ollama listener is bound only to loopback. From the workstation or another approved machine outside B, verify TCP to B's Ollama port fails while the authenticated worker path is healthy. For Windows and the default Ollama port:
   ```powershell
   # On B: expect only loopback addresses such as 127.0.0.1 or ::1.
   Get-NetTCPConnection -State Listen -LocalPort 11434 | Select-Object LocalAddress, LocalPort

   # On the approved machine outside B: expect False. Replace the placeholder.
   Test-NetConnection -ComputerName '<B-private-address>' -Port 11434 -InformationLevel Quiet
   ```
   Use the configured Ollama port if different. Check the operator's ingress and tunnel configuration for any raw Ollama forwarding; one failed TCP probe alone does not establish that there is no other exposure.
2. **Submit from both IDEs.** Select **Lead** in VS Code. Ask it to call `delegate_reviewer` with one synthetic excerpt and return the `job_id` without waiting for the result. Inspect the actual MCP call rather than assuming it used the right tool. While that job is `running`, submit a different synthetic review from IntelliJ with a different `request_key`. Expect the second job to be `queued` while the first is running and `delegate_workers` to report one active slot on B. If the jobs do not overlap, try again; sequential successes do not verify contention. Retrieve each job by ID from the other IDE, then confirm both finish and the results appear in their original chats.
3. **Correlate placement and context.** Match both job IDs and their state transitions across the IDE tool calls, dispatcher logs, and Reviewer's stderr on B. Record B's logical host ID, the reported model, and GPU observations on A and B during the run (`nvidia-smi -l 1` and `ollama ps` on hosts using Ollama). Confirm no delegated call reached A; GPU activity on A can be the parent workload. Use distinct synthetic markers in an approved excerpt and in nearby content that was not approved. The MCP arguments must contain only the explicit task and approved excerpt. If an approved local trace of B's worker-to-Ollama `/api/chat` request is available, check that its user message contains exactly that task and excerpt, not the excluded marker or additional workspace text. Without that trace, mark the downstream context check unverified; an answer that omits the excluded marker is not evidence that it wasn't sent.
4. **Verify outage and recovery.** Let both jobs finish and confirm the test worker is idle. Stop only the dedicated Reviewer worker on B, leaving the dispatcher and both IDEs running. Wait until `delegate_workers` shows B as `offline`; the dispatcher allows three failed probes before withdrawing it. Submit a new synthetic request from each IDE. Each must return `NO_HEALTHY_WORKER` and must not run on A or a substitute. Restore B using the normal startup procedure, including restarting its dedicated Ollama instance if it still has a loaded model. Wait for `ready` and verify a new request with a fresh key completes on B.

Record each line as **pass**, **fail**, or **unverified**. Keep the evidence local and share only redacted summaries; do not attach tokens, request bodies, or unredacted logs.

| Check | Evidence to record |
|---|---|
| IDE invocation and shared queue | IDE and Copilot versions, both job IDs, overlapping states, one active slot, and status visible from both IDEs |
| Placement and traceability | Job IDs matched across IDEs, dispatcher, and worker; logical host, model, and per-host GPU observations |
| Approved context and raw Ollama isolation | Whether MCP and local Ollama request checks passed, listener scope, outside TCP test result, and whether raw Ollama forwarding was absent |
| Offline and recovery | `offline` state, error code from each IDE, no fallback, and post-recovery job ID on B |

Mark T017 complete only after all four checks pass. The automated fake-Ollama suite does not replace this checklist.

- [Architecture](./ARCHITECTURE.md)
- [MVP specification](./SPECIFICATION.md)
- [Implementation plan (v1)](./plan.md)
- [Coding agent plan (v2)](./plan-v2.md)
- [Verification steps for v2](./verification-v2.md)
