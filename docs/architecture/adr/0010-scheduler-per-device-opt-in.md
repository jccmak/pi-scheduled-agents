# ADR 0010: Run scheduled agents only while Obsidian is open, per device and opt-in

- **Status:** Accepted
- **Date:** 2026-12-06 (planned 2026-12-05; fingerprint redesigned after review 2026-12-06)
- **Deciders:** the author, with Claude

## Context

Scheduled agents should run at configured intervals while Obsidian is open, recover from sleep or missed intervals, and avoid overloading local hardware.

The forces:

- The plugin has no service of its own. Obsidian is the one process a user is likely to have open when they work, so the scheduler lives inside it.
- A vault synced across several computers could run each job more than once. The scheduler toggle is stored in local storage so each device can be managed independently.
- Laptops sleep, clocks change, and model servers go down. The first live test and the reviews found real faults in each of these cases (listed under Evidence).

## Decision

- **Only while Obsidian is open.** A `setInterval` calls `tickScheduler` every `SCHEDULER_TICK_MS` (30 s) (`src/main.ts`). The first check waits for the metadata cache to resolve, or 5 s at most, so startup does not wait for an unrelated file change.
- **Off by default, per device.** The toggle "Run scheduled agents on this device" is stored with `app.saveLocalStorage` under `SCHEDULED_ON_DEVICE_KEY` (`scheduledOnDevice`, `setScheduledOnDevice`). Scheduler state (approvals, last runs, pauses, device on/off times) lives under `SCHEDULER_STATE_KEY`. Neither is in the synced vault.
- **One run at a time.** `Scheduler` (`src/agents/scheduler.ts`) asks the host to start a run. The plugin queues it on a promise chain (`queueAgentRun`), so runs go one after another. `tick()` never overlaps itself (`inFlight`).
- **Catch-up.** A run more than `graceMs` (5 min) late counts as missed and runs once, with reason "catch-up". A tick gap longer than `sleepGapMs` (2 min) is treated as sleep, and the user is told how many runs were caught up. `catch_up: false` skips missed runs.
- **Reference time.** Occurrences are counted from the latest of the last run, the approval time, the resume time and the device-on time (`reference()`). So re-approving, resuming or turning the device on never replays old runs. A device switched off for 10 minutes or less keeps each schedule's cadence (`BRIEF_OFF_MS`).
- **Deferral.** If the model server is not answering, the run waits `deferMs` (5 min) and retries for the same occurrence. That retry is not counted as "missed". The check runs in `prepareRun` (`src/main.ts`) and again in the scheduler's `serverUp` check.
- **Recorded at real start.** `recordStart` is called only after the approval and server checks pass (`prepareRun`). A run that could not start is never recorded as having run.
- **DST.** Calendar schedules use local time with `Date` arithmetic (`src/agents/schedule.ts`). A wall-clock time inside the repeated fall-back hour fires once, on its first pass.
- **Clock changes.** A stored time ahead of the clock is clamped to now and saved, so a clock that was set forward and then back does not stall schedules.

## Consequences

Good:

- Nothing runs on a machine the user has not switched on, and a synced vault does not run jobs twice.
- A missed run happens once, not once per missed slot, and only when the user asks for catch-up (the default).
- Runs cannot pile up in the queue, and an outage waits instead of failing silently.

Bad:

- Scheduled work does not happen when Obsidian is closed or the computer is off. Missed runs are caught up when Obsidian returns, not at the exact time.
- Each device needs its own switch and its own approval. Settings do not carry over, by design.
- The only notices come from inside Obsidian (`host.notify`). A user who is not looking at Obsidian will not see them.

Follow-up obligations:

- The unit tests drive a fake clock. The first live run in Obsidian found the 30 s timer never started at startup, because it waited for a flag that does not exist and an event that had already fired. The fix (commit `36d4539`) started the timer when the app is ready. Any change to startup order needs a live check, not only the tests.
- Keep `scheduledOnDevice` and the scheduler state out of the synced vault. Moving them into vault files would bring back the duplicate-run problem.

## Alternatives considered

- **pi-subagents' own schedules.** Rejected. Those schedules are created by tool calls rather than declared in a file, they store a copy of the script at creation (so editing the file does not change the schedule), and they need the full install and a trusted project. See [ADR 0014](0014-support-pi-subagents-for-chat-delegation.md).
- **The operating system's scheduler (cron, Task Scheduler, launchd).** Rejected for v1. It runs while Obsidian is closed, which is what we are avoiding, and it cannot show the approval window or the panel. It also puts the run configuration outside the vault.
- **Sync the schedule state with the vault.** Rejected. Every synced device would run every job, which is the exact problem the per-device switch solves.
- **A background daemon.** Rejected. A separate service would need installing and keeping alive, which breaks the "minimal installation and setup friction" goal and adds a second process to debug.

## Evidence

- Code: `src/agents/scheduler.ts` (`tick`, `consider`, `reference`, `deferRun`, `recordStart`, `setDeviceEnabled`, constants `BRIEF_OFF_MS`, `sleepGapMs`, `graceMs`), `src/agents/schedule.ts` (`nextCalendar`, local-time comment), `src/main.ts` (`SCHEDULER_TICK_MS`, `setScheduledOnDevice`, `schedulerHost`, `schedulerStore`, `prepareRun`).
- Tests: `test/scheduler.test.ts` ("fall-back: daily HH:30 inside the repeated hour runs once on its first pass", "clock moved back: lastRun in the future is clamped", "re-approving after a week does not catch up on the missed runs", "server down defers the run by deferMs", "a run missed over a 3-day gap runs once as catch-up", "catch_up: false skips a missed run"), `test/schedule.test.ts` ("a daily local-time schedule keeps its wall-clock time across a DST change").
- Review rounds (from the phase summaries): the review at 05:38 UTC found DST repeats (a daily 01:30 run fired dozens of times in the repeated hour), clock-set-backwards stalls, unwanted catch-up on re-approval, resume and device switch-on, and runs lost when the server went down between queueing and starting. Each has a test above.
- Live test in Obsidian (11:19 UTC): the timer bug above, found with a "Heartbeat" test agent that runs every minute.
- Related docs: [overview](../overview.md), [vision](../../motivation/vision.md), [agents reference](../agents-reference.md), [security model](../security-model.md).
