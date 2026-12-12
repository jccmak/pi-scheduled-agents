# ADR 0008: Agent runs use a small native toolset and a per-run policy

- **Status:** Accepted
- **Date:** 2026-12-05
- **Deciders:** the author, with Claude

## Context

Scheduled agents run without a person watching each step. They need small, isolated contexts, constrained tools, a bounded budget, and a review boundary for destructive changes.

The chat's pi has the full coding toolset, including a shell. That is right for a person at the keyboard. It is wrong for an unattended run with a small model, where each extra tool adds prompt tokens and a wrong call can do damage.

Forces:

- **Token cost.** Every tool description is in the starting prompt. The design target was a starting prompt under 1.5K tokens. Measured agent runs had starting prompts of 692 to 1,093 tokens, with first tokens in 1.2 to 1.6 s.
- **Policy per run.** Each run has its own folders to read and write, its own excluded folders, and its own output note. These rules must be enforced by the plugin, not by the model.
- **Budgets.** A run must stop after a fixed number of tool calls, a time limit, and a fixed number of retries.

## Decision

Each scheduled or manual run is its own pi process, started with a minimal set of flags. It receives a configured subset of native tools through the plugin's bridge under a per-run token and policy (`src/agents/runner.ts`, `pi-ext/obsidian-bridge.ts`).

- **Process.** `pi --mode rpc --no-session --no-builtin-tools --no-extensions -e <bridge extension> --no-skills --no-prompt-templates --no-themes --no-context-files --no-mcp --system-prompt <short prompt>`, with `--model` and `--thinking` when the agent sets them. Nothing from the user's chat session, skills or MCP config is loaded.
- **Environment.** `PI_OFFLINE=1`; `TEMP`, `TMP` and `TMPDIR` set to the scratch folder; `OBSIDIAN_PI_SHELL=off`; the run's bridge URL and token; `OBSIDIAN_PI_NATIVE_TOOLS` with the tools this agent may use; `OBSIDIAN_PI_MAX_TOOL_CALLS`; and `OBSIDIAN_PI_OUTPUT` when an output note is declared.
- **Seven tools.** `search_notes`, `read_note`, `list_folder`, `read_metadata`, `propose_edit`, `propose_move` and `create_draft` (`NATIVE_TOOLS` in `src/agents/agentFile.ts`). `propose_move` is a seventh tool the vision list did not have: organizing notes needs moves, and a move is staged like any edit. The extension registers only the tools named in `OBSIDIAN_PI_NATIVE_TOOLS`, and the bridge refuses any other name.
- **Policy.** Every call is checked in the plugin by `canRead`, `canList` and `canWrite` (`src/agents/policy.ts`). The agents folder, `.obsidian`, `.pi-temp` and `.trash` are always hidden, and so is any dot-folder. `exclude` hides folders and globs from reading. The declared output note is writable even inside an excluded folder, but never inside a hidden one.
- **Paths.** `normalizeVaultPath` (`src/agents/vaultAccess.ts`) converts backslashes, maps non-breaking and narrow no-break spaces (U+00A0, U+202F) to plain spaces, applies NFC normalization, and resolves each `..` by removing the previous segment, so a path cannot climb above the vault root. It trims trailing dots and spaces from each segment. It does not handle zero-width spaces. `src/agents/tools.ts` refuses blank, dots-only, `..` and Windows 8.3 short names (for example `PRIVAT~1`) in the raw input, which could otherwise open an excluded folder.
- **Writes.** Write tools are declared sequential in the extension, and the plugin queues a run's staging writes so they never interleave (`src/agents/tools.ts`, the per-run write queue).
- **Budgets.** `budget.tool_calls` (default 40), `budget.minutes` (default 10) and `budget.retries` (default 1) are clamped to ranges in `agentFile.ts`. The extension counts calls: past the limit, calls are blocked with a nudge to finish, and past the limit plus two the run is ended. The output note stays creatable past the limit, capped at three attempts. The runner aborts the process at the time limit. If a declared output note is still missing after a turn, it sends a follow-up asking for that note, for up to `1 + retries` attempts.
- **Prompt.** `AGENT_SYSTEM_PROMPT` is four short bullets: use only your tools, your changes are staged, read before changing, and keep tool calls few.

## Consequences

Good:

- A small model sees seven tools with short descriptions, which keeps the starting prompt small and tool choice easier.
- A run cannot reach shell, MCP, or pi's file tools, so the only way to change a note is through a staged proposal.
- Policy is enforced by the plugin on every call, and the agent cannot widen its own folders.

Bad and follow-up obligations:

- The native tools are a second implementation of note search and reading, separate from the chat's bridge tools. Changes to note search must be applied to both paths.
- Adding a tool means updating `NATIVE_TOOLS`, the extension's tool list, the policy and the README, and writing an allow-list test.
- An agent that needs a shell or a coding tool cannot be run by this design. That is intended.
- The process is one per run. That costs a start-up for each run (under a second for pi), which is acceptable for scheduled work and is why runs are queued one at a time.

## Alternatives considered

- **Give agents pi's built-in tools.** This is the simplest, but it gives a model a shell and file edit tools with no per-run folder policy, and a larger starting prompt. It conflicts with the staging rule. Rejected.
- **Use MCP tools.** Rejected because it adds a protocol layer while per-run policy would still need to live in the plugin.
- **One long-lived shared pi process for all agents.** Rejected because state would accumulate across runs and per-run budgets and tokens would be harder to enforce.

## Evidence

- `src/agents/runner.ts`: the process flags, environment, `AGENT_SYSTEM_PROMPT`, `policyFor`, `buildTaskMessage`, the timeout and retry logic.
- `src/agents/agentFile.ts`: `NATIVE_TOOLS`, `DEFAULT_BUDGET`, budget clamping.
- `src/agents/policy.ts`: `canRead`, `canList`, `canWrite`, `isAlwaysHidden`.
- `src/agents/vaultAccess.ts`: `normalizeVaultPath`.
- `src/agents/tools.ts`: `runNativeTool`, refused path segments, the write queue.
- `pi-ext/obsidian-bridge.ts`: `RUN_TOOLS`, `registerRunTools`, `RUN_WRITE_TOOLS`, the budget counter.
- `src/bridge.ts`: the `/run/` route and the per-run token map.
- Tests: `test/agents.test.ts` (`tool allow-list: a tool outside ctx.tools is refused`; `write tools: two edits to the same note in parallel both survive`; `paths: a Windows 8.3 short name is refused`; the policy tests); `test/runner.test.ts`.
- `scripts/agent-run-test.ts` (`npm run agent-run-test`): a headless run with real pi and a local model, on a generated vault. It checks that an organizer stages moves only inside its writes folders, that a read of an excluded note is refused, and that no real note changes.
- [Measurements](../measurements.md): the agent-run range (692 to 1,093 tokens, first token 1.2 to 1.6 s), which is not recorded per run.
