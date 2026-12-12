# ADR 0001: Use the pi coding agent as the agent harness

> Historical decision record: later release work removed dependency installation, enforced Pi offline mode and explicit project trust, and identified limits in child-agent coverage. See the [current release plan](../release-readiness.md).

- **Status:** Accepted
- **Date:** 2026-12-05
- **Deciders:** the author, with Claude

## Context

The plugin needs an agent that can accept chat messages, call tools, stream replies and keep a session. Pi supplies that runtime with a small initial prompt and a short startup time on local models.

The forces are:

- **Start-up cost on local models.** A local model reads the whole starting prompt before it can answer. On the author's local test server, a starting prompt of about 3.9K tokens (pi plus our tools and skills) gave a first token in about 2.1 s. The same server took 18.7 s for a 42K-token prompt. Any agent that opens every chat with a large set of instructions makes the wait several times longer.
- **Shared setup.** The author already runs pi in a terminal. Models, logins, sessions, skills, packages and extensions live in `~/.pi/agent`. Users should not have to configure a second agent.
- **Extension API.** The vault tools need to be registered with the agent. pi has a documented extension API (`registerTool`, `tool_call` hooks), which the plugin uses for the vault bridge and the vault guard.
- **Scope.** Extend Pi where the vault workflow needs it. See the [project vision](../../motivation/vision.md).

## Decision

Pi Scheduled Agents runs pi as a child process and talks to it over pi's JSONL protocol.

- The chat starts `pi --mode rpc` with `spawn`, and sends commands and reads events over stdin and stdout (`src/rpc.ts`, `PiRpcClient`).
- Records are split on LF only. The code does not use Node's `readline`, because it also splits on U+2028 and U+2029, which are legal inside JSON strings (comment in `src/rpc.ts`).
- The plugin passes pi's own flags for chat: `--mode rpc`, `-e <bundled extension>`, `--skill` for each enabled skill, and `--approve` when the user trusts the vault's `.pi/` folder (`src/main.ts`, where the launch arguments are built).
- Scheduled agent runs start pi the same way but with a minimal set of flags (`--no-builtin-tools --no-extensions -e <extension> --no-skills ...`). See [ADR 0008](0008-agent-runs-use-a-small-native-toolset-and-per-run-policy.md).
- The pi binary is found on PATH first, then the self-contained install (`resolveLaunch` in `src/runtime.ts`). See [ADR 0002](0002-download-pi-on-request-lean-install.md).
- Pi must run on Node.js 22.19 or newer (`MIN_NODE` in `src/runtime.ts`). The tested pi version is pinned as `PI_TESTED_VERSION = "1.8.0"` in `src/runtime.ts`.

## Consequences

Good:

- The first reply is fast on local hardware, because the starting prompt stays small. Every new tool or skill description has a cost, so new tools must stay short.
- Compaction, retries, steering, branching and session history come from pi and do not need to be written again.
- Sessions, skills, packages and models are the same as the user's terminal pi. The plugin does not keep a private copy of any of them.
- The code we own is the UI, the bridge, the vault guard and the agent runner. It is much smaller than an agent loop.

Bad:

- We depend on pi's command-line flags and RPC protocol. A pi upgrade can break us. We therefore pin the tested version and only move the pin after testing.
- Obsidian's own Electron runtime ships an older Node than pi needs, so pi cannot run inside Obsidian's process. We need a child process and a Node path check.
- Chat sessions and pi's config live in `~/.pi/agent`, outside the vault. See [ADR 0005](0005-enforce-the-vault-boundary-in-a-pi-extension.md) for what this means for the vault boundary.

Follow-up obligations:

- When `PI_TESTED_VERSION` changes, run `npm run install-test`, `npm run ext-test`, `npm run confine-test` and `npm run agent-run-test` against a real pi and a real model before the change is merged.
- Keep the JSONL framing rule in `src/rpc.ts`. Do not replace it with `readline`.

## Alternatives considered

- **Build our own agent loop.** This gives full control over the prompt, but we would own the loop, its retries, its compaction and its tool protocol, and it would not share sessions or extensions with the user's terminal pi. Rejected because the vision notes say to extend pi, not rebuild it.
- **Embed pi's agent core in-process.** This avoids a child process, but it has three costs. The user's terminal pi config, extensions, skills and sessions would not apply to the embedded copy. The coding-agent package needs Node.js 22.19 or newer, and Obsidian's Electron 33 ships Node 20. And the bundle would load as part of `main.js` on every Obsidian start. Rejected.
- **Host other coding agents** (through their own CLIs or SDKs). These agents bring their own configuration and sessions, and may bring larger starting prompts (not measured; see [measurements](../measurements.md)). They would not share the user's pi setup, which is the reason for building this plugin. Rejected for the first release. [ADR 0014](0014-support-pi-subagents-for-chat-delegation.md) covers the one way other agents are reached, through pi's own subagent packages.

## Evidence

- `src/rpc.ts` (`PiRpcClient`, LF-only framing, pending-request timeouts).
- `src/runtime.ts` (`MIN_NODE`, `PI_TESTED_VERSION`, `resolveLaunch`).
- `src/main.ts` (chat launch arguments) and `src/agents/runner.ts` (run launch arguments).
- Real-pi scripts: `scripts/smoke-test.ts` (`npm run smoke`), `scripts/ext-test.ts` (`npm run ext-test`), `scripts/agent-run-test.ts` (`npm run agent-run-test`).
- Measurements from development, on the author's local test server with cold prompt caches: pi ready in about 0.3 s; a 3,892-token chat start with a first token in about 2.1 s (2.5 s end to end); 12.6K tokens 9.9 s; 21K tokens 11.6 s; 42K tokens 18.7 s. Agent runs with starting prompts of 692 to 1,093 tokens had first tokens in 1.2 to 1.6 s. These are single-machine measurements, not a benchmark of other agents.
- [README](../../../README.md): the "Why pi" paragraph in the README intro, and the "Which pi it runs" section.
- [Measurements](../measurements.md) for the timings above and what was not measured.
