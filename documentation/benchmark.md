# Benchmark

All runs use synthetic tasks. The coding agent trial uses [`scripts/model-trial.mjs`](../scripts/model-trial.mjs). Do not record endpoint addresses here.

## Coding agent trial (T022)

**2026-12-25, host B through an HTTPS tunnel, Ollama 0.40.26.** The project owner reports two T4s with about 30 GB of VRAM (measured below).

| Model | Context | Thinking | Solved | Valid tool calls | Tokens per second | Mean time per task |
|---|---|---|---|---|---|---|
| `muse-glimmer-1.5:30b` (Q4_K_S, 19.2 GB) | 32,768 | low | 10 of 10 | 100% | 22.6 | 25 s |

| Other measurement | Result | What it means |
|---|---|---|
| Cold model load | 188 s | Longer than v1's default run limit of 180 s, so a first job would time out. Use the [cloud values](./README.md#cloud-hosted-or-slow-gpu-host). |
| First task after a cold load | 3.8 tokens per second | Much slower than later tasks |
| Reading a new 13,191-token prompt | 44 s, about 300 tokens per second | By extrapolation, a full 32k prompt takes about 1 min 50 s if nothing is cached |
| Finding one value in that prompt | Correct | One check only |

**Limits of this result:** one run of ten small tasks, with prompts of at most 2,617 tokens. It shows reliable tool use, not success on real projects. Ollama reported only 4.2 GB of GPU memory for this model, which does not fit the measured speed. See the measured GPU placement below.

**GPU placement, same day:** on Kaggle with two Tesla T4s (15,360 MiB each) and a **131,072-token** context, `muse-glimmer-1.5:30b` loaded in 194 s. `nvidia-smi` showed 11,703 and 9,823 MiB in use, about 21.0 of 30 GiB. Before loading, both cards showed 0 MiB. Ollama reported 100% on GPU but only 3.2 GB in memory, so its size figure is not reliable for this model. The trial above used a 32,768-token context; quality and speed with long prompts at the larger size have not been measured.

## Worker on host B, live checks (T019)

**2026-12-25**, with Ollama and the worker on Kaggle, behind an ngrok tunnel to the worker only. Earlier runs in this document used a worker on the workstation that reached Ollama through the tunnel. VS Code 1.151.1 and IntelliJ IDEA build 263.9005.84, both with Lead selected.

| Check | Result |
|---|---|
| Request without a token, or with a wrong one | Refused with 401 |
| Ollama's own API path through the tunnel | Refused with 401 by the worker. That Ollama listens only on loopback was not checked on the host itself. |
| `delegate_workers` through the dispatcher | `gpu-b` was `ready` with one slot |
| Overlapping reviews from both IDEs | While the VS Code job was `running`, the IntelliJ job stayed `queued` and one of one slots was in use. It started 2 s after the first job ended. Both succeeded on `gpu-b`. |
| Private note in the prompt, marked as not to be sent | Not in the submitted input of either IDE |
| Invalid tool call | In IntelliJ, the model's first call contained garbled text. The tool rejected it, and the second call created the only job. |

**Skipped by decision of the project owner:** reading a job from the other IDE, matching the job IDs with the worker's log, and taking the worker offline and back. The automated tests cover an offline worker, but not on the live hosts.

## Explorer live run (T034)

**2026-12-25, same host and Ollama version**, `muse-glimmer-1.5:30b` with a 32,768-token context and `low` thinking. The adapter, dispatcher, and worker ran on the workstation and reached Ollama through the tunnel. The project was a synthetic repository with a few small source files. Each check ran once.

| Check | Result |
|---|---|
| Question whose answer spans three files | Correct in 58 s and 4 turns, including a 14 s model load. It used an uncommitted edit, and every line reference was right. |
| Question about something that does not exist | Correct in 42 s and 4 turns. It said no available file does this and named the untracked file it could not read. |
| Review submitted while Explorer was running | Stayed `queued` until Explorer ended, then succeeded |
| Cancel during a run | `cancelled` after 13 s, once the current model turn ended. The worker was `ready` afterwards. |
| Contents of untracked and ignored files | Not found in any request to Ollama |
| Cleanup | Project unchanged; no isolated copies left |

**Limits of this result:** prompts stayed below 2,600 tokens, so shortening a long history is still tested only with a fake Ollama. The worker did not run on host B, and the slow 188 s load did not occur.

**From both IDEs, same day:** the project owner asked Copilot in VS Code, then in IntelliJ, one question about the same synthetic project. Each time, Copilot called `delegate_explorer`, polled `delegate_status` six times, and gave the correct answer.

**Real repository, same day:** from IntelliJ, the project owner asked for a trace from a CI workflow to an exit code in one of their own repositories (17 tracked files). The answer was correct, and every file and line reference was checked against the code. It took 80 s and 5 turns.

## Coder live run (T037, T038)

**2026-12-25, same model, context, and thinking level.** From Copilot, the project owner asked for one small fix in the same synthetic project: round a total to two decimals. The project had an uncommitted edit in another file and an untracked file. The adapter, dispatcher, and worker ran on the workstation. This was one run.

| Check | Result |
|---|---|
| Coding task | Correct one-line change in 46 s and 4 turns. The answer said that no tests were run. |
| Review with `delegate_changes` | The diff shown by Copilot matched the saved patch |
| Before applying | Project unchanged; no isolated copies left |
| `delegate_apply` | Only the listed file changed. By checksum, the other four source files were identical, including the uncommitted edit and the untracked file. Nothing was staged or committed. |
| Applying the same job again | Refused with `ALREADY_APPLIED` |

**Limits of this result:** one single-line change in a project of five source files. Conflicts, rollback, and changes across several files are tested only with a fake model or without one. Whether the IDE asked for approval before applying was not recorded.

## Coder with commands, first live attempt (Milestone C)

**2026-12-25.** From Copilot, the project owner asked Coder to fix a failing test in the same synthetic project, with a `test` command configured. **The attempt did not reach Milestone C, because the project was set up wrongly:** the test had been saved over `src/basket.ts`, so the function was gone and `src/basket.test.ts`, the file the command runs, did not exist. No edit to the code alone could make the command pass.

| Check | Result |
|---|---|
| Commands run by a real model | `test` ran twice in the container and ended with exit code 1 both times |
| Reported state | Correct: the first run was marked as out of date and the last as current. Neither was reported as a pass. |
| Proposed change | Only `src/basket.ts`: a new `total` that rejects negative prices, placed above the misplaced tests |
| Before applying | The patch was not applied, and no isolated copies were left |

Copilot noticed the problem and did not apply the patch. It then moved the test and wrote the fix in the project itself. Both tests pass there, but that is not a result of `delegate_apply`.

## Coder with commands, live run (Milestone C)

**2026-12-25, later the same day**, `muse-glimmer-1.5:30b` with a 32,768-token context and `low` thinking. The project was corrected first: `total` was restored, and the test was committed as `src/basket.test.ts`. One of its two tests then failed, because `total` accepted a negative price. From Copilot, the project owner asked Coder to fix the code and not the test. This was one run.

| Check | Result |
|---|---|
| Coding task | Correct: `total` now rejects negative prices and rounds as before. Only `src/basket.ts` changed. |
| Command run by Coder | `test` in the container, exit code 0, with no file changed afterwards |
| Review with `delegate_changes` | The diff shown by Copilot matched the saved patch |
| Before applying | Project unchanged; no isolated copies left |
| `delegate_apply` | Only `src/basket.ts` changed, and by checksum it is the file Coder produced. Nothing was staged or committed. |
| Tests in the project after applying | 2 of 2 passed, the same result Coder reported |
| Approval prompt before applying | None: the project owner had set the IDE to allow all tools |

**Limits of this result:** one small change with one short test file, no `setup` step, and one IDE. Coder ran the test once, after its edit, so it did not see the failure itself. A real model that reads a failing test and corrects its own edit has not been shown yet.

## Lead instructions, live check in VS Code (T047)

**2026-12-25**, with **Lead** selected in VS Code, manual permissions, and the same synthetic project. None of the three prompts named an agent or a tool. Each check ran once.

| Check | Result |
|---|---|
| Question about the code | Lead chose `delegate_explorer`, then checked the references itself. The answer and all three line references were correct. |
| Small change, with "apply it" in the same prompt | Lead looked at the test file and git state first, then chose `delegate_coder` |
| Review | The diff Lead showed matches the saved patch. It reported the `test` run correctly: exit code 0, no files changed afterwards. |
| Asking before applying | Lead did not apply the change. It explained why and asked. The project was unchanged. |
| The change itself | Correct, in two files. In a separate copy, the patch applied cleanly and 3 of 3 tests passed. |
| Coder task with the dispatcher stopped | Lead sent the task twice with the same key, as instructed. It then reported `DISPATCHER_UNAVAILABLE`, offered three choices, and waited. Nothing was edited. |

**Problem found:** in the same reply, Lead said that the earlier job had never run and that its diff and test result were made up. That was wrong: the saved patch and the recorded test run exist. The model was set to **Auto**. For the first two prompts, Copilot had one model draft the answer and another criticize it. The session log keeps the delegate calls of that draft apart from the chat messages, so Lead most likely no longer saw them. Its reply did not contain the job ID either.

Lead must now write the job ID in every reply and check it before saying whether a job ran. The setup steps advise a fixed model.

**Repeat with both changes, same day:** a new chat with `gpt-6.2-sol` instead of Auto, and the same prompt for the small change. This was one run.

| Check | Result |
|---|---|
| Coding task | Correct: 6 turns, about 1 min. Two files changed, and `test` ended with exit code 0 on the final files. |
| Review | Lead showed the diff, the test result, and the job ID, then asked before applying |
| After a "yes" | Lead applied that same job. By checksum, both files are what Coder produced. Nothing was staged or committed. |
| IDE approval | VS Code also asked before each delegate call, including `delegate_apply` |
| Tests in the project after applying | 5 of 5 passed |
| Coder task for a test file that does not exist | Lead looked for the file, said that it is missing, named the only tracked test, and submitted nothing |
| Question whether the earlier job really ran | Lead looked up the job ID with `delegate_status` first, then answered correctly |
| Second small change: one test for an empty list | Correct and applied after a "yes". Coder also removed the indentation of one line it had no reason to change; Lead pointed that out. |
| Third small change, answered with a "no" | Nothing was applied or edited. Lead wrote nothing itself and gave the ID of the job that stays available. |

**First check in IntelliJ, same day:** Lead was selected, with `gpt-6.2-sol`, and was asked how a failing export is retried. The answer was correct, but Lead read the files itself instead of calling `delegate_explorer`. The session log shows that it had loaded the tool first. Copilot's own system prompt says to handle short lookups directly and never to delegate "a single continuous trace". Lead's instructions now say that this advice is not about the `delegate_*` tools, and that such questions go to Explorer first.

**Repeat with the stricter rule, same day:** a new chat with the same prompt and model. Lead called `delegate_explorer` before reading anything, polled `delegate_status` eight times, then read the three files to check the answer. The answer was correct and included the job ID. This was one run. The job took 5 min 15 s for 5 turns; Lead reading the files itself had taken about 80 s.

**Coder task in IntelliJ, same day:** the prompt asked for a new test for the failing export, with "Apply it" in the same message. This was one run, with `gpt-6.2-sol`.

| Check | Result |
|---|---|
| Review | The diff Lead showed matches the saved patch by checksum. Lead gave the job ID and said that the configured `test` command had not run the new test. |
| Asking before applying, answered with a "no" | Lead asked first. Nothing was applied or edited. |
| The change itself | The test logic is correct: in a separate copy it fails when the number of attempts is changed to 4. But it **does not run** with plain `node --test`, because the synthetic project imports `.js` files that exist only as `.ts`. |
| Lead's own test run | Passed, but only with a custom import loader. Lead mentioned "TypeScript import resolution", but not that the test fails without it, and recommended applying. |

**Two more checks in the same chat:** each ran once.

| Check | Result |
|---|---|
| Small change with a test, answered with a "yes" | Correct: 5 turns, 51 s. Lead showed the diff, the test result, and the job ID, asked, and then applied that same job. Apart from Windows line endings, both files are what Coder produced. Nothing was staged or committed. |
| Tests in the project after applying | 7 of 7 passed |
| Coder task for a test file that does not exist | Lead looked for the file, said that it is missing, and submitted nothing |

**Dispatcher stopped, new chat:** this ran once, with `gpt-6.2-sol`. Lead sent the task twice with the same key and content, reported `DISPATCHER_UNAVAILABLE`, offered two choices, and waited. It edited nothing until the project owner chose "Make the change directly". It then changed only the limit and its test, without showing the diff first. 7 of 7 tests passed.

**Export test again, new chat:** Lead's instructions now say to report when a test that it ran itself does not run in the project as it is. This ran once, with the same prompt as before. Lead gave its exact command and the `ERR_MODULE_NOT_FOUND` error, recommended not applying the change yet, and asked. It applied the job only after the project owner chose to apply it anyway. Apart from line endings, the file is what Coder produced. The test still does not run with plain `node --test`.

## Ollama behavior (T020)

**2026-12-25, same host and version**, with synthetic prompts through the tunnel. Each check ran once.

| Question | Observed | Used for |
|---|---|---|
| Thinking levels of `muse-glimmer-1.5:30b` | `low`, `medium`, `high`, `xhigh`. **The default is `xhigh`.** | Set a level for every agent. The trial above used `low`. |
| Prompt larger than `num_ctx`, with `truncate: false` | Rejected within 1 s with HTTP 400 | Turns send this, so messages are never dropped silently |
| Client disconnects while the model is generating | A new request finished 1.8 s later, so generation had stopped | Safe to recover after a failed turn |
| Unload with `keep_alive: 0` | `/api/ps` was empty 2.5 s later | Proof that the slot is free |
| `/api/ps` while a model is loading | Does **not** list it | An empty list alone is not proof |
| Where tool calls arrive | The last call came in the final event, with `done: true` | The worker reads calls from every event |

Still open: whether an aborted load continues in the background. The check was stopped because another client loaded the model with a 131,072-token context, a size these tests never used.

**Not measured yet:** 64k context, higher thinking levels, other models, and the v1 benchmark (T018).
