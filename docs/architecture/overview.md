# Architecture overview

This document describes how Pi Scheduled Agents is put together: which process runs where, how a chat message and a scheduled agent run each travel through the code, and where state lives. Every claim points at the file that implements it. For the trust boundaries and the controls behind them, see [security model](security-model.md).

## 1. Overview

Pi Scheduled Agents is an Obsidian plugin that runs the pi coding agent (`@earendil-works/pi-coding-agent`, see `PI_PACKAGE` in `src/runtime.ts`) as a child process. The plugin never calls a model itself. pi talks to the model server, and the plugin talks to pi.

```
 +---------------------------- Obsidian (Electron, one process) -----------------------------+
 |                                                                                          |
 |  Plugin (src/main.ts)                                                                    |
 |    - chat view, agents panel, review and approval modals  (src/ui/*)                    |
 |    - scheduler, run queue, pipelines, staging, apply/undo (src/agents/*)                 |
 |    - VaultBridge: HTTP on 127.0.0.1, random port          (src/bridge.ts)                |
 |        routes:  POST /tool/<chat tool>   bearer = session token                          |
 |                 POST /run/<native tool>  bearer = per-run token                          |
 |    - Obsidian Vault / MetadataCache / FileManager (the vault)                            |
 |                                                                                          |
 +-----------+-------------------------------------------+----------------------------------+
             | stdin/stdout JSONL (RPC, src/rpc.ts)      | HTTP on 127.0.0.1 (env: bridge URL,
             |                                           | token, run token)
 +-----------v-------------------------------------------v----------------------------------+
 |  pi child process (`pi --mode rpc`)                                                      |
 |    - loads the bundled extension with -e  (pi-ext/obsidian-bridge.ts, copied to          |
 |      <managed dir>/assets/extensions/ by src/assets.ts)                                  |
 |        * vault boundary guard on every tool call (chat mode)                             |
 |        * chat tools (obsidian_search, obsidian_move, ...) that call the bridge           |
 |        * run tools (search_notes, propose_edit, ...) in agent-run mode                   |
 |    - loads bundled skills with --skill (<managed dir>/assets/skills/)                    |
 |    - reads its config from the pi config dir (models.json, settings.json, sessions/)     |
 +-----------+----------------------------------------------------------------------------+
             | HTTP to each provider's base URL (models.json)
 +-----------v-----------------------------+   +----------------------------------------------+
 |  Model servers (local or remote)         |   |  Vault folder (the user's notes)              |
 |  llama.cpp, Ollama, LM Studio, vLLM,     |   |  Agents/ (agent files, Staged/, Staged/.undo) |
 |  or any configured provider              |   |  .pi-temp/ (scratch, default)                  |
 +------------------------------------------+   +----------------------------------------------+
```

Notes on the diagram:

- The bridge is one HTTP server with two route families. Chat tools use the session token. Scheduled agent runs use a token that is created per run and registered in the bridge (`registerRun`), so a run can only reach its own tools (`src/bridge.ts`, `handle`).
- Runs and chat use the same pi binary and the same bundled extension. The extension switches mode on the `OBSIDIAN_PI_RUN_TOKEN` variable (`pi-ext/obsidian-bridge.ts`, default export).
- The pi config dir is shared with a terminal pi install. Its location comes from `PI_CODING_AGENT_DIR` or `~/.pi/agent` (`src/models/modelsConfig.ts`, `agentDir`).
- The plugin itself makes network calls only to model servers (health checks and discovery through `src/models/discovery.ts` and `src/models/health.ts`) and, when the user clicks Install, to npm and nodejs.org (`src/runtime.ts`).

## 2. Components

| Path | Responsibility | Key exports |
|---|---|---|
| `src/main.ts` | Plugin entry point. Registers views, commands and settings. Builds pi's launch line, runs the scheduler tick, queues agent runs, runs pipelines, and handles approval. | `PiPlugin` (default export), `DEFAULT_SETTINGS`, `PiSettings`, `splitArgs` |
| `src/bridge.ts` | Localhost HTTP server. Serves chat tools (`/tool/`) and per-run native tools (`/run/`). | `VaultBridge`, `BRIDGE_TOOLS`, `BridgeHost` |
| `src/rpc.ts` | Speaks pi's JSONL RPC over stdio. Splits records on LF only, matches responses to requests, and handles timeouts. | `PiRpcClient`, `PiRecord`, `RpcTimeoutError` |
| `src/runtime.ts` | Finds existing pi and resolves the launch command for system pi or an earlier managed installation. | `resolveLaunch`, `DEFAULT_MANAGED_DIR`, `LaunchSpec`, `RuntimeSettings` |
| `src/assets.ts` | Writes the bundled extension and skills to disk so pi can load them. Rewrites a file only when its content changed. | `ensureAssets`, `BUNDLED_SKILLS` |
| `pi-ext/obsidian-bridge.ts` | pi extension. Vault boundary guard, chat tools that call the bridge, run tools with budget, and subagent boundary registration. Loaded standalone, so it cannot import from `src/`. | default export (extension entry), `canonical`, `isInside`, `checkToolCall`, `shellPathsOutside`, `normalizeOutputPath` |
| `src/ui/ChatView.ts` | The chat view: send, steer, queue, abort, sessions, model picker, meter. | `PiChatView`, `VIEW_TYPE_PI` |
| `src/ui/Transcript.ts` | Renders the transcript from pi's events. Model text, user messages, subagent result cards and restored history go through Obsidian's `MarkdownRenderer`. | `Transcript`, `textOf`, `toolLabel`, `CONTEXT_RE` |
| `src/ui/Composer.ts` | The message box: attachments, slash commands, context chips. | `Composer` |
| `src/ui/Setup.ts`, `src/models/connectionTest.ts` | Guided setup and isolated Pi diagnostics for replies and tool calls. | `SetupCard`, `testConnection` |
| `src/ui/AgentsView.ts`, `src/ui/AgentsStrip.ts` | Agents panel (runs, results, schedule state, Run now, Pause, device switch) and the live strip in chat. | `AgentsView`, `AgentsStrip`, `parseAgentSnapshot` |
| `src/ui/ApproveAgentModal.ts` | Approval window: what the agent reads, changes, runs and follows, and the model it uses. Text is cleaned, not rendered. | `ApproveAgentModal`, `ApprovalFacts` |
| `src/ui/ReviewModal.ts` | Review window for staged runs: diffs, apply, discard, undo, and a per-run lock. | `ReviewModal`, `openReview` |
| `src/ui/RunLogModal.ts` | Run log viewer. Reads large logs without blocking the UI. | `openRunLog`, `statusBadge` |
| `src/ui/pipelineWarnings.ts`, `src/ui/textSafety.ts`, `src/ui/errors.ts`, `src/ui/history.ts` | Pipeline warnings, text cleaning for approval text, friendly model errors, pi session listing. | `pipelineWarnings`, `cleanLine`, `cleanText`, `clip`, `friendlyError`, `listSessions` |
| `src/agents/agentFile.ts` | Parses an agent note: frontmatter, folders, tools, budget, schedule, steps, and problems. | `parseAgentFile`, `NATIVE_TOOLS`, `AgentSpec`, `DEFAULT_BUDGET`, `expandTemplate` |
| `src/agents/policy.ts` | Per-run permissions: reads, writes, exclude, hidden, and the declared output. | `RunPolicy`, `canRead`, `canList`, `canWrite`, `isHidden`, `describePolicy` |
| `src/agents/vaultAccess.ts` | The vault interface used by agent code, plus path normalization and the typed errors. | `VaultAccess`, `normalizeVaultPath`, `ContentChangedError`, `AlreadyExistsError` |
| `src/agents/obsidianVault.ts` | `VaultAccess` on Obsidian's APIs. Checks hashes inside `vault.process`, uses the adapter for dot-files, and uses `fileManager.renameFile` for moves. | `ObsidianVault` |
| `src/agents/nodeVault.ts` | `VaultAccess` on plain files, for unit tests. | `NodeVault` |
| `src/agents/tools.ts` | The native tools available to agents, each checked against the run's policy and configured tool list. | `runNativeTool`, `checkRawPath`, `parseSince`, `drainWrites`, `ToolContext` |
| `src/agents/runner.ts` | One run: builds the task message, starts pi with minimal flags, streams events to the log, handles retries and timeouts, then finalizes staging. | `runAgent`, `buildTaskMessage`, `policyFor`, `isOutputChange`, `pinnedSpec`, `RunResult`, `RunHost` |
| `src/agents/staging.ts` | Stages changes in the mirror folder. Writes `_changes.md` and `.manifest.json`. | `StagingSession`, `writeRunFiles`, `renderChangesNote`, `codeSpan`, `StagingManifest`, `StagedChange`, `sha256` |
| `src/agents/apply.ts` | Applies, discards and undoes staged changes under a per-run lock. Checks base hashes before writing. | `applyChange`, `applyAll`, `discard`, `undoChange`, `withRun`, `listRuns`, `reconcilePendingApply` |
| `src/agents/retention.ts` | Moves resolved runs and their undo data to dated trash and restores them from a recoverable journal. | `sweepAgentArtifacts`, `listTrashedRuns`, `restoreTrashedRun` |
| `src/agents/diff.ts` | Line diff for the review window, with a size limit and a time limit. | `diffForDisplay`, `summarizeDiff`, `MAX_EDIT_LENGTH`, `DIFF_TIMEOUT_MS` |
| `src/agents/scheduler.ts` | Decides when an approved, scheduled agent is due. Holds approval, last run, pause, deferral, and catch-up state. Pure, with no Obsidian imports. | `Scheduler`, `agentHash`, `AgentEntry`, `SchedulerState`, `SchedulerHost` |
| `src/agents/schedule.ts` | Parses schedule text and computes next run times. | `parseSchedule`, `nextRun`, `isDue`, `describeSchedule` |
| `src/agents/pipeline.ts` | Runs pipeline steps in order and combines their results. Takes its work through callbacks, so it can be tested with fakes. | `runPipeline`, `PipelineArgs`, `CollectedOutputs` |
| `src/agents/runLog.ts` | Writes and reads per-run JSONL logs, lists history from the head and tail of each file, and prunes old logs. | `parseRunLog`, `readRunHistory`, `runLogPath`, `writeAggregateLog`, `removeOldRunLogs`, `historyToResult` |
| `src/agents/templates.ts` | The example agents created by a command. | `EXAMPLE_AGENTS` |
| `src/models/modelsConfig.ts` | Reads and writes pi's `models.json` and the few `settings.json` keys the plugin edits. Writes are atomic and keep a `.bak`. Refuses to overwrite a file it cannot parse. | `PiConfig`, `agentDir`, `isLocalUrl`, `ModelsFile` |
| `src/models/discovery.ts` | Probes model servers, lists models, and runs chat and tool-call tests. | `probe`, `scanLocalServers`, `testChat`, `testToolCall`, `PRESETS`, `httpRequest` |
| `src/models/health.ts` | Cached reachability per server (10 s TTL, 2.5 s request timeout). Gates runs. | `HealthMonitor` |
| `src/settings.ts`, `src/settings/modelsTab.ts`, `src/settings/skillsTab.ts` | Settings tab, Models tab (including tool-call tests), and Skills tab. | `PiSettingTab`, `renderModelsTab`, `renderSkillsTab` |
| `src/modals.ts` | Confirmation and extension dialogs used by the chat view and the bridge. | `askConfirm`, `showDialog`, `showNotify` |

Tests live in `test/*.test.ts` (see section 10).

## 3. Chat flow

1. **Start.** `PiPlugin.ensureStarted` calls `buildLaunch`, which resolves the launch spec (`resolveLaunch`, `src/runtime.ts`), calls `ensureAssets`, and builds the argument list. The arguments include `--mode rpc`, `--continue` (when the setting is on), `-e <extension>`, one `--skill` per bundled skill that is not disabled, and `--model` when a vault default is set. Shell tools are removed with `--exclude-tools` when the shell policy is `off`. The environment carries the bridge URL and token (`OBSIDIAN_PI_BRIDGE_URL`, `OBSIDIAN_PI_BRIDGE_TOKEN`), the vault path, the scratch folder, and the confinement settings (`src/main.ts`, `buildLaunch`).
2. **Bridge.** `buildLaunch` starts the bridge when `bridgeEnabled` is on (`VaultBridge.start`, `src/bridge.ts`). It listens on `127.0.0.1` on a random port.
3. **Send.** `PiChatView` sends `prompt` with the message (`src/ui/ChatView.ts`, around the send path). If pi is already streaming, the payload carries `streamingBehavior: "steer"`, so the new message reaches pi at its next step instead of waiting for the reply to finish. The composer can attach the active note or a selection as a context block (`CONTEXT_RE` in `src/ui/Transcript.ts`).
4. **Stream.** `PiRpcClient` splits stdout on LF only and dispatches each record (`src/rpc.ts`, `onStdout`, `dispatch`). Responses go to the waiting request. Session events and extension UI requests go to the listeners. The chat view renders them in `Transcript`. Model text, user messages, subagent result cards and restored history go through Obsidian's `MarkdownRenderer` (`src/ui/Transcript.ts`, `renderText`, `addUser`, `agentResult`, `renderHistory`). Tool calls are shown with a label built by `toolLabel`.
5. **Queue.** pi reports `queue_update` records. `renderQueue` shows steering and follow-up messages. The user can withdraw a queued message, which calls `clear_queue` and sends the rest back as `steer` or `follow_up` (`withdraw`, `src/ui/ChatView.ts`).
6. **Abort.** `abort()` calls `clear_queue`, puts any queued text back into the composer, then sends `abort` (`src/ui/ChatView.ts`). The "Stop current run" command sends `abort` directly (`src/main.ts`).
7. **Setup card.** On first use the setup card (`SetupCard`, `src/ui/Setup.ts`; [ADR 0018](adr/0018-guided-setup-card.md)) finds pi (system or managed), probes local servers, and sets the chosen model with `set_model`. It can be dismissed, and `setupDone` records that (`src/main.ts`, `PiSettings`).
8. **Model discovery and health.** `probe` and `scanLocalServers` read a server's model list (`src/models/discovery.ts`). `HealthMonitor.check` caches the result for 10 seconds and times out after 2.5 seconds (`src/models/health.ts`). The model-server check gates agent runs only. `prepareRun` in `src/main.ts` does not start a run while a local server is not answering (`modelServerCheck`), and a pipeline checks each step's server (`checkStep`). Chat is not gated. Model errors that reach chat are shown through `friendlyError` (`src/ui/errors.ts`, `src/ui/ChatView.ts`).
9. **Vault boundary.** The extension intercepts each tool call. For path arguments, it resolves the path to its canonical location (symlinks and junctions followed) and blocks it unless it is inside the vault or the scratch folder. Read-only tools may also reach skill folders. Shell commands follow the shell policy: ask, allow, or off. See [security model](security-model.md) for the full list (`pi-ext/obsidian-bridge.ts`, `checkToolCall`).
10. **Chat tools.** The bundled extension registers `obsidian_*` tools (`pi-ext/obsidian-bridge.ts`, `TOOLS`), each calling the authenticated bridge. Vault writes follow change permissions; link-aware moves require overwrite permission. Native new-file writes are refused in favor of create-only tools; `obsidian_create_file` creates text files in an existing local vault folder.

## 4. Agent run flow

An agent is a note in the agents folder (default `Agents/`). Run steps, in order:

1. **Agent file.** Notes directly in `agentsFolder` whose frontmatter has `description` or `schedule` are agents (`PiPlugin.agentFiles`, `src/main.ts`). The fields are parsed by `parseAgentFile` (`src/agents/agentFile.ts`). A file with problems is shown but never runs.
2. **Approval fingerprint.** `approvalFingerprint` (`src/main.ts`) hashes the canonical form of: the file text, the resolved model (the file's model, or the vault default when the file names none), the agents-folder notes the instructions link to (their texts), and for a pipeline, each step's text, model and linked notes. The hash is `agentHash` (`src/agents/scheduler.ts`). The approval records this hash per device.
3. **Approval.** `runAgentManually` checks the approval. If it is missing or stale, `ApproveAgentModal` shows the facts, and the run continues only after the user approves (`src/main.ts`, `askApproval`). Approval is stored in the per-device scheduler state, not in the vault.
4. **Trigger.** Either the user runs the agent (Run now, or the run command), or the scheduler decides it is due (`Scheduler.tick`, section 6). Both call `queueAgentRun`, passing the approved hash as `expectedHash`. Run now (`runAgentManually`, `src/main.ts`) runs the agent even when it is paused or has `enabled: false`. Only the scheduler checks those (`Scheduler.status`, `consider`). A disabled pipeline step still blocks its pipeline (`src/main.ts`, `resolvePipelineSteps`).
5. **Queue.** `queueAgentRun` appends the run to a promise chain, so only one run is active at a time (`agentQueue`, `src/main.ts`). Queued agents are listed in `queuedAgents`.
6. **Run-start checks.** `prepareRun` runs when the run reaches the front of the queue. It re-reads the file, recomputes the fingerprint, and compares it with the approved hash. If they differ, the run does not start. It then checks the spec for problems, and checks each model server the run needs. A scheduled run that finds the server down is deferred. Only after these checks does the scheduler record the start (`recordStart`) (`src/main.ts`, `prepareRun`).
7. **Run.** `runAgentWith` calls `runAgent` (`src/agents/runner.ts`) with the approved linked-note texts and the approved model (`pinnedSpec`). `runAgent` does the following:
   - Builds the policy with `policyFor`: hidden folders are the agents folder, `.obsidian`, `.pi-temp`, `.trash`, and the scratch folder when it is inside the vault. The declared output is expanded from its template.
   - Builds the task message with `buildTaskMessage`. It has the instructions, the linked notes inlined (4,000 characters each and 10,000 in total), the previous step's output for pipeline steps, a context block with the date and week, and the plain-language policy.
   - Registers a fresh 24-byte run token with the bridge (`host.registerRun`).
   - Starts pi with minimal flags: `--mode rpc --no-session --no-builtin-tools --no-extensions -e <extension> --no-skills --no-prompt-templates --no-themes --no-context-files --no-mcp`, and the short system prompt. The environment sets `OBSIDIAN_PI_RUN_TOKEN`, `OBSIDIAN_PI_NATIVE_TOOLS` (the agent's tool list), `OBSIDIAN_PI_MAX_TOOL_CALLS`, `OBSIDIAN_PI_OUTPUT`, `OBSIDIAN_PI_SHELL=off`, and the confinement variables.
   - Sends the task with `prompt` and waits for `agent_settled`, the deadline, or a cancel. If the declared output is missing, it sends retry turns, up to the budget's `retries` (`maxAttempts = 1 + retries`). If the output is still missing, the run ends with status `no-output`.
   - Writes a JSONL log to `<scratch>/agent-runs/<runId>.jsonl` (section 7).
8. **Native tools over the bridge.** Inside the run, pi only gets native tools, registered by `registerRunTools` in `pi-ext/obsidian-bridge.ts`. Each call goes to `POST /run/<name>` with the run token. The bridge looks up the run's `ToolContext` and calls `runNativeTool` (`src/bridge.ts`, `src/agents/tools.ts`). The tool checks the agent's configured tool list, then the policy (`canRead`, `canWrite`), and then reads or stages. Write tools run one at a time (`WRITE_TOOLS`, `writeQueues`).
9. **Budget.** The extension counts tool calls. Past the limit, calls are blocked with a message asking the model to finish. Past the limit plus two, the run is ended. The declared output stays creatable so the final retry can succeed (`pi-ext/obsidian-bridge.ts`, the budget hook in `registerRunTools`).
10. **Staging.** Edits, creates and moves go to a `StagingSession` (`src/agents/staging.ts`). An edit or a create is written as a copy under `Agents/Staged/<date time> <agent>/` at its vault path. A move is recorded only. A successful run can apply eligible proposals automatically under the approved device mode. Preview and revision runs always stage proposals.
11. **Finalize.** `StagingSession.finalize` writes `_changes.md` first, then `.manifest.json` by temp file and rename (`writeRunFiles`). The manifest is written last, so a run is never listed as pending before its files exist. A run with no changes writes nothing.
12. **Result.** `runAgentWith` shows a Notice with Review, Summary and Log links, and emits `agent-run`. The panel and the staged-run badge refresh (`src/main.ts`, `notifyRun`, `agentsChanged`).
13. **Review.** `openReview` (`src/ui/ReviewModal.ts`) lists selected proposals for batch apply, with diffs, scoped revision, audit and undo on demand. The summary in this window is plain text. The Summary link in the run notice opens `_changes.md` as an ordinary note, which Obsidian renders. Its safety comes from escaping and fencing (`src/agents/staging.ts`).
14. **Apply, discard, undo.** Each action runs `withRun`, which loads the manifest fresh under a per-run lock (`src/agents/apply.ts`). `applyChange` checks the base hash, then snapshots the original into `Agents/Staged/.undo/<runId>/` and writes with an expected hash, so a note changed in between is refused. Moves use `fileManager.renameFile`, so links update. `undoChange` restores the snapshot only if the note still has the applied content.

Failures and cancels: a run that times out or is cancelled is recorded with its status. The `RunResult` carries the status, error, and any staged changes made before the stop (`src/agents/runner.ts`, `RunResult`).

## 5. Pipelines

A pipeline is an agent whose frontmatter has `steps:` (`src/agents/agentFile.ts`, `stepList`). `MAX_PIPELINE_STEPS` is 8, and a pipeline cannot list itself or nest another pipeline.

1. **Resolution.** Each step name is matched case-insensitively to an agent note in the agents folder (`resolvePipelineSteps`, `src/main.ts`). A missing, disabled, problematic, or nested step makes the pipeline a problem. The steps' texts are read once, and those texts are the ones hashed for approval.
2. **Approval.** The approval covers every step's text, model and linked notes (`approvalFingerprint`, `steps` in the canonical form). The approval window lists each step, its model and its tools, and gives warnings from `pipelineWarnings` (for example, a later step that reads less than an earlier one).
3. **Run order.** `runPipeline` (`src/agents/pipeline.ts`) runs the steps in order. Each step is a separate `runAgent` call with `trigger: "pipeline"` and its own policy, model and staging folder. Step 1 receives the pipeline's body as its goal, if the body is not empty.
4. **Passing output.** After a step finishes with status `ok`, `collectOutputs` (`src/main.ts`) gathers the notes it drafted: new notes it staged. The next step must have enough read access for the previous step's sources and drafted paths. A staged edit is not passed on, except to the step's declared output note. The next step receives the summary and these notes as `previous` (`previousSection` in `src/agents/runner.ts`). The summary and each drafted note are capped at 4,000 characters separately. The drafted notes total at most 10,000 characters; the summary is not counted in that total (`MAX_PREVIOUS_EACH`, `MAX_PREVIOUS_SUMMARY`, `MAX_PREVIOUS_TOTAL`, `src/agents/runner.ts`).
5. **Failure.** The pipeline stops at the first step that is not `ok`. A step whose model server is down does not start, and the pipeline stops with the provider's name (`checkStep`). A step that throws is recorded as failed with its error. A cancel stops the chain before the next step.
6. **Result.** The pipeline writes its own aggregate log (`writeAggregateLog`), so its row survives a restart. Each step is reviewed separately, and each staged run is tagged with its pipeline (`manifest.pipeline`).

## 6. Scheduler

The scheduler (`src/agents/scheduler.ts`) answers one question: is this approved agent due now, and should it be asked to run? It is pure logic. The plugin supplies the clock, the device toggle, the approval store, the busy check, the server check, and the queue.

- **Tick.** `PiPlugin` calls `tickScheduler` every 30 seconds (`SCHEDULER_TICK_MS`, `src/main.ts`). The first tick runs when the metadata cache reports `resolved`, or 5 seconds after load, whichever comes first (`firstCheck`). The 5-second timer is the fallback. By layout-ready the cache has often already resolved, and the event does not fire again until a file changes, so without the timer the first tick could be missed.
- **Device gate.** Nothing runs unless the device toggle is on. The toggle is stored in Obsidian local storage (`pi-copilot-scheduled-runs`) and is off by default (`scheduledOnDevice`, `src/main.ts`). See [ADR 0010](adr/0010-scheduler-per-device-opt-in.md).
- **Eligibility.** An agent is considered only if its schedule is not manual, it is not disabled or invalid, its current hash matches the approved hash, it is not paused, and it is not already queued or running (`consider`).
- **Due check.** An interval schedule is due at its reference time plus the interval. A calendar schedule is due at its next fire time after the reference (`occurrence`, `nextRun`).
- **Reference time.** The reference is the latest of the last run, the approval time, the resume time, and the device enable time (`reference`). Occurrences before the reference are not caught up, so re-approving, resuming, or turning the device on does not fire a backlog. A time that is ahead of the clock is clamped to now and saved, so a clock moved backwards does not stall the schedule.
- **Catch-up.** An occurrence more than 5 minutes late (`graceMs`) is a missed run. It runs once, marked `catch-up`. With `catch_up: false` it is skipped and `lastRun` advances (`consider`). A retry of a deferred run for the same occurrence is not treated as missed.
- **Sleep.** A tick more than 2 minutes after the previous one counts as a wake from sleep. The plugin then shows one notice for the catch-up runs (`sleepGapMs`, `runTick`).
- **Deferral.** If the model server is down, the agent is deferred for 5 minutes and retried for the same occurrence, and it shows "Waiting for <provider>" once per outage (`deferRun`, `consider`). The plugin also defers when the server check fails inside `prepareRun`.
- **Recording.** `host.run` only asks for a run. `recordStart` is called by the plugin after `prepareRun` passes, so `lastRun` reflects runs that really started.
- **Device-toggle timing.** A toggle off and back on within 10 minutes keeps each schedule's cadence. A longer gap starts the reference at the enable time (`setDeviceEnabled`, `BRIEF_OFF_MS`).
- **DST.** `nextCalendar` (`src/agents/schedule.ts`) searches from an absolute minute boundary, not from a rebuilt local time, so a calendar time inside the repeated hour fires once, on its first pass. The DST tests (`test/scheduler.test.ts`, the group under "fall-back") skip when the machine's time zone has no 60-minute fall-back in 2026 (`NO_DST`).

## 7. Data and state map

| Location | What it holds | Written by | Synced with the vault? | Safe to delete? |
|---|---|---|---|---|
| `Agents/*.md` (agents folder) | Agent files, filing rules, and any note the instructions link to | The user. Created by "Create example agents" (`src/agents/templates.ts`) | Yes | Yes, if you no longer want the agent. Deleting a linked note changes the approval hash, so the agent asks again |
| `Agents/Staged/<date time> <agent>/` | Staged copies at their vault paths, `_changes.md`, hidden `.manifest.json` | `StagingSession`, `writeRunFiles` (`src/agents/staging.ts`); `applyChange`, `discard` (`src/agents/apply.ts`) | Yes (the manifest is a dot-file, so Obsidian does not index it, but sync tools still copy it) | Yes, after review. Deleting a run folder removes its pending changes. Its undo copies stay until cleanup removes them |
| `Agents/Staged/.undo/<runId>/` | Originals of applied edits, for undo | `applyChange` (`src/agents/apply.ts`) | Yes | Only if you no longer need undo. Undo then refuses for those changes. Retention moves these with the resolved run after 30 days |
| `Agents/Staged/.trash/<date>/<runId>/` | Archived run, audit, undo and recovery journal | `retention.ts` | Depends on sync configuration | Restore from **Trash** for 30 days after archiving |
| `.pi-temp/` (scratch; the setting is `scratchDir`, default `.pi-temp`) | `agent-runs/<runId>.jsonl` (run logs), pi's `TEMP`/`TMP`/`TMPDIR` files, and a `.gitignore` | `runAgent` (`src/agents/runner.ts`); pi; `ensureScratch` (`src/main.ts`) | Usually yes, unless the sync tool excludes it. The README suggests excluding it | Yes. Deleting logs removes run history. The newest 100 logs are protected; older logs expire after 60 days by default (`seedRunHistory` in `src/main.ts`; `removeOldRunLogs` in `src/agents/runLog.ts`) |
| Obsidian local storage, keys `pi-copilot-scheduled-runs`, `pi-copilot-scheduler`, `pi-copilot-tool-tests` | Device toggle; scheduler state (approvals, last run, pause, resume, enable and disable times); tool-calling test results | `setScheduledOnDevice`, `schedulerStore`, `setToolTest` (`src/main.ts`) | No, per device | Yes. Deleting the scheduler state removes all approvals, so every agent asks again. Deleting the toggle turns scheduled runs off |
| Plugin `data.json` (Obsidian's plugin data file, in the plugin's folder in the vault config directory) | Settings (`PiSettings`): pi source, agents folder, scratch folder, vault default model, shell policy, and so on | `saveSettings` via `saveData` (`src/main.ts`) | Usually yes. This is Obsidian's standard location; the repo does not configure it | Resets settings to defaults. Do not share it: it can include an API key in the environment field |
| pi config dir (`PI_CODING_AGENT_DIR`, else `~/.pi/agent/`) | `models.json` (+ `.bak`), `settings.json` (a few keys), `sessions/` (chat session files), skills and packages | `PiConfig` (`src/models/modelsConfig.ts`, atomic writes); pi itself. Run agents write no sessions (`--no-session`) | No. It is outside the vault and shared with terminal pi | `models.json` and `settings.json` are needed by pi. Deleting `sessions/` removes chat history. Keep a backup before editing by hand |
| Managed install dir (`managedDir`, default `~/.obsidian-pi/`) | `install.json`, `node/` (only if Node was downloaded), `pi/<version>/`, `tools/npm`, and `assets/extensions/obsidian-bridge.ts` and `assets/skills/` | Older versions created the installation; `ensureAssets` rewrites a bundled file only when its content changed, on each pi launch and each agent run (`src/assets.ts`; called from `buildLaunch` and the agent run path in `src/main.ts`) | No | Assets are rewritten on the next launch or run; previous installations must be restored separately |

Pi chat sessions are the only copy of chat history, and they live in pi's config dir. The README describes this under "Files outside the vault" (`README.md`).

## 8. File formats

### 8.1 Agent file frontmatter

Brief. The full reference is in [agents reference](agents-reference.md). Fields are read in `parseAgentFile` (`src/agents/agentFile.ts`).

| Key | Meaning | Default |
|---|---|---|
| `description` | Shown in the approval window and the panel. A note directly in the agents folder with `description` or `schedule` in its frontmatter is an agent (`agentFiles`, `src/main.ts`) | none |
| `model` | `provider/model`. `inherit` or absent uses the vault default | vault default |
| `thinking` | Passed to pi as `--thinking` | none |
| `schedule` | `manual`, `daily 18:00`, `every 6h`, a cron line, and so on (`src/agents/schedule.ts`) | `manual` |
| `reads`, `writes`, `exclude` | Folder lists; entries that climb out with `..` are problems | `reads` whole vault, `writes` none |
| `tools` | Native tools to offer; unknown names are problems | Without a list: the read tools, plus `propose_edit`, `propose_move` and `create_draft` when `writes` is set, or only `create_draft` when just `output` is set (`parseAgentFile`, `src/agents/agentFile.ts`) |
| `output` | Note path template with `{{date}}`, `{{time}}`, `{{week}}`, `{{agent}}` | none |
| `budget` | `tool_calls` (1 to 500), `minutes` (1 to 240), `retries` (0 to 5) | 40, 10, 1 |
| `apply` | `staged`, `auto` or `auto-drafts` | `staged` |
| `enabled` | `false` turns the agent off | `true` |
| `catch_up` | `false` skips missed runs | `true` |
| `steps` | Pipeline: agent names, at most 8 | none |

### 8.2 Staging manifest (`.manifest.json`)

`StagingManifest` in `src/agents/staging.ts`:

| Field | Type and meaning |
|---|---|
| `version` | `1` |
| `runId` | Must match `RUN_ID_PATTERN` (`^[\w-]+$`); otherwise the run is skipped (`parseManifest`, `src/agents/apply.ts`) |
| `agent`, `agentPath` | Agent name and vault path of its file |
| `model` | Optional model id |
| `createdAt` | ISO time |
| `summary` | The agent's final message |
| `changes` | Array of `StagedChange` |
| `status` | `pending`, `partly-applied`, `applied` or `discarded` |
| `durationMs`, `runStatus` | Optional, set at finalize |
| `pipeline` | Optional `{name, step, of}`, validated by `cleanPipeline`; an invalid value is dropped |

`StagedChange`:

| Field | Meaning |
|---|---|
| `kind` | `edit`, `create` or `move` |
| `path` | Vault path (for a move, the source) |
| `to` | Move destination |
| `staged` | Staged copy path (edits and creates) |
| `baseHash` | sha256 of the original when staged; apply refuses if the note has changed |
| `reason`, `added`, `removed` | Reason the model gave, and line counts |
| `applied`, `appliedAt`, `appliedHash`, `undo` | Set when applied. `appliedHash` is checked before undo; `undo` is the snapshot path |
| `discarded` | Set when the user rejects the change |

### 8.3 Run log (JSONL)

One file per run: `<scratch>/agent-runs/<runId>.jsonl` (`src/agents/runLog.ts`, `src/agents/runner.ts`).

| Record `type` | Written by | Content |
|---|---|---|
| `run_start` | `runAgent` | `runId`, `agent`, `model`, `startedAt`, `trigger`, `pipeline`, `systemPrompt`, `task`, `policy` |
| pi records (`agent_start`, `message_start`, `message_update`, `message_end`, `tool_execution_start`, `tool_execution_end`, `agent_settled`, `queue_update`, `extension_ui_request`, and others) | pi, passed through by `runAgent` (`src/agents/runner.ts`) | Every record that reaches the runner's listener, except repeat `message_update` records: only the first in each turn is kept, so the time to first token can be read. Responses to the runner's own requests are consumed by `PiRpcClient` (`src/rpc.ts`) and are not logged |
| `run_end` | `runAgent` | The `RunResult` fields (status, summary, error, model, timings, `trigger`, `pipeline`, `staged` as `{root, changes}`, `stagedCount`, and `steps` for pipelines) |

A pipeline's aggregate log (`writeAggregateLog`) has only a `run_start` and a `run_end`. The viewer rebuilds each log path from its run id and never trusts a path stored in the file (`runLogPath`, `readRunHistory`).

### 8.4 Scheduler state

Stored in local storage under `pi-copilot-scheduler`, not in a file. `SchedulerState`, version 1 (`src/agents/scheduler.ts`):

```
approved:  { "<agent path>": { hash: string, at: ISO } }
lastRun:   { "<agent path>": ISO }
paused:    [ "<agent path>", ... ]
resumedAt?:{ "<agent path>": ISO }
enabledAt?: ISO
disabledAt?: ISO
```

Unknown or wrong-version data is replaced by an empty state, so the scheduler fails closed (`normalizeState`).

## 9. Extension points and constraints

- **Desktop only.** `manifest.json` sets `isDesktopOnly: true`. The plugin starts pi with `child_process` (`src/rpc.ts`, `src/runtime.ts`), runs an HTTP server (`src/bridge.ts`), and reads the vault's file system path (`vaultPath` in `src/main.ts`). None of this is available on mobile.
- **`minAppVersion`.** `manifest.json` and `versions.json` both give `1.8.7`. The repo does not record why this version was chosen. Treat it as "the Obsidian version the plugin was built and tested against", not as a verified minimum. Lowering it would need testing on the older version first.
- **Platform.** The code has explicit Windows handling: `PATHEXT` lookup for `pi` and `node` (`searchPath` in `src/runtime.ts`), the System32 `tar.exe` for archives, and case-insensitive path comparison on Windows and macOS (`caseInsensitive` in `pi-ext/obsidian-bridge.ts`). Windows is the platform used for the in-Obsidian checks so far. macOS and Linux paths exist (for example `nodeDistTarget` in `src/runtime.ts`), but they are exercised less.
- **Vault abstraction.** Agent code talks to the `VaultAccess` interface (`src/agents/vaultAccess.ts`). `ObsidianVault` implements it on Obsidian's APIs for the plugin, and `NodeVault` (`src/agents/nodeVault.ts`) implements it on plain files for tests. Anything that needs Obsidian's runtime (atomic saves, create-only apply on case-insensitive disks, the rename path) is covered by the in-Obsidian checks rather than by unit tests.
- **Pi version.** Users manage their Pi installation and version separately; Pi 1.8.0 was tested.
- **Bundled skills.** Three skills in `skills/` (`BUNDLED_SKILLS`, `src/assets.ts`) are compiled into `main.js` as text. They are written to disk on pi launch and agent runs, and only when their content changed ([ADR 0017](adr/0017-bundle-three-vault-skills.md)).

## 10. Testing architecture

- **Unit tests.** `npm test` bundles each `test/*.test.ts` with esbuild, aliases `obsidian` to `scripts/obsidian-stub.cjs` and `typebox` to `scripts/typebox-stub.cjs`, and runs them with `node --test` (`package.json`). There is no Obsidian runtime, so the tests use `NodeVault`.
- **Coverage by area.** Policy, tools and path rules are in `test/agents.test.ts` and `test/staging-safety.test.ts`. Apply and undo are in `test/apply.test.ts`. The runner is in `test/runner.test.ts`. Scheduling is in `test/scheduler.test.ts` and `test/schedule.test.ts`. Pipelines are in `test/pipeline.test.ts` and `test/pipelineWarnings.test.ts`. Logs are in `test/runLog.test.ts`. Diffs are in `test/diff.test.ts`. Model discovery is in `test/discovery.test.ts`. The guard and models config are in `test/unit.test.ts`.
- **Headless scripts.** `scripts/smoke-test.ts`, `ext-test.ts`, `confine-test.ts`, and `agent-run-test.ts` run real pi against a local model server and need one. They are run by hand (`package.json`).
- **Build.** `npm run build` type-checks with `tsc --noEmit` and then runs esbuild in production mode.
- **Details.** See [development](development.md).

For the reasoning behind the main decisions, see the [ADRs](adr/README.md). The product goal is in [vision](../motivation/vision.md).

Links: [security model](security-model.md), [agents reference](agents-reference.md), [ADRs](adr/README.md), [development](development.md), [vision](../motivation/vision.md).
