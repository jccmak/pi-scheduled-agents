# ADR 0016: Confirm vault changes made through the bridge in chat

- **Status:** Accepted
- **Date:** 2026-12-05
- **Deciders:** the author, with Claude

## Context

In the chat, pi calls tools that the plugin serves through a private localhost bridge into Obsidian ([ADR 0004](0004-localhost-bridge-for-obsidian-tools.md)). Most of those tools only read. Two of them change the vault in ways the user may not expect:

- `obsidian_move` renames a note or folder and updates the links to it across the vault.
- `obsidian_properties` edits frontmatter, and can remove keys.

A move can touch many notes at once. A wrong move is slow to notice and tedious to reverse by hand.

The chat is interactive, so the user is present when a change is requested. A confirmation there costs one click. Unattended runs are a different case: their changes are staged for later review ([ADR 0009](0009-stage-changes-in-a-vault-mirror.md)).

The forces:

- A person should see a move or property change before it happens, especially when it rewrites links.
- A prompt for every read or small edit becomes noise, and people click through noise.
- pi's built-in `write` and `edit` tools do not go through the bridge, so a bridge check cannot cover them.

## Decision

- **Two tools ask first.** In `src/bridge.ts`, `move` calls `confirmChange` before it calls `renameFile`. The prompt shows the source, the destination, and how many notes have links that will be updated. `properties` calls `confirmChange` only when the call sets or removes keys. Reads go straight through.
- **Declining stops the change.** `confirmChange` throws "The user declined this change. Ask them how they'd like to proceed." The model receives that as the tool result, so the change does not happen and the model asks the user what to do next.
- **A setting controls it.** `confirmVaultChanges` (default `true`, `src/main.ts`) is shown in the Skills settings tab as "Confirm vault changes", and only when the bridge is enabled (`src/settings/skillsTab.ts`). The bridge reads the value on each call (`host.confirmVaultChanges()`), so turning it off takes effect without a restart.
- **Where the question appears.** The plugin asks through the chat's inline confirmation when the chat view is open (`confirmInline`). Otherwise it shows a modal (`askConfirm`).
- **Not covered.** pi's built-in `write` and `edit` tools are not routed through the bridge. The vault-boundary guard checks their paths ([ADR 0005](0005-enforce-the-vault-boundary-in-a-pi-extension.md)), but it does not ask. Reads and search never ask. Scheduled runs are outside this path: their changes are staged ([ADR 0009](0009-stage-changes-in-a-vault-mirror.md)).

## Consequences

Good:

- A move that rewrites links is shown before it runs, with the number of notes it affects.
- The check sits in the bridge, next to the tool, so the model cannot skip it by choosing a different call.
- A declined change comes back to the model as a refusal, so it asks rather than retrying.

Bad:

- The prompt does not cover the built-in `write` and `edit` tools. With the setting on, a built-in edit still changes a note without a prompt. It stays inside the vault, because the guard checks it.
- Turning the setting off removes the only prompt for moves and property edits.
- Each move asks once. A bulk reorganization in the chat means one prompt per move.

Follow-up obligations:

- If the built-in `write` and `edit` tools are ever routed through the bridge, they need the same check, and the README's "Vault boundary" text needs updating.
- The sources contain no live check of this confirmation, and no unit test covers `confirmChange`. Any change to the bridge's tool functions needs a manual check in Obsidian.

## Alternatives considered

- **Confirm every vault change, including reads and built-in edits.** Rejected. Reads are frequent and harmless, so the prompt would be clicked through. Built-in edits would need a different hook in pi, which the bridge does not have.
- **Never confirm; rely on undo.** Rejected. The bridge has no undo for moves or property edits. A move that rewrote links across the vault would have to be reversed by hand.
- **Stage chat changes like agent runs.** Rejected for chat because staging would defer an interactive change to a later review, while scheduled runs need that separate boundary ([ADR 0009](0009-stage-changes-in-a-vault-mirror.md)).

## Evidence

- Code: `src/bridge.ts` (`confirmChange`, `properties`, `move`, the `ConfirmFn` type and host interface), `src/main.ts` (`confirmVaultChanges` default and host binding, the confirmation route through `confirmInline` or `askConfirm`), `src/settings/skillsTab.ts` (the "Confirm vault changes" toggle), `pi-ext/obsidian-bridge.ts` (the `obsidian_properties` and `obsidian_move` tool definitions).
- Tests: none. No test in `test/` references `confirmChange` or `confirmVaultChanges`.
- Related: [ADR 0004](0004-localhost-bridge-for-obsidian-tools.md), [ADR 0005](0005-enforce-the-vault-boundary-in-a-pi-extension.md), [ADR 0014](0014-support-pi-subagents-for-chat-delegation.md) (children use the same bridge and built-in tools), [security model](../security-model.md).
