# ADR 0020 — Stage proposals before optional automatic apply

- **Status** Accepted
- **Date** 2026-12-07
- **Extends** [ADR 0009](0009-stage-changes-in-a-vault-mirror.md)

Most runs can be approved as a batch. Users need a way to revise exceptions and delegate routine writes to a trusted agent while keeping a record and a path to undo.

Every proposal is staged first. Review preselects eligible changes for batch application. A rejected proposal can be sent for a scoped revision with user feedback. Only a staged replacement resolves the original.

`apply: auto` applies eligible changes after success when the device has approved that mode. A pipeline applies only after every step succeeds. Legacy `auto-drafts` limits unattended writes to new notes. Preview and revision always stage. Automatic moves change the path only. Reviewed moves use Obsidian's link updating.

The apply path records intent before a mutation, checks the current approval and content, then records the outcome under the run lock. Recovery resolves an interrupted operation where the filesystem provides clear evidence. Undo requires the expected applied state. A deterministic sweep archives resolved proposals, audit and undo together after 30 days and keeps them restorable for another 30 days.
