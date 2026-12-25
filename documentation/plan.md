# Implementation plan: Local GPU agent delegation

**Date:** 2026-12-15 | **Inputs:** [Architecture](./ARCHITECTURE.md) and [MVP specification](./SPECIFICATION.md)

**Status (2026-12-25):** All implementation tasks (T001–T016) are done and v1 is feature-complete. Two live checks on the GPU hosts remain open, T017 and T018; see [v1 close-out](#v1-close-out). New capabilities are planned in the [v2 plan](./plan-v2.md).

## Summary

Keep **Lead** selected in VS Code. Its `delegate_reviewer` MCP tool submits a review to **Reviewer on host B**, then Lead retrieves the result without switching chats. First prove that path with one fixed worker and no dispatcher. Then slot in a shared dispatcher without changing the MCP tool contract. The first milestone validates placement; it is **not** the complete MVP.

## Technical Context

| Area | Decision |
|---|---|
| Runtime and language | Node.js 22 or newer, TypeScript, npm, one package with `adapter`, `worker`, and `dispatcher` entry points. |
| Dependencies | [MCP TypeScript SDK v2](https://ts.sdk.modelcontextprotocol.io/v2/) (`@modelcontextprotocol/server`) over stdio; Fastify for the internal APIs; Zod for shared schemas; built-in `fetch` for Ollama. |
| Network | IDE launches the adapter locally. The dispatcher binds to authenticated loopback. The worker serves authenticated HTTPS on a private LAN or VPN interface and calls its Ollama over loopback. |
| State and limits | In-memory jobs and idempotency records, one active run per physical worker, no automatic fallback to the parent or another agent. Full MVP targets: 10 queued jobs, 60 s queue deadline, 180 s inference deadline, 100 terminal records or 30 minutes of retention. |
| Validation | Use `node:test` and fake Ollama for deterministic transport and state tests. Verify the actual tool call in VS Code and IntelliJ and the actual inference host using worker logs and per-host GPU telemetry. |
| Operator prerequisites | Record physical host IDs, verify the Lead model/provider really uses A, pick a local model for B, and provide trusted TLS and credentials outside source control. Use synthetic excerpts until the network and data boundaries have been verified. |

## Constitution Check

There is no standalone constitution for this greenfield project. The architecture and specification are the governing inputs.

| Principle | Plan check |
|---|---|
| Explicit agent identity and placement | Pass: the tool fixes the Reviewer identity; the operator, not the prompt, controls host membership and parent placement. |
| Minimal trust and privileges | Pass: text-only Reviewer with no workspace, network tools, or shell; authenticated connections; no prompt bodies in logs. |
| Clear failure and small first step | Pass: first prove the fixed-host call, then add shared coordination. Uncertain execution is reported, not retried on another host. |

## Applied Guidelines

- **`typescript-setup`:** Scaffold with `tsc --init`, Node types, `src` → `dist`, a `tsc` build, and a committed npm lockfile. Compile the IDE-launched command rather than requiring a runtime transpiler.
- No migration or source-conversion guideline applies to this greenfield project.

## Implementation Steps

### Phase 1 — Setup

**1.1 — Scaffold and verify prerequisites** (REQ-01, REQ-06). From the [architecture](./ARCHITECTURE.md), capture the exact IDE/harness versions, host identities, private network path, and local Ollama requirements before wiring real calls.

- [x] T001 [Plan:1.1] Scaffold `package.json`, `package-lock.json`, `tsconfig.json`, and `.gitignore`; add build, type-check, and test scripts and exclude local secrets.
- [x] T002 [Plan:1.1] Document the A/B preflight in `documentation/README.md`: identify physical hosts, confirm the Lead provider points at A, verify B's Ollama model and GPU residency, and confirm raw Ollama is not publicly reachable. Record prerequisite gaps rather than substituting a cloud or same-host run.

### Phase 2 — Foundations

**2.1 — Share contracts and fail-closed configuration** (REQ-02, REQ-04, REQ-05). Use the [MCP and service contracts](./SPECIFICATION.md#service-communication). Keep the operator's host/model binding outside of MCP arguments.

- [x] T003 [Plan:2.1] Define and validate the fixed-host proof's MCP arguments, job states, safe errors, and worker request/response DTOs in `src/contracts.ts`; reject unknown input properties and enforce byte and excerpt limits.
- [x] T004 [Plan:2.1] Parse the fixed-host operator configuration in `src/config.ts` and document placeholders in `config/adapter.env.example` and `config/worker.env.example`. Reject missing or conflicting host identities, unknown bindings, insecure worker endpoints, and parent-host targets.

**2.2 — Build the Reviewer worker** (REQ-02, REQ-03, REQ-04, REQ-05, REQ-06). Implement the [worker API and inference boundaries](./SPECIFICATION.md#service-communication) without adding model-controlled tools.

- [x] T005 [Plan:2.2] Store role instructions in `config/agents/reviewer.md`; implement streaming NDJSON handling in `src/worker/ollama.ts`, with loopback-only Ollama, pinned local model, context/output limits, and terminal-event validation.
- [x] T006 [Plan:2.2] Implement authenticated readiness, submit, status, and cancel routes in `src/worker/index.ts`. Return logical host and worker instance identities; validate the agent/model binding before allocating a slot.
- [x] T007 [Plan:2.2] Implement atomic slot reservation, job-ID idempotency, deadlines, and draining in `src/worker/jobs.ts`. Hold the slot while inference drains; leave ambiguous or restarted workers unavailable until cleared.

### Phase 3 — US1: Prove one remote Reviewer call

**3.1 — Run Lead → Reviewer on B** (REQ-01, REQ-02, REQ-04, REQ-06). Use the [IDE integration instructions](./ARCHITECTURE.md#ide-integration). A temporary proof launcher pins B and checks that B is not A; B remains the authority for the GPU slot. No shared queue is promised in this phase.

- [x] T008 [US1] [Plan:3.1] Register `delegate_reviewer` and `delegate_status` in `src/adapter/tools.ts` using standard MCP tool calls over stdio. Bind the tool to Reviewer; return a job ID at submission and use structured status with a text fallback. Send logs to stderr only.
- [x] T009 [US1] [Plan:3.1] Wire `src/adapter/proof.ts` directly to B's authenticated worker API using the fixed B identity. Use the same job ID for status or reconciliation; do not automatically resubmit after an uncertain worker response.
- [x] T010 [US1] [Plan:3.1] Describe and run the first demo using `.github/agents/lead.agent.md` and `documentation/README.md`. Select Lead, send a benign excerpt, inspect the MCP call and result in the same chat, and correlate the job ID with B's log and per-host GPU telemetry. Confirm no delegated call reached A.

**Milestone 1:** Stop here for feedback if a single fixed Reviewer is enough for the demo. This does not meet the full shared-queue, cancellation, or IntelliJ acceptance requirements.

### Phase 4 — US2: Coordinate work across IDE sessions

**4.1 — Add the shared dispatcher** (REQ-01, REQ-02, REQ-03, REQ-05, REQ-06). Use the [scheduling contract](./SPECIFICATION.md#scheduling-and-job-lifecycle). Cut over the production adapter without changing tool inputs or outputs.

- [x] T011 [US2] [Plan:4.1] Implement the authenticated loopback job API in `src/dispatcher/index.ts` and bounded admission, request-key idempotency, result retention, and shared queue in `src/dispatcher/jobs.ts`.
- [x] T012 [US2] [Plan:4.1] Implement parent exclusion, static agent/model routing, health probes, and oldest-compatible dispatch in `src/dispatcher/scheduler.ts`. Prefer a warm replica, then least recently used; never select A or substitute another agent or model.
- [x] T013 [US2] [Plan:4.1] Wire `src/adapter/index.ts` to the dispatcher, keep submit and status unchanged, expose `delegate_workers` for diagnostics, document one dispatcher shared by both IDEs, and remove `src/adapter/proof.ts` from the final package.

**4.2 — Complete cancellation and ambiguous-outcome handling** (REQ-03, REQ-05). Preserve the distinction between an accepted cancellation and confirmed drainage.

- [x] T014 [US2] [Plan:4.2] Implement worker control timeouts and same-job reconciliation in `src/dispatcher/worker-client.ts`; report `DISPATCH_UNKNOWN` if acceptance stays uncertain, and reroute only after explicit rejection before execution.
- [x] T015 [US2] [Plan:4.2] Complete `delegate_cancel` and cancellation transitions in `src/adapter/tools.ts` and `src/dispatcher/jobs.ts`. Serialize cancellation with terminal results, never release an uncertain slot, and never replay old work after a dispatcher restart.

### Phase 5 — Release checks and operator handoff

**5.1 — Validate the complete MVP** (REQ-01–REQ-06). Use the pass conditions defined in [Observability and acceptance](./SPECIFICATION.md#observability-and-acceptance).

- [x] T016 [Plan:5.1] Verify build/type-check and add focused checks in `test/delegation.test.mjs` using fake Ollama: one active slot, shared queue, idempotent retry, parent exclusion, busy/offline behavior, lost acceptance, cancellation/drain, payload limits, incomplete output, and auth denial. Confirm diagnostics omit context and credentials.
- [ ] T017 [Plan:5.1] Follow the [live release checklist](./README.md#live-release-checklist-t017) on both IDEs. Confirm two overlapping submissions queue on B, the job is traceable across processes, and B being offline produces an explicit error. Verify raw Ollama is unreachable outside B and only approved context is transferred.

**5.2 — Measure whether offloading helps** (REQ-02, REQ-03). Benchmark the T4 configurations described in [GPU sizing](./ARCHITECTURE.md#routing-and-gpu-sizing).

- [ ] T018 [Plan:5.2] Record comparable warm/cold runs in `documentation/benchmark.md`: same-host baseline versus A+B, parent latency, end-to-end delegation time, throughput, VRAM residency, and local submit p95 against the under-1-second target. Add C only if needed; if available, verify overlapping runs on B and C only when both serve Reviewer.

**Milestone 2:** Release the MVP only after all six requirements are demonstrated. A third physical host and a measured speedup are not prerequisites; report the actual results rather than assuming improvement.

### v1 close-out

| Item | State on 2026-12-25 |
|---|---|
| Automated suite | Pass: 33 tests in six files. The dispatcher tests had stopped running because importing the dispatcher started it; `createDispatcher` now lives in `src/dispatcher/server.ts` and `index.ts` only starts it. |
| Limits | Input and output sizes, run, queue, request and worker-call timeouts, retention, and the model context are now operator settings in `src/limits.ts`. Defaults are unchanged. See [limits](./README.md#limits). |
| T017, IDE invocation | Reported working by the operator in both VS Code and IntelliJ. Job IDs and versions are not recorded yet. |
| T017, remaining checks | **Partly verified** in [v2 task T019](./benchmark.md#worker-on-host-b-live-checks-t019): overlapping jobs, context isolation, and access through the tunnel. Skipped by the project owner: job correlation in the worker's log, and offline and recovery behavior. The [steps](./verification-v2.md#4-rest-of-the-live-checks-t019) are written down for later. |
| T018, benchmark | **Not run.** Postponed together with the v2 model trial (T022); see the [steps](./verification-v2.md#6-v1-benchmark-t018). |
| Lead agent definition | Was missing. Added in v2 task T047 as `.github/agents/lead.agent.md`; see [Lead instructions](./README.md#lead-instructions-for-both-ides). |

## Project Structure

```text
package.json, package-lock.json, tsconfig.json
.github/agents/lead.agent.md       # Lead definition for VS Code and IntelliJ
config/*.env.example              # non-secret operator placeholders
config/agents/reviewer.md         # worker role instructions
src/contracts.ts, src/config.ts, src/limits.ts
src/adapter/                     # stdio MCP server
src/dispatcher/                  # workstation queue and routing
src/worker/                      # authenticated runner and Ollama client
test/adapter.test.mjs             # stdio handshake smoke test
test/delegation.test.mjs         # contract and lifecycle verification
documentation/README.md, documentation/benchmark.md
```

## Testing Strategy

- **Before hardware:** Use synthetic tasks and a fake Ollama server behind a test worker. Validate exact tool envelopes and state transitions, count inference starts, and simulate ambiguous network outcomes without running a model.
- **On the GPU PCs:** Capture the IDE tool name and correlation job ID, worker host and model, and GPU activity on A and B. These are required placement evidence; neither a good answer nor a mock is sufficient.
- **If an IDE, private link, or GPU is unavailable:** Report that specific acceptance check as unverified. Do not treat protocol tests as satisfying the IDE or physical-placement checks.

## Requirement Mapping

| REQ ID | Description | Plan Items | Implementation Evidence |
|---|---|---|---|
| REQ-01 | Lead remains in chat and invokes named Reviewer in both IDEs | 1.1, 3.1, 4.1, 5.1 | MCP adapter, Lead definition, and tool/worker job ID correlation from both IDEs |
| REQ-02 | Fixed specialist; never dispatch to the parent or a substitute | 2.1, 2.2, 3.1, 4.1, 5.1, 5.2 | Operator binding validation, scheduler, and A/B placement and negative checks |
| REQ-03 | Shared queue and at most one active delegated run per worker | 2.2, 4.1, 4.2, 5.1, 5.2 | Dispatcher queue, atomic worker reservation, and simultaneous submissions |
| REQ-04 | Explicit bounded text only; advisory result and trusted metadata | 2.1, 2.2, 3.1, 5.1 | DTO validation, tool-free Ollama request, and isolation/limit checks |
| REQ-05 | Explicit failures, cancellation, deadlines, and no duplicate runs | 2.1, 2.2, 4.1, 4.2, 5.1 | Idempotency, reconciliation, terminal-state tests, and drain evidence |
| REQ-06 | Authenticated workers, local-only Ollama, and payload-free logs | 1.1, 2.2, 3.1, 4.1, 5.1 | Private worker API configuration, auth-denial check, and diagnostic log inspection |
