# ADR 0012: Pipelines are chains of separate runs

- **Status:** Accepted
- **Date:** 2026-12-06
- **Deciders:** the author, with Claude

## Context

Some jobs work best as ordered steps. A pipeline can collect relevant notes first, then pass a bounded summary to a later step. Each step needs its own access policy and model.

The forces:

- A small local model has a small context. One long run that does collection and then summarization fills it, and quality drops.
- Each step needs its own access. A collecting step may read a folder that the summarizing step must never see, and the summarizer should not be able to write.
- Anything one step hands to the next is data crossing a boundary, so it must be visible to the user.

## Decision

- **Syntax.** An agent file may declare `steps: [Collect, Summarize]` (`src/agents/agentFile.ts`). Each name is an agent note directly in the agents folder. `MAX_PIPELINE_STEPS` is 8. Pipelines cannot be nested, and a step cannot be disabled or have problems.
- **Each step is an ordinary run.** `runAgentWith` calls `runAgent` (`src/agents/runner.ts`) for each step, so each step has its own policy, tools, model, budget, staging folder and log. The pipeline's own `reads`, `writes`, `tools`, `output` and `apply` are ignored (`agentFile.ts`).
- **Order and stop.** `runPipeline` (`src/agents/pipeline.ts`) runs the steps in order and stops at the first step that does not finish `ok`. It also stops before a step whose model server is down (`checkStep`).
- **Hand-off.** Step 1 receives the pipeline's body as a goal. Each later step receives the previous step's summary and the notes it drafted, in its task message (`previousSection`, `src/agents/runner.ts`). Each drafted note is capped at 4000 characters and all of them at 10000.
- **Which notes pass on.** Creates the step staged, auto-drafts still matching what it wrote, and the step's declared output note even when that note already exists and so is staged as an edit (`collectOutputs` in `src/main.ts`, `isOutputChange`). Other staged edits do not pass on.
- **Approval covers all steps.** The fingerprint includes every step's text, model and linked notes ([ADR 0011](0011-approval-fingerprint-covers-file-notes-and-model.md)). Each step runs with the model its approval resolved.
- **Review per step, tagged.** Each step's staged changes are reviewed separately. The manifest's `pipeline` field (name, step, of) is written by `StagingSession`, and `_changes.md` shows "Part of pipeline … (step 2 of 2)".
- **One aggregate.** `runPipelineNow` writes one aggregate log through `writeAggregateLog` (`src/agents/runLog.ts`), so the history lists the pipeline and its steps.
- **Warnings in the approval window.** `pipelineWarnings` (`src/ui/pipelineWarnings.ts`) flags a later step that reads less than an earlier one, a later step that excludes something an earlier step may read, a step that switches from a local to a remote model, and an auto-draft step that follows a broader one.

**The data-crossing trade-off.** A later step can receive text from folders it cannot read itself, because an earlier step was allowed to read them. This is by design, and it is disclosed. The approval window says: "Also receives step N's summary and drafted notes, which can contain text from folders this step can't read itself."

## Consequences

Good:

- Each step has a short prompt and a small job, which suits small models.
- A step cannot widen its own access. The pipeline's access does not leak into its steps.
- Each step is reviewed and can be undone like any run.

Bad:

- Data crosses from a broader step into a narrower one. The user has to read the warning and decide.
- A stop in the middle leaves earlier steps' drafts staged. They are not rolled back, and the user must review or discard them.
- A pipeline takes longer than one run, because each step is a separate model call and a separate process.

Follow-up obligations:

- Any new kind of hand-off (for example, passing staged edits) must come with a warning and an update to `pipelineWarnings`.
- Keep the caps on the text passed on (4000 and 10000 characters). Without them, a long draft would overflow the next step's context.

## Alternatives considered

- **One long context for the whole workflow.** Rejected. Small models lose track of long contexts. It also gives one policy and one model to every part of the job.
- **Constrained autonomous delegation (the agent chooses subtasks at run time).** Deferred, as the plan says. Predictable, fixed steps are easier to review and approve than a plan the model writes while it runs. The vision still lists it as a later goal.
- **A shared scratch note between steps.** Rejected. The hand-off would be a note in the vault, visible in search and backlinks. It would also need the same review and access rules as any note, and the user would have no per-step record of what was passed on.

## Evidence

- Code: `src/agents/pipeline.ts` (`runPipeline`, stop rule at the failing-status branch), `src/agents/runner.ts` (`previousSection`, `PreviousStep`, `isOutputChange`), `src/agents/agentFile.ts` (`MAX_PIPELINE_STEPS`, pipeline problems), `src/main.ts` (`resolvePipelineSteps`, `runPipelineNow`, `collectOutputs`), `src/ui/ApproveAgentModal.ts`, `src/ui/pipelineWarnings.ts`.
- Tests: `test/pipeline.test.ts` ("a step that doesn't finish ok stops the chain; later steps don't run", "a collectOutputs that throws fails the step that finished, so its notes aren't lost"), `test/pipelineWarnings.test.ts` ("auto-drafts after a step that reads more: warns", "a later step that reads a narrower folder than an earlier step warns"), `test/runner.test.ts` ("buildTaskMessage: a previous step adds its summary and drafted notes after the linked notes, before the context"), `test/runLog.test.ts` ("writeAggregateLog: a pipeline's row survives a restart, with its steps, pipeline and pending count").
- Live runs: the headless two-step test on a real model passed (Collect read the notes, Summarize never touched a folder its policy excludes). In Obsidian, a weekly two-step pipeline ran in about 13 s, with each step staged and tagged.
- Review rounds (phase 5 review): the output note was passed on only the first time the pipeline ran, because on later runs the note existed and its draft was an edit. The fix is `isOutputChange`. The same review found history trusting a stored log path (fixed in [ADR 0013](0013-run-logs-and-history-from-jsonl-files.md)) and crafted manifests injecting Markdown into `_changes.md` (fixed in [ADR 0009](0009-stage-changes-in-a-vault-mirror.md)).
- Related docs: [agents reference](../agents-reference.md), [security model](../security-model.md), [vision](../../motivation/vision.md). See also [ADR 0011](0011-approval-fingerprint-covers-file-notes-and-model.md) for approval and [ADR 0013](0013-run-logs-and-history-from-jsonl-files.md) for the aggregate log.
