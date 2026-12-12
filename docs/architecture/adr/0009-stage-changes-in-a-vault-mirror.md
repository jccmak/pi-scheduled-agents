# ADR 0009: Stage agent changes in a vault mirror

- **Status:** Extended by [ADR 0020](0020-auditable-automatic-apply.md)
- **Date:** 2026-12-05
- **Deciders:** the author, with Claude

## Context

Scheduled and manual agents can propose changes without someone typing each edit. The [project vision](../../motivation/vision.md) calls for predictable execution and an explicit review boundary.

Changes from unattended agent runs need to be visible and reviewable before they are applied. A staged copy of affected files gives the user a clear place to inspect proposals.

The forces were:

- A person must see what would change before it changes.
- Notes are personal, and links between them must survive moves.
- An agent can be wrong, and it can run unattended.
- Review may happen hours later, after the user has edited some of the same notes.
- Obsidian's own file APIs are the only safe write path inside the app.

## Decision

- **Agents never write to real notes during a run.** `StagingSession` (`src/agents/staging.ts`) copies each changed or new note to `<agents folder>/Staged/<date time> <agent>/` at its vault-relative path. `stagingFolderName` builds the name, and `pickRoot` adds " (2)" when a second run starts in the same minute.
- **Each run folder holds two files.** `_changes.md` is for people and is rendered by `renderChangesNote`. A hidden `.manifest.json` is for apply. The manifest records each change's kind (`edit`, `create`, `move`), the `baseHash` of the original (sha256), and line counts.
- **The manifest is written last.** `writeRunFiles` writes `_changes.md`, then `.manifest.json.tmp`, then renames it into place. A run with no manifest is never listed as pending.
- **Review shows diffs.** `ReviewModal` (`src/ui/ReviewModal.ts`) renders each change with `diffForDisplay` (`src/agents/diff.ts`). A diff gives up above `MAX_EDIT_LENGTH` (1000 changed lines) or after `DIFF_TIMEOUT_MS` (200 ms), and tells the user to open the staged copy.
- **The base hash is checked inside the write.** `ObsidianVault.write` (`src/agents/obsidianVault.ts`) runs the hash test inside `Vault.process`, on the content Obsidian has just read. A note that changed since staging is refused, not overwritten.
- **Creates are create-only.** `ObsidianVault.create` throws `AlreadyExistsError` if anything is at the path, including a case variant on a case-insensitive disk.
- **Moves keep links.** `ObsidianVault.move` calls `fileManager.renameFile`.
- **Undo snapshots.** Before an edit is written, the original goes to `<agents folder>/Staged/.undo/<runId>/`. `undoChange` (`src/agents/apply.ts`) restores only if the snapshot still hashes to `baseHash` and the note still hashes to `appliedHash`.
- **One action at a time per run.** `withRun` serializes actions on a run and reloads its manifest from disk first, so two open copies of the review window cannot overwrite each other's records.
- **Exception: auto-drafts.** `apply: auto-drafts` writes new notes straight into the vault (`StagingSession.createDraft`). Edits and moves are always staged.
- **Manifest validation.** `parseManifest` rejects a run id that is not letters, digits, `_` or `-` (`RUN_ID_PATTERN`), and drops a malformed `pipeline` field. Markdown from a model-chosen path is shown as code spans in `_changes.md`.

## Consequences

Good:

- Nothing in the user's notes changes before Apply, except for auto-drafts the user opted into.
- Conflicts are reported as plain reasons ("changed since the agent staged this"), not silent overwrites.
- Undo works after the review window is closed, until the run is cleaned up (`cleanupResolvedRuns`, 30 days, from the "Clean up reviewed agent runs" command).

Bad:

- Each run copies every changed note, and undo copies stay until cleanup. Disk use grows with runs.
- Review adds a step. A person has to act on pending runs, and a run that is never reviewed stays pending.
- The atomic save, create-only writes and undo restore run only inside Obsidian. Unit tests cover the logic with a stand-in vault, so the Obsidian-only paths were checked by hand in the scratch vault.

Follow-up obligations:

- Keep `.undo` and `Staged/` hidden from agents. The policy already hides the agents folder (`policyFor`, `src/agents/runner.ts`).
- When automatic link updates are off in Obsidian, applying a move shows the "Update links?" prompt once per move. This is expected; the staged summary now writes note paths as plain text so the summary itself adds no backlinks.

## Alternatives considered

- **Write directly and keep an undo log.** Rejected. A bad run would change real notes first, and the user could only undo afterwards. Staging lets the user decide before anything changes.
- **Keep diffs in memory only.** Rejected. The diffs would be lost when Obsidian closes, and a run that finishes while the window is closed could not be reviewed later.
- **Snapshot with a version-control repository.** Rejected. It needs a tool on the machine and a repository inside the vault, which can clash with an existing sync or git setup. It is also heavier than the job needs.
- **Write a single unified patch file per run.** Rejected. A patch cannot express new notes or moves cleanly, and conflict handling would need its own logic. A mirror of the vault is readable as it is, and each note is checked with the same hash rule.

## Evidence

- Code: `src/agents/staging.ts` (`StagingSession`, `writeRunFiles`), `src/agents/apply.ts` (`withRun`, `checkChange`, `applyChange`, `undoChange`), `src/agents/obsidianVault.ts` (`write`, `create`, `move`, `renameHidden`), `src/main.ts` (`undoRoot`).
- Tests: `test/apply.test.ts` (for example, "loadManifest rejects a manifest whose runId can climb out of the undo root (warns, returns null)", "write with expectedHash: refused on a mismatch, nothing written", "withRun: two actions on stale copies of one run keep both applied records"); `test/staging-safety.test.ts` (for example, "create: refuses an existing note and writes nothing; otherwise creates the note and its folders", "_changes.md: a model-chosen move target can't inject live markup"); `test/agents.test.ts` ("propose_edit with full content: stages a copy and leaves the real note unchanged").
- Review rounds (independent reviews, from the phase summaries):
  - Phase 1 review: a lookalike path with a no-break space could reach an excluded folder; 8.3 short names, `..` and "note exists" messages also leaked. Fixed in `normalizeVaultPath` and `checkRawPath`.
  - Phase 2 review: two open copies of a run's record overwrote each other (lost applied state), so `withRun` was added. Remote images in `_changes.md` leaked data, so `safeInline` neutralizes them. Saves were not atomic, so they now use a temp file and rename. Undo copies lived in pi's temp folder, so they moved under `.undo` and are checked before restore.
  - Live test in Obsidian: `_changes.md` linked to the user's real notes, which added backlinks; paths are now code spans.
- Related docs: [overview](../overview.md), [security model](../security-model.md), [agents reference](../agents-reference.md), [vision](../../motivation/vision.md).
