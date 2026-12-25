# Implementation plan v2: Local coding agent over MCP

**Date:** 2026-12-25 | **Status:** Built; live checks postponed, see the [verification steps](./verification-v2.md) | **Builds on:** [v1 plan](./plan.md), [architecture](./ARCHITECTURE.md), [v1 specification](./SPECIFICATION.md)

## Summary

In v1, Lead can only ask for advice on text it pastes in. In v2, Lead can hand over a task such as "fix this failing test". A local Ollama model then searches the project, edits files, runs the tests, and returns a change that you review and apply.

**The agent loop and its tools run on the workstation, where the code is. The GPU host only generates the next model turn.** The agent works in an isolated copy of the project and never edits your open files directly. Commands run in a container. Nothing reaches your working tree until `delegate_apply` is called and approved in the IDE.

v2 ships in three usable steps, each safe to stop at: a read-only **Explorer**, then a **Coder** that edits, then a Coder that also runs commands and tests. `delegate_reviewer` keeps working unchanged.

## What Lead gets

| MCP tool | Purpose | Changes your files? |
|---|---|---|
| `delegate_explorer` (new) | Answer a question about the codebase, with file and line references | No |
| `delegate_coder` (new) | Carry out a coding task in an isolated copy | No |
| `delegate_changes` (new) | Return a finished job's diff, changed files, and check results | No |
| `delegate_apply` (new) | Apply a finished job's diff to the working tree, without committing | **Yes** |
| `delegate_status`, `delegate_cancel`, `delegate_workers` | As in v1; status also reports turn count and the last tool used | No |
| `delegate_reviewer` | As in v1 | No |

The new submit tools take `request_key`, `task`, `workspace`, and optional `context`. `workspace` is an ID from an operator-defined list, never a path. This avoids depending on each IDE to report its open folder correctly.

The local model gets its own small tool set:

| Agent tool | Explorer | Coder | Notes |
|---|---|---|---|
| `list_files`, `read_file`, `search` | Yes | Yes | Output is paged and capped. Search runs in Node, because `rg` is not installed on the workstation. |
| `edit_file`, `write_file`, `delete_file` | No | Yes | An edit replaces exact text that must match once; otherwise the model gets an error it can act on. |
| `run_command` | No | Step 3 | Picks a named command defined by the operator, such as `test` or `type-check`. No free-form shell. |

## Key decisions

| Decision | Choice | Why |
|---|---|---|
| Where the loop runs | In the dispatcher, on the workstation | The code stays there apart from what the model reads. The dispatcher already owns the queue and survives IDE restarts. |
| How a turn reaches the GPU | Each model turn is a worker job with its own ID | Reuses v1's authentication, idempotency, and reconciliation. A turn has no side effects, because tools run on the workstation. |
| GPU slot | The dispatcher reserves the worker for the whole agent run | Keeps v1's one active job per host. The GPU idles during tests; accept that until measurements say otherwise. |
| Isolation of edits | A detached git worktree of a snapshot that includes uncommitted changes to tracked files | You can keep working. Ignored files such as `.env` are never copied. |
| Isolation of commands | A Docker container with no network, credentials, or host mounts beyond the copy | An allowlist alone is not containment: `npm test` runs code the model just wrote. Without a container it could read your files and tokens. |
| Applying a change | A separate MCP call that applies everything or nothing | You stay in control, and the IDE can ask for approval. v2 never commits or pushes. |

**Already checked on this workstation (2026-12-25):** in a throwaway repository, the snapshot included uncommitted edits and left out `.env`. The diff survived a tampered `.git` file in the copy, and a conflicting patch changed nothing. Untracked files were **not** included, so the job must list them for Lead. Docker 29 with Linux containers is running.

**Confirmed by the project owner (2026-12-25):**

- Host B is a cloud machine with two T4s, about 30 GB of VRAM in total. The target is a model such as `qwen3.8:27b` with tools and adjustable thinking.
- v2 is for personal training projects only. Client work stays on Claude and Copilot, so no client repository is registered as a workspace.
- Docker is available on the workstation. Tools for managing Docker and databases move to [v3](#next-v3-connect-other-mcp-servers).

## Tool budget

VS Code allows at most 128 tools per chat request, **shared by every MCP server and built-in tool you have enabled**. This server must stay a small part of that:

| Where | Tools | Limit |
|---|---|---|
| Exposed to Lead in the IDE | 8 in v2 | Never more than 12 |
| Given to the local model | 3 for Explorer, 7 for Coder | Never more than 20 |

The second limit matters more for quality: every tool definition uses context, and a small model picks less reliably from a long list. A test fails the build if either limit is exceeded.

## Requirements

| ID | Requirement |
|---|---|
| REQ-07 | From VS Code and IntelliJ, Lead can delegate exploration and coding tasks on an operator-approved workspace and follow progress through the existing job ID. |
| REQ-08 | Agent tools can reach only the job's isolated copy. Path traversal, absolute paths, symlinks leading outside, and `.git` are rejected. |
| REQ-09 | The user's working tree changes only through `delegate_apply`, which applies the whole diff or nothing. |
| REQ-10 | Commands come from the operator's named list and run in a container with no network and with CPU, memory, process, and time limits. If the container is unavailable, commands are unavailable; they never run on the host instead. |
| REQ-11 | Every run ends within configured limits on turns, time, and context. Hitting a limit is reported as such, and work done so far stays available. |
| REQ-12 | Changed files and command exit codes come from the runner, never from the model's own claims. |
| REQ-13 | v1 rules still apply: never run on the parent host, authenticated workers, and no prompts, code, or command output in logs. |
| REQ-14 | Tool counts stay within the [tool budget](#tool-budget). |

**Out of scope for v2:** committing, pushing, or opening pull requests; free-form shell or web access; agents that start other agents; several agents working on one task; follow-up messages to a finished job; workspaces that are not git repositories; jobs that survive a dispatcher restart.

## How a coding job runs

```mermaid
sequenceDiagram
    participant L as "Lead in the IDE"
    participant D as "Dispatcher and agent loop"
    participant C as "Isolated copy and container"
    participant W as "Worker on host B"

    L->>D: delegate_coder with task and workspace ID
    D-->>L: Job ID
    D->>C: Create copy from snapshot
    loop Until the model finishes or a limit is reached
        D->>W: Model turn with messages and tool definitions
        W-->>D: Tool calls or final answer
        D->>C: Run the validated tool calls
        C-->>D: Capped results
    end
    D->>C: Save the diff and remove the copy
    L->>D: delegate_status, then delegate_changes
    D-->>L: Summary, diff, and check results
    L->>D: delegate_apply after user approval
    D-->>L: Applied, or a conflict with nothing changed
```

## Implementation steps

### Phase 0 — Prove a local model can do this

This is the biggest risk, so it comes first. Everything after it depends on a model that calls tools reliably and fits host B.

- [ ] T019 Complete the remaining [T017 checks](./README.md#live-release-checklist-t017) on the live hosts. v2 relies on the same queueing, isolation, and recovery. **Partly done (2026-12-25):** the worker now runs on host B, and access control and the shared queue [passed](./benchmark.md#worker-on-host-b-live-checks-t019). The project owner decided to skip the rest: job IDs in the worker's log, reading a job from the other IDE, and going offline and recovering. The [steps](./verification-v2.md#4-rest-of-the-live-checks-t019) are written down in case they are run later.
- [ ] T020 On B, record the GPU model, VRAM, and Ollama version. Confirm what this Ollama version does when a prompt exceeds `num_ctx`, when a client disconnects during generation, and when a model is unloaded with `keep_alive: 0`. The Ollama documentation does not state the first two. **Partly done (2026-12-25):** the Ollama behavior and [GPU placement](./benchmark.md#coding-agent-trial-t022) are recorded. What happens to an aborted model load is still open; the check is [prepared](./verification-v2.md#2-aborted-model-load-t020).
- [x] T021 Write `scripts/model-trial.mjs`: a minimal loop against Ollama with ten small synthetic tasks (find a definition, fix a failing test, rename a function). Score valid tool calls, tasks solved, and time per task. It also has an automated test against a fake Ollama.
- [ ] T022 Run it on B for each candidate at 32k and 64k context, and at a low and a higher thinking level. Record tokens per second and VRAM in `documentation/benchmark.md`. Do the outstanding v1 benchmark (T018) in the same session. **Postponed (2026-12-25):** the gate has passed, so this can follow the release. See the steps for [T022](./verification-v2.md#5-model-comparison-t022) and [T018](./verification-v2.md#6-v1-benchmark-t018).

| Candidate (Ollama library, 2026-12-25) | Listed size | Left for context on B |
|---|---|---|
| `qwen3.8:27b` (not tried yet) | 18–19 GB | About 11 GB, split across two cards |
| `muse-glimmer-1.5:30b` (passed the gate) | 19 GB | About 11 GB, split across two cards |
| `mimo-v2.6:9b` (fallback) | 6.6–8.7 GB | More than 20 GB, or a single card |

```powershell
# On B, from a copy of this repository. Needs Node.js 22 or newer, no npm install.
node scripts/model-trial.mjs --model qwen3.8:27b --ctx 32768 --think low --out trial-qwen-32k-low.json
```

Ollama recommends at least 64,000 tokens of context for coding tools, and that needs memory on top of the listed sizes.

**Gate result (2026-12-25): passed** by `muse-glimmer-1.5:30b` at 32k context with low thinking: 10 of 10 tasks and 100% valid calls. See the [benchmark](./benchmark.md). `nvidia-smi` later showed the model spread across both cards. The other runs in T022 are open.

**Gate:** continue if one model solves at least 7 of 10 tasks with at least 95% valid tool calls, without CPU offload. These thresholds are a starting proposal. If none passes, build only Explorer or change the hardware or model before going further.

### Phase 1 — Model turns with tools

- [x] T023 Add turn contracts to `src/contracts.ts`: messages, tool definitions, tool calls, and token counts, with separate size limits. Leave the v1 review contract unchanged.
- [x] T024 Extend `src/worker/ollama.ts` to send `tools`, collect streamed `thinking`, `content`, and `tool_calls`, and return the token counts. Make the thinking level an operator setting per agent. Ollama 0.40.26 gives each call an `id`, which goes back as `tool_call_id`; older versions link only by `tool_name`, so still run calls and return results in order.
- [x] T025 Accept turn jobs in `src/worker/jobs.ts` and `src/worker/index.ts`, reusing slot reservation and reconciliation.
- [x] T026 Let the worker recover without an operator: after a failed turn, unload the model and return to `ready` only once `/api/ps` shows it is gone. Use this only if T020 confirms it is safe; otherwise keep v1's draining state. **Result:** used when `/api/ps` listed the model first. It does not list a model that is still loading, so a timeout during loading still drains the worker. Failed reviews also keep v1's behavior.
- [x] T027 Allow several agents per worker in `DISPATCHER_WORKERS`, so B can serve Reviewer, Explorer, and Coder through its one slot. Keep accepting the v1 format.

### Phase 2 — Explorer (read-only)

- [x] T028 Add a workspace file, `config/local/workspaces.json`, with ID, repository path, allowed agents, and named commands. Validate it at startup and ship an example.
- [x] T029 Create and remove isolated copies in `src/agent/workspace.ts`, under a dedicated data directory outside the repository. Report untracked files as not included. At startup, clean up only copies this program created.
- [x] T030 Implement one path guard in `src/agent/paths.ts` and use it in every file tool. Resolve real paths on each access. Cover Windows cases: drive letters, UNC paths, alternate data streams, reserved names, and case differences.
- [x] T031 Implement `list_files`, `read_file`, and `search` in `src/agent/tools/`, with line numbers, paging, binary detection, and output caps.
- [x] T032 Implement the loop in `src/agent/loop.ts`: validate each call, return tool errors to the model, stop on repeated identical calls, and enforce limits. When the reported token count nears the context limit, replace the oldest tool results with a short placeholder. Replace many at once and rarely: each change discards Ollama's prompt cache, and rereading 13,000 tokens took 44 s on B. **Result:** results are removed above 75% of the context, down to 50%. A run that nears a limit gets one last turn to answer, and the result says which limit was reached.
- [x] T033 Hold the worker for the whole run in `src/dispatcher/scheduler.ts`. On cancel, stop before the next turn or tool call. Give agent jobs their own queue deadline, because v1's 60 s would expire behind one coding job. When the worker itself reports a failed turn, rely on its next probed state instead of v1's quarantine; keep the quarantine for `DISPATCH_UNKNOWN`. **Result:** limits are checked before each turn and tool call. A model turn that has already started runs to its end, so a run can exceed its time limit by one turn.
- [x] T034 Expose `delegate_explorer`, add progress to `delegate_status`, and write `config/agents/explorer.md`.

**Milestone A:** from both IDEs, Lead gets a correct, referenced answer about a real repository without pasting any code. **Reached (2026-12-25), with limits:** both IDEs gave correct answers about a synthetic project, and IntelliJ about a small real repository. The model ran on host B, but the worker ran on the workstation. See the [live run](./benchmark.md#explorer-live-run-t034).

### Phase 3 — Coder (edits)

- [x] T035 Implement `edit_file`, `write_file`, and `delete_file`. Preserve line endings and encoding, and require a file to be read before it is edited. **Result:** a file that is not UTF-8 cannot be edited, because saving it could damage it. `delete_file` does not require reading first, so that binary files can be removed.
- [x] T036 Build the diff in `src/agent/changes.ts` with a temporary index and explicit git paths, so nothing in the copy can redirect git. Reject symlinks and submodules. Flag changes to CI, IDE, and package-script files. Save the patch before removing the copy. **Result:** the copy is recorded before the agent starts and compared with itself afterwards, so only the agent's changes are in the patch. Filter programs such as Git LFS are switched off in copies, because a filter can be a script that the agent has changed. New files that `.gitignore` excludes are reported, not saved.
- [x] T037 Expose `delegate_coder` and `delegate_changes`, and write `config/agents/coder.md`. Page large diffs. **Result:** changes are kept on disk for 7 days, apart from the job record, so they can still be reviewed after the job expires or the dispatcher restarts. A failed or cancelled job also keeps its changes.
- [x] T038 Expose `delegate_apply`: check first, then apply everything or return `CHANGES_CONFLICT` with nothing changed. Refuse a second apply. Mark the tool as modifying files so IDEs can ask for approval. **Result:** git checks the whole patch first but writes files one by one, so a write that fails partway, such as on a locked file, is rolled back. Only the IDE can enforce approval; the dispatcher cannot see it.

**Milestone B:** Lead delegates a small fix, you review the diff, and applying it changes only the listed files. **Reached (2026-12-25), with limits:** one single-line fix in a synthetic project, from one IDE. See the [live run](./benchmark.md#coder-live-run-t037-t038).

### Phase 4 — Coder (commands and tests)

- [x] T039 Implement the container runner in `src/agent/container.ts`: no network, non-root, dropped capabilities, resource limits, and only the copy mounted. Kill the container on timeout, cancel, and dispatcher shutdown. **Result:** the dispatcher stops cleanly on Ctrl+C, and a new start removes containers left by one that was killed. Images are never downloaded automatically. Links that a container makes cannot be read by Windows programs, and links to folders needed their own cleanup step.
- [x] T040 Support an optional `setup` command per workspace, such as `npm ci`. Run it with network access **before** the model's first turn, so it only ever runs code that was already yours. Measure install time on Windows mounts and cache dependencies if it is too slow. **Result:** 183 packages took 28 s on the mount, 25 s with a warm download cache, and 3 s on the container's own disk. The mount is the cost, so a download cache was not added. Keeping packages in a Docker volume would help, if 28 s per job turns out to matter. If setup fails, the job continues without commands and reports why.
- [x] T041 Expose `run_command` for the workspace's named commands. Return the exit code and the start and end of long output.
- [x] T042 Record each command, exit code, and whether files changed afterwards, and report that in status and `delegate_changes`. A stale pass must not look current. **Result:** the dispatcher records the files as a git tree before each command and compares it with the final tree. A command that changes files itself also counts as out of date. Coder cannot edit what setup installed, because such a change would affect tests without being in the diff; a command still could.

**Milestone C:** the Coder fixes a failing test, reruns it, and the reported pass matches a manual run after applying. **Reached (2026-12-25), with limits:** one small fix in a synthetic project, from one IDE. Coder ran the test only after its edit. See the [live run](./benchmark.md#coder-with-commands-live-run-milestone-c).

### Phase 5 — Release

- [x] T043 Add tests with a scripted fake model for the full loop, limits, tool budget, cancellation at each stage, conflicts, and dispatcher restart. **Result:** [these tests](../test/agent-loop.test.mjs) run the adapter, dispatcher, and HTTPS workers as separate programs. They found a bug: when two workers started jobs in one workspace at the same moment, a job could fail with `WORKSPACE_UNAVAILABLE`, because both needed git's index lock. The dispatcher now takes one snapshot of a repository at a time. Another program that holds that lock at that moment, such as an IDE, can still cause this error. The restart test stops the dispatcher during a model turn, without a running container; removing a stopped dispatcher's containers has its own test.
- [x] T044 Add hostile tests: path escapes, links to outside files, a tampered `.git`, commands attempting network or host access, and repository text that tells the model to ignore its instructions. Confirm the logs contain no code or prompts. **Result:** no way out was found. The [full-chain test](../test/agent-loop.test.mjs) assumes the worst case: a scripted model that does everything the text in the project says. The output of all programs, including the IDE adapter, contained no code, prompts, or tokens. [Container tests](../test/agent-container.test.mjs) show that a command cannot reach a server on the workstation that setup can reach, and a [hostile test script](../test/agent-run.test.mjs) could not change the project or fake its exit code. Whether a real model follows such text was not tested. One small leak remains: a command can read the copy's `.git` file, so the model on B can see the project's path on the workstation, which can include a user name.
- [ ] T045 Run ten real tasks from both IDEs. Record success rate, time, turns, and how many diffs you accepted without changes. **Prepared, not run (2026-12-25):** this repository is the test project, registered as a workspace on the workstation. The [prompts and results table](./verification-v2.md#3-ten-real-tasks-t045) are ready. Its tests have not been run in the container yet.
- [x] T046 Update the README, architecture, and specification, including setup of Docker images and workspaces. **Result (2026-12-25):** all three cover Explorer and Coder. Images and workspaces are explained in the [operating guide](./README.md#workspaces-for-explorer-and-coder). Update them again if T045 changes the limits or advice.
- [x] T047 Add the missing Lead agent definition for VS Code and equivalent instructions for IntelliJ: when to delegate, to review the diff, and to ask before applying. **Result (2026-12-25):** both IDEs use one file, `.github/agents/lead.agent.md`, with [setup steps](./README.md#lead-instructions-for-both-ides). It also tells Lead to stop when a job fails, because in the [first live attempt](./benchmark.md#coder-with-commands-first-live-attempt-milestone-c) Copilot wrote the fix itself. In VS Code, Lead [delegated by itself and asked before applying](./benchmark.md#lead-instructions-live-check-in-vs-code-t047), even when told to apply in advance. With the dispatcher stopped, it edited nothing. It also wrongly denied an earlier job, so the instructions now rely on job IDs. With a fixed model, the whole flow up to `delegate_apply` then worked, Lead submitted nothing for a file that does not exist, and it looked up an earlier job before answering about it. After a "no", it changed nothing. In IntelliJ, Lead first read the files itself instead of calling Explorer, so its delegation rule is now stricter. After that, the same checks [passed there too](./benchmark.md#lead-instructions-live-check-in-vs-code-t047). Each check ran once.

**Milestone D:** release v2 when REQ-07 to REQ-14 are demonstrated, not just implemented. **Not reached yet:** the [release decision](./verification-v2.md#release-decision-milestone-d) lists what is shown and what is open.

## Proposed starting limits

| Setting | Explorer | Coder |
|---|---|---|
| Total run time | 5 min | 20 min |
| Model turns | 20 | 50 |
| One model turn | 3 min | 3 min |
| One command | Not available | 5 min |
| Queue deadline | 30 min | 30 min |
| Tool result returned to the model | 16 KiB | 16 KiB |
| Unapplied patches kept on disk | Not applicable | 7 days |

Every value is an operator setting. B is a cloud host, so expect to raise the turn and total times after T022, and adjust again after T045.

## Risks

| Risk | Response |
|---|---|
| The cloud host stops or disconnects during a job | Edits live on the workstation, so save the diff so far and report the job as failed. Restarting B needs no recovery of project files. |
| Small local models solve too few real tasks | Phase 0 gate; keep tasks small; Lead stays responsible for the outcome |
| Text in a repository manipulates the model | Assume it will happen: isolated copy, no network, no credentials, human approval |
| Client code reaches host B or a tunnel provider | Workspaces are opt-in, and only training projects are registered. Using v2 for client work would need a new decision and approval of the hosts and network path. |
| Applied code is later run on the host | Show the diff and flag risky files. Review before running, as with any contribution. |
| The change is based on outdated files | Applying checks for conflicts and changes nothing if they exist |

## Next: v3, connect other MCP servers

Not part of v2. The idea is that the local agent can also use existing MCP servers, such as one for Postgres. The dispatcher would act as an MCP client: it starts the servers the operator configured and offers selected tools to the local model.

| Source | Possible? | Notes |
|---|---|---|
| Standalone Postgres MCP servers | Yes | For example [Postgres MCP Pro](https://github.com/crystaldba/postgres-mcp), which runs over stdio and has a restricted, read-only mode. Also use a read-only database account on a development database. |
| Docker | Yes, with care | Start with fixed operations such as listing containers and reading logs. Full Docker access amounts to control of the workstation. |
| Pylance and the VS Code PostgreSQL extension | Probably not directly | [VS Code's guide](https://code.visualstudio.com/api/extension-guides/ai/mcp) says extension-provided servers need a connected editor. Lead can already use them in VS Code and pass the findings on as `context`. |
| Python code intelligence for the local agent | Yes, another way | Run Pyright, the open-source type checker behind Pylance, as a named command. This already works with v2's `run_command`. |

v3 keeps the tool budget: the operator selects individual tools per agent, never a whole server. Third-party servers run with their own credentials and outside the container, so each one needs a review before it is enabled.

## Project structure (additions)

```text
src/agent/loop.ts, workspace.ts, paths.ts, changes.ts, container.ts
src/agent/tools/                  # file, search, and command tools
config/agents/explorer.md, coder.md
config/workspaces.example.json    # real file goes in config/local/
scripts/model-trial.mjs
test/agent-*.test.mjs
documentation/benchmark.md
documentation/verification-v2.md  # postponed live checks
```

## Requirement mapping

| Requirement | Tasks |
|---|---|
| REQ-07 | T027, T028, T033, T034, T037, T045, T047 |
| REQ-08 | T029, T030, T031, T035, T044 |
| REQ-09 | T036, T038, T043 |
| REQ-10 | T039, T040, T041, T044 |
| REQ-11 | T032, T033, T043 |
| REQ-12 | T036, T042 |
| REQ-13 | T019, T025, T026, T043, T044 |
| REQ-14 | T032, T037, T043 |

## References

- Ollama: [tool calling](https://docs.ollama.com/capabilities/tool-calling), [chat API](https://docs.ollama.com/api/chat), [context length](https://docs.ollama.com/context-length), [models with tool support](https://ollama.com/search?c=tools)
- Git: [worktree](https://git-scm.com/docs/git-worktree), [apply](https://git-scm.com/docs/git-apply)
