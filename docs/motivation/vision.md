# Pi Scheduled Agents: vision and intent

This document describes the project’s intended users, scope and design principles. See the [architecture overview](../architecture/overview.md) for implementation details.

## 1. What this is

Pi Scheduled Agents is an Obsidian plugin that runs the [pi](https://pi.dev) coding agent (Earendil Works) inside Obsidian. It gives the user a chat panel and a set of agents, and it is built to run on models the user hosts locally. The agent works on the user's notes. Its configurable vault guard is not an OS sandbox; chat and approved agent runs can make changes according to configured permissions.

The plugin is inspired by Copilot for Obsidian, which the author used as the reference for chat and settings UX. This plugin contains none of that project's code.

## 2. Who it is for and the problem

**Audience.** People who run local language models on their own hardware and keep private notes in Obsidian. Their servers include llama.cpp, Ollama, LM Studio, vLLM and other OpenAI-compatible endpoints. They want an agent that works on their notes without sending those notes to a cloud service.

**Problem.** Local setups break in specific, hard-to-see ways:

- the server is not running, or the model ID in the config is wrong
- a default model is stale, and the client silently switches to a different model
- the context size in the settings does not match the server
- a chat template does not support tool calls, so chat works but agent use fails
- a long prompt takes a long time to read before the first token appears

Small models also need focused tasks. They have limited context, weak multi-step reasoning, and unreliable tool calling. A design that expects a large cloud model to handle a broad task will fail for this audience. The plugin is built so that small models get short, specific jobs with a small set of tools.

## 3. Principles

Six principles guide the implementation.

| Principle | What it means | How the shipped code honors it |
|---|---|---|
| Small-model-first | Optimize for small local models, not as inferior cloud substitutes | Agents get a focused native toolset (`src/agents/tools.ts`). `read_note` returns at most 12,000 characters (`MAX_READ_CHARS`), longer notes are truncated; there is no paging. Each run uses a short notes-agent system prompt (`AGENT_SYSTEM_PROMPT` in `src/agents/runner.ts`). |
| Minimalism | Use pi's lightweight approach, avoid framework bloat | Scheduled runs start pi with `--no-builtin-tools --no-extensions --no-skills --no-mcp` (`src/agents/runner.ts`). Users install Pi and Node separately; previous managed installations remain supported. |
| Specialization over scale | Split complex work into small, focused agents | Each agent file sets its own model, tools, folders and budget (`src/agents/agentFile.ts`). Pipelines chain agents as separate runs (`src/agents/pipeline.ts`). |
| Engine neutrality | No dependence on one inference engine or vendor | Provider presets cover llama.cpp, Ollama, LM Studio, vLLM / SGLang and any other OpenAI-compatible server (`PRESETS` in `src/models/discovery.ts`). The plugin edits pi's own `models.json` (`src/models/modelsConfig.ts`), so terminal pi and the plugin share one model list. |
| Privacy by default | Local execution, no telemetry, no unrequested calls | The vault boundary is on by default and checks every tool call's paths (`checkToolCall` in `pi-ext/obsidian-bridge.ts`, setting "Keep pi inside the vault" in `src/settings.ts`). Plugin-started Pi receives `PI_OFFLINE=1` and `PI_TELEMETRY=0`. Model servers and extensions may still receive data or access the network; no separate private-folder mode exists. |
| User control | Behavior is transparent, configurable and reviewable | Agent changes are staged, not written, and the user applies, discards or undoes them (`src/agents/staging.ts`, `src/ui/ReviewModal.ts`). A scheduled agent runs only after the user approves its current fingerprint on that device (`approvalFingerprint`, `src/main.ts`; ADR 0011). Shell access is set to ask, allow or off (`src/main.ts`). |

## 4. How small models are made useful

The vision notes list eight challenges and a design response to each. The third column records where each response lives in the code now.

| Challenge | Design approach | Where it lives now |
|---|---|---|
| Limited context windows | Small, isolated task contexts | Partly built. Each scheduled run is a separate headless pi process with its own short prompt (`src/agents/runner.ts`). Chat has its own session. Long notes are capped at 12,000 characters in `read_note`; there is no paging. |
| Weak reasoning capabilities | Task decomposition and specialization | Built as explicit steps. Pipelines run each step as its own agent run (`src/agents/pipeline.ts`). There is no automatic decomposition. |
| Unreliable tool calling | Minimal, constrained tool definitions | Built. Seven native tools, limited per agent by a `tools` list (`src/agents/tools.ts`). The Models tab runs a tool-call test (`testToolCall` in `src/models/discovery.ts`). The test is advisory and does not block runs. |
| Limited hardware resources | Sequential execution and model reuse | Partly built. Runs go one at a time (`queueAgentRun`, `src/main.ts`). There is no per-model-server concurrency limit. |
| Inconsistent outputs | Validation, structured outputs and retries | Partly built. Retries are set in the budget, with a default of 1 (`src/agents/agentFile.ts`, `src/agents/runner.ts`). There is no structured output schema. |
| Hallucinations | Grounding in relevant vault content | Partly built. Notes linked from an agent file are inlined into the task by `buildTaskMessage` (`src/agents/runner.ts`). The agent reads vault content through its search and read tools. There is no automatic citation check. |
| Complex workflows | Explicit, configurable subagent pipelines | Built. A `steps:` list in an agent file chains agents (`src/agents/pipeline.ts`). Each step is reviewed separately. |
| Destructive actions | Staging and human approval | Built for agent runs. Changes are staged (`src/agents/staging.ts`), reviewed and applied in `src/ui/ReviewModal.ts`, and approval is a fingerprint over the agent file, its linked notes and its model (`approvalFingerprint`, `src/main.ts`; ADR 0011). Interactive chat edits are not staged. They are path-checked before they run (`pi-ext/obsidian-bridge.ts`). |

## 5. Scope

### Included in v1

| Item | Status | Evidence |
|---|---|---|
| Pi Coding Agent integration | Built | `src/runtime.ts`, `src/rpc.ts`, `src/main.ts` |
| Small-model optimization | Partly | Short prompts and capped reads (see section 5). The 745-token starting prompt for one agent is measured. The interactive chat starts at about 3,900 tokens. |
| Established and emerging inference engines | Partly | Presets for llama.cpp, Ollama, LM Studio and vLLM / SGLang, plus a generic OpenAI-compatible option (`src/models/discovery.ts`). |
| Scheduling and subagent workflows | Built | Scheduler (`src/agents/scheduler.ts`, `src/agents/schedule.ts`). Subagent delegation through pi-subagents in chat (`pi-ext/obsidian-bridge.ts`). |
| Lightweight native vault tools | Built | Seven tools in `src/agents/tools.ts`. |
| Basic chat and debugging | Built | `src/ui/ChatView.ts`, `src/ui/Transcript.ts`, `src/ui/Setup.ts`, `src/models/health.ts`. |
| Keyword and metadata search | Built | `search_notes` in `src/agents/tools.ts`. |
| Permissions and staging | Built | `src/agents/policy.ts`, `src/agents/staging.ts`. |
| Execution and context diagnostics | Built | Run history and log viewer: `src/agents/runLog.ts`, `src/ui/RunLogModal.ts`. First-token time is shown on each chat reply (`src/ui/Transcript.ts`). |

### Deferred or avoided

| Item | Status | Evidence |
|---|---|---|
| Custom agent framework | Avoided | Agents run as pi processes. |
| Large-model dependency | Avoided | The design targets small models. Measurements use one 35B mixture-of-experts model (3B active). |
| Bundled inference runtimes | Avoided | Inference servers are not bundled. The plugin downloads pi and, if needed, Node. |
| External orchestration services | Avoided | Nothing runs outside Obsidian and the local pi process. |
| Large MCP tool collections | Avoided for agents | Scheduled runs pass `--no-mcp`. Chat uses whatever the user's pi config provides. |
| Heavy vector databases | Deferred | Semantic search is not built. |
| Unrestricted autonomous writes | Avoided for agents | Agent changes are staged. Chat edits are path-checked but not staged. |
| Unnecessary abstractions | Avoided | Scheduled runs reuse pi's process model. |
| Complex chat interfaces | Partly avoided | One chat panel with history. Multiple chat tabs, Quick Ask and Projects are not built. |

## 6. Success criteria

The vision notes measure success by practical utility, not model size. The table lists each criterion with the measurements available so far.

Measurement scope: all numbers below come from one machine, one local server and one model, unless stated. The model is a 35B mixture-of-experts model (3B active) on a single local GPU. They are not general results.

### Measurements so far

| Date | Measurement | Result |
|---|---|---|
| 2026-12-05 | Starting prompt for chat (pi, bridge tools and three skills), cold cache | 3,892 tokens. First token about 2.1 s; 2.5 s through pi end to end. |
| 2026-12-05 | First token against longer starting prompts, same setup | 12.6K tokens: 9.9 s. 21K: 11.6 s. 42K: 18.7 s. |
| 2026-12-05 | pi startup | Ready about 0.28 s after launch; about 107 MB working set. |
| 2026-12-05 | Self-contained install, with Node present | Lean installer: 1.8 s, 9 MB download, 29 MB on disk. Earlier npm-based installer: 24 s, 253 MB on disk. |
| 2026-12-05 | Self-contained install, without Node | 4.5 s. |
| 2026-12-05 | Tool-call test on a second model | A model that answers plain chat failed every request that included tools, with a template error. The plain-chat test would have passed it. |
| 2026-12-06 | Daily summary agent, scheduled-style run | Starting prompt 745 tokens. First token about 1.2 s. Wrote a correct to-do list and never read the excluded folder. |
| 2026-12-06 | Inbox organizer agent | Filed three notes in 11 tool calls, following its filing rules. A read of an excluded folder was refused. |
| 2026-12-06 | Two-step pipeline, headless | 9 s total. No real notes changed. |
| 2026-12-06 | Two-step pipeline, inside Obsidian | About 13 s, back to back. |
| 2026-12-06 | Tool-call test, same server | Plain chat 180 ms; tool call 764 ms. |
| 2026-12-06 | Organizer first token, two runs | About 6 s, against about 1.5 s earlier. Prompt size unchanged; the likely cause is model reload on the server, not plugin code. |
| 2026-12-06 | Scheduled "heartbeat" agent (runs every minute, changes nothing) | Ran on time after the timer fix. A file edit correctly blocked the next run until re-approval. |
| 2026-12-05 to 2026-12-06 | Unit tests | 16 at 41f1ae8 (initial baseline); 409 by the last phase. This counts tests, not quality. |

### Criteria and status

| Criterion (from the vision notes) | Status |
|---|---|
| Task completion rates across small local models | Not measured. Only a few tasks on one model. |
| Tool-calling reliability | Partly measured: one model failed, one passed. Not measured across models. |
| Token consumption per completed task | Partly measured: starting prompts. Not measured per completed task. |
| Memory consumption and execution speed | Partly measured: pi memory and startup. Not measured for the whole plugin. |
| Output accuracy and consistency | Not measured. Spot checks only. |
| Setup simplicity | Partly measured: installer timings and a setup card, tested once in a scratch vault. Not measured with new users. |
| Reliability of unattended workflows | Partly measured: scheduled runs, approval re-check and pipeline runs, all tested by hand. No multi-day log yet. |

Not measured yet:

- a head-to-head speed comparison with another local vault agent, on the same server
- macOS and Linux behavior
- a multi-model reliability matrix (see the compatibility matrix in section 9)
- whole-plugin memory use during long sessions
- unattended runs over days or weeks

## 7. Status and what's next

### Built

- **Phase 0, background agents.** Live agents strip, labeled results, full install for packages, vault boundary in subagents (commit `311a964`).
- **Phase 1, agent files and staging.** Agent files in `Agents/`, native tools, staging mirror, manual runs (commit `e236ba8`).
- **Phase 2, review panel.** Pi agents panel, diff review window, apply, discard and undo; fixes in commit `9042e88` (commit `0239f39`).
- **Phase 3, scheduled runs.** Scheduler with per-device switch, approval of each agent's content hash, catch-up and sleep handling; timer fix in `36d4539` (commit `62f7736`).
- **Phase 4, reliability and inspection.** Run history, run log viewer, tool-call test in the Models tab (commit `7f9f9a6`).
- **Phase 5, pipelines.** `steps:` in agent files, approval of every step, disclosure of what each step reads (commit `7f9f9a6`). UI polish in `a8db26d`.

### Open items

| Item | Status |
|---|---|
| Publishing readiness | Not done. See [release readiness](../architecture/release-readiness.md). No release tag exists yet. |
| Lint and types for the Obsidian community rules | Open. Official recommended and scanner-approximation lint commands are configured; see release readiness. |
| macOS and Linux | Untested. Login-shell PATH handling is written in but not verified. |
| Mobile | Not supported. `manifest.json` sets `isDesktopOnly` to `true`. |
| Head-to-head speed comparison | Not done. |
| Semantic search | Not built. |
| Private mode (offline mode and private folders for chat) | Pi is started offline for chat and scheduled runs; a separate private-folder mode is not built. |
| Notes-only permission modes | Not built. Shell access has ask, allow or off. |
| Undo card for chat edits | Not built. Undo exists for agent runs only. |
| Constrained autonomous delegation | Deferred. |
| Community compatibility matrix | Not started. |
| BRAT for early testers | Not started. |

## 8. Non-goals

From the vision notes. Each line says what the code does now.

- **Custom agent framework.** Not built. Agents are pi processes.
- **Large MCP tool collections.** Scheduled agents run with no MCP servers (`--no-mcp`).
- **Vector database.** Not built. Search is keyword and metadata only.
- **Unrestricted autonomous writes.** Agent changes are staged and need review. Interactive chat edits are path-checked but not staged, so the user should expect direct edits from chat.
- **Bundled inference runtimes.** Not bundled. Pi and, if needed, Node are downloaded on the user's click, with checksums.

## Related documents

- [Architecture overview](../architecture/overview.md)
- [Measurements](../architecture/measurements.md)
- [Architecture decision records](../architecture/adr/README.md)
- [Security model](../architecture/security-model.md)
- [Release readiness](../architecture/release-readiness.md)
