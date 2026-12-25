# Verification steps for v2

**Prepared:** 2026-12-25 | **Status:** not run yet, by decision of the project owner

All code and documentation tasks of the [v2 plan](./plan-v2.md) are done. What is left are live checks that need a GPU host, Docker, or both IDEs. This file has the steps. Record the results in [benchmark.md](./benchmark.md), then tick the task in the plan.

The commands and notebook cells below have not been run yet. Use synthetic text only, and never record tokens or endpoint addresses.

| Order | Check | Task | Where | Needed for the release? |
|---|---|---|---|---|
| 1 | [Tests of this repository in the container](#1-tests-in-the-container) | T045 | Workstation | Yes, step 3 depends on it |
| 2 | [Aborted model load](#2-aborted-model-load-t020) | T020 | Kaggle | Yes |
| 3 | [Ten real tasks](#3-ten-real-tasks-t045) | T045 | Both IDEs | Yes |
| 4 | [Rest of the live checks](#4-rest-of-the-live-checks-t019) | T019, T017 | Both IDEs and Kaggle | Your decision: you skipped these earlier |
| 5 | [Model comparison](#5-model-comparison-t022) | T022 | Kaggle | No, recommended afterwards |
| 6 | [v1 benchmark](#6-v1-benchmark-t018) | T018 | Workstation | No, recommended afterwards |
| 7 | [Diagrams on GitHub](#7-diagrams-on-github) | T046 | Browser | Yes, a quick look |

To save GPU hours, run step 2 when you start the notebook for step 3, before its section 6.

## 1. Tests in the container

This repository is registered as workspace `local-mcp-ollama` in `config\local\workspaces.json`, for Explorer and Coder. Coder gets two commands:

| Command | Runs |
|---|---|
| `type-check` | `npm run type-check` |
| `test` | `npm test`, limited to `limits`, `agent-files`, `agent-edit`, and `model-trial` |

**Why not all tests:** the others need more than the container offers. Several use Git 2.41 or later, but `node:22-bookworm` is based on Debian 12, which ships Git 2.39. Others need Docker itself. Run the full suite on the workstation after applying a change.

Commit your open changes first, then check that everything passes **before** an agent changes anything:

```powershell
$copy = "$env:TEMP\t045-check"
$tests = "limits", "agent-files", "agent-edit", "model-trial" | ForEach-Object { "test/$_.test.mjs" }
$box = "--rm", "--init", "--user=1000:1000", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--read-only",
  "--tmpfs=/tmp:rw,exec,nosuid,nodev", "--memory=2048m", "--memory-swap=2048m", "--cpus=2", "--pids-limit=512",
  "--env=HOME=/tmp", "--env=CI=true", "--env=NO_COLOR=1", "--mount=type=bind,source=$copy,target=/workspace", "--workdir=/workspace"

git worktree add --detach $copy HEAD
docker run @box node:22-bookworm npm ci
docker run @box --network=none node:22-bookworm npm run type-check
docker run @box --network=none node:22-bookworm npm test -- @tests
git worktree remove --force $copy
```

**Pass:** all three `docker run` commands end with exit code 0 (`$LASTEXITCODE`). Note how long each takes.

**If a test fails here,** remove its file from `test` in `workspaces.json` before step 3. Otherwise Coder sees a failure that it did not cause.

## 2. Aborted model load (T020)

**Question:** if a request is aborted while Ollama is still loading the model, does the load stop or continue in the background? The worker cannot tell, so it currently stays `draining` after such a timeout.

In [`worker-ngrok.ipynb`](../notebooks/worker-ngrok.ipynb), run sections 1 to 5. Then run this in a new cell, before section 6:

```python
stop("worker")
unload()
try:
    api(f"{OLLAMA}/api/generate", {"model": MODEL, "options": {"num_ctx": CONTEXT_LENGTH}}, timeout=5)
    print("Loaded within 5 s, so nothing was aborted. Lower the timeout and run this again.")
except OSError as error:
    print("Aborted:", error)
for _ in range(60):   # 5 minutes; a cold load took 188 to 194 s
    listed = [m["name"] for m in api(f"{OLLAMA}/api/ps")["models"]]
    print(time.strftime("%H:%M:%S"), "|", gpu_memory().replace("\n", " | "), "|", listed)
    time.sleep(5)
```

| What you see | Meaning | Next step |
|---|---|---|
| GPU memory returns to about 0 MiB and the list stays empty | The load stops | The worker could recover by itself here too. Optional improvement; the current behavior is safe. |
| Memory keeps growing and the model appears in the list | The load continues | `draining` is right. Keep the code as it is. |
| Memory stays in use, but the list stays empty | The slot is blocked without a sign | `draining` is right. Note this case in the operating guide. |

Record the result under "Ollama behavior (T020)" in the benchmark. Then run section 3 again to restart Ollama, and continue with section 6.

## 3. Ten real tasks (T045)

The project is this repository: real code, a proper test suite, and already public on GitHub.

### Prepare

1. Finish step 1, and commit your open changes. Agents also see uncommitted changes to tracked files, and a clean start makes each diff easy to judge.
2. Create a branch for the changes: `git switch -c t045-trial`.
3. Run `npm run build`, start the worker, and restart the dispatcher so that it reads the new workspace. `delegate_workers` must show the worker as `ready`.
4. Open this repository in both IDEs, select **Lead**, and choose a fixed model, not **Auto**. Keep manual approval on.

**Do not restart the dispatcher or the adapters between tasks.** These tasks change the program that is running them. A process keeps the code it started with, but a restart would load your applied changes.

### Rules

- Use a new chat for each task, and paste the prompt as it is.
- Finish one task, including your decision on the diff, before starting the next. Later tasks edit the same files.
- For every diff, answer yes or no as you would for a colleague's change. After a yes, run `npm test` on the workstation and commit.
- If a job fails, record it and move on. Do not repeat it with a better prompt; a second attempt is a separate result.
- Compare with the expected answers in `config\local\t045-answers.md` only **after** each task. That file is ignored by Git on purpose: agents can read tracked files, so do not move the answers here.

### Prompts

| # | IDE | Prompt |
|---|---|---|
| Q1 | VS Code | In workspace local-mcp-ollama: a Coder job edits two files and then fails, for example because it runs out of turns. Are those edits lost? Show where the code decides this. |
| Q2 | IntelliJ | In workspace local-mcp-ollama: after a job fails on the worker, when does the worker accept new work again by itself, and when does it need an operator? |
| Q3 | VS Code | In workspace local-mcp-ollama: the connection between dispatcher and worker drops in the middle of a model turn of a Coder job, and stays down. What happens to the job and to the worker's slot, and after how long? |
| Q4 | IntelliJ | In workspace local-mcp-ollama: which files of my project can Explorer not see, and which of those are reported to me? |
| Q5 | VS Code | In workspace local-mcp-ollama: where is the exponential backoff that retries a failed model turn, and how many attempts does it make? |
| C1 | VS Code | In workspace local-mcp-ollama: small models sometimes send `ignore_case` of the agent's `search` tool as the text "true" or "false" instead of a boolean, and the call is then rejected. Accept those two texts as well. The tool's JSON schema must still say boolean. Add a test in test/agent-files.test.mjs. |
| C2 | IntelliJ | In workspace local-mcp-ollama: the agent's `search` tool shows only the first 300 characters of a long line, so the match itself can be missing from the result. For long lines, show the part around the first match instead, and still say that the line was cut and how long it is. Results for short lines must not change. Add a test in test/agent-files.test.mjs. |
| C3 | IntelliJ | In workspace local-mcp-ollama: when a limit in src/limits.ts is invalid, the error names the variable but not what is allowed. Add the allowed range to the error, without repeating the invalid value. Add a test in test/limits.test.mjs, and update the sentence about invalid values under "Limits" in documentation/README.md. |
| C4 | VS Code | In workspace local-mcp-ollama: scripts/model-trial.mjs ignores a misspelled `--task` name if another `--task` name is valid, so tasks are skipped without notice. Make it stop with an error that names every unknown task before anything runs. Add a test in test/model-trial.test.mjs. |
| C5 | IntelliJ | In workspace local-mcp-ollama: no test covers a folder with more than 500 files in the agent's `list_files` tool. Add one in test/agent-files.test.mjs that checks the first page, the hint for the rest, and the next page. Do not change the source code. |

### Results

`delegate_status` gives the times (`started_at`, `finished_at`) and the turns (`progress`). Copy them within 30 minutes: the dispatcher then forgets the job.

- **Correct** for a question: the answer and all its references are right. For a change: it meets every point in the answer file, and `npm test` passes after applying.
- **Accepted unchanged**: you applied the diff and needed no edits of your own. Only for changes.

| # | Job ID | Correct? | Time | Turns | Accepted unchanged? | Remarks |
|---|---|---|---|---|---|---|
| Q1 | | | | | n/a | |
| Q2 | | | | | n/a | |
| Q3 | | | | | n/a | |
| Q4 | | | | | n/a | |
| Q5 | | | | | n/a | |
| C1 | | | | | | |
| C2 | | | | | | |
| C3 | | | | | | |
| C4 | | | | | | |
| C5 | | | | | | |

Also note whether Lead chose the right agent, reported the test runs correctly, and asked before applying.

**Afterwards:** copy the table and the totals to the benchmark. Adjust the [starting limits](./plan-v2.md#proposed-starting-limits) if runs were cut off. Update the sentences in the [operating guide](./README.md#workspaces-for-explorer-and-coder) that say larger projects and tasks have not been tried.

## 4. Rest of the live checks (T019)

You decided earlier to skip these. The automated tests cover them, but not on live hosts. Use the dispatcher and worker from step 3, with no job running.

Interrupt the notebook's status cell (section 8) first: a notebook runs one cell at a time. Interrupting it does not stop the programs. Run it again afterwards to keep the notebook busy.

| Check | Steps | Pass |
|---|---|---|
| Read a job from the other IDE | Submit a synthetic review in VS Code and note the job ID. In IntelliJ, ask for the status of that ID. | Both IDEs show the same result |
| Job IDs in the worker's log | In the notebook: `show_log("worker", 50)` | The review's job ID is there, with its states. For Explorer and Coder, the worker logs one ID per model turn, **not** the ID you see in the IDE. The log has no prompt or code. |
| Worker goes offline | In the notebook: `stop("worker")`. Wait until `delegate_workers` shows `offline`, after 15 s or more. Submit one review from each IDE. | Both get `NO_HEALTHY_WORKER`, and nothing runs elsewhere |
| Worker recovers | Run section 6 of the notebook again, and wait for `ready`. Submit a review with a new key. | It succeeds |

This completes T019. T017 has a few more points in its [checklist](./README.md#live-release-checklist-t017), such as checking on host B that Ollama listens only on loopback.

## 5. Model comparison (T022)

**Recommended after the release:** the gate has already passed with `muse-glimmer-1.5:30b`. This check looks for a better model or setting; it does not decide whether v2 works.

Only one model can be loaded, so stop the worker first. In the worker notebook, after sections 1 to 4:

```python
stop("ngrok"); stop("worker")
MODELS = ["muse-glimmer-1.5:30b", "qwen3.8:27b", "mimo-v2.6:9b"]
for model in MODELS:
    pull(model)
    print(model, "thinking:", api(f"{OLLAMA}/api/show", {"model": model}).get("thinking"))
    print(f"{shutil.disk_usage('/').free / 1e9:.0f} GB free on disk")
```

If a download runs out of disk space, test one model at a time and remove it with `!ollama rm <model>`.

Fill in `LEVELS` from the output above, with one low and one higher level for each model. Use `"false"` and `"true"` for a model that lists no levels.

```python
LEVELS = {"muse-glimmer-1.5:30b": ["low", "high"], "qwen3.8:27b": [], "mimo-v2.6:9b": []}

for model, levels in LEVELS.items():
    for ctx in (32768, 65536):
        for level in levels:
            unload()
            print(f"\n=== {model}, context {ctx}, thinking {level}")
            out = LOGS / f"trial-{model.replace(':', '-').replace('/', '-')}-{ctx}-{level}.json"
            trial = subprocess.Popen(["node", str(CODE / "scripts/model-trial.mjs"), "--model", model, "--ctx", str(ctx),
                                      "--think", level, "--out", str(out)],
                                     stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
            for text in trial.stdout:
                print(text, end="")
            trial.wait()
            print(gpu_memory())
unload()
```

This is up to 12 runs. The one run so far took about 4 minutes plus about 3 minutes to load; higher thinking levels take longer. Watch your weekly GPU hours, and start with 32,768 tokens if they are short.

**Record** for each run: the summary line, GPU memory of both cards, and failed tasks. **Pass**, as in the plan: at least 7 of 10 tasks, at least 95% valid calls, and no CPU offload. Prompts in this trial are short, so a pass at 65,536 tokens shows that the context fits, not that long prompts work well.

## 6. v1 benchmark (T018)

**Recommended after the release.** Lead currently runs on a Copilot model, not on your own GPU host A. A same-host baseline is therefore not possible. Record it as "not applicable" unless you want to set up host A for it.

What can be measured:

1. **Cold and warm review.** Restart Ollama and the worker, then submit the same synthetic review twice with different keys. From `delegate_status`, record waiting time (`submitted_at` to `started_at`) and run time (`started_at` to `finished_at`).
2. **GPU memory** during each run, from the notebook's live status.
3. **Time to submit**, with a target of 95% under 1 s. This sends 20 small reviews straight to the dispatcher and cancels each one. The worker must be `ready`, and one or more reviews may really run before they are cancelled. Run it from the project folder:

```powershell
$settings = @{}
Get-Content config\local\dispatcher.env | Where-Object { $_ -match '^(\w+)=(.*)$' } | ForEach-Object { $settings[$Matches[1]] = $Matches[2] }
$api = "http://127.0.0.1:$($settings.DISPATCHER_PORT)/v1/jobs"
$headers = @{ Authorization = "Bearer $($settings.DISPATCHER_TOKEN)"; "x-delegation-profile" = $settings.DISPATCHER_PROFILE_ID }
$times = foreach ($n in 1..20) {
  $body = @{ request_key = [guid]::NewGuid().ToString(); agent_id = "reviewer"; task = "Say OK. Synthetic test $n." } | ConvertTo-Json
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $job = Invoke-RestMethod $api -Method Post -Headers $headers -ContentType "application/json" -Body $body
  $watch.Stop()
  $watch.ElapsedMilliseconds
  $null = Invoke-RestMethod "$api/$($job.job_id)/cancel" -Method Post -Headers $headers
}
"95% of submissions took at most $(($times | Sort-Object)[18]) ms"
```

This leaves out the short extra step through the IDE and its adapter.

## 7. Diagrams on GitHub

After pushing, open these pages on GitHub and check that every diagram renders and is readable: [README](../README.md), [architecture](./ARCHITECTURE.md), [specification](./SPECIFICATION.md), and [v2 plan](./plan-v2.md).

## Release decision (Milestone D)

The plan asks for REQ-07 to REQ-14 to be demonstrated, not just implemented. This is the state on 2026-12-25:

| Requirement | Shown so far | Still open |
|---|---|---|
| REQ-07 Delegating from both IDEs | Live from both IDEs, on small projects | A larger real project: step 3 |
| REQ-08 Only the isolated copy is reachable | Automated hostile tests | Nothing |
| REQ-09 Files change only through `delegate_apply` | Live runs compared by checksum, and automated tests | Nothing |
| REQ-10 Commands only in a container | Automated tests with real containers, and one live run | A project with a `setup` step: steps 1 and 3 |
| REQ-11 Every run ends within its limits | Automated tests with a scripted model | No live run has reached a limit yet; step 3 may show one |
| REQ-12 Results come from the runner, not the model | Live runs and automated tests | Nothing |
| REQ-13 v1 rules: authentication, clean logs | Live access checks, and automated log tests | The worker's log on a live host: step 4 |
| REQ-14 Tool budget | Automated test | Nothing |

There is no fixed pass mark for the ten tasks. **Suggestion:** release if at least 7 of 10 are correct, as in the Phase 0 gate, and no run changed files without your approval. If mostly the changes fail, release Explorer and describe Coder as experimental. The decision is yours.
