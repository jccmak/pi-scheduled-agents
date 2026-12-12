# ADR 0014: Support pi-subagents for chat delegation instead of building our own

> Historical decision record: later release work removed dependency installation, enforced Pi offline mode and explicit project trust, and identified limits in child-agent coverage. See the [current release plan](../release-readiness.md).

- **Status:** Accepted
- **Date:** 2026-12-05
- **Deciders:** the author, with Claude

## Context

The chat should be able to delegate work to other agents. The plugin should use Pi's established delegation package when available instead of maintaining a second delegation system.

pi-subagents already exists as a pi package. It runs child agents from agent files, each with its own model, and it can run them in the background. Users who want multi-agent chat will often already have it installed.

The forces:

- A second delegation system would duplicate a package the user may already run, and it would need its own maintenance.
- A child agent must not be able to reach outside the vault. The plugin's vault guard has to apply to every child, not only to the main chat.
- The package needs pi's full dependency set. The lean install (about 29 MB) broke it with "missing chalk" in the prototype, so the install size depends on the user's config.
- The vision says to avoid "Custom agent framework" and to "Extend Pi only where necessary, preserving its minimalism."

## Decision

- **No delegation system of our own in the chat.** The plugin supports pi-subagents when the user's pi config lists it, and it works with whichever subagent package the user installed only where it has been checked (see Limits).
- **Live status.** The agents strip (`src/ui/AgentsStrip.ts`, `parseAgentSnapshot`) reads pi-subagents' status line and shows each running agent's name, model (with a health dot for local servers), state and elapsed time, plus a stop button. The README describes this under "Background agents (pi-subagents)".
- **Labeled results.** When a child finishes, its answer appears as a labeled, expandable row. It is also kept in reloaded history (`src/ui/Transcript.ts`).
- **Vault boundary in children.** The plugin resolves pi-subagents' `required-child-extensions` hook from the package (`pi-ext/obsidian-bridge.ts`) and registers its extension as one that every child loads. A child agent type that cannot load the extension (external CLI runners, remote machines) is refused.
- **Install type follows the config.** `piConfigUsesPackages` (`src/runtime.ts`) makes the self-contained install a full install (`npm install --omit=dev`, about 125 MB) when the pi config lists packages. Otherwise the lean install is used.
- **Scheduled agents use a separate runner.** The scheduled-agents runner (`src/agents/runner.ts`) starts pi with `--no-extensions -e <our extension>`, `--no-skills`, `--no-mcp` and only native tools, and does not use pi-subagents. Reasons: pi-subagents' schedules are made by tool calls and copy the script when they are made, so editing a file would not change the schedule; they need the full install and a trusted project (see [ADR 0010](0010-scheduler-per-device-opt-in.md)). The scheduled runner also has approval ([ADR 0011](0011-approval-fingerprint-covers-file-notes-and-model.md)) and staging ([ADR 0009](0009-stage-changes-in-a-vault-mirror.md)).
- **Chat delegation can change notes without staging.** A child agent runs with pi's built-in `edit` and `write` tools, which the bridge does not replace. Those tools are checked only by the vault-boundary guard ([ADR 0005](0005-enforce-the-vault-boundary-in-a-pi-extension.md)). They are not staged and not confirmed. The bridge's `obsidian_move` and `obsidian_properties` do ask first when the "Confirm vault changes" setting is on ([ADR 0016](0016-confirm-vault-changes-in-chat.md)).

## Consequences

Good:

- Users with pi-subagents keep their multi-model setup, and the plugin adds the live strip and the labeled results without owning the delegation logic.
- The vault boundary holds for children too, and the extension cannot be left out of a child by accident.
- Scheduled runs remain under the plugin's control, separate from chat delegation.

Bad:

- The plugin depends on another package's status line and hook. A change in pi-subagents could break the strip or the boundary. The status parsing has to be kept in step with the package.
- The full install is large (about 125 MB) and is chosen automatically, so a user who lists one package gets a much bigger install.
- Chat delegation does not get the approval gate or the staging mirror. A child's built-in `edit` and `write` calls are not confirmed, and only the bridge's move and property changes ask first.

Limits and obligations:

- Only pi-subagents has been checked. Other subagent packages have not been tested with the boundary, and the README should not claim they are covered.
- `npm run ext-test` covers pi with the extension and the bridge tools, not subagents. Until an automated test exists ([ADR 0005](0005-enforce-the-vault-boundary-in-a-pi-extension.md)), re-check the subagent boundary by hand, as in the prototype, after any change to pi-subagents or to the extension's registration.

## Alternatives considered

- **Build our own delegation for the chat.** Rejected. It would be a second agent framework to maintain, which the vision asks us to avoid, and it would duplicate a package users may already run. The boundary work would have to be redone.
- **Ignore subagents and support only one agent at a time.** Rejected. Users who already run pi-subagents would lose multi-model chat, and the boundary work already done for children would go unused.

## Evidence

- Code: `pi-ext/obsidian-bridge.ts` (the `required-child-extensions` lookup through `createRequire`), `src/ui/AgentsStrip.ts` (`parseAgentSnapshot`), `src/ui/Transcript.ts` (labeled result rows), `src/runtime.ts` (`piConfigUsesPackages`, `installManaged`), `src/agents/runner.ts` (the minimal pi flags for scheduled runs), `src/main.ts` (`VaultBridge` with `confirmVaultChanges`).
- Scripts: `npm run ext-test` (real pi with the extension and bridge tools) and `npm run install-test` (the lean installer, then a pi run), both listed in `package.json`.
- Tests verify that child agents receive the same vault boundary as the main chat process.
- README: "Background agents (pi-subagents)" section, which describes the strip, the labeled result, the vault boundary and the install type.
- Related docs: [overview](../overview.md), [agents reference](../agents-reference.md), [security model](../security-model.md). See also [ADR 0010](0010-scheduler-per-device-opt-in.md) (why not pi-subagents' schedules) and [ADR 0011](0011-approval-fingerprint-covers-file-notes-and-model.md).
