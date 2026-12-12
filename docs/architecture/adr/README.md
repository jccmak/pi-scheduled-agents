# Architecture decision records

This folder holds the architecture decision records (ADRs) for Pi Scheduled Agents. An ADR records one significant decision: the problem and forces behind it, what we decided, what follows from it, and what we considered and rejected. The goal is that someone who joins the project later can see why the code is shaped the way it is, without reconstructing it from chat logs.

The [project vision](../../motivation/vision.md) describes the product intent behind these decisions.

## Status values

- **Proposed:** written, not yet agreed. Code may not follow it yet.
- **Accepted:** agreed, and the code follows it (or a follow-up is listed in the ADR).
- **Superseded by NNNN:** replaced by a later ADR. The old record stays, so the history is readable.
- **Deprecated:** no longer applies, and nothing replaces it.

An accepted ADR is not rewritten when the decision changes. Write a new ADR that supersedes it, and change only the old record's status line to point at the new one.

## Template

Every ADR uses the same layout:

1. A title line: `# ADR NNNN: <title>`, with a sentence-case title that states the decision.
2. A metadata list: **Status**, **Date** (the ISO date the decision was made) and **Deciders**.
3. **Context:** state the user need and technical constraints as concise product requirements. Do not reproduce private prompts, messages, names, timestamps, machine paths, or vault names.
4. **Decision:** what we do, specific enough to check against the code, with file references.
5. **Consequences:** good and bad, including follow-up obligations.
6. **Alternatives considered:** each one with the reason it was not chosen. Describe alternatives in general terms.
7. **Evidence:** relative links to code, tests, measurements and the README.

Writing notes:

- Keep each record between about 40 and 90 lines, in plain language, with no emojis.
- Link evidence with relative paths. Do not link to unpublished notes.
- Do not name competing projects or their authors in alternatives, and do not quote download counts. Describe the approach instead.
- Do not put personal details in a record: no names, usernames, e-mail addresses, machine paths or vault names.

## Index

| No. | Title | Decision in one line | Status |
|---|---|---|---|
| [0001](0001-use-pi-as-the-agent-harness.md) | Use the pi coding agent as the agent harness | Run pi as a child process over its JSONL RPC rather than building or embedding an agent loop. | Accepted |
| [0002](0002-download-pi-on-request-lean-install.md) | Download pi on request with a lean, checked install | pi is not bundled; the user can install a small, checksum-verified copy of the pinned version. | Accepted |
| [0003](0003-write-the-chat-ui-from-scratch.md) | Write the chat UI from scratch | Copilot for Obsidian is a reference for interaction patterns only; no code is copied (its license is AGPL-3.0). | Accepted |
| [0004](0004-localhost-bridge-for-obsidian-tools.md) | Localhost bridge for Obsidian tools | Obsidian's own API is reached through a loopback HTTP server with per-session and per-run tokens, called by a bundled pi extension. | Accepted |
| [0005](0005-enforce-the-vault-boundary-in-a-pi-extension.md) | Enforce the vault boundary in a pi extension | Every tool call's paths are checked in code, with scratch files kept in the vault, and the shell is ask, allow or off. | Accepted |
| [0006](0006-local-models-first-with-models-json-editing.md) | Local models first, with a Models tab that edits pi's models.json | The Models tab edits pi's own `models.json`, shows server health, and never switches models silently. | Accepted |
| [0007](0007-agents-are-notes-in-a-visible-vault-folder.md) | Agents are notes in a visible vault folder | Each agent is a Markdown note in `Agents/` whose frontmatter sets its model, folders, tools, budget and schedule. | Accepted |
| [0008](0008-agent-runs-use-a-small-native-toolset-and-per-run-policy.md) | Agent runs use a small native toolset and a per-run policy | Each run is a separate pi process with seven vault tools, checked against that run's folder policy and budget. | Accepted |
| [0009](0009-stage-changes-in-a-vault-mirror.md) | Stage agent changes in a vault mirror | Changes an agent proposes are copied into a staged mirror of the vault and applied only after review. | Accepted |
| [0010](0010-scheduler-per-device-opt-in.md) | Run scheduled agents only while Obsidian is open, per device and opt-in | Scheduled runs happen only while Obsidian is open, and only on devices where the user turns the switch on. | Accepted |
| [0011](0011-approval-fingerprint-covers-file-notes-and-model.md) | Approval covers the agent file, its linked notes and its model, and is checked again at run start | An agent runs on a schedule only while its approved fingerprint (file, linked notes and resolved model) still matches. | Accepted |
| [0012](0012-pipelines-as-separate-runs.md) | Pipelines are chains of separate runs | A `steps:` list chains agents, and each step is its own run with its own folders, review and log. | Accepted |
| [0013](0013-run-logs-and-history-from-jsonl-files.md) | Run logs and history come from one JSONL file per run | Each run writes a JSONL log to the scratch folder, and the history and log viewer read those files. | Accepted |
| [0014](0014-support-pi-subagents-for-chat-delegation.md) | Support pi-subagents for chat delegation instead of building our own | The chat can delegate to pi-subagents; child-boundary support has known limitations described in the security model. | Accepted |
| [0015](0015-name-license-and-distribution.md) | Name, license and distribution | Keep the Pi Scheduled Agents display name and the stable `pi-copilot` ID; preserve license and distribution notices. | Accepted |
| [0016](0016-confirm-vault-changes-in-chat.md) | Confirm vault changes made through the bridge in chat | Moves and property edits made through the bridge ask the user in chat first, unless the setting is turned off. | Accepted |
| [0017](0017-bundle-three-vault-skills.md) | Bundle three vault skills | Three vault skills ship with the plugin and are written to the assets folder outside the vault. | Accepted |
| [0018](0018-guided-setup-card.md) | Guide first-run setup with a setup card | A setup card in the chat guides users to an installed Pi and helps choose a model. | Accepted |
| [0019](0019-bind-approval-to-effective-agent-permissions.md) | Bind approval to effective permissions and the Pi destination | Intersect scopes and recheck authorization at queue start and before writes. | Accepted |
| [0020](0020-auditable-automatic-apply.md) | Stage proposals before optional automatic apply | Apply after success with device consent, a durable audit, and guarded undo. | Accepted |
