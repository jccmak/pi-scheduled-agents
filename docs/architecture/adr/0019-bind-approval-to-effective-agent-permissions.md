# ADR 0019 — Bind approval to effective permissions and the Pi destination

- **Status** Accepted
- **Date** 2026-12-07
- **Extends** [ADR 0008](0008-agent-runs-use-a-small-native-toolset-and-per-run-policy.md) and [ADR 0011](0011-approval-fingerprint-covers-file-notes-and-model.md)

A scheduled agent receives data from the vault and sends it to the selected Pi model. The same model alias can resolve to a different server or request configuration after the user approves it.

The effective policy intersects agent and vault folder limits and applies vault-wide blocks to every path, including output notes and linked instructions. The approval fingerprint includes that policy, linked instructions, apply mode, and the actual model configuration. The queue revalidates the device state and fingerprint after asynchronous checks. The child Pi session must report the approved model, API dialect and destination before it receives the task.

Each pipeline step needs a read scope that covers the previous step's permitted sources and drafted paths before it receives the previous result. Changes are checked again at the point of application. Existing agent notes keep their frontmatter and require fresh per-device approval after upgrade.
