# pi integration findings

**Historical snapshot, 2026-12-06.** This document describes the integration at that time; its installer, network, trust and child-boundary claims may be outdated. Users now install Pi separately, plugin-started Pi is offline, and child-agent coverage has known limits. See the [README](../../README.md), [security model](security-model.md) and [release plan](release-readiness.md) for current behavior. The plugin no longer pins a Pi version.

Related documents: [measurements](measurements.md), [overview](overview.md), [security model](security-model.md), [architecture decision records](adr/README.md), [vision](../motivation/vision.md).

## Contents

1. [How the plugin talks to pi](#1-how-the-plugin-talks-to-pi)
2. [Command-line flags](#2-command-line-flags)
3. [Environment variables](#3-environment-variables)
4. [The pi extension API as used](#4-the-pi-extension-api-as-used)
5. [Node.js requirement and install options](#5-nodejs-requirement-and-install-options)
6. [The pi-subagents prototype](#6-the-pi-subagents-prototype)
7. [Why the plugin never switches models silently](#7-why-the-plugin-never-switches-models-silently)
8. [Local model server notes](#8-local-model-server-notes)
9. [Windows notes](#9-windows-notes)
10. [Errors found and fixed](#10-errors-found-and-fixed)

## 1. How the plugin talks to pi

pi runs as a child process in RPC mode (`pi --mode rpc`). The plugin writes JSON records to its standard input and reads JSON records from its standard output. The client is `PiRpcClient` in `src/rpc.ts`.

### Framing

- Records are separated by LF only. The client splits the buffer on `\n` and strips a trailing `\r`.
- The client does not use Node's `readline`. `readline` also splits on U+2028 and U+2029, which are legal inside JSON strings, so a record containing them would be cut in two. The comment in `src/rpc.ts` records this.
- Decoding uses `StringDecoder`, so a multi-byte UTF-8 character split across chunks is decoded correctly.
- A line that is not JSON is logged and skipped. It does not stop the stream.

### Requests and responses

Each request carries a string `id` (`obs-<n>`). A response record with the same `id` resolves the request. A request can have a timeout, after which the client rejects with `RpcTimeoutError` and forgets the request. When the process exits, every pending request is rejected.

Commands the plugin sends (found by searching `src/`):

| Command | Used for |
|---|---|
| `prompt` | Send a user message, or a `/command` such as `/obsidian-refresh-models` or `/subagents-stop <id>` |
| `steer` | Typing while pi works (the message is injected into the running turn) |
| `follow_up` | Queued messages sent after the current turn |
| `abort` | Stop button, and the runner on timeout or cancel |
| `clear_queue` | Withdraw queued messages |
| `get_state` | Current model, thinking level and session state |
| `get_available_models` | Model picker and settings |
| `set_model` | Model picker, setup card, models tab |
| `get_available_thinking_levels`, `set_thinking_level` | Thinking picker |
| `get_commands` | `/` autocomplete and the skills tab |
| `get_messages` | Chat history |
| `get_fork_messages`, `fork` | Edit and regenerate |
| `new_session`, `switch_session`, `set_session_name` | Chat history |
| `get_session_stats` | Context-usage gauge |
| `compact` | Compact the context on demand |
| `export_html` | Export a chat |

Source: `src/ui/ChatView.ts`, `src/settings/modelsTab.ts`, `src/settings/skillsTab.ts`, `src/main.ts`, `src/agents/runner.ts`.

### Events the plugin reads

- `message_start`, `message_update`, `message_end`. The `message_update` records carry `assistantMessageEvent` objects. The runner treats the first update whose event type ends in `_delta` as the first token.
- `message_end` for assistant messages carries `usage.input` (prompt tokens) and `stopReason`. A `stopReason` of `error` is kept as the run's error, but a later `agent_start` clears it, so a provider error that pi retries is not reported as a failure.
- `agent_start`, `agent_settled`.
- `tool_execution_start`, `tool_execution_end`.
- `extension_ui_request` (see below).
- `response` records, matched to requests by `id`.

Each event type above is referenced in `src/agents/runner.ts`, `src/ui/ChatView.ts` or `scripts/smoke-test.ts`.

### Extension UI requests

Extensions can ask the host for input. The plugin handles these methods:

| Method | Handled by |
|---|---|
| `select`, `confirm`, `input`, `editor` | Rendered as inline cards above the message box in the chat (`onExtensionUi` and `dialogCard` in `src/ui/ChatView.ts`). `src/modals.ts` is the fallback when the chat view isn't open (`askConfirm`, used by `confirm()` in `src/main.ts`) |
| `notify` | Shown as an Obsidian notice |
| `set_editor_text` | Puts its text into the chat's message box (`src/ui/ChatView.ts`) |
| `setStatus` | Shown as the chat's status line (`src/ui/ChatView.ts`) |
| `setWidget` | Routed to the agents strip when the first line starts with `PI_SUBAGENT_ASYNC_JSON:` (`src/ui/AgentsStrip.ts`); other widgets show as plain text in the strip |

The answer goes back as `{ type: "extension_ui_response", id, ...reply }` with no reply expected (`PiRpcClient.send`). Without a dialog UI, a confirmation fails closed.

## 2. Command-line flags

The chat process and the headless agent runs start pi with different flags. Both are built in the code shown.

### Chat process

Built in `buildLaunch()` in `src/main.ts` (lines 364 to 420):

| Flag | When | Why |
|---|---|---|
| `--mode rpc` | Always | The protocol above |
| `--continue` | `continueSession` setting, on by default | Resume the vault's last session |
| `-e <assets/extensions/obsidian-bridge.ts>` | Always | Loads the bundled extension (vault tools, guard, subagent boundary, `/obsidian-refresh-models`) |
| `--skill <dir>` (one per bundled skill) | For each skill not disabled in settings | Bundled skills are written to disk so pi can load them |
| `--model <provider/id>` | When a vault default model is set | Starts with the vault's model |
| `--approve` | `trustVaultPi` setting on | Loads the vault's own `.pi/` resources |
| `--exclude-tools bash,powershell` | `shellPolicy` is `off` | Removes the shell tools entirely, which also trims the starting prompt |
| `--append-system-prompt "<work only inside the vault ...>"` | `confineToVault` is on | Tells the model the boundary and the scratch folder; the extension's tool guard enforces it (`src/main.ts`, lines 402 to 406) |

The settings tab's "Extra arguments" field is appended to this command line (`src/main.ts`, `args.push(...splitArgs(s.extraArgs))`). Thinking level is set at runtime with the `set_thinking_level` command, not with `--thinking`.

The chat process does **not** pass `--no-builtin-tools`, `--no-extensions`, `--no-session` or `--no-context-files`. It keeps pi's full toolset (subject to the vault guard below).

### Headless agent runs

Built in `runAgent()` in `src/agents/runner.ts` (lines 359 to 367):

| Flag | Why |
|---|---|
| `--mode rpc` | Same protocol |
| `--no-session` | No session file is written; the run's own log is the record |
| `--no-builtin-tools` | Runs get only the configured native note tools, not pi's `bash`, `edit`, `read` or `write` |
| `--no-extensions` then `-e <bundled extension>` | Disables every extension except the bundled one, which serves the run's tools |
| `--no-skills`, `--no-prompt-templates`, `--no-themes`, `--no-context-files`, `--no-mcp` | Keep the starting prompt small and deterministic |
| `--system-prompt <AGENT_SYSTEM_PROMPT>` | A short system prompt written for note work |
| `--model <model>` | The agent's model, or the vault default; pinned at approval time |
| `--thinking <level>` | Only when the agent file sets `thinking` |

The runner also checks `get_state` before sending the task, and starts pi with `PI_OFFLINE=1`.

### Planning-note flags and where they are used

The planning notes named these flags. Where the code uses them:

- `--exclude-tools` is used only for the chat process, and only when shell policy is `off`. Runs do not use it.
- `--approve` is used only for the chat process, when trusting the vault's `.pi/` folder is on.
- `--agent-dir` does not appear anywhere in `src/`. The config directory is passed by environment variable (see section 3).
- `--session-dir` is not used.
- `--thinking` appears only in agent runs.

## 3. Environment variables

### Set for runs (`src/agents/runner.ts`, lines 368 to 385)

| Variable | Value | Purpose |
|---|---|---|
| `PI_OFFLINE` | `1` | Stops pi contacting its servers (see below) |
| `TEMP`, `TMP`, `TMPDIR` | the scratch folder | Temp files stay inside the vault scratch folder |
| `OBSIDIAN_PI_BRIDGE_URL` | the bridge address | Where the extension sends native tool calls |
| `OBSIDIAN_PI_RUN_TOKEN` | a random per-run token | Authenticates the run to the bridge's `/run/<tool>` route |
| `OBSIDIAN_PI_NATIVE_TOOLS` | the agent's tool list | The extension registers only these tools |
| `OBSIDIAN_PI_MAX_TOOL_CALLS` | the budget | Tool-call budget |
| `OBSIDIAN_PI_OUTPUT` | the declared output note | Keeps the output note creatable after the budget is used up |
| `OBSIDIAN_PI_CONFINE`, `OBSIDIAN_PI_VAULT`, `OBSIDIAN_PI_SCRATCH`, `OBSIDIAN_PI_SHELL` | confinement settings | Second line of defence; shell is `off` in runs |

### Set for the chat process (`src/main.ts`, lines 380 to 415)

| Variable | Value | Purpose |
|---|---|---|
| `TEMP`, `TMP`, `TMPDIR` | the scratch folder (default `.pi-temp` in the vault) | Temp files stay in the vault |
| `OBSIDIAN_PI_VAULT`, `OBSIDIAN_PI_SCRATCH`, `OBSIDIAN_PI_SHELL`, `OBSIDIAN_PI_CONFINE` | from settings | Vault guard settings |
| `OBSIDIAN_PI_READ_ROOTS` | the bundled skills folder, `skills`, `npm` and `git` under the pi config directory, and `~/.agents/skills` | Lets pi's read tool load skill files outside the vault |
| `OBSIDIAN_PI_BRIDGE_URL`, `OBSIDIAN_PI_BRIDGE_TOKEN` | the bridge address and its token | Set when the bridge is enabled. The bundled extension uses them to call the bridge |
| `OBSIDIAN_PI_TOOLS` | the bridge tools not disabled in settings | The bridge tools the extension registers (`pi-ext/obsidian-bridge.ts`) |
| `OBSIDIAN_PI_EXTENSION_PATH` | the bundled extension | Passed to pi-subagents so child agents load the boundary |
| `OBSIDIAN_PI_AGENT_DIR` | pi's config directory | Locates pi-subagents' registration hook |

### Read by the plugin

- `PI_CODING_AGENT_DIR`: the plugin reads it (from the plugin's own environment settings, or from its process environment) to find pi's config folder (`src/models/modelsConfig.ts`, `src/runtime.ts`). The plugin does not set it on the chat process; a user can set it through the plugin's environment field. The prototype used it to point at a temporary config.
- `PI_OFFLINE`: the chat process does not set it. The environment settings field offers `PI_OFFLINE=1` as a placeholder, so it is opt-in there. Runs always set it. The installer's start check sets it too.

### What `PI_OFFLINE` does

pi's own documentation (`docs/environment-variables.md` in the installed pi 1.8.0 package) says `PI_OFFLINE` disables automatic startup network requests to `pi.dev`, including both latest-version checks and model catalog refreshes. `PI_SKIP_VERSION_CHECK` disables only the version check. Consequence: the chat process makes that call by default, and runs do not.

## 4. The pi extension API as used

The bundled extension is `pi-ext/obsidian-bridge.ts`. pi loads it with `-e`, and it uses the `typebox` package for tool schemas.

### Tools

- `pi.registerTool({ name, label, description, parameters, execute })` registers each bridge tool in chat mode (lines 315 to 328), and each native note tool in run mode (`registerRunTools`, lines 411 to 439).
- Run-mode write tools (`propose_edit`, `propose_move`, `create_draft`) set `executionMode: "sequential"`. pi then runs them one at a time, so the plugin sees their staging in order (line 421). Read tools are not marked sequential.
- Run-mode tools call the plugin's bridge over HTTP with the run token. The plugin does the note work and the policy check; the extension only forwards calls.

### Hooks

- `pi.on("tool_call", handler)` returns `{ block: true, reason }` to refuse a call before it runs. The vault guard uses this (lines 268 to 278): paths must resolve inside the vault or the scratch folder, after following links and junctions; shell commands are allowed, asked about, or refused by the shell policy.
- In runs, the same hook counts tool calls against the budget (lines 458 to 480). Past the limit it returns `{ block: true, reason, terminate }`, with `terminate` set once the count passes the limit by two. pi applies `terminate` only to a blocked call, and it stops early only when every finalized result in the batch is terminating (`docs/extensions.md`, `tool_call` section).
- `pi.on("agent_start", ...)` clamps the budget counter at the start of each low-level run (`calls = Math.min(calls, max)`). It does not reset it. pi's docs say `agent_start` fires when a low-level agent run begins (`docs/extensions.md`, `agent_start` section). The runner's retry is a new prompt in the same process, so the retry starts at the limit, not past it, and its explanatory blocked calls come before any termination.
- `pi.on("tool_result", ...)` notes whether the declared output note was created successfully. Only a successful create counts.
- `pi.on("session_start")` and `pi.on("session_shutdown")` register and release the subagent boundary (lines 284 to 302).

### Review findings about these hooks

The review of this extension recorded two behaviours that the budget logic is written around. pi's documentation confirms both:

- A call blocked by a `tool_call` hook produces no `tool_result`. pi's docs say a blocked or aborted call "skips execution and `tool_result`", and each such call still gets `tool_execution_end` with an error result (`docs/extensions.md`, tool event order). The output-note check therefore counts create calls in `tool_call` as well as successes in `tool_result`.
- `agent_start` fires for every low-level run, including the runner's retry. That is why the counter is clamped rather than reset.

## 5. Node.js requirement and install options

- pi needs **Node.js 22.19 or newer** (`MIN_NODE` in `src/runtime.ts`).
- Obsidian 1.15.1 is built on Electron 33, which ships **Node 20**. Obsidian also does not let its own executable run scripts as plain Node, so pi cannot run on Obsidian's built-in runtime.
- Therefore the plugin looks for a usable `node` on the login shell's `PATH` (or a configured path) first. If none is found, it downloads only the `node` program from the official archive, checks it against `SHASUMS256.txt`, and keeps it in the managed folder.
- `loginShellPath()` asks the login shell for `PATH` on macOS and Linux, because GUI apps there often do not inherit it. On Windows it uses the process `PATH`.

### Lean and full install

| | Lean (default) | Full |
|---|---|---|
| What is installed | pi's bundle, `jiti`, `@silvia-odwyer/photon-node` | pi, then `npm install --omit=dev --ignore-scripts` for its dependencies |
| Chosen when | The pi config lists no packages | The pi config lists packages (`piConfigUsesPackages`), or the caller forces it |
| Size (measured) | 29 MB on disk | About 125 MB (reported in the engineering notes; not scripted) |
| Downloads | Tarballs from the npm registry, integrity-checked | Tarball plus npm (from the Node install, or a verified npm tarball) |

### Why the lean install breaks pi-subagents

Packages such as `pi-subagents` run a background runner that loads pi's own libraries (for example `@earendil-works/pi-tui`, which depends on `chalk`) from pi's install folder. The lean install leaves those libraries out. On a lean install, the background runner failed with "missing chalk". The fix is the full install, chosen automatically when the pi config lists packages.

## 6. The pi-subagents prototype

Run on 2026-12-05 with the `pi-subagents` package.

### Setup

- The package was installed into a **temporary pi config**, not the author's real `~/.pi/agent`. The real config was not changed.
- The temporary config held the package, a custom agent file, and per-agent models from `models.json`.
- The chat ran on the local 35B model server described in [measurements](measurements.md). A `librarian` agent ran on LM Studio (Gemma 4 26B-A4B).

### What worked

- Two local servers in one task, over pi's RPC protocol, inside the chat.
- The main reply arrived in 2.0 s to first token. The librarian took 45 to 70 s in the background, mostly LM Studio loading its model.
- Subagent scratch, session and run files landed in the vault's `.pi-temp` folder, because the temp variables cover them.

### The vault boundary hole, and the fix

- **Problem:** subagents ran without the bundled extension. A `librarian` asked to read a file outside the vault leaked its contents to the chat. Six leaks were observed before the fix.
- **Fix:** the extension registers itself through pi-subagents' required child extensions hook (`pi-subagents/required-child-extensions`, found through `createRequire` from the pi config's package folder). It uses `ctx.sessionManager.getSessionId()` and `requireForAllRunners: true`. Every child agent loads the boundary, including background and nested ones.
- Agent types that cannot carry the extension (external runners) are refused rather than run unguarded.
- **Retest:** the outside read was blocked inside the child, with **zero leaks**.
- **Limit:** this covers `pi-subagents` only. Other subagent packages have not been checked.

### The status widget protocol

pi-subagents sends a status line about once a second through the `setWidget` UI request, with key `subagent-async`. The first line has the form:

```
PI_SUBAGENT_ASYNC_JSON:{kind:"pi-subagents.async-status-snapshot", runs:[{label, state, children:[{agent, model}]}]}
```

`src/ui/AgentsStrip.ts` parses it (`parseAgentSnapshot`) and shows each running agent with its model, health of a local server, elapsed time, and a stop button. The stop button sends `/subagents-stop <id>` as a `prompt`. Completion is shown as a folded row naming the agent, its duration and its model.

### Schedules in pi-subagents, and why the plugin does not use them

- pi-subagents has durable schedules (for example `every: "day", at: "09:00"`), stored in `.pi/subagents/schedules`.
- The plan gives three reasons not to build on them:
  1. They are created through tool calls, not declared in files.
  2. They store a copy of the script at creation, so editing the file does not change the schedule.
  3. They need the full install, the pi-subagents package and project trust.
- The plugin keeps its own schedules in agent files (`schedule:` in frontmatter) with per-device approval.

### Limits

- The prototype covers `pi-subagents` only.
- It was tested on Windows only.
- The status protocol is an undocumented format of one package. It may change between versions.

## 7. Why the plugin never switches models silently

The trigger was another assistant plugin that silently fell back to a different model when its saved default was not runnable. Requests then failed, or reached a server other than the one the user expected, and the error shown did not point to the cause. The logs did not record which model each request used, so this diagnosis is a likely cause, not a confirmed one.

The design rules that came from it:

1. **Never switch models silently.** If the chosen model cannot run, the plugin stops and says so. Text stays in the message box with buttons to retry or choose another model.
2. **Show which server a model uses, and that server's health.** Each model in the picker and the settings names its server, and each server has a health indicator.
3. **Plain errors, with the raw error underneath.** For example, "local isn't responding: nothing is listening at 127.0.0.1:8080", with the underlying message available.
4. **Test the model the way the agent will use it.** A chat test is not enough (see section 8); the tool-calling check sends a tool request.

## 8. Local model server notes

Found while testing against local servers.

| Note | Detail | How the project handles it |
|---|---|---|
| LM Studio model with a broken chat template | Gemma 4 E4B answers plain chat, but every request that includes tools fails with a Jinja template error | The Models tab runs a tool-calling check (a tool request as well as plain chat). The approval window and panel warn when a model fails it. The check is advisory and never blocks a run. |
| Thinking models need room for their thinking | Reasoning models ran out of the 200-token limit of the tool test before they called the tool, which looked like a failure | The tool test has enough room for thinking models |
| A local server returns 404 on `/v1/embeddings` | Semantic search needs an embedding-capable server | Semantic search is not built. It would need a separate embedding setup. |
| LM Studio lists embedding models as chat models | Embedding models showed a "Use" button in the setup card | Hidden by a name-based filter. LM Studio can report model types through a separate endpoint, which is not used yet. |
| Context size | Servers differ in how they report it | Discovery reads it from `/v1/models` and, for llama.cpp, from `/props` |

## 9. Windows notes

- **Git's `tar` misreads drive paths.** On Windows, `tar` from Git reads `C:\...` as a remote host. The installer calls the system `tar.exe` in `System32` by full path (`tarBin()` in `src/runtime.ts`).
- **npm shims.** npm's extensionless `sh` shim for Git Bash cannot run directly. The plugin honours `PATHEXT` when searching for `pi` and `node`, and reads a `.cmd` shim for the JavaScript target it names.
- **8.3 short names.** Windows short names (including names containing `~`) could be used to reach an excluded folder. The path checks handle them; the review that found this is recorded in the engineering notes.
- **Child processes.** Processes are started with `windowsHide: true` so no console windows appear. The installer's terminal helper opens PowerShell when pi needs an interactive login.

## 10. Errors found and fixed

Symptoms are as recorded in the notes. The "Stage" column is the build stage in which the problem was found.

| Symptom | Cause | Fix | Stage |
|---|---|---|---|
| Node download reported an error, or read the wrong value | The Obsidian request helper's `text` and `arrayBuffer` were read from the promise, not the response | Read them from the resolved response | Early build (smoke test) |
| Windows install failed on `C:\` paths | Git's `tar` treated `C:` as a host name | Call System32 `tar.exe` by full path | Early build (smoke test) |
| Setup card rendered garbled content and hid step 3 | Overlapping re-renders | A render generation counter ignores stale renders | Setup card test |
| "Thinking..." row never stopped | A local server sent its thinking-finished signal after the answer had started | The thinking step is tied to its own group | Chat test |
| Chat's message box covered by Obsidian's status bar | Layout | Bottom padding | Chat test |
| Popovers ran off a narrow sidebar | Fixed positioning | Shared `placePopover` helper | Chat test |
| Embedding models offered as chat models | LM Studio lists them with chat models | Name-based filter | Setup card test |
| TypeScript build error in the runner | `const` assertion on a promise | Typed `.then` | Agents Phase 1 |
| Build error on a chained setting call | `setPlaceholder().open()` chain | Split into two calls | Agents Phase 1 |
| Move tool said links were updated when Obsidian did not change them | Tool reported success unconditionally | Report only when a rewrite happened | Chat test |
| Lean install: pi-subagents failed with "missing chalk" | Lean install omits pi's libraries | Full install when the pi config lists packages | Prototype |
| Subagents read files outside the vault (6 leaks) | Child agents did not load the extension | Required child extensions hook; 0 leaks afterwards | Prototype |
| A package's skill could not be read | Read roots did not include the package folder | Add the package folder to the read roots | Prototype |
| Test script failed on a directory glob | `node --test` does not accept a directory | Quoted file glob; fixture paths resolved from the working directory | Agents Phase 1 |
| Organizer never saw its filing rules | Rules sat in the hidden agents folder | Notes linked from an agent file are inlined in its task | Headless run |
| Summary could not write its own report | The report folder was excluded | The declared output note stays writable inside an excluded folder | Headless run |
| Staged summary created backlinks into real notes | Summary linked to real notes | Note paths in the summary are plain text | Live test in Obsidian |
| Run record could be overwritten by a second copy | Two open copies of a run's record | Per-run lock; reload before each action | Review |
| Crash during a save left a run missing | Saves were not atomic | Temp file and atomic rename | Review |
| Undo copies were not checked before restoring | Copies in pi's temp folder | Copies kept in the staged folder and checked first | Review |
| Approval checked only when a run was queued | A file changed while queued ran unapproved | Re-check the exact text at run start | Review |
| Approval window showed `writes: "."` as "." | Understated access | Such entries are rejected as problems | Review |
| Scheduled run repeated many times during the autumn repeated hour | Daylight saving | A wall-clock time in the repeated hour fires once, on its first pass (`src/agents/schedule.ts`) | Review |
| Scheduled runs did not start after launch | Timer waited for a flag and an event that had already fired | Timer starts as soon as Obsidian is ready | Live test in Obsidian |
| Run log history trusted a path stored in the log | A crafted log could point the viewer at any file | Log paths rebuilt from run ids | Review |
| Pipeline step's output lost after the first run | Output was passed only on the first run | Pass the output on every run | Review |
| A half-edited model config made every agent disappear from the panel | A bad model config crashed the panel's agent list | An unparseable `models.json` no longer throws out of the approval label (`modelIsLocal` in `src/main.ts`); the provider counts as remote | Review |
| Run log viewer froze on large logs | Whole log read on the UI thread | Large logs read without blocking the UI | Review |
| Reasoning models failed the tool test | Token limit ran out before the tool call | More room for thinking models | Review |
| Error from Gemma pushed the dialog's buttons off-screen | Long error text | Clipped to one line, with a hint about the template | Live test in Obsidian |

## Links

- [Measurements](measurements.md): timings, install sizes and test counts, with the commands to reproduce them.
- [Overview](overview.md), [security model](security-model.md), [architecture decision records](adr/README.md).
- [Vision](../motivation/vision.md).
