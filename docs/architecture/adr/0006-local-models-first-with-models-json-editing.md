# ADR 0006: Local models first, with a Models tab that edits pi's models.json

- **Status:** Accepted
- **Date:** 2026-12-05
- **Deciders:** the author, with Claude

## Context

The plugin prioritizes local model endpoints and must make model selection explicit. A stale or unavailable default can otherwise send a request to a different provider without making that change visible. Model configuration should also stay compatible with the user's terminal Pi setup.

Local inference has specific failure modes that need clear diagnosis: a server is down, a model ID is wrong, context settings differ from the server, a chat template does not support tool calls, thinking levels fail, or a long prompt times out before the first token.

The local stack also has specific failure modes that matter for diagnosis: the server is down, the model ID is wrong, the context size in settings does not match the server, the chat template does not support tools, thinking levels fail, and long prompts time out before the first token.

## Decision

The **Models** settings tab edits pi's own `models.json`, which is the same file terminal pi reads (`src/models/modelsConfig.ts`, `src/settings/modelsTab.ts`).

- **Where the file is.** `PI_CODING_AGENT_DIR` if set (in the plugin's environment settings or the process environment), otherwise `~/.pi/agent`.
- **Safe writes.** Writes are atomic (temp file, then rename), keep a `models.json.bak` of the previous file, and keep fields the plugin does not manage (for example `compat` and `thinkingLevelMap`). A file that is not valid JSON is never overwritten.
- **Presets.** *Add local server* offers five presets: llama.cpp (`http://127.0.0.1:8080/v1`), Ollama (11434), LM Studio (1234), vLLM / SGLang (8000), and any other OpenAI-compatible endpoint (`PRESETS` in `src/models/discovery.ts`). Other local engines work through the OpenAI-compatible preset until they get a preset of their own.
- **Discovery.** `probe()` reads `/v1/models` for each model's context window and other hints. For llama.cpp it also reads `/props` for the runtime context size, and for Ollama it reads `/api/show`. The probe does not fail if the extra calls fail.
- **Health.** `HealthMonitor` (`src/models/health.ts`) caches each server's state for 10 seconds. The model picker shows a health dot for each local server.
- **Tests.** *Test* sends a one-token chat. It also sends a tool-call request (`testToolCall`), which catches models whose chat template breaks on tools. A failed tool test is shown as a warning in the approval window and the agents panel. It never blocks a run.
- **No silent switching.** Before sending to a local server, the chat checks its health. If it is down, the send is refused with a plain message, for example "local isn't responding: nothing is listening at 127.0.0.1:8080", the text stays in the box, and the user can choose **Retry** or **Choose another model** (`src/ui/ChatView.ts`). If the vault's default model is missing, a banner says so.
- **Plain errors.** Provider and network errors are mapped to sentences by `src/ui/errors.ts`, with the raw error under *Details*.
- **Time to first token.** Each reply shows its time to first token in its footer. This is part of the "feels snappy" claim.
- **Edits apply live.** After an edit, the extension's `/obsidian-refresh-models` command reloads the model registry, so pi does not need a restart.

## Consequences

Good:

- The user's terminal pi and the plugin see the same models, servers and settings. Adding a server once is enough.
- A dead server is visible before a message is sent, and the plugin never sends to another model without the user's choice.
- Diagnostics live where the problem shows up: the health dot, the refused send, the test buttons and the plain-language error.

Bad and follow-up obligations:

- We edit a file other programs read, so a bad edit affects them too. The atomic write, the `.bak` file and the refusal to overwrite invalid JSON limit the damage. Keep these guarantees when the tab changes.
- The tool-call test is advisory. A model can pass chat and fail agent tool calls in a different shape, so a pass is not a guarantee.
- Health checks use `127.0.0.1` and the configured servers only. Cloud providers configured in pi are not health-checked by the plugin.
- Presets for other local engines are not in the list. Adding one needs its API confirmed first, so each new preset is a small, tested change.

## Alternatives considered

- **Plugin-private model settings.** Rejected because a second model list would drift from the user's terminal Pi configuration.
- **Cloud-first, with local as an option.** Rejected because local models are the product's primary use case.
- **Use a single built-in local server, with no discovery.** Rejected because users may have multiple local or LAN model servers.

## Evidence

- `src/models/modelsConfig.ts` (`agentDir`, atomic writes, `.bak`), `src/models/discovery.ts` (`PRESETS`, `probe`, `testChat`, `testToolCall`, `scanLocalServers`), `src/models/health.ts` (`HealthMonitor`, 10-second cache).
- `src/ui/ChatView.ts` (pre-send health check, the "isn't responding" message with its actions, the default-model banner).
- `src/ui/errors.ts` and `test/unit.test.ts` (`friendlyError maps common local-server failures`; `probe() and health report a dead server clearly`; `scanLocalServers finds a configured local server and reports dead ones`).
- `test/discovery.test.ts`, `test/unit.test.ts` (`models.json round-trip keeps every field we don't touch`; `invalid models.json is never overwritten`).
- Real checks against llama.cpp and LM Studio endpoints, including a tool-call failure that plain chat did not reveal.
- [README](../../../README.md): the "Local models" section, including its "No silent fallbacks" paragraph.
