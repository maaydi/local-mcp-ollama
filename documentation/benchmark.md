# Benchmark

All runs use synthetic tasks from [`scripts/model-trial.mjs`](../scripts/model-trial.mjs). Do not record endpoint addresses here.

## Coding agent trial (T022)

**2026-12-25, host B through an HTTPS tunnel, Ollama 0.40.26.** The project owner reports two T4s with about 30 GB of VRAM; `nvidia-smi` output has not been recorded yet.

| Model | Context | Thinking | Solved | Valid tool calls | Tokens per second | Mean time per task |
|---|---|---|---|---|---|---|
| `muse-glimmer-1.5:30b` (Q4_K_S, 19.2 GB) | 32,768 | low | 10 of 10 | 100% | 22.6 | 25 s |

| Other measurement | Result | What it means |
|---|---|---|
| Cold model load | 188 s | Longer than v1's default run limit of 180 s, so a first job would time out. Use the [cloud values](./README.md#cloud-hosted-or-slow-gpu-host). |
| First task after a cold load | 3.8 tokens per second | Much slower than later tasks |
| Reading a new 13,191-token prompt | 44 s, about 300 tokens per second | By extrapolation, a full 32k prompt takes about 1 min 50 s if nothing is cached |
| Finding one value in that prompt | Correct | One check only |

**Limits of this result:** one run of ten small tasks, with prompts of at most 2,617 tokens. It shows reliable tool use, not success on real projects. Ollama reported only 4.2 GB of GPU memory for this model, which does not fit the measured speed. Use `nvidia-smi` on the host to confirm placement.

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
