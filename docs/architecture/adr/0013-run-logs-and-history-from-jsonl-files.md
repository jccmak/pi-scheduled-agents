# ADR 0013: Run logs and history come from one JSONL file per run

- **Status:** Accepted
- **Date:** 2026-12-06
- **Deciders:** the author, with Claude

## Context

Unattended runs need a record that makes their result and behavior inspectable. For each run, the user should be able to see the task, tool calls and results, duration, and time to first token.

The forces:

- Logs are sensitive. A log holds the instructions, the linked notes that were inlined, and the text of tool results, so it contains note text.
- A log can grow large. A streaming response produces many small updates, and a long run can produce megabytes. The phase 5 review found the viewer reading whole multi-megabyte logs on the UI thread.
- The panel has to show "last result" and "Recent runs" after Obsidian restarts.
- A pipeline is several runs, and the history should show it as one row with its steps.

## Decision

- **One file per run.** Each run writes `<scratch folder>/agent-runs/<runId>.jsonl` (`runner.ts`, `runLogPath` in `src/agents/runLog.ts`). The records are:
  - `run_start`: run id, agent, model, trigger, pipeline position, system prompt, task text, and the policy;
  - selected pi records (tool calls and results, assistant messages);
  - `run_end`: status, summary, error, durations, tool-call and attempt counts, first-turn prompt tokens, time to first token (`ttftMs`), staged-change count, and any pipeline steps.
- **Streaming is thinned.** Only the first `message_update` of each assistant turn is written (`runner.ts`, `turnHasUpdate`). That first update gives the time to first token, and the rest would only make the log bigger. `parseRunLog` also skips `message_update` lines on read.
- **History is rebuilt from the files.** There is no index. `readRunHistory` reads each file's first line (`readHeadLine`) and its last record (`readRunEnd`), so a large log is never read whole to list history. A missing `run_end` marks the run as incomplete.
- **Paths are rebuilt, never trusted.** A log's stored path is ignored. `runLogPath` builds the file name from the run id, and a run id that is not letters, digits, `_` or `-` gets a name no run writes. Pipeline step logs are rebuilt the same way (`stepLogPath`).
- **Aggregate log for pipelines.** `writeAggregateLog` writes one `run_start`/`run_end` pair for the pipeline, carrying its steps, so the pipeline's row survives a restart.
- **Pruning.** The plugin's configured retention defaults to protecting the newest 100 logs and expiring older logs after 60 days. Age comes from the run ID, or the file's modification time if the ID has no time.
- **Viewer.** `RunLogModal` shows the result or error, model, first-token time, prompt size, each tool call with its arguments and clipped result, and the prompt and policy. A log over 20 MB (`LARGE_BYTES`) is read in two windows, the first 2 MB and the last 4 MB (`readLogText`, `src/ui/RunLogModal.ts`); smaller logs are read whole.
- **Location.** The default scratch folder is `.pi-temp` inside the vault (`scratchDir` in `src/main.ts`). It is a hidden folder that agents cannot read (`policyFor` hides dot-folders and `.pi-temp`).

## Consequences

Good:

- Any run can be inspected after the fact: what was sent, what was called, and where the time went.
- History needs no database and no index file that could be corrupted or fall out of step with the logs.
- For agent runs, the prompt-size and first-token figures in [measurements](../measurements.md) come from these records. Chat measurements were taken separately and are not in these logs.

Bad:

- Logs contain note text, so they are as sensitive as the notes. They sit in the vault by default, in a hidden folder. Whether that folder is synced depends on the user's sync settings, which the plugin does not control. The [README](../../../README.md#vault-boundary) already suggests excluding `.pi-temp` from Syncthing-style sync; the code does not do this for the user, so the question stays open.
- Pruning removes history for runs that are both older than 60 days and beyond the newest 100. Those runs are gone for good.
- Each history read scans the folder. The cost is small at 200 files, but it grows if the limit is raised.

Follow-up obligations:

- Keep the head/tail reads and the 2 MB / 4 MB viewer window for logs over 20 MB. A full read on a large log would freeze the UI again.
- Keep the rule that paths come from run ids. Any new record that carries a file path must not be trusted on read.
- Decide whether `.pi-temp` should be excluded from the user's sync. The README suggests it for Syncthing-style sync; the plugin does not change the default.

## Alternatives considered

- **A database or index file.** Rejected. It adds a dependency and a second write path that can fall out of step with the logs. Head and tail reads of one line per file are fast enough at the sizes involved.
- **Keep logs in memory only.** Rejected. The panel's last result and Recent runs must survive a restart, and debugging a failed overnight run needs the record from that night.
- **Write logs as notes.** Rejected. Notes appear in search, backlinks and graph views, so agents' own logs would pollute the user's notes. Agents could also read them, and they would clutter the vault.

## Evidence

- Code: `src/agents/runLog.ts` (`runLogPath`, `readRunHistory`, `readHeadLine`, `readRunEnd`, `removeOldRunLogs`, `writeAggregateLog`, `stepLogPath`), `src/agents/runner.ts` (run log writer, `turnHasUpdate`), `src/ui/RunLogModal.ts` (`readLogText`), `src/main.ts` (`runLogDir`, `scratchDir`).
- Tests: `test/runLog.test.ts` ("bad lines and a truncated last line are skipped", "history reads head and tail of a large log and skips unreadable files", "removeOldRunLogs keeps the newest N and recent logs, deletes old ones beyond N", "readRunHistory never trusts a logPath stored in a log: every path is rebuilt inside the log's folder", "runLogPath: a valid run id names its file in the folder; anything else names a file no run writes"), `test/runner.test.ts` ("runAgent: only the first streaming update of each assistant turn is logged; everything else is kept").
- Review rounds (phase 4 and phase 5 reviews): a history entry trusted a log path stored inside the log, so a crafted log could make the viewer read any file; paths are now rebuilt from run ids. The viewer read whole multi-megabyte logs on the UI thread; it now reads windows.
- Live test in Obsidian (12:21 UTC): the run log showed the trigger "As a pipeline step", duration, first-token time, prompt size, result and tool calls. The Copy and Close buttons were cut off at the bottom of the window and were fixed after that test.
- Related docs: [measurements](../measurements.md), [agents reference](../agents-reference.md), [security model](../security-model.md). See also [ADR 0012](0012-pipelines-as-separate-runs.md) for the aggregate log of a pipeline.
