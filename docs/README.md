# Pi Scheduled Agents documentation

Pi Scheduled Agents runs the pi coding agent with your Obsidian vault. It uses a local model by default and can use hosted providers you configure. See the [README privacy and network disclosures](../README.md#network-use-and-files-outside-the-vault) before connecting a provider. These pages describe the project, how to use it, and how to work on the code.

Start with the [README](../README.md) for installation and a tour of the features.

## Start here

Choose the reading order for your role.

- **New contributor.** Read [motivation/vision.md](motivation/vision.md), then [architecture/overview.md](architecture/overview.md), then [architecture/development.md](architecture/development.md).
- **Reviewer.** Read [architecture/security-model.md](architecture/security-model.md), then the [architecture decision records](architecture/adr/README.md).
- **User who wants to write agents.** Read [architecture/agents-reference.md](architecture/agents-reference.md).

## Documents

| Document | What it covers |
|---|---|
| [motivation/vision.md](motivation/vision.md) | Why the project exists, who it is for, its scope, its status and its open items. |
| [architecture/overview.md](architecture/overview.md) | How the plugin is put together: its processes, modules and how they connect. |
| [architecture/security-model.md](architecture/security-model.md) | What is trusted, what is enforced (the vault boundary, approvals, staging), and the limits. |
| [architecture/agents-reference.md](architecture/agents-reference.md) | Agent files: where they live, the frontmatter, schedules, native tools, policy, staging, approval, pipelines, examples and common mistakes. |
| [architecture/pi-integration-findings.md](architecture/pi-integration-findings.md) | Historical integration findings; consult the current README and code for later changes. |
| [architecture/measurements.md](architecture/measurements.md) | Timings and sizes measured so far, and how each was taken. |
| [architecture/development.md](architecture/development.md) | Building, the test layers, npm scripts, the repository layout, conventions and known gaps. |
| [architecture/release-readiness.md](architecture/release-readiness.md) | What must be true before a release, and the checklist for the Obsidian community directory. |
| [architecture/adr/README.md](architecture/adr/README.md) | The index of architecture decision records (ADRs), each recording one decision and its reasons. |

## Architecture decision records

Each significant decision has its own record in [architecture/adr/](architecture/adr/). The [ADR index](architecture/adr/README.md) lists them from 0001 to 0020. Read a record to learn why something is the way it is before proposing a change to it.
