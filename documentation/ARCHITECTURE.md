# Local GPU delegation over MCP

**Status:** IDE adapters connect to the [shared dispatcher](./README.md), which queues and routes Reviewer, [Explorer, and Coder](#explorer-and-coder) jobs, reconciles uncertain submissions on the original worker, and supports cancellation without releasing active inference early.

## Decision

**Select the lead agent in VS Code chat and expose the other agent as a named MCP tool.** For example, select **Lead** in the Agent dropdown and give it access to `delegate_reviewer`. Lead decides what to delegate and integrates the result; `delegate_reviewer` calls the Reviewer on GPU host B. The active chat stays with Lead. Reviewer does not need to be open in a second IDE window or listed in the Agent dropdown.

Use **one local MCP server definition per IDE, one shared dispatcher per workstation, and one worker service per GPU host**. The IDE starts a lightweight MCP adapter over `stdio`. The named tool selects the specialist; the dispatcher can only route to hosts configured for that specialist. Other MCP-capable IDEs can use the same named tools.

An **agent** here is a role with instructions, a model profile, and allowed capabilities; the GPU PC is where it runs. If Reviewer already exists as a VS Code custom agent, reuse its role instructions in the worker, not its live chat session. The project does not depend on VS Code exporting a live agent as an MCP server. VS Code-specific tools, hooks, and chat context do not automatically carry over. Ollama supplies inference; the worker applies Reviewer's instructions and returns advice without workspace or tool access. Explorer and Coder do use tools, but those run on the workstation; see [below](#explorer-and-coder).

## Topology

```mermaid
flowchart LR
    VS["Lead selected in VS Code"] -->|"MCP delegate_reviewer"| VA["VS Code MCP adapter"]
    IJ["IntelliJ assistant"] -->|"MCP stdio"| IA["IntelliJ MCP adapter"]
    VA -->|"Authenticated loopback"| D["Shared dispatcher on IDE workstation"]
    IA -->|"Authenticated loopback"| D
    D -->|"Private HTTPS"| B["Reviewer on GPU host B"]
    D -.->|"Private HTTPS"| C["Optional Reviewer replica on GPU host C"]
    B -->|"Loopback"| OB["Ollama on host B"]
    C -->|"Loopback"| OC["Ollama on host C"]
    VS -.->|"Existing model connection"| P["Parent model on host A"]
    IJ -.->|"Existing model connection"| P
```

With **two GPU PCs**, start with **host A serving Lead's model and host B running Reviewer**. Select Lead in the Agent dropdown and confirm the chat uses the intended model/provider pointing at A if you want Lead inference there. The dispatcher runs on the IDE workstation, whether that is A or a separate machine. With one Reviewer slot on B, a second review queues. Adding C gives Reviewer another slot only if C is explicitly configured to run the same agent.

| Component | Placement and interface | Responsibility |
|---|---|---|
| MCP adapter | IDE-launched process; `stdio`, no listener | Expose a named tool for each configured specialist, validate inputs, forward the tool's fixed agent ID and configured parent profile, return results. Log only to stderr. |
| Dispatcher | Single user-owned process; authenticated `127.0.0.1:8765` | Shared queue, agent-to-host routing, parent exclusion, health, admission, job status and cancellation. Runs the agent loop and its tools for Explorer and Coder. Lives independently of IDE restarts. |
| GPU worker | One per physical GPU PC; private HTTPS, port `9443` | Authenticate dispatcher, enforce one active request, run the configured agent's instructions and pinned model profile, track job until inference is done. |
| Ollama | Each GPU PC; `127.0.0.1:11434` | Run inference using `POST /api/chat`; never expose the raw worker Ollama API to the public internet. |

Use static inventory and bounded in-memory job storage for v1. A practical stack is Node.js LTS with TypeScript and the official MCP SDK; share DTO schemas between adapter, dispatcher and worker. Package all three roles together, but run them separately. No message broker, cluster manager, or database is required for one workstation and a few workers.

## Explorer and Coder

**The agent loop runs in the dispatcher, on the workstation, where the code is.** The GPU host only generates the next model turn. It has no access to the project, apart from the text that the model reads.

```mermaid
flowchart LR
    L["Lead in the IDE"] -->|"delegate_coder"| D["Dispatcher and agent loop"]
    D -->|"Model turn"| W["Worker and Ollama on host B"]
    W -->|"Tool calls or answer"| D
    D -->|"Read, search, edit"| C["Isolated copy"]
    D -->|"Named command"| K["Container without network"]
    K --- C
    C -->|"Diff"| S["Saved changes"]
    S -->|"delegate_apply after your approval"| P["Your project"]
```

| Part | How it works |
|---|---|
| Workspace | A git repository that the operator registered under an ID. A tool call cannot pass a path. |
| Isolated copy | A detached git worktree with the committed files and your uncommitted changes to tracked files. Untracked and ignored files, such as `.env`, are left out. It is removed after the job. |
| File tools | Work only inside the copy. Paths that lead outside it, links to outside files, and `.git` are refused. Explorer can only read. |
| Commands | The operator names them, and the model only picks a name. They run in a Docker container that sees only the copy, without network access. If Docker is not available, nothing runs; commands never run on the workstation itself. |
| Setup step | Optional. Installs packages before the model's first turn, and is the only step with network access. |
| Result | The dispatcher computes the diff, the changed files, and the exit codes. The model's own claims are never used for these. |
| Applying | A separate tool call that applies everything or nothing. It never stages or commits. Only the IDE can enforce that a person approves it. |

An Explorer or Coder job keeps the worker's slot from its first turn to its last, also while tests run. Other jobs wait in the queue.

Known limits: a job does not survive a dispatcher restart, although its saved changes do. A command in the container can read the project's path on the workstation from the copy's `.git` file. See the [v2 plan](./plan-v2.md) for the decisions and open work, and the [operating guide](./README.md#workspaces-for-explorer-and-coder) for the setup.

## Routing and GPU sizing

1. Configure each IDE adapter to use a dispatcher profile. The operator records the physical host ID running the parent for that profile. Reserve A outside the worker pool wherever possible. If a parent genuinely runs outside the pool, declare that explicitly; do not infer it from the IDE. If the parent placement changes, update the profile before delegating.
2. Resolve the named agent to its configured hosts and model profile, **exclude the parent host ID unconditionally**, then choose among healthy replicas of that agent with free slots. Prefer a warm matching model, then least-recently-used host. Queue if the agent's healthy workers are busy. Never fall back to the parent, a different agent, or a different model profile.
3. Begin with **one active delegated job per physical host** and configure the dedicated worker Ollama instance for one concurrent request per model. Keep the approved model set small and validate context and generation budgets alongside the model weights; a model that loads is not necessarily fast at the target context length.

| Hardware | Initial role | What to measure before changing it |
|---|---|---|
| One T4, around 15 GB usable as reported | Benchmark a quantized 7–8B coding model as a starting candidate; approve only the model and context profile that actually fits. | GPU residency, free VRAM, cold/warm latency, and generation tokens per second at representative input sizes. |
| Two T4s, around 30 GB aggregate as reported | Start with one worker slot. Benchmark either a model that fits on one card or a larger model that Ollama may split across both. | Per-card allocation and throughput. Two separate VRAM pools are not one 30 GB device; device-to-device transfers may cost performance. To add two slots later, first prove two GPU-pinned Ollama instances can run independently without interfering. |

Ollama supports the T4 with compatible drivers. It generally loads models on a single GPU when they fit and spreads models that do not fit across available GPUs on the same host. It does not pool VRAM across PCs. Use `ollama ps` and per-host `nvidia-smi` to verify placement and detect unexpected CPU offload.

## Network and data boundaries

- **Prefer a private LAN or VPN you administer.** Bind the worker API to the private interface, authenticate each dispatcher-to-worker connection, and keep Ollama on loopback. The worker must not be a generic reverse proxy.
- If an existing ngrok URL exposes raw Ollama, **remove that exposure or replace it with an authenticated service**. The local Ollama API does not require authentication. If a tunnel is unavoidable, expose only the worker API, enforce access at both the edge and the worker, apply request limits, and use only data approved to transit that provider. A public URL is not a security boundary; TLS termination at a third-party edge is not end-to-end privacy.
- Explorer and Coder send what they read in a registered project to the worker, and through the tunnel provider if there is one. Register only projects whose code may go there.
- Treat workspaces, credentials and model output as separate trust boundaries. Only send the context the user authorizes, and respect IDE tool confirmations. The worker gets no workspace mount, credentials, shell, browser, or mechanism to delegate again. A suggestion returned by a worker is not authorization to apply it.
- Running the delegate on your own GPU does **not** make a cloud-backed parent assistant local. Tool arguments and results can enter the parent provider's conversation. If end-to-end local processing is required, use a verified local model for the parent as well and disable Ollama cloud features on workers.

## IDE integration

| Host assistant | Setup and verification |
|---|---|
| VS Code with Copilot | Register the adapter as a command/stdio server under `servers` in the user MCP configuration or `.vscode/mcp.json`. Trust it, enable its tools, and inspect the first tool call. Use personal configuration for machine-specific paths. |
| IntelliJ IDEA with GitHub Copilot | In Copilot Chat's Agent mode, open MCP tool configuration, then add the same local command under `servers` in the MCP configuration opened by the plugin. |
| IntelliJ IDEA with JetBrains AI Assistant | Alternative client: Settings > Tools > AI Assistant > Model Context Protocol (MCP), add a stdio server using its `mcpServers` configuration. Verify tool invocation in the installed mode and selected model before relying on it. This is not IntelliJ's built-in MCP **server**, which exposes IntelliJ tools in the opposite direction. |

Select **Lead** in VS Code, then try: **"Ask Reviewer to review this excerpt. Use `delegate_reviewer`, not a native subagent. Use `delegate_status` to retrieve the result and summarize it here."** For routine use, install the [Lead agent definition](./README.md#lead-instructions-for-both-ides), which contains these instructions for all three agents. The dispatcher can guarantee where **its own** work runs; instructions alone cannot guarantee that the IDE model chooses the MCP tool.

See the [MVP specification](./SPECIFICATION.md) for contracts and acceptance tests, the [v1 plan](./plan.md) for the fixed-host proof and staged rollout, and the [v2 plan](./plan-v2.md) for Explorer and Coder.

## References

- [VS Code: Add and use MCP servers](https://code.visualstudio.com/docs/agent-customization/mcp-servers)
- [VS Code: Create and select custom agents](https://code.visualstudio.com/docs/agent-customization/custom-agents)
- [GitHub Copilot: Configure MCP servers in JetBrains IDEs](https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/customize-copilot/extend-copilot-with-tools-and-context/extend-copilot-chat-with-mcp?tool=jetbrains)
- [JetBrains AI Assistant: MCP](https://www.jetbrains.com/help/ai-assistant/mcp.html) and [IntelliJ's built-in MCP server](https://www.jetbrains.com/help/idea/mcp-server.html)
- [Ollama hardware support](https://docs.ollama.com/gpu), [concurrency and multi-GPU FAQ](https://docs.ollama.com/faq), and [API authentication](https://docs.ollama.com/api/authentication)
