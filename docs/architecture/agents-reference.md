# Agents reference

This is the reference for agent files, for people who write them and for maintainers who change the agent code. For an overview of the feature, see the [README](../../README.md#scheduled-agents).

Every rule here was checked against the source in `src/agents/`, `src/main.ts` and `pi-ext/obsidian-bridge.ts`. Where the README and the code differ, this page follows the code.

## Contents

- [What an agent file is](#what-an-agent-file-is)
- [Frontmatter reference](#frontmatter-reference)
- [The body and linked notes](#the-body-and-linked-notes)
- [Schedule syntax](#schedule-syntax)
- [Native tools](#native-tools)
- [Policy semantics](#policy-semantics)
- [Staging and review](#staging-and-review)
- [Approval](#approval)
- [Scheduling behavior](#scheduling-behavior)
- [Pipelines](#pipelines)
- [Example agent files](#example-agent-files)
- [Common mistakes](#common-mistakes)

## Create an agent from chat

Ask chat to create an agent, type `/create-agent`, or select a starter bubble in a new chat. **New agent in chat** fills in an editable prompt. The isolated authoring session prepares a draft and can ask for missing task details. **Save agent** stores its selected chat model, schedule, and apply mode. The schedule defaults to manual. **Run now** applies permitted changes, and **Run preview** puts changes in Review. **Require agent approval** is optional.

**Create agent manually** opens a form in the Agents tab. It uses the selected Chat model when configured, then the vault default, then the first configured model. Fill in a name and task instructions. Leave folders blank to inherit vault permissions, or enter limits and an optional output note.

## What an agent file is

An agent file is an ordinary note. Its frontmatter (YAML between two `---` lines) configures the agent, and its body is the instructions the model receives as the task.

Where agent files live:

- The agents folder is set under **Settings → Pi Scheduled Agents → General → Agents**. The default is `Agents`. Leading and trailing slashes are ignored.
- Only direct children of the agents folder are agents. `Agents/Inbox organizer.md` is an agent. `Agents/Old/notes.md` is not.
- A note is an agent when it is a direct child of the agents folder and its frontmatter has a `description` or a `schedule` key (`agentFiles()` in `src/main.ts`).
- Other notes in the agents folder, such as a "Filing rules" note, are plain notes. They are never run as agents. An agent can link to them, and their text is inlined into the task (see [The body and linked notes](#the-body-and-linked-notes)).
- Staged runs are kept in `Agents/Staged/`, so their notes are not agents.

## Frontmatter reference

Keys are read by `parseAgentFile` in `src/agents/agentFile.ts`. Both `snake_case` and `camelCase` are accepted for `catch_up`.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `description` | text | empty | A short summary, shown in the agents panel. The parser does not require it, but a note needs `description` or `schedule` to count as an agent. |
| `model` | `provider/model` | the vault default model | The model this agent uses, written as in pi's `models.json` (for example `ollama/qwen3:8b`). `inherit` or an empty value means the vault default. A value without a `/` is a problem. The parser does not check that the provider exists. |
| `thinking` | text | none | Passed to pi as `--thinking`. |
| `schedule` | text | `manual` | When the agent runs. See [Schedule syntax](#schedule-syntax). |
| `enabled` | boolean | `true` | `false` stops the agent's scheduled runs without deleting it. **Run now** still runs it. The panel shows "Disabled in its file (enabled: false)". |
| `catch_up` | boolean | `true` | `false` skips runs that came due while Obsidian was closed. Instead of running them late, the agent waits for its next time. |
| `reads` | folder list | whole vault | Folders the agent may read, subject to vault permissions. An explicit `[]` means no folders. |
| `writes` | folder list | whole vault | Folders where the agent may propose changes, subject to vault permissions. `[]` prevents changes outside a declared output. |
| `exclude` | folder and glob list | none | Paths the agent may never read or change. See [Policy semantics](#policy-semantics). |
| `filing_threshold` | `file-first`, `best-fit`, or `file-last` | `file-first` | **File first** chooses the best available destination or a suitable fallback. **Best fit** requires one reasonable match. **File last** requires strong evidence that the note belongs in the destination and, for a filed note, that its current location is wrong. |
| `tools` | list of tool names | derived (see below) | The native tools the agent may call. |
| `output` | path template | none | The note the run must create, for example `Reports/{{date}} Daily summary.md`. `.md` is added when missing. Templates accept `{{date}}` (`2026-12-06`), `{{time}}` (`1800`), `{{week}}` (`2026-W49`) and `{{agent}}`. |
| `apply` | `staged`, `auto`, or `auto-drafts` | `auto` | Review each run, automatically apply permitted changes after a successful run, or automatically apply new notes only. |
| `change_permissions` | Operation names mapped to `auto`, `review`, or `blocked` | Inherit vault rules | Tighten individual rules for `create`, `folder`, `move`, `append`, `tags`, `title`, `overwrite`, or `delete`. Vault restrictions take precedence. |
| `budget` | map | see below | `tool_calls`, `minutes` and `retries`. |
| `steps` | list of agent names | none | Turns the note into a pipeline. See [Pipelines](#pipelines). |

Notes on the table:

- **Tools default.** Agents get `search_notes`, `read_note`, `list_folder`, and `read_metadata`. Writable agents also get `propose_edit`, `propose_move`, `create_draft`, and `propose_folder`. `propose_delete` is available only if deletion is enabled. An agent with empty `writes` and a declared output can use `create_draft` for that note.
- **Budget defaults and limits.** Out-of-range numbers are clamped, not rejected. Fractions are clamped but not rounded (`minutes: 2.5` stays 2.5). A value that is not a number falls back to the default.

  | Key | Default | Allowed range |
  |---|---|---|
  | `tool_calls` | 40 | 1 to 500 |
  | `minutes` | 10 | 1 to 240 |
  | `retries` | 1 | 0 to 5 |

- **Retries.** `retries` applies only when the run finished normally, with no error, and its `output` note is missing. The runner then sends one more prompt asking it to create the note, up to `retries` extra attempts. A run that fails for another reason, or times out, is not retried. A pipeline has no retries of its own; each step uses its own `budget`.
- **Folder lists.** They accept a YAML list or a comma-separated string. Each entry is cleaned of `[[ ]]` and leading or trailing slashes. An entry that normalizes to nothing, or that climbs out with `..`, is a problem and is dropped.
- **Problems.** An agent with any problem is shown in the panel but never runs. The problem text is shown in its status.
- **Unknown keys** are kept in the parsed file and ignored.

## The body and linked notes

The body, with surrounding whitespace trimmed, is the agent's instructions. An agent that is not a pipeline must have a non-empty body.

Links in the body are inlined into the task, so the model does not have to spend tool calls reading them. `[[Note]]`, `[[Note|alias]]` and `[[Note#heading]]` are all recognized, and they resolve the way Obsidian resolves links, from the agent file's location.

Which linked notes are inlined:

- Markdown notes the agent's policy allows it to read, from any folder.
- Notes in the agents folder (for example filing rules), except agent files, notes inside `Staged/`, and notes the policy hides.
- Not images, PDFs, folders, or notes the policy excludes.

Limits:

- Each inlined note is cut at 4,000 characters, with `…(truncated)` after the kept text.
- All inlined notes together may use 10,000 characters. Inlining stops at the first note that would go past that total, and later links are not inlined.

Approval covers agents-folder notes (their text is hashed and the run inlines exactly that text). Notes from your own folders are not part of approval. They are data the agent works on. See [Approval](#approval).

## Schedule syntax

The text after `schedule:` is parsed by `parseSchedule` in `src/agents/schedule.ts`. Times are local time.

| Form | Example | Meaning |
|---|---|---|
| `manual` (or empty, `off`, `never`, or no key) | `manual` | Runs only when you start it. |
| `every N unit` | `every 6h`, `every 2 weeks`, `every 30 min` | Repeats at an interval. The first run is one interval after approval. The shortest interval is 1 minute. |
| `hourly` | `hourly` | Same as `every 1h`. |
| `daily HH:MM` | `daily 18:00` | Every day at that time. `every day at 18:00` is the same. |
| `weekdays HH:MM` | `weekdays 09:00` | Monday to Friday. |
| `weekends HH:MM` | `weekends 9am` | Saturday and Sunday. |
| day list `HH:MM` | `mondays 08:30`, `mon,wed,fri 9am`, `monday and friday 17:00` | The named days. |
| `monthly N HH:MM` | `monthly 1st 09:00`, `monthly 15 18:00` | A day of the month. |
| 5-field cron | `0 18 * * *`, `*/15 9-17 * * 1-5` | Standard cron, in local time. |

Interval units: `m`, `min`, `mins`, `minute`, `minutes`; `h`, `hr`, `hrs`, `hour`, `hours`; `d`, `day`, `days`; `w`, `wk`, `wks`, `week`, `weeks`. Writing `every 30s` is an error, because seconds are not a unit.

Day names: the full name, its plural, the three-letter form, and `tues`, `thur`, `thurs`. The word `and` is ignored, so `monday and friday` works.

Time forms: `18:00`, `9:00`, `9am`, `6:30pm`. A 12-hour time needs `am` or `pm`, with an hour from 1 to 12. A 24-hour time has no suffix, with an hour from 0 to 23. Minutes run from 0 to 59. The word `at` is ignored, so `daily at 9:00` works. A bare time such as `6pm`, with no day part, is an error.

Cron fields:

- Each field accepts `*`, numbers, lists (`1,15`), ranges (`1-5`) and steps (`*/15`, `1-5/2`).
- Ranges: minute 0 to 59, hour 0 to 23, day of month 1 to 31, month 1 to 12, day of week 0 to 7. Both 0 and 7 mean Sunday.
- When both the day of month and the day of week are restricted, a day matches if either one matches. This is the standard cron rule. For example, `0 9 1 * 1` runs on the 1st and on every Monday.

Errors (the text the user sees):

| Situation | Message |
|---|---|
| Text that is not recognized | `Can't read "…". Try "daily 18:00", "every 6h", "weekdays 09:00" or a cron like "0 18 * * *".` |
| `every day` with no time | `"every day" needs a time, e.g. "every day at 18:00" or "daily 18:00".` |
| An interval under 1 minute | `The shortest interval is 1 minute.` |
| A bad cron field | Messages such as `Cron minute field "…" isn't valid.` and `Cron hour "…" is out of range 0-23.` |

The parser in `agentFile.ts` does not read `schedule`. A bad schedule is reported when the scheduler checks the agent, and the panel shows it as `invalid`.

## Native tools

Each agent runs in its own pi process with only the tools in its `tools` list. The tool definitions are in `RUN_TOOLS` in `pi-ext/obsidian-bridge.ts`. Their behavior is in `src/agents/tools.ts`.

| Tool | Arguments | Purpose |
|---|---|---|
| `search_notes` | `query`, `changed_since`, `folder`, `limit`, `open_tasks` | Find notes, list recent changes, or list open tasks. |
| `read_note` | `path` | Read one note (up to 12,000 characters). |
| `list_folder` | `path` (empty means the vault root) | List the subfolders and notes directly inside a folder. |
| `read_metadata` | `path` | Properties, tags, outgoing links, backlinks and dates. |
| `propose_edit` | `path`, plus `content` or `edits`, and `reason` | Stage a change to an existing note. |
| `propose_move` | `from`, `to`, `reason` | Stage a move or rename. |
| `create_draft` | `path`, `content`, `reason` | Stage a new note. |

Details:

- **`search_notes`.**
  - `query` is matched case-insensitively against titles, aliases, headings and text. Each word is scored. A note qualifies when every word appears, or when a word matches its title, alias or a heading. `#tag` matches that tag and also nested tags such as `#tag/child`. Results are ranked by score, then by recency, and each result has a short snippet.
  - `changed_since` takes `today`, `yesterday`, `this week`, `last week`, `this month`, `7 days`, `24 hours`, `2 weeks` (the short forms `7d`, `24h` and `2w` also work), a date `YYYY-MM-DD`, or an ISO date-time. Other values are refused with the list of forms.
  - Without a `query`, `changed_since` is required, and the tool lists the recently changed notes, newest first.
  - `open_tasks: true` returns Markdown task lines (`- [ ]`) from the notes in scope, optionally filtered by `query`, `changed_since` and `folder`. Without an explicit `limit`, at most 100 lines are returned. Each line is cut at 200 characters, and `…(N more)` says how many were left out.
  - `limit` defaults to 20 and is capped at 50.
- **`read_note`.** The path can be a full path, a path without `.md`, or just a note name. If the agent has already staged a change to the note, the staged version is returned and marked as "your staged version". Output over 12,000 characters is truncated and says so. Only Markdown notes can be read.
- **`list_folder`.** Lists only what the policy allows. A folder the agent may not read is refused. Its existence is not revealed by casing.
- **`read_metadata`.** Lists only readable links and backlinks. A note created earlier in the same run is reported as "not in the vault yet".
- **`propose_edit`.**
  - Send either `content` (the complete new note) or `edits`, a list of `{find, replace}` pairs with exact text. Edits apply in order. Each `find` replaces only its first occurrence. A `find` that is not in the note is an error, and the agent is told to read the note again.
  - A `content` rewrite is refused when the note is longer than 12,000 characters, because the agent could not have seen all of it. It must use `edits` instead.
  - A header that `read_note` added is stripped if the model copies it back.
  - An edit that changes nothing returns `No change to …`.
- **`propose_move`.** `to` is either a destination folder (the note keeps its name) or a full path ending in `.md` (a rename). The move is staged. Links update when the change is applied. It is refused when the destination already exists.
- **`create_draft`.**
  - `path` gets `.md` if it lacks it. The new note is staged. If `path` already exists, the call is refused and the agent is told to use `propose_edit`.
  - Output replacement: when `path` is the run's `output` note, a draft is staged as a replacement for the existing note, so a re-run replaces the note rather than failing.
  - A second draft for the same path replaces the first pending one.
  - Empty content is refused.
  - With `apply: auto-drafts` approved on the current device, successful runs apply new notes after staging. Output replacements stay staged.

Behavior common to all tools:

- A tool not in the agent's `tools` list is refused with `This agent doesn't have the … tool.`
- Write tools (`propose_edit`, `propose_move`, `create_draft`) run one at a time per run, so two edits to one note cannot build on the same base.
- Errors come back to the model as short messages that say what to do next. For example, a bad path is refused with `Invalid path "…"`.
- Budget: once `tool_calls` is used up, further calls are refused with a message telling the agent to finish. Past two calls beyond the limit, the run is ended. The declared `output` note can still be created past the limit, up to three output drafts, so the run can finish.

## Policy semantics

Each run has a policy built from the agent file (`policyFor` and the functions in `src/agents/policy.ts`). Every native tool call is checked against it in the plugin. The model cannot change the policy.

Terms:

- **Reads.** Use **Read all allowed folders** in the agent's permissions to inherit vault access. Turn it off and enter one folder per line to limit the agent. In YAML, omitting `reads` or leaving it blank inherits vault access. `reads: []` allows no folders.
- **Writes.** Omitting `writes` or leaving it blank inherits vault access. `writes: []` allows only the declared output, if any.
- **Vault permissions.** Set read and write folder limits and blocked paths in **Settings → Pi Scheduled Agents → General → Agent permissions**. Blank folder limits leave that part of the agent scope unchanged. Effective read and write scopes are the intersection of the vault and agent scopes. Vault blocks apply to all operations, including declared outputs and linked instructions.
- **Exclude.** `exclude`. Never read or changed.
- **Always hidden.** Cannot be read or written, even as output. This covers any path segment that starts with `.` (for example `.obsidian`, `.trash` and `.pi-temp`), the agents folder itself, and the scratch folder when it sits inside the vault.
- **Output.** The expanded `output` note. It is always writable, even when it sits inside `exclude`, because `exclude` stops the agent reading old notes, not writing its own output. It must also satisfy the vault-wide write limit and blocked paths. Hidden paths are refused.

In the rules below, "always hidden" means the paths described above. `exclude` is checked separately, so the code's `isHidden` check (which covers both) is not the same as "always hidden".

Rules, in the order they are applied:

1. **Reading.** A path is readable when it is not always hidden, not excluded, and lies under a `reads` folder (or `reads` is absent).
2. **Listing.** A folder can be listed when it is readable, or when it is an ancestor of a readable folder.
3. **Writing.** Always-hidden paths are refused. A declared output can bypass the agent's own allow and exclude lists. Vault-wide write limits and blocked paths still apply. Excluded paths are refused. Anything else must lie under a `writes` folder.
4. **Folder entries.** A plain entry is a folder prefix, matched case-insensitively. Within `exclude`, a plain entry also names a note: `Passwords` covers `Passwords.md` at the root, and `Folder/Passwords` covers `Folder/Passwords.md`. This note-name matching applies to `exclude` only, not to `reads` or `writes`.
5. **Globs.** Excluded and blocked paths accept globs. Use literal paths for allowed folders. `*` matches within one name, `?` matches one character, and `**` matches across folders. A pattern without `/` matches a name at any depth. A pattern with `/` matches from the vault root. A glob also covers everything inside a matching folder, so `Journal*` covers `Journal 2024/x.md`.
6. **Path normalization.** Paths are normalized the way Obsidian opens them: Unicode is NFC, backslashes become slashes, `[[ ]]` is removed, `.` is dropped, `..` removes the segment before it (it cannot escape the vault), and trailing dots and spaces are removed from each segment.
7. **Rejected paths.** Any segment that is only spaces, only dots (`.`, `..`, `...`), or a Windows 8.3 short name (for example `PRIVAT~1`) causes `Invalid path` (`checkRawPath` in `src/agents/tools.ts`). Duplicate slashes are accepted and collapsed, so `Inbox//x.md` is `Inbox/x.md`. A leading `/` or `./` is accepted. For new note names, the characters `` ` < > | : * ? " `` and control characters are refused, with the hint to use `-`. Existing notes may have such names; they can be read.

Policy sentences are also written into the task, so the model knows its limits (for example, "You can read Inbox/, Projects/.").

## Staging and review

Every run stages its proposals in a mirror of the vault. Approved automatic modes apply eligible changes after a successful run. Previews and revisions always stage their proposals:

```text
Agents/
  Inbox organizer.md                      agent file
  Filing rules.md                         plain note (linked from the agent)
  Staged/
    2026-12-06 1800 Inbox organizer/      one folder per run
      _changes.md                         summary for people
      .manifest.json                      run record, read by apply
      Inbox/Grocery list.md               staged copy of an edit (vault path)
      Areas/Shopping.md                   staged copy of a new note
    .undo/
      <runId>/Inbox/Grocery list.md      original text, kept for undo
```

- **Folder name.** `<YYYY-MM-DD HHMM> <agent name>`. If the name is taken, ` (2)`, ` (3)` and so on are added.
- **Staged copies** sit at their vault paths inside the run folder.
- **`_changes.md`** has a short frontmatter block (agent, run, model, status), the agent's own summary, and one line per change, with its line counts and reason. It is written when the run is finalized, and rewritten each time the manifest is saved: after an apply, a discard or an undo. Notes in it are shown as code, not as links, so the file does not add backlinks to your notes.
- **`.manifest.json`** is the machine record. It is written last, so a run with no manifest is never listed as pending.
- **Run status** is `pending`, `partly-applied`, `applied` or `discarded`.
- **A run with no changes** writes no run folder. Its log is still kept (see [Scheduling behavior](#scheduling-behavior)).

Open **Review** for a pending run. **Apply all** applies selected proposals, which are all selected initially. Expand a proposal to inspect its diff. Choose **Reject** to hold an exception, add feedback, and send the selected exceptions for revision. A successful revision stages replacements and resolves the corresponding originals. The review keeps failed requests available to retry.

Applying (`src/agents/apply.ts`):

- Each change is checked before it is applied. A change that is no longer safe stays pending, and the reason is shown.
- Edits and creates apply first, in the run's order. Moves apply after them.
- Before an edit is written, the original is copied to `.undo/<runId>/`.
- Writes are checked against the hash the run staged from, so a note changed in the meantime is not overwritten.

Conflicts and reasons:

| Reason shown | Meaning | What to do |
|---|---|---|
| `… changed since the agent staged this.` | The note changed after the run. | Discard the change, or run the agent again. |
| `… already exists.` | A new note's path is now taken. | Discard, or move the existing note first. |
| `Apply the edit first.` | A move waits for a pending edit to the same note. | Apply the edit, then the move. |
| `… no longer exists; it was moved or deleted after staging.` | The source is gone. | Discard. |
| `Undo the move first.` | An edit cannot be undone while its note sits at a moved location. | Undo the move, then the edit. |
| `… changed since it was applied; not undone.` | Undo would overwrite later changes. | Edit the note by hand. |

Other actions:

- **Undo** works one change at a time. Undoing an applied edit restores the snapshot. Undoing a create removes the note. Undoing a move moves it back, if the original path is free. The one ordering rule: an applied edit cannot be undone while its note sits at a moved location (`Undo the move first.`). An undone change becomes pending again. On a legacy run whose auto-draft has no staged copy, undoing the create discards that proposal.
- **Discard.** When nothing in the run was applied, discarding removes the run folder and its undo copies. When something was applied, only the pending changes are discarded, and the folder stays so that undo still works.
- **Recently reviewed.** Runs from the last 7 days that have no pending changes are listed in a collapsed section of the panel. Each keeps its **Review**, so undo stays reachable.
- **Automatic changes.** The panel groups automatically processed runs. Review shows the applied and skipped operations, paths, timestamps, reasons and guarded undo. Automatic moves change the path only. Manually reviewed moves use Obsidian's link updating.
- **Trash.** After 30 days resolved, the cleanup sweep moves eligible runs and their undo copies into dated trash. **Restore** makes them available for another review. Trash is purged 30 days after archiving. Pending proposals, incomplete revisions and uncertain apply attempts are kept. Run **Clean up agent runs now** for an immediate sweep.
- **Locking.** Actions on one run are serialized, and each one loads the manifest fresh from disk, so two actions cannot overwrite each other's records.

## Approval

With **Require agent approval** enabled, one approval covers manual and scheduled runs under the displayed configuration. Approval is stored on the current device. With that setting off, runs proceed under the current folder and change permissions. Previews always stage changes.

What the approval hash covers (`approvalFingerprint` in `src/main.ts`, `agentHash` in `src/agents/scheduler.ts`):

- The full text of the agent file, with line endings normalized to LF. This includes `budget`, `tools`, `reads`, `schedule` and the instructions.
- The resolved model and its Pi destination and request configuration. The vault default supplies the model when the agent inherits it.
- The effective permissions, the vault-wide settings and the apply mode.
- The agents-folder notes that the body links to, with their texts.
- For a pipeline: each step's file text, its resolved model, and its linked notes, in step order.

If any of these change, the hash no longer matches. The agent shows as `changed`, scheduled runs skip it, and **Run now** asks for approval again. Notes in your own folders are not hashed, because they are the data the agent works on.

Other approval facts:

- The approval window shows the model for each agent, whether each model server is local or remote, the tool-calling test result for each model (see the Models tab), the linked notes, and warnings about pipeline steps.
- Renaming an agent file keeps its approval, pause state and last run. Moving it out of the agents folder stops it being an agent, and its approval, pause state and last run are forgotten.
- A queued run rechecks its eligibility before starting. Staged and automatic writes recheck authorization before mutating notes.
- After upgrading from v0.1, confirm each existing approval again. Legacy standalone proposals remain reviewable. After a fresh approval, a manual apply checks the current model and permissions. Legacy pipeline proposals lack the owning approval record. Rerun the pipeline to stage changes under a current approval.

## Scheduling behavior

The scheduler (`src/agents/scheduler.ts`) decides when runs are due. The plugin (`src/main.ts`) starts them.

- **Device switch.** Scheduled runs happen only on devices where **Run scheduled agents on this device** is on (**Settings → Pi Scheduled Agents → General → Agents**). The switch is stored per device. It is off by default.
- **When it checks.** Every 30 seconds while Obsidian is open. It also checks when Obsidian starts, after the metadata cache has read the agent files, and when the switch is turned on.
- **One at a time.** Runs go through one queue, so only one agent run is active at a time. An agent that is already queued or running is skipped.
- **Reference time.** The scheduler uses the latest last run, agent edit or approval, resume from pause, and device enable time. Occurrences at or before that time are skipped.
- **Intervals.** `every 6h` runs once six hours after the reference time.
- **Calendar schedules.** They run at the next matching time after the reference time.
- **Catch-up.** A run whose time passed more than 5 minutes ago counts as missed. If `catch_up` is true, it runs once. If `catch_up: false`, it is skipped, and the agent waits for its next time.
- **Device switch off and on.** Turning the switch off and back on within 10 minutes keeps each schedule's cadence. A longer gap does not replay the runs that came due while it was off.
- **Sleep.** If the scheduler sees a gap of more than 2 minutes between checks (the computer slept), it notes how many missed runs it will catch up.
- **Model server down.** A local model server that does not answer when a run is due or about to start defers the run by 5 minutes. The run retries for the same occurrence, and the notice ("… is waiting for <provider>; will retry.") is shown once per outage. A pipeline checks the server before each step, and stops if it is not answering.
- **Paused agents.** Pause is per device and stops scheduled runs only. A paused agent does not run on its schedule until it is resumed. **Run now** still runs it. Pause applies only to scheduled runs.
- **Run log.** Each run writes `agent-runs/<runId>.jsonl` in the scratch folder. The newest 100 logs are protected, and older logs expire after 60 days by default. The log does not hold the staged changes; those are in the review.

## Pipelines

A pipeline is an agent whose frontmatter has `steps`. Each step is an agent note in the agents folder, which runs as its own run:

```yaml
steps: [Collect, Summarize]
```

Step resolution (`resolvePipelineSteps` in `src/main.ts`):

- A step is matched by file name, case-insensitively. `.md`, `[[ ]]`, an alias (`|`) and a heading (`#`) are removed first, so `[[Collect|collect]]` means `Collect`.
- Steps must be direct children of the agents folder.
- At most 8 steps are allowed.
- A pipeline cannot be a step, and cannot list itself.
- Each step must be enabled, and must have no problems of its own.
- A missing step, a nested pipeline, a disabled step, or a step with problems is reported as a problem of the pipeline. The pipeline does not run until all are fixed.

Rules for running:

- **Own fields.** A pipeline takes its run scopes, tools, outputs, models and budgets from its steps. Its own apply mode governs whether the pipeline applies changes automatically after all steps succeed.
- **Step fields.** Each step uses its own folders, tools, output, model and budget. When run in a pipeline, its proposals are staged under the pipeline's apply mode.
- **Goal.** If the pipeline has a body, that body is the goal for step 1.
- **Hand-off.** Step 2 receives the final summary of step 1, plus the notes step 1 drafted. A drafted note is a new note the step staged or auto-drafted, or the step's own `output` note when it replaced an existing one. Edits to other notes are not passed on. Each handed-over note is clipped to 4,000 characters, and the handed-over notes together to 10,000.
- **Failure.** The pipeline stops at the first step that does not finish OK. Steps that already ran keep their results and their staged changes. The pipeline's summary names the failing step.
- **Review.** Each step's changes are staged in that step's own run folder, and reviewed in the panel under that step.
- **Approval.** Covers every step (see [Approval](#approval)). The approval window shows each step's scope. The runtime blocks the next step if its effective read scope does not cover the previous step's sources and handed-off drafts.

## Example agent files

These three examples are valid per the parser. The Inbox organizer and the Daily summary are close to what **Create example agents** writes. The pipeline is a two-step example, with both of its step files.

Each file was parsed with `parseAgentFile` from `src/agents/agentFile.ts`, and each schedule was parsed with `parseSchedule`, with no problems reported.

### Organizer

`Agents/Inbox organizer.md`:

```markdown
---
description: Files notes from Inbox into the right folders, following my filing rules.
# Any model in your pi config ("provider/model"). Leave it out to use the vault default.
model: ollama/qwen3:8b
schedule: daily 18:00
exclude: [Journal]
budget: { tool_calls: 60, minutes: 15, retries: 0 }
---
Move each note in Inbox to the folder where it belongs, following [[Filing rules]].
Don't change the notes' content. If you're unsure where a note goes, leave it in Inbox and say why.
```

The agent inherits the vault's folder permissions and uses the default tools. The link to `[[Filing rules]]` inlines a plain note from the agents folder. Explicit links to helper notes in that folder can bypass the agent's read list. Agent exclusions and vault-wide access rules still apply.

### Daily summary

`Agents/Daily summary.md`:

```markdown
---
description: Summarizes today's and this week's notes and makes a to-do list.
schedule: daily 21:00
tools: [search_notes, read_note, create_draft]
output: Reports/{{date}} Daily summary.md
exclude: [Journal, Reports]
budget: { tool_calls: 25, minutes: 10, retries: 1 }
---
Summarize what I wrote today and this week in a few bullet points: one section for today, one for the rest of the week.
To find open tasks, use search_notes with open_tasks: true and changed_since: "this week".
End with a "To do" section listing every open task you found as a Markdown checkbox (- [ ]).
```

The agent inherits vault write access and has one writing tool, `create_draft`. Its declared output remains writable in `Reports/` even though that folder is excluded from reading. Set `writes: []` to limit writes to the declared output.

### Two-step pipeline

`Agents/Weekly review.md`, the pipeline:

```markdown
---
description: Weekly review. Collect the project notes, summarize them and write the report.
schedule: fridays 17:00
steps: [Collect, Summarize]
---
Focus on what changed this week in my project notes.
```

`Agents/Collect.md`, step 1:

```markdown
---
description: Lists the project notes changed this week into an inventory draft.
reads: [Projects, Areas]
tools: [list_folder, search_notes, read_note, create_draft]
output: Reports/{{date}} Inventory.md
budget: { tool_calls: 20, minutes: 6, retries: 1 }
---
List the notes in Projects and search for notes changed this week. Write the inventory note: one bullet per note with its title and a five-word description.
```

`Agents/Summarize.md`, step 2:

```markdown
---
description: Writes a short summary from the previous step's inventory.
reads: [Projects, Areas]
tools: [create_draft]
output: Reports/{{date}} Weekly review.md
budget: { tool_calls: 4, minutes: 3, retries: 1 }
---
Using the inventory from the previous step, write the note with a short summary of the week's project work.
```

Step 1 drafts `Reports/<date> Inventory.md`, which is handed to step 2 as its input. Step 2 receives that draft as "Input from the previous step", and writes its own note.

Summarize reads the same folders as Collect, so the approval window shows no "reads less" warning. If Summarize read only `Projects`, the window would warn that it reads less than the earlier step Collect, which reads `Areas`, because it still receives text drawn from `Areas`.

## Common mistakes

Each message below is the exact text the parser or scheduler produces (`src/agents/agentFile.ts`, `src/agents/schedule.ts`, `src/main.ts`).

Three of the messages below never reach a top-level agent. The panel lists a note as an agent only when its frontmatter, as Obsidian's metadata cache reads it, has a `description` or `schedule` key (`agentFiles()` in `src/main.ts`). A note whose YAML is invalid, is a list, or has no frontmatter is therefore not listed, and it doesn't appear in the panel. (Expected, not verified in Obsidian: the cache then has no frontmatter for that note.) These three messages do appear for a pipeline step, as `Step "X" has problems: …`. The rows for them are marked with an asterisk.

| Message (or start of it) | Cause | Fix |
|---|---|---|
| `The frontmatter isn't valid YAML: …`* | Most often an unquoted `: ` inside a value, such as `description: Weekly review: collect notes`. Also unbalanced brackets or wrong indentation. | Quote the value: `description: "Weekly review: collect notes"`. |
| `No frontmatter. Add at least a description and a schedule.`* | The file does not begin with a `---` block. | Add the block as the first lines of the note. |
| `The frontmatter isn't a list of settings.`* | The frontmatter is a YAML list, not a mapping of keys. | Write `key: value` lines. |
| `The note body is empty. Write what the agent should do below the frontmatter.` | No instructions after the frontmatter. A pipeline is exempt. | Write the instructions below the closing `---`. |
| `"reads" entry "…" isn't a folder path.` (also `writes`, `exclude`) | The entry climbs with `..`, or normalizes to nothing (such as `.`). | Use a folder name such as `Inbox`. |
| `Unknown tools: X. Available: search_notes, read_note, list_folder, read_metadata, propose_edit, propose_move, create_draft.` | A misspelled or unknown tool name. | Use one of the listed names. |
| ``It has writing tools but no `writes` folders or `output`, so it can't change anything.`` | `propose_edit`, `propose_move` or `create_draft` is listed, with no `writes` and no `output`. | Add `writes` or `output`, or remove the writing tools. |
| `Model "X" should be written as provider/model, e.g. ollama/qwen3:8b.` | No `/` in `model`. | Use `provider/model`, as in pi's `models.json`. |
| Invalid `apply` value | Unknown apply mode. | Use `staged`, `auto`, or `auto-drafts`. |
| `"steps" has an empty entry.` (or `N empty entries`) | A blank name in the steps list, such as `"A,,B"`. | Remove the blank entry or name an agent. |
| `A pipeline can have at most 8 steps; this one lists N.` | Too many steps. | Split the pipeline into two. |
| `"steps" lists the pipeline itself ("…"). A pipeline can't run itself.` | A pipeline names its own file. | Remove that name. |
| `Step "X" not found.` | No agent note with that name directly in the agents folder. | Check the spelling, and that the step is a direct child of the agents folder. |
| `Step "X" is a pipeline; pipelines can't be nested.` | A step has its own `steps`. | Make the step an ordinary agent. |
| `Step "X" is disabled in its file (enabled: false).` | The step has `enabled: false`. | Enable it, or remove it from the pipeline. |
| `Step "X" has problems: …` | The step file has its own problems. | Fix the step file. The messages above apply to it. |
| `Can't read "…". Try "daily 18:00", …` | An unrecognized schedule, such as `dialy 18:00` or `6pm` on its own. | Use one of the forms in [Schedule syntax](#schedule-syntax). |
| `"every day" needs a time…` | `every day` with no time. | Write `daily 18:00`. |
| `The shortest interval is 1 minute.` | An interval of 0 minutes. | Use at least 1 minute. |
| `Cron … field "…" isn't valid.` or `… is out of range …` | A cron field with a bad value or range. | Check the field's range in [Schedule syntax](#schedule-syntax). |
| `… changed since you approved it, so it didn't run.` | The agent file or a linked agents-folder note changed after approval. | Review the change in the panel, then approve again. |
| `… can't run yet:` followed by problems | The agent has problems, so it cannot run. | Fix the listed problems. |
| `Scheduled runs are off on this device.` | The device switch is off. | Turn on **Run scheduled agents on this device** in the settings. |
| `The agent finished without creating …` (status `no-output`) | The run ended without creating its `output` note, after any retries. | Make the instructions say to create the note, or raise `retries`. |

## See also

- [Development](development.md), for building and testing the agent code.
- [Security model](security-model.md), for the vault boundary and why agents are confined.
