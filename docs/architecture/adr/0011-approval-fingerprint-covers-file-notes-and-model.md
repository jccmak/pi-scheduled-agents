# ADR 0011: Approval covers the agent file, its linked notes and its model, and is checked again at run start

- **Status:** Extended by [ADR 0019](0019-bind-approval-to-effective-agent-permissions.md)
- **Date:** 2026-12-06 (planned 2026-12-05; fingerprint redesigned after review 2026-12-06)
- **Deciders:** the author, with Claude

## Context

Agent files may arrive through sync or a shared vault. Their presence alone must not authorize scheduled execution.

What a run does depends on more than the agent file's text:

- The model it uses. An agent file may name no model, which means the vault default (a synced setting). A changed default changes where the notes go.
- The notes it inlines. A `[[link]]` in the instructions pulls the linked note's text into the task, so a changed "Filing rules" note changes what the agent is told.
- Its access. `reads`, `writes`, `exclude` and `tools` decide what it can touch.

An initial review found that queued agent changes could invalidate an earlier approval, while the old fingerprint omitted the vault default model and linked instruction notes. Approval also needed to display whole-vault access clearly.

## Decision

- **The fingerprint** (`approvalFingerprint`, `src/main.ts`) is `agentHash` (`src/agents/scheduler.ts`) of a canonical JSON object with:
  - the file's text, with CRLF normalized to LF;
  - the resolved model: the file's `model`, or else the vault default;
  - each linked agents-folder note that the run would inline, with its text, sorted by path.
  - For a pipeline, also each resolved step's text, model and linked notes. Approvals of ordinary agents keep their hashes, because steps are added only for pipelines.
- **Linked notes are only the notes the run inlines.** `linkedAgentNotes` applies the same policy filter as `buildTaskMessage`, skips agent files, and includes only notes in the agents folder. Notes in the user's own folders are not part of approval (see the trade-off below).
- **Per device.** Approval is stored as `{hash, at}` per agent path in local storage. A new or edited file needs approval on each device; "Run now" asks too.
- **The approval window** (`src/ui/ApproveAgentModal.ts`) shows what the agent can do before anything else: model (with whether it runs on this computer), schedule, what it reads, what it may change (`writes` plus the output note), and tools and budget. Then it shows the description and the full instructions. All user-authored text goes through `cleanLine`, `cleanText` and `clip` (`src/ui/textSafety.ts`). Pipelines show a warning block (`pipelineWarnings`).
- **Problems block the run.** Folder entries that normalize to nothing (such as ".") or climb out with ".." are reported as problems and dropped (`folderList`, `src/agents/agentFile.ts`). A run with problems does not start.
- **Re-checked at run start.** `prepareRun` (`src/main.ts`) re-reads the file, recomputes the fingerprint, and compares it with both the stored hash and the hash the queue was given (`expectedHash`). A mismatch refuses the run and tells the user. The check happens after the wait in the queue.
- **The approved texts are the ones used.** The run inlines the approved note texts (`linkedNotes`, `buildTaskMessage`), and it pins the model the approval resolved (`pinnedSpec`, `src/agents/runner.ts`). A changed vault default cannot change a run already approved, including a later pipeline step.

## Consequences

Good:

- An edit, a sync, or a changed linked note or default model stops the schedule until the user approves again. The panel shows "Changed since you approved it".
- The user sees the real model and the real write access before approving, including the model's location.
- A run uses exactly the text that was approved, even if the file changes during the wait.

Bad:

- Every edit to an agent note, and every edit to a linked instruction note, asks for approval again. Frequent editors will see this often.
- Notes the agent reads outside the agents folder are not in the fingerprint. The approval window lists the read folders, but not their contents, and their text can change without a new approval. The access policy is the only control there.
- Approval is per device, so each computer asks once.

Follow-up obligations:

- If the agents folder ever stops being the place for instructions, the fingerprint and `linkedAgentNotes` must change together. Both use the same folder rule.
- Revisit the trade-off if agents start reading notes outside the agents folder by default.

## Alternatives considered

- **Approve once per file name.** Rejected. A changed file would keep its approval, which defeats the point.
- **Approve the file's content only.** Rejected. The model and the linked instruction notes would then change without a check. The 05:38 review found exactly that gap.
- **No approval gate; rely on the access policy alone.** Rejected. Policy limits what an agent can reach, but not whether a file someone else wrote should run on a schedule at all. Anything arriving by sync would start immediately.

## Evidence

- Code: `src/main.ts` (`approvalFingerprint`, `linkedAgentNotes`, `prepareRun`, `askApproval`), `src/agents/scheduler.ts` (`agentHash`, `status` returns `changed` on a hash mismatch), `src/agents/runner.ts` (`pinnedSpec`, `buildTaskMessage`), `src/agents/agentFile.ts` (`folderList`), `src/ui/ApproveAgentModal.ts` (`capabilityRows`, `pipelineWarningBlock`).
- Tests: `test/scheduler.test.ts` ("an edited agent is 'changed' and does not run until approved again"), `test/runner.test.ts` ("runAgent: the run uses the pinned model, not a vault default that changed after approval", "buildTaskMessage: approved agents-folder notes are inlined with the approved text, not re-read; unapproved ones are not inlined"), `test/agents.test.ts` ("policy: writes only inside writes folders…"; the agent-file parsing tests).
- Review rounds: the 05:38 UTC review (the approval gate ran only at queue time, the `"."` writes display, uncovered vault default and linked notes). The fix was to re-check the exact texts at run start and pin the model.
- Live test (11:19 UTC): a "Heartbeat" test agent was edited on disk. The next due run did not happen, and the panel showed "Changed since you approved it" with an Approve button.
- Related docs: [security model](../security-model.md), [agents reference](../agents-reference.md), [overview](../overview.md). See also [ADR 0010](0010-scheduler-per-device-opt-in.md) for the scheduler that consumes the hash.
