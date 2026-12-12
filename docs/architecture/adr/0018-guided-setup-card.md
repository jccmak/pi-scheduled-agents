# ADR 0018: Guide first-run setup with a setup card

> Historical decision record: later release work removed dependency installation, enforced Pi offline mode and explicit project trust, and identified limits in child-agent coverage. See the [current release plan](../release-readiness.md).

- **Status:** Accepted
- **Date:** 2026-12-05
- **Deciders:** the author, with Claude

## Context

A first run needs three things that are easy to get wrong: pi installed (or found), a local model server running, and a model chosen and set as the default. Before the card existed, the path was the README plus hand edits to pi's `models.json` ([ADR 0006](0006-local-models-first-with-models-json-editing.md)). A user who had never edited that file had to learn its shape before the first message.

First-run setup should make the required steps clear and confirm that the selected model responds. A reply's time to first token helps users judge whether a local model is practical for chat.

The forces:

- The user's pi configuration is shared with terminal pi, so changes must be explicit.
- Local servers run on the user's machine, so the scan must stay on this computer and must not wait long.
- Setup must not block the chat for users who already have everything.

## Decision

- **A card above the chat.** `SetupCard` (`src/ui/Setup.ts`) is shown above the chat by `ChatView.showSetup` (`src/ui/ChatView.ts`). It appears on the first run until the user hides it (`setupDone`), and again whenever pi cannot start. It can be reopened with the command "Set up pi and a local model".
- **Each step checks real state.** `render` re-checks pi with `resolveLaunch` and the model with the running client, so the card also works as a status panel for an existing setup.
- **Step 1, the pi agent.** If pi is found, the step is done. If not, a button installs the tested pi version (`installManaged`, `PI_TESTED_VERSION`). The card says the download is about 9 MB and stays outside the vault ([ADR 0002](0002-download-pi-on-request-lean-install.md)).
- **Step 2, a local model.** `scanLocalServers` (`src/models/discovery.ts`) probes the default ports for llama.cpp (8080), Ollama (11434), LM Studio (1234) and vLLM (8000), plus any local providers already in `models.json`. All probes run in parallel with a 1.5 s timeout. Each reachable server lists its chat models. Embedding and reranking models are hidden by a name pattern (`embed`, `rerank`, `bge-`, `e5-`, `minilm`).
- **One click to use a model.** "Use" adds the server to pi's `models.json` if it is new, sets the vault's default model, and switches the running pi to that model. "Enter server address…" opens the provider dialog for anything the scan does not find.
- **Step 3, say hello.** "Send test message" sends a one-line prompt and shows the time to first token. Then "Start chatting" closes the card.

## Consequences

Good:

- A first-time user reaches a working chat without editing `models.json`.
- The first-token time is shown on the card, so the user can see whether the model is fast enough before they rely on it.
- The card reflects the real state each time it renders, so it is also the place to check a broken setup.

Bad:

- The scan covers the default local ports and the providers already in `models.json`. A server on another port or another machine needs the address entered by hand.
- "Use" writes to pi's `models.json`, which terminal pi also reads. The change is explicit and is shown in the card, but it is a change to the user's shared pi configuration.
- The embedding filter is a name pattern. A chat model whose name matches it is hidden, and the user must use the address dialog or the Models tab to reach it.

Follow-up obligations:

- Keep the default ports in step with the presets in `src/models/discovery.ts` and the README's [Local models](../../../README.md#local-models) section.
- Any change to the card's steps needs a live check in Obsidian. The unit test covers only the server scan (`scanLocalServers finds a configured local server and reports dead ones` in `test/unit.test.ts`).

## Alternatives considered

- **Docs-only setup.** Rejected. The README covers the steps, but a user who gets stuck has no way to see which step failed, and the first-token time would be left for them to measure.
- **A modal wizard.** Rejected. A modal takes the user out of the chat and blocks it. The card can sit above the chat, check state on each render and be hidden.
- **Auto-configure without asking.** Rejected. Writing to pi's shared `models.json` and setting the vault default without a click would change the user's configuration without consent.

## Evidence

- Code: `src/ui/Setup.ts` (`SetupCard`, `render`, `build`, `renderServers`, `useModel`, `finish`), `src/models/discovery.ts` (`PRESETS`, `scanLocalServers`, `probe`), `src/ui/ChatView.ts` (`showSetup`, `setupDone` check), `src/main.ts` (command "Set up pi and a local model").
- Tests: `test/unit.test.ts` ("scanLocalServers finds a configured local server and reports dead ones"). No test covers the card's UI or `useModel`.
- Live checks: setup commands appeared in a scratch vault. The full setup-card UI still needs end-to-end testing against the declared minimum Obsidian version.
- Related: [ADR 0006](0006-local-models-first-with-models-json-editing.md), [ADR 0002](0002-download-pi-on-request-lean-install.md), [README](../../../README.md#get-started) and [Local models](../../../README.md#local-models).
