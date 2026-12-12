# ADR 0004: Localhost bridge for Obsidian tools

- **Status:** Accepted
- **Date:** 2026-12-05
- **Deciders:** the author, with Claude

## Context

Pi is a general coding agent and does not use Obsidian's index by default. The plugin adds vault tools for search, links, tags, properties, moving notes through Obsidian, opening notes, and reporting current context.

Two things must be true for those tools:

- Obsidian's own API must do the work. Moving a note through a plain file move breaks the links that point to it. Obsidian's `fileManager.renameFile` updates them, and a file move does not. Property edits should go through `processFrontMatter`.
- Obsidian's metadata cache already knows the links, backlinks, tags, aliases and properties. Reading the Markdown files directly would ignore that index and would be slower.

pi runs as a separate process, so it cannot call Obsidian's API directly. Something inside Obsidian has to answer its requests.

## Decision

The plugin runs a small HTTP server in Obsidian, and a bundled pi extension calls it.

- **Server.** `VaultBridge` in `src/bridge.ts` listens on `127.0.0.1` on a random port (`server.listen(0, "127.0.0.1")`). It is not reachable from other machines.
- **Chat token.** A random 24-byte token is created per plugin session (`randomBytes(24)`). Every chat request must send `Authorization: Bearer <token>`. The token is passed to pi in the `OBSIDIAN_PI_BRIDGE_TOKEN` environment variable.
- **Chat route.** `POST /tool/<name>` serves seven tools: `obsidian_search`, `obsidian_links`, `obsidian_tags`, `obsidian_properties`, `obsidian_move`, `obsidian_open` and `obsidian_context` (`BRIDGE_TOOLS` in `src/bridge.ts`). Moves and property edits ask the user first through the `confirm` host function, unless the user has turned off **Confirm vault changes** in settings.
- **Run route.** `POST /run/<name>` serves the native tools for scheduled agent runs. It uses a separate token per run, registered with `registerRun` and removed with `unregisterRun`. Each run's token maps to that run's policy and staging context. See [ADR 0008](0008-agent-runs-use-a-small-native-toolset-and-per-run-policy.md).
- **Limits.** Request bodies over 1,000,000 characters are refused with HTTP 413. Other paths return 404, and wrong or missing tokens return 401.
- **Extension.** `pi-ext/obsidian-bridge.ts` registers the seven tools with pi. `callBridge` posts to the bridge and returns its text. When `OBSIDIAN_PI_RUN_TOKEN` is set (a scheduled run), the extension registers only the native run tools and nothing else.
- **Bundling.** The extension is embedded in `main.js` and written to `~/.obsidian-pi/assets` at startup (`src/assets.ts`), outside the vault.

## Consequences

Good:

- Vault operations use Obsidian's index and its link-safe rename, so moves do not break links and results match what Obsidian shows.
- The tool surface is small and explicit (seven chat tools, seven run tools), which suits small local models.
- The bridge only listens on loopback, and a new token is made each session.

Bad and follow-up obligations:

- A local HTTP server runs while Obsidian is open. The chat token is set in pi's environment (`env.OBSIDIAN_PI_BRIDGE_TOKEN` in `src/main.ts`). Any program running as the same user can read a process's environment on this machine, so the token protects against other machines and unauthenticated local requests, not against same-user software.
- The port and token are chosen when the bridge starts, so they belong to one Obsidian session. pi is started with them and does not pick up a new pair.
- Each new Obsidian operation needs a route, a handler in `src/bridge.ts`, a tool definition in the extension, and a test. The two lists of tool names (`BRIDGE_TOOLS` and the extension's `TOOLS`) must stay in step.
- The bridge is not an MCP server, so other MCP clients cannot use it. That is intended for now (see alternatives).

## Alternatives considered

- **Serve the vault through an MCP server.** Rejected for now because it adds a protocol layer and a second process. The Obsidian side can be reused if MCP support is added later.
- **Let pi read and write the vault files directly.** This needs no server. It breaks link-safe moves, because a plain file move does not update links, and it ignores Obsidian's metadata cache, so search and backlinks would be slow or wrong. Rejected.
- **Embed pi inside Obsidian's process.** The user's terminal pi config, extensions, skills and sessions would not apply to an embedded copy. The coding-agent package needs Node.js 22.19 or newer, and Obsidian's Electron 33 ships Node 20. The bundle would also load on every Obsidian start. See [ADR 0001](0001-use-pi-as-the-agent-harness.md). Rejected.

## Evidence

- `src/bridge.ts`: `VaultBridge` (`randomBytes`, `listen(0, "127.0.0.1")`, the `/tool/` and `/run/` routes, `MAX_BODY`), `registerRun` and `unregisterRun`.
- `pi-ext/obsidian-bridge.ts`: `callBridge`, the `TOOLS` list, `registerRunTools`, and the `OBSIDIAN_PI_RUN_TOKEN` branch.
- `src/assets.ts`: `ensureAssets`.
- `src/main.ts`: the bridge environment passed to pi, and the confirm dialog for moves and property edits.
- Tests and checks: `scripts/ext-test.ts` (`npm run ext-test`) runs real pi with the extension and the bridge tools.
- [README](../../../README.md): "Vault navigator and organizer" section, with the tool table.
- [ADR 0005](0005-enforce-the-vault-boundary-in-a-pi-extension.md) for the checks that run in the same extension.
