# ADR 0005: Enforce the vault boundary in a pi extension

> Historical decision record: later release work removed dependency installation, enforced Pi offline mode and explicit project trust, and identified limits in child-agent coverage. See the [current release plan](../release-readiness.md).

- **Status:** Accepted
- **Date:** 2026-12-05
- **Deciders:** the author, with Claude

## Context

The agent needs a clear vault boundary, including its temporary files. A system temp directory would put run data outside the vault and make its location less visible to the user.

pi's built-in tools (`read`, `write`, `edit`, `bash` and others) can reach any path the user's account can reach. A prompt that says "only use the vault" is advice to the model, not a control. Small local models can and do ignore advice.

The control has to sit between the model's tool call and the tool's execution. pi's extension API provides that point: a `tool_call` hook can block a call before it runs, and a pi extension is loaded with `-e`.

## Decision

A bundled pi extension, `pi-ext/obsidian-bridge.ts`, checks every tool call when vault confinement is on (`OBSIDIAN_PI_CONFINE=1`, set from the "Keep pi inside the vault" setting).

- **Path check.** For tools other than the shell, the guard reads a fixed list of argument names (`path`, `paths`, `file_path`, `filePath`, `file`, `files`, `dir`, `directory`, `cwd`, `from`, `to`, `source`, `destination`, `target`). Each value is resolved with `canonical()`, which follows symlinks and junctions and resolves the nearest existing parent for new files. Writing tools must resolve inside the vault or the scratch folder. Read-only tools (`read`, `ls`, `find`, `grep`, `glob`) may also read the skill and package folders listed in `OBSIDIAN_PI_READ_ROOTS`.
- **Shell policy.** The setting has three values. *Ask each time* (the default) asks before each command and lists any path that leaves the vault. *Allow* runs without asking, unless a path leaves the vault, in which case it asks. *Off* removes `bash` and `powershell` from pi with `--exclude-tools` (`src/main.ts`), and the guard also refuses any shell call (`pi-ext/obsidian-bridge.ts`). Paths are found with a pattern over the command text (`shellPathsOutside`), so this is a heuristic.
- **Scratch folder.** pi's `TEMP`, `TMP` and `TMPDIR` are set to the scratch folder (default `.pi-temp` inside the vault, changeable in settings). This covers temp files from long shell output and pi's own cache.
- **Notice to the model.** With confinement on, the chat starts pi with `--append-system-prompt` saying to work only inside the vault and to use the scratch folder for temporary files (`src/main.ts`).
- **Scheduled runs.** Runs set `OBSIDIAN_PI_CONFINE=1` as well, and the run's own policy (see [ADR 0008](0008-agent-runs-use-a-small-native-toolset-and-per-run-policy.md)) checks the native tools. Runs have no shell (`OBSIDIAN_PI_SHELL=off`), and the run's temp folder is the scratch folder.
- **Subagents.** When pi-subagents is installed, the extension registers itself as a required child extension through the hook that package exposes, so child agents load the same guard. Child agent types that cannot load the extension are refused.

## Consequences

Good:

- Outside paths are blocked in code, before the tool runs, and the model sees the reason. The guard does not depend on the model's cooperation.
- For path arguments, symlinks and Windows junctions are followed before the check, so a link inside the vault cannot be used to reach outside (test: `guard follows links that point outside the vault`).
- The temp folder stays in the vault, so temp files sync and show up with the rest of the work.

Honest limits. These should appear in user-facing docs and must not be described as a sandbox:

- **Not an operating-system sandbox.** The guard checks tool calls. A shell command the user approves runs with the user's full permissions, and the shell heuristic cannot see paths built at run time, inside scripts, or through environment variables.
- **Fixed argument names.** The path check only looks at the argument names in its list (`PATH_KEYS`). A tool from another extension that takes a path under a different name is not checked. The README's Vault boundary section says the guard applies to "any extension or MCP tool that takes a path". In code that is narrower: only the names in `PATH_KEYS` are checked. This is a known limit.
- **Outside the vault.** pi's chat sessions (`~/.pi/agent/sessions`) contain note text, and pi's config and the plugin's install are outside the vault. Moving sessions into the vault is possible (pi's `--session-dir`), but it was not made the default, because existing history would disappear from the history list.
- **Read-only roots.** Skill folders, the `npm` and `git` package folders under pi's config folder, and `~/.agents/skills` are readable by read-only tools. They are not writable.
- **Subagents.** The boundary reaches pi-subagents' child agents. This was checked by hand during the prototype: six leaked reads were observed before the fix, and none after. The repository has no automated test for it yet.

Follow-up obligations:

- Add an automated test for the subagent boundary using pi-subagents.
- Document the honest limits in the README (done in the Vault boundary section, which says it is "a guard on pi's tools, not an operating-system sandbox").
- Make the README's path-guard sentence match the code: either narrow it to the `PATH_KEYS` argument names, or widen the check to other path arguments and add a test for each.

## Alternatives considered

- **Prompt-only rules.** Rejected as the only control. A model can ignore instructions, and a small model is more likely to. The notice to the model is kept as a second layer, not as the control.
- **Read-only mode only.** A read-only pi cannot organize notes, which is one of the main uses. Rejected for the default. A read-only tool preset may still be worth offering later.
- **Run pi in a container or sandbox.** This would be a real sandbox, but it needs a container runtime or OS sandbox facilities on each platform, and it makes the link-safe move path through Obsidian harder. Rejected for the first release as too heavy for a minimal plugin.

## Evidence

- `pi-ext/obsidian-bridge.ts`: `canonical`, `isInside`, `checkToolCall`, `shellPathsOutside`, `guardFromEnv`, the `tool_call` and `session_start` hooks.
- `src/main.ts`: the confinement environment (`OBSIDIAN_PI_CONFINE`, `OBSIDIAN_PI_VAULT`, `OBSIDIAN_PI_SCRATCH`, `OBSIDIAN_PI_READ_ROOTS`, `OBSIDIAN_PI_SHELL`), `TEMP`/`TMP`/`TMPDIR`, and the `--append-system-prompt` notice.
- `src/agents/runner.ts`: run environment, including `OBSIDIAN_PI_CONFINE=1`, `OBSIDIAN_PI_SHELL=off` and the scratch variables.
- `test/unit.test.ts`: guard tests (paths inside and outside the vault, read-only access to skill folders, symlinks, and the shell policy).
- `scripts/confine-test.ts` (`npm run confine-test`): real pi with a local model; an outside read is blocked and its content never reaches the model.
- [README](../../../README.md): "Vault boundary" section. It lists some of the limits above; the fixed argument-name limit is not in it.
- [Security model](../security-model.md): the path-check gap for tools that use other argument names, and the shell policy rows.
