# Local GPU delegation: MVP specification

**Status:** The [IDE adapter](./README.md) uses the shared dispatcher for submission, status, cancellation, and worker diagnostics. The dispatcher reconciles uncertain submissions on the original worker and distinguishes cancellation requests from confirmed termination. See [architecture and deployment boundaries](./ARCHITECTURE.md).

## Scope and requirements

| ID | Requirement |
|---|---|
| REQ-01 | A user selects Lead in VS Code chat. Lead can delegate to the named Reviewer through MCP, retrieve the result, and continue the same chat. IntelliJ can use the same tool contract. Target GitHub Copilot in both for the first compatibility test. |
| REQ-02 | The dispatcher must run only the agent selected by the named MCP tool and never send a job to the physical host configured as that profile's parent. Unknown agents, profiles, or parent placement fail closed. No tool argument can override the agent, host, or model binding. |
| REQ-03 | Separate IDE sessions on one workstation share one queue. Allow at most one active delegated request per physical worker host, even if both IDEs submit concurrently. A busy or unreachable worker must never cause execution on the parent. |
| REQ-04 | Accept explicit, bounded text and optional approved excerpts only. Return an advisory answer and server-derived execution metadata. Do not read the workspace implicitly, execute commands, modify files, access external services, or spawn another agent. |
| REQ-05 | Report failures, deadlines, cancellation and uncertain outcomes explicitly. Do not silently duplicate a dispatch or claim a result was produced or inference stopped when that is not known. |
| REQ-06 | Worker endpoints require authentication; delegated Ollama runs local-only. Logs must not contain prompts, results, source excerpts, or secrets. |

REQ-04 applies to Reviewer. Explorer and Coder work under REQ-07 to REQ-14 in the [v2 plan](./plan-v2.md#requirements): they reach only an isolated copy of a registered project, and the user's files change only through `delegate_apply`.

**Out of scope for v1:** Attaching to a live VS Code agent session, importing IDE tools or hooks, replacing native subagents, sharing chat history, changing the parent model provider, repository sync, autonomous code edits or test execution, arbitrary tools, multiple workstation tenants, durable jobs, GPU pooling across PCs, and per-token streaming to the IDE.

## MCP tool contracts

Use standard MCP tool calls over `stdio`. Submission is asynchronous at the application level: return a job ID quickly, then retrieve through an ordinary tool call. No experimental MCP tasks or notifications are required. The IDE might not poll automatically; ask it to check the existing job ID rather than submit again.

| Tool | Input | Successful result |
|---|---|---|
| `delegate_reviewer` | `request_key` (opaque 1–64 character idempotency key); `task` (nonempty review request); optional `context` (approved `{label, text}` items) | `{job_id, agent_id, state}`. This tool is bound to `reviewer`. Repeating the same key and payload within the profile, agent, and retention period returns the original job ID and current state. Same key with different content returns `CONFLICT`. |
| `delegate_explorer` (v2) | `request_key`, `task`, and optional `context` as above; `workspace` (ID from the operator's list) | `{job_id, agent_id, state}`. Its status also has `workspace` and `progress: {turns, last_tool?}`, and its result can have `stopped_by` and `untracked`. See the [v2 plan](./plan-v2.md). |
| `delegate_coder` (v2) | As `delegate_explorer` | `{job_id, agent_id, state}`. Its status also has `changed_files` once the changes are saved, in any terminal state. If the workspace has commands, it also has `commands: [{name, exit_code, problem?, files_changed_since}]`, and `commands_unavailable` if none could run. |
| `delegate_changes` (v2) | `job_id`; optional `offset` (`next_offset` of the previous page) | `{job_id, workspace, files: [{path, change, warnings?}], ignored, commands?, commands_unavailable?, applied_at?, diff, next_offset?}`. `CHANGES_NOT_READY` until the job ends. |
| `delegate_apply` (v2) | `job_id` | `{job_id, workspace, applied_at, files}`. Applies everything to the working tree or nothing. Errors: `CHANGES_CONFLICT`, `ALREADY_APPLIED`, `NO_CHANGES`, `APPLY_FAILED` (every file was put back), and `APPLY_INCOMPLETE` (some files could not be put back). |
| `delegate_status` | `job_id`; optional `wait_ms` (0–30000, default 0) | `{job_id, agent_id, state, host_id?, model_profile, model?, submitted_at, started_at?, finished_at?, result?, failure?}`. Include `result: {text, truncated}` only on `succeeded` and `failure: {code, message}` only on `failed`. A nonterminal response means the client may check later; it does not mean submission failed. |
| `delegate_cancel` | `job_id` | `{job_id, state}`. Idempotent: a terminal status is returned unchanged. `cancel_requested` is not confirmation inference stopped. |
| `delegate_workers` | None | `{workers: [{host_id, state, agent_ids, active, slots, parent_excluded}]}`. State is `ready`, `busy`, `draining`, `offline`, or `excluded`. An inventory entry for the parent is shown as `excluded` and is never probed. `active` counts reserved slots, including an uncertain assignment. Return logical IDs and readiness, never addresses or credentials. This diagnostic tool is not needed in Lead's normal tool set. |

`job_id` is an opaque server-generated UUID. Timestamps are UTC ISO 8601. Use JSON schemas, return structured output plus a short text representation for client compatibility, and set MCP `isError` for rejected tool operations. A valid status response for a **failed job** still returns the job record, not a tool-level error. Examples of tool errors: `INVALID_INPUT`, `CONFLICT`, `DISPATCHER_UNAVAILABLE`, `NO_ELIGIBLE_WORKER`, `NO_HEALTHY_WORKER`, `QUEUE_FULL`, and `NOT_FOUND_OR_EXPIRED`. Use `{code, message, retryable}` for tool errors; do not expose upstream stack traces.

The launch profile is operator configuration, not an MCP input. It defines the parent placement, allowed agents, and access to its jobs. The dispatcher maps each agent ID to its configured host IDs and model profile; workers advertise only the agent bindings they can serve. The worker applies its preconfigured role instructions separately from the caller's task and text. Start with one binding, `delegate_reviewer` → `reviewer` → host B. For v1, both IDEs use the same local OS user and may deliberately share a profile and its jobs; profiles are routing configuration, not a security boundary between users.

## Service communication

| Caller and service | Method and path | Contract |
|---|---|---|
| Adapter to dispatcher, authenticated loopback | `POST /v1/jobs`, `GET /v1/jobs/{job_id}`, `POST /v1/jobs/{job_id}/cancel`, `GET /v1/jobs/{job_id}/changes`, `POST /v1/jobs/{job_id}/apply`, `GET /v1/workers` | Mirrors the MCP operations. The trusted adapter supplies the configured profile identifier and, on submission, the tool's fixed agent ID. The dispatcher validates both. Submit returns HTTP `202` for a new job or `200` for an idempotent replay. |
| Dispatcher to worker, authenticated private HTTPS | `GET /v1/status` | Readiness, physical host ID, worker instance ID, supported agent/model bindings, and slot usage. An idle worker can report `warm` when its configured model is resident. Reject workers whose reported host ID or binding does not match the inventory. |
| Dispatcher to worker, authenticated private HTTPS | `POST /v1/jobs` | `RunRequest`: dispatcher job ID, agent ID, explicit text/context, pinned model profile, and run time budget. Reject unconfigured agent/model bindings. Reserve the worker slot atomically before starting Ollama. `202` accepts, a repeat of the same job ID and payload returns the existing record, `409` rejects conflicting IDs or a busy/draining worker without starting another run. |
| Dispatcher to worker, authenticated private HTTPS (v2) | `POST /v1/turns` | One model turn of an Explorer or Coder job, with its own job ID: messages and tool definitions in, one assistant message with optional tool calls and token counts out. Same reservation, replay, and conflict rules as `POST /v1/jobs`. The worker never runs a tool. |
| Dispatcher to worker, authenticated private HTTPS | `GET /v1/jobs/{job_id}`, `POST /v1/jobs/{job_id}/cancel` | Return job state and a terminal result or safe failure details; report cancellation without implying the worker slot is free. `X-Reviewer-Instance` pins both operations to the expected instance (`409 WORKER_INSTANCE_MISMATCH` otherwise). During reconciliation, `X-Reviewer-Payload` supplies the original payload fingerprint so the worker can verify the match. |
| Worker to Ollama, loopback | `POST /api/chat` | Send the selected agent's approved instructions and the task to its pinned local model with fixed inference limits. Read Ollama's stream internally, bound output and verify the terminal event. Return only the final answer to the dispatcher. Pass no callable tools for a review. An agent turn passes the dispatcher's tool definitions and returns the model's tool calls without running them. |

HTTP errors use a safe JSON error envelope: `400` invalid input, `401` or `403` authentication/permission failure, `404` unknown or expired job, `409` conflict, `429` queue full, and `503` no ready worker. The dispatcher runs when workers are offline and reports unavailability instead of faking a result.

Dispatcher requests carry `Authorization: Bearer <dispatcher-token>` and `X-Delegation-Profile: <configured-profile-id>`. Its submit body adds `agent_id` to the MCP submit arguments; status takes `job_id` in the path and `wait_ms` as an optional query parameter. A successful submit returns `{job_id, agent_id, state}`; status returns the job record without its input text or request key.

## Scheduling and job lifecycle

- **Admission:** Validate limits and the configured agent/model binding before enqueueing. `NO_ELIGIBLE_WORKER` means no non-parent worker is configured for that agent and model; `NO_HEALTHY_WORKER` means eligible workers exist but none pass health checks. If eligible workers are healthy but busy, queue. Dispatch the oldest compatible job without blocking unrelated jobs behind it. Treat the worker's atomic reservation as authoritative.
- **States:** `queued` -> `dispatching` -> `running` -> `succeeded` or `failed`. A queued job may instead end `cancelled` or fail with `QUEUE_TIMEOUT`. A job being dispatched or run can enter `cancel_requested`, then `cancelled` when nonexecution or drainage is confirmed, or `failed` if the outcome cannot be confirmed. Terminal states are immutable; the dispatcher serializes cancellation and result commits.
- **Ambiguous submit:** Once a worker request may have been accepted, reconcile only against that same worker and job ID. Do not route the job elsewhere, even if the worker restarts or reports no record. If the outcome is still unknown after reconciliation, return `failed` with `DISPATCH_UNKNOWN`. Reselect a different worker only after an explicit pre-execution rejection that guarantees the job did not start.
- **Cancellation and timeout:** Queued cancellation removes the job immediately. Active cancellation returns `cancel_requested`; for v1, discard the answer and let the bounded inference drain. Keep the slot occupied until the worker confirms termination. If the inference connection fails or hits its hard time limit without confirmation, mark the worker draining; an operator verifies idle Ollama or restarts the dedicated instance before restoring capacity. Give failures such as `RUN_TIMEOUT` and `OLLAMA_ERROR` actionable messages. Late results do not replace terminal states.
- **Probes and restarts:** Poll readiness every 5 s; withdraw a worker after three consecutive failed probes and require successful readiness before dispatching again. Do not use stale capacity as proof that a job did not start. If a worker process restarts without a way to confirm Ollama is idle, start draining. Keep the dispatcher independent of IDE restarts; dispatcher restart loses queue, job IDs and results, and never replays work. After restart use worker readiness and slot usage before dispatching new jobs.

### Initial limits

These are the defaults. Operators can override most of them; see [limits](./README.md#limits).

| Setting | Initial value |
|---|---|
| Admission and status | Aim for submit p95 under 1 s on the local workstation under non-saturated load; status can wait up to 30 s by request, and returns as soon as the job finishes |
| Outbound worker control call and ambiguous acceptance | 2 s per control request; check the same worker for up to 10 s after uncertain acceptance |
| Capacity and retention | 1 slot per physical worker, 10 queued jobs total, 100 retained terminal jobs or 30 minutes after completion, whichever evicts first |
| Deadlines | Up to 60 s queued and 180 s for a worker inference attempt, including model load; generation also capped by model profile |
| Input and output | Up to 8 excerpts; 16 KiB UTF-8 total task and excerpt text plus labels; 8 KiB answer limit |

Start with a benchmarked profile around `num_ctx=8192`, `num_predict=768`, then adjust based on measurements for the chosen model. The byte limit is not a token budget: use a verified model-specific counter or a tested conservative admission bound that leaves room for the template and answer. Reject oversize input rather than letting Ollama silently drop critical context. Surface an output cap as `truncated: true`; an incomplete Ollama stream is a failure, not a truncated success. Hold prompt and result bodies in memory only, purge them on eviction, and do not restore them on restart. The changes of a Coder job are the exception: they stay on the workstation's disk for 7 days, so that they can be reviewed after a restart.

### Delegation sequence

<!-- mermaid-checked: every participant uses `participant Id as "Label"`, no \n in aliases/messages/notes, every alt/opt/loop closed by end, no `:` inside any alias -->
```mermaid
sequenceDiagram
    participant IDE as "Lead selected in VS Code"
    participant MCP as "MCP adapter"
    participant D as "Shared dispatcher"
    participant W as "Reviewer on host B"
    participant O as "Local Ollama"

    IDE->>MCP: delegate_reviewer with task and request key
    MCP->>D: Submit for fixed Reviewer binding
    D->>D: Resolve Reviewer and exclude parent host
    alt No eligible or healthy worker
        D-->>MCP: Reject with explicit error
        MCP-->>IDE: Tool error
    else Admit job to queue
        D-->>MCP: Return job ID and state
        MCP-->>IDE: Return job ID
        D->>W: Dispatch asynchronously from IDE call
        alt Worker accepts
            W-->>D: Accept and reserve slot
            W->>O: Generate with approved local model
            O-->>W: Final answer or inference error
            D->>W: Poll worker job
            W-->>D: Terminal result or failure when ready
        else Acceptance uncertain
            D->>W: Reconcile same worker and job ID
            D->>D: Record unknown if not confirmed
        end
        IDE->>MCP: delegate_status with job ID
        MCP->>D: Read job status
        D-->>MCP: Current state and result if ready
        MCP-->>IDE: Return status or final result
    end
```

## Observability and acceptance

Record transitions with `job_id`, `agent_id`, logical `host_id`, actual model, queue and run durations, token counts from Ollama if present, and error code. Track active slots, queue depth, probe failures, and throughput. Keep diagnostics local and payload-free; do not expose a public metrics endpoint. Authenticate all status and management calls, restrict worker egress to what operation needs, and verify that a missing credential fails before any admission.

| Test | Pass condition |
|---|---|
| IDE smoke test (REQ-01) | Select Lead in VS Code and run a benign review. Confirm the chat calls `delegate_reviewer` rather than a native subagent, retrieves the returned job ID, and presents the result without switching agents. Repeat tool invocation from IntelliJ and match each job to its worker log. |
| Placement and contention (REQ-02/03) | With A configured as parent, run a parent workload on A and submit a review. Confirm Reviewer runs on B with worker logs and per-host GPU telemetry; there is no delegated Ollama call on A. Submit from both IDEs: with only B configured for Reviewer, one runs and one queues; with C configured as a Reviewer replica, confirm overlapping runs on separate hosts. |
| Failure and duplicate dispatch (REQ-02/05) | Take B offline while C is serving another agent or is not configured. Confirm an explicit failure, never a request to A or a substitute agent. Replay the same key and confirm one execution. Simulate loss of a worker acceptance response and confirm reconciliation on the original worker only. |
| Limits and cancellation (REQ-03/04/05) | Reject oversized context. Cancel a queued job and confirm it never starts. Cancel a running job; verify no new job uses that worker until it drains, and an ambiguous drain does not report successful cancellation. |
| Isolation (REQ-04/06) | Unauthenticated requests are denied, raw Ollama is unreachable from outside its worker, and logs contain no submitted text. A task requesting a filesystem action cannot cause one through the worker. |
| Performance check | Compare the existing same-host workflow with A+B using equivalent prompts, model profiles where possible, and separate warm/cold runs. Report parent latency, end-to-end delegation time and tokens/s. Verify GPU residency; do not claim a speedup without measurements. |

Implementation order: prove one benign IDE-to-B delegation and status retrieval; add shared queueing, guardrails and failure tests; then benchmark real T4 profiles and add worker C only if needed. No IDE, tunnel or GPU settings have been changed by this specification.
