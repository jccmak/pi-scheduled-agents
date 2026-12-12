# ADR 0007: Agents are notes in a visible vault folder

- **Status:** Accepted
- **Date:** 2026-12-05
- **Deciders:** the author, with Claude

## Context

Agents should be configurable as ordinary Markdown files in the vault, with their task, model, permissions, and schedule visible to the user.

Three requirements follow from that:

- An agent's instructions should be able to link to other notes, such as a "Filing rules" note, and the user should be able to edit and search them like any other note.
- Configuration should be plain text the user can read, version and sync with the vault, not settings buried in plugin data.
- Scheduling must be declared in the file, so that the file alone says what runs and when.

pi-subagents, a popular pi package, already has agent files (Markdown with a model and tools) and schedules. Its schedules are created through tool calls, and it stores a copy of the script when a schedule is created. That makes it hard to tell from the file what will run, and editing the file does not change the schedule. The schedules also need the full pi install and a trusted project. These points are covered in [ADR 0014](0014-support-pi-subagents-for-chat-delegation.md) and in the reasons below.

The agent files live in a visible `Agents/` folder rather than a hidden configuration directory.

## Decision

Each agent is a Markdown note in the **Agents** folder of the vault (a setting, default `Agents`). The frontmatter holds the configuration and the body holds the instructions.

- **Discovery.** The plugin treats a note as an agent if it is a direct child of the agents folder and its frontmatter has `description` or `schedule` (`agentFiles()` in `src/main.ts`).
- **Frontmatter keys** (parsed in `src/agents/agentFile.ts`): `description`, `model`, `thinking`, `schedule`, `reads`, `writes`, `exclude`, `tools`, `output`, `budget` (with `tool_calls`, `minutes` and `retries`), `apply` (`staged` or `auto-drafts`), `enabled`, `catch_up`, and `steps` (for pipelines, see [ADR 0012](0012-pipelines-as-separate-runs.md)).
- **Defaults.** The budget is 40 tool calls, 10 minutes and 1 retry (`DEFAULT_BUDGET`). Limits are clamped to ranges (for example 1 to 500 tool calls, 1 to 240 minutes, 0 to 5 retries). Writes are staged unless `apply: auto-drafts` is set.
- **Problems are shown, not hidden.** A bad value, an unknown tool name or a folder entry such as `.` or a path with `..` is reported as a problem. An agent with problems is shown but does not run. `writes: "."` is rejected, because it would grant the whole vault while looking like a single folder.
- **Linked notes.** `[[links]]` in the body are inlined into the run's task, up to 4,000 characters each and 10,000 in total (`src/agents/runner.ts`). Notes in the agents folder that the agent links to are inlined even though the agent itself cannot see that folder. This is how a filing-rules note reaches the agent without a tool call.
- **Own runner and scheduler.** The plugin runs and schedules agents itself (`src/agents/runner.ts`, `src/agents/scheduler.ts`, `src/agents/schedule.ts`). Schedules are written in the file, in a small set of forms: `manual`, `every 6h`, `daily 18:00`, `weekdays 09:00`, `mondays 08:30` or a five-field cron line.
- **Raw frontmatter kept.** The parsed file keeps all keys, including ones the plugin does not use, so the file stays readable by other tools.
- **Staged output.** The agents folder also holds `Staged/` (run results, see [ADR 0009](0009-stage-changes-in-a-vault-mirror.md)) and the undo folder, both hidden from agent runs.

Example (the shape used in the README):

```markdown
---
description: Summarizes today's and this week's notes and makes a to-do list.
schedule: daily 21:00
tools: [search_notes, read_note, create_draft]
output: Reports/{{date}} Daily summary.md
exclude: [Journal, Reports]
budget: { tool_calls: 25, minutes: 10, retries: 1 }
---
Summarize what I wrote today and this week in a few bullet points.
```

## Consequences

Good:

- An agent is a note. The user can read it, link to instruction notes, search it, and see it in the graph and backlinks.
- The file says exactly what will run, with which model, folders, tools and schedule. Editing the file changes the agent, and approval is needed again ([ADR 0011](0011-approval-fingerprint-covers-file-notes-and-model.md)).
- The schema is small and checked, so mistakes are visible in the panel before anything runs.

Bad and follow-up obligations:

- The folder is visible, so it appears in search and in Obsidian's file tree. Users may find it cluttered, and some may move agent notes out of the folder by accident. The folder can be renamed in settings.
- We now maintain a schema. Every new key needs parsing, validation, a default, a test in `test/agents.test.ts` and a README line.
- A synced vault can bring agent files from another device. That is why scheduled runs need a per-device approval ([ADR 0010](0010-scheduler-per-device-opt-in.md)).
- Keep `writes: "."` and similar entries rejected. A future change that accepts them would grant the whole vault silently.

## Alternatives considered

- **A hidden folder such as `.agents`.** Rejected because it is harder to find and manage in Obsidian. The plugin still hides the agents folder from agents themselves, except for instruction notes they link to.
- **Settings-screen forms.** Forms are easy for a first run, but the configuration then lives in plugin data, is not a note, cannot be linked to or searched, and does not travel with the vault as plain text. Rejected.
- **A JSON or YAML file outside the notes.** It is machine-friendly but is not an ordinary note. It also cannot carry the instructions in a readable form with links. Rejected.
- **Use pi-subagents' schedules.** Rejected for scheduled runs. Schedules are created by tool calls, copy the script when created, and need the full install and a trusted project. The file would not describe what runs. pi-subagents stays supported for chat delegation.

## Evidence

- `src/agents/agentFile.ts` (`NATIVE_TOOLS`, `DEFAULT_BUDGET`, the frontmatter parser and problem reporting, `raw`).
- `src/agents/runner.ts` (`MAX_INLINE_EACH`, `MAX_INLINE_TOTAL`, `buildTaskMessage`, inlining of agents-folder notes).
- `src/agents/templates.ts` (the example agents created by the command).
- `src/main.ts` (`agentFiles`, the agents-folder setting).
- `src/agents/schedule.ts` and `test/schedule.test.ts` (schedule forms, next-run math, DST cases).
- `test/agents.test.ts` (parsing and problem tests, including `parseAgentFile: a folder entry with .. segments is a problem, however it is written`).
- [README](../../../README.md): "Agents (preview)" section, with the frontmatter example.
- [Project vision](../../motivation/vision.md).
