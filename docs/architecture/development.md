# Development

This page explains how to build, test and change Pi Scheduled Agents. For what the plugin does, see the [README](../../README.md). For the agent file format, see the [agents reference](agents-reference.md).

## Prerequisites

- **Node.js and npm.** The type definitions target Node 22 (`@types/node` ^22). Install dependencies with `npm install`. The repository has a `package-lock.json`, so use it.
- **Obsidian desktop.** The plugin is desktop only (`isDesktopOnly` is `true` in `manifest.json`). Manual checks need a scratch vault in Obsidian.
- **pi.** Optional for the unit tests, required for the headless scripts. An independently installed pi on `PATH` or a previous managed installation.
- **A local model server.** Needed for `smoke`, `ext-test`, `confine-test` and `agent-run-test`, because each one sends a prompt to a model. See [overview, section 10](overview.md#10-testing-architecture). The model must be defined in pi's `models.json`.
- **Line endings.** The repository has no `.gitattributes` file, so line endings follow the `core.autocrlf` setting of your Git install. Keep one setting across your checkouts so diffs stay clean.

The examples below use Windows paths and PowerShell, as the README does. The repository records no macOS or Linux runs. See [Known gaps and backlog](#known-gaps-and-backlog).

## Build and bundle

`npm run build` does two things, in order:

1. `tsc --noEmit --skipLibCheck` type-checks everything under `src/` with the strict settings in `tsconfig.json`. Nothing is emitted.
2. `node esbuild.config.mjs production` bundles `src/main.ts` into `main.js` at the repository root. The bundle is minified and has no source map. The `obsidian`, `electron`, `@codemirror/*` and `@lezer/*` modules, and Node built-ins, are left as external imports.

`npm run dev` runs the same bundler in watch mode. It writes `main.js` with an inline source map.

Four files are embedded as text rather than compiled as part of the bundle, through `?raw` imports handled by the `raw` plugin in `esbuild.config.mjs`. The imports are in `src/assets.ts`:

- `pi-ext/obsidian-bridge.ts`, the pi extension. It is written out at runtime, and pi loads it as a TypeScript extension.
- Three bundled skills: `skills/obsidian-markdown/SKILL.md`, `skills/vault-navigator/SKILL.md` and `skills/vault-organizer/SKILL.md`.

Because they are text, **the build does not type-check `pi-ext/obsidian-bridge.ts`**. It is exercised by `test/unit.test.ts`, which imports it with the `typebox` stub, and by `npm run ext-test`, which runs it in a real pi.

To install a development build in a vault, copy `main.js`, `manifest.json` and `styles.css` to `<vault>/.obsidian/plugins/pi-copilot/`. `main.js` is ignored by git and is produced by the build, so it is not committed.

## npm scripts

| Script | What it does | Needs | Command |
|---|---|---|---|
| `dev` | Bundles `src/main.ts` in watch mode, with an inline source map. | Dependencies. | `npm run dev` |
| `build` | Type-checks `src/`, then makes the production `main.js`. | Dependencies. | `npm run build` |
| `test` | Bundles `test/*.test.ts` with the Obsidian and typebox stubs, then runs them with `node --test`. Runs the unit tests, which are pure and need no pi and no model. | Dependencies. | `npm test` |
| `smoke` | Drives the real runtime and RPC client against pi, outside Obsidian. Starts pi in system, managed or auto mode, and checks that it answers. | pi, and a folder to use as the vault. | `npm run smoke -- system <vault-folder> [managed-dir]` |
| `ext-test` | Runs real pi with the bundled extension, using a temporary copy of pi's model config. Checks that `/obsidian-refresh-models` picks up a model added without a restart, and that bridge tools reach a stub bridge server with the bearer token. | pi, and a folder with `hello.md`. | `npm run ext-test -- <folder-with-hello.md>` |
| `confine-test` | Runs real pi with the vault boundary on, against a local model. Checks that reads outside the vault are blocked, reads inside are allowed, a shell command asks first, and a shell command touching an outside path is blocked when declined. | pi, a local model server, and a vault folder with `hello.md`. | `npm run confine-test -- <vault-folder-with-hello.md>` |
| `agent-run-test` | Headless end-to-end check of scheduled agents: real pi, a local model, the bundled extension and the native tools, against a generated test vault. Covers an organizer, a daily summary and a two-step pipeline. Reports prompt size and time to first token. | pi, and a local model server. | `npm run agent-run-test -- <scratch-dir> [provider/model]` |

Notes on the scripts:

- `smoke`, `ext-test`, `confine-test` and `agent-run-test` each bundle their script with esbuild into a `.cjs` file in `scripts/`, then run it with `node`. `npm test` bundles into `test/.build/`. All of these outputs are ignored by git.
- `agent-run-test` defaults to the model id `local/qwen3-30b-a3b`, set in `scripts/agent-run-test.ts`. Override it with the second argument, or with the `PI_TEST_MODEL` environment variable. The repository does not define that model in any `models.json` fixture, so pass the `provider/model` of a model that your pi config defines.
- `agent-run-test` uses pi's normal config lookup, so it reads whatever model config is active. To keep it away from your own config, set `PI_CODING_AGENT_DIR` first.

## Test layers

| Layer | What it covers | How it runs | Count and status |
|---|---|---|---|
| Unit | Pure modules: agent file parsing, schedules, policy, native tools, runner, pipeline, staging, apply, scheduler, run logs, diff, model discovery, text cleanup, pi extension guard. | `npm test`. Node's built-in test runner, no pi, no model, no Obsidian. | 409 tests in 13 files, all passing when last run. |
| Type check and bundle | Types in `src/`, and the bundle builds. | `npm run build`. | Fails on type errors. |
| Headless, real pi | The runtime, RPC client, the bundled extension, the vault boundary, and the agent engine. | `smoke`, `ext-test`, `confine-test`, `agent-run-test`. | Manual. Each needs pi, and some need a local model or network access. |
| In Obsidian | `src/main.ts`, `src/agents/obsidianVault.ts`, `src/bridge.ts`, the views and modals in `src/ui/` (apart from their pure helpers), and the settings tabs in `src/settings*`. | Manual, in a scratch vault. | No automated tests for these modules. |

Unit test files and what they cover, by name:

| File | Tests | Covers |
|---|---|---|
| `test/agents.test.ts` | 112 | Agent file parsing, folder lists, tool defaults, budgets, template expansion. Also the policy, the native tools and path normalization. |
| `test/apply.test.ts` | 47 | Listing pending runs, applying, moving, undoing and discarding changes. |
| `test/diff.test.ts` | 14 | Line diff for the review screen. |
| `test/discovery.test.ts` | 15 | Model server discovery and tool-call result checks. |
| `test/pipeline.test.ts` | 26 | Running pipeline steps in order, failure and cancellation. |
| `test/pipelineWarnings.test.ts` | 18 | Warnings about pipeline steps in the approval window. |
| `test/runLog.test.ts` | 24 | Parsing run logs and run history. |
| `test/runner.test.ts` | 34 | The runner's policy, output detection and task message. |
| `test/schedule.test.ts` | 37 | Schedule parsing, next run times and descriptions. |
| `test/scheduler.test.ts` | 43 | Approval hashes, state storage, deferral and catch-up. |
| `test/staging-safety.test.ts` | 15 | Manifests, staged files, and conflicts when applying. Also the path check (`checkRawPath`), `_changes.md`, undo copies and the diff limits. |
| `test/textSafety.test.ts` | 7 | Cleaning text shown in the approval dialog. |
| `test/unit.test.ts` | 17 | `models.json` and `settings.json` editing, the pi extension guard, shell policy and the pi-subagents status line. Also model server health and probing, tool labels, error messages and session folder names. |

What the unit tests do not cover:

- `src/main.ts` (plugin lifecycle, commands, approval wiring, the agent queue), `src/agents/obsidianVault.ts`, `src/bridge.ts`, and `src/settings*`. These import Obsidian, and only the stub stands in for it, so they are not exercised.
- The views and modals in `src/ui/`. Only their pure helpers are tested: `AgentsStrip`, `Transcript`, `errors`, `history`, `pipelineWarnings` and `textSafety`.
- The live behavior of the views, modals and approval window.

How the gap is closed: the headless scripts cover the pieces that sit below Obsidian (pi, the extension, the vault boundary, the agent engine) against a real model. The Obsidian-bound code is checked by hand in a scratch vault, using the steps in [Release checklist](#release-checklist).

## Working safely

- **Use a scratch vault.** Do not point tests, scripts or experiments at a personal vault. Create a small vault in a scratch folder with a few notes. `agent-run-test` generates its own vault under the scratch folder you pass it, and checks that its notes are unchanged except for staged files.
- **Use a temporary pi config.** pi reads its models and settings from `PI_CODING_AGENT_DIR`, or from `~/.pi/agent` when it is unset. Point `PI_CODING_AGENT_DIR` at a scratch folder with a copy of only the config you need, before running a script or a manual test. `ext-test` and `confine-test` already copy pi's model config files into a temporary folder, and remove it afterwards. `agent-run-test` does not, so set the variable for it.
- **Scratch folder.** The plugin's scratch folder defaults to `.pi-temp` inside the vault. pi's `TEMP`, `TMP` and `TMPDIR` point there, so temporary files stay in the vault. The folder is hidden from agents, and the plugin writes a `.gitignore` in it. If you sync the vault, consider excluding it.
- **Never commit secrets.** Keep API keys out of the repository and out of test fixtures. Model configuration lives in pi's config directory, not in the repository.
- **Files that must not be committed.** `main.js`, `*.map`, `data.json`, the generated `.cjs` bundles and `test/.build/` are ignored by `.gitignore`. Check `git status` before committing.

## Repo layout

Every directory and key file in the repository:

```text
.
├── LICENSE
├── README.md                      user and developer overview
├── manifest.json                  Obsidian plugin manifest (isDesktopOnly: true)
├── versions.json                  plugin version to minimum Obsidian version
├── styles.css                     plugin styles
├── package.json                   dependencies and npm scripts
├── package-lock.json
├── esbuild.config.mjs             bundles src/main.ts into main.js
├── tsconfig.json                  type-check settings (include: src/**/*.ts)
├── .gitignore
├── src/                           plugin source (TypeScript)
│   ├── main.ts                    plugin entry: lifecycle, commands, agent queue, approval
│   ├── bridge.ts                  localhost HTTP server for the pi extension's Obsidian tools
│   ├── rpc.ts                     pi subprocess and JSONL framing (splits on LF only)
│   ├── runtime.ts                 finds existing Pi and Node installations
│   ├── assets.ts                  writes the bundled extension and skills out for pi
│   ├── settings.ts                the settings tab
│   ├── modals.ts                  replies for pi's extension dialogs (extension_ui_request)
│   ├── raw.d.ts                   type declaration for ?raw imports
│   ├── agents/                    scheduled agents
│   │   ├── agentFile.ts           frontmatter parsing, validation, the agent spec
│   │   ├── schedule.ts            schedule syntax and next run times
│   │   ├── policy.ts              reads, writes, exclude, hidden and output rules
│   │   ├── vaultAccess.ts         the VaultAccess interface and path normalization
│   │   ├── obsidianVault.ts       VaultAccess on Obsidian's APIs (the only agents file that imports obsidian)
│   │   ├── nodeVault.ts           VaultAccess on plain files, for tests and headless runs
│   │   ├── tools.ts               native agent tools and their checks
│   │   ├── runner.ts              one run: pi process, task message, budget, outcome
│   │   ├── pipeline.ts            runs pipeline steps in order
│   │   ├── staging.ts             staged changes, _changes.md and the manifest
│   │   ├── apply.ts               applying, discarding, undoing and cleaning up staged runs
│   │   ├── scheduler.ts           when runs are due; approval hashes; per-device state
│   │   ├── runLog.ts              run logs, run history and pruning
│   │   ├── diff.ts                line diff for staged changes
│   │   └── templates.ts           the example agents written by "Create example agents"
│   ├── models/                    model servers and pi's model config
│   │   ├── discovery.ts           presets, server discovery, tool-call test
│   │   ├── health.ts              cached reachability of model endpoints
│   │   └── modelsConfig.ts        reads and writes models.json and the keys in settings.json
│   ├── settings/                  settings tabs
│   │   ├── modelsTab.ts           Models tab
│   │   └── skillsTab.ts           Obsidian tools and bundled skills
│   └── ui/                        views and modals
│       ├── ChatView.ts            the chat view
│       ├── Composer.ts            the message box
│       ├── Transcript.ts          the message list
│       ├── AgentsView.ts          the agents panel
│       ├── AgentsStrip.ts         background agents above the composer
│       ├── ApproveAgentModal.ts   the approval window
│       ├── ReviewModal.ts         review and apply staged changes
│       ├── RunLogModal.ts         a run's log
│       ├── Setup.ts               connects the chat to pi
│       ├── errors.ts              turns provider errors into actionable messages
│       ├── history.ts             pi session files for this vault
│       ├── pipelineWarnings.ts    warnings about pipeline steps
│       └── textSafety.ts          cleans text shown in the approval dialog
├── pi-ext/
│   └── obsidian-bridge.ts         the pi extension: Obsidian tools, native run tools,
│                                  vault guard, shell policy, tool budget
├── skills/                        bundled skills, written out for pi
│   ├── obsidian-markdown/SKILL.md
│   ├── vault-navigator/SKILL.md
│   └── vault-organizer/SKILL.md
├── scripts/                       manual, headless checks and test stubs
│   ├── smoke-test.ts
│   ├── ext-test.ts
│   ├── confine-test.ts
│   ├── agent-run-test.ts
│   ├── obsidian-stub.cjs          stands in for obsidian in tests and scripts
│   └── typebox-stub.cjs           stands in for typebox in tests
├── test/                          unit tests
│   ├── *.test.ts                  13 files (see Test layers)
│   └── fixtures/                  models.json, llamacpp-models.json,
│                                  llamacpp-props.json, subagents-events.json
└── docs/                          documentation
    ├── README.md                  index
    ├── motivation/                project vision
    └── architecture/              overview, security model, agents reference,
                                   this page, pi integration findings, measurements,
                                   release readiness, ADRs
```

Generated and ignored (not listed above): `main.js`, `*.map`, `data.json`, `scripts/.*.cjs`, `test/.build/` and `test/.unit.test.cjs`.

## Conventions

- **Indentation.** Tabs in TypeScript.
- **No `innerHTML`.** Build DOM with Obsidian's helpers (`createEl`, `createDiv`) or the DOM APIs. The source has no `innerHTML` uses, and new code should not add any.
- **UI text is sentence case.** For example "Run an agent now…" and "Open agents panel", not title case.
- **Pure modules.** Logic that does not need Obsidian has no Obsidian imports, so it can be unit-tested with Node. That covers everything in `src/agents/` except `obsidianVault.ts`, plus `src/models/`, `src/rpc.ts`, `src/ui/errors.ts`, `src/ui/history.ts`, `src/ui/pipelineWarnings.ts` and `src/ui/textSafety.ts`.
- **`VaultAccess`.** Agent code never calls Obsidian directly. It uses the `VaultAccess` interface in `src/agents/vaultAccess.ts`. `obsidianVault.ts` implements it on Obsidian's APIs, and `nodeVault.ts` implements it on plain files for the tests and headless scripts.
- **Line endings.** Commit LF. The working copies are CRLF on Windows through `core.autocrlf`.
- **Errors for people.** Errors shown to a user, or returned to a model, say what to do next. The parser and tool messages are examples.
- **Security-relevant behavior has tests.** Vault boundary, staging, apply and undo changes come with tests in the same change. See `test/staging-safety.test.ts` and `test/apply.test.ts`.

## How changes were developed and reviewed

Much of the code was written with an AI assistant (Claude), under the maintainer's direction, in delegated rounds with independent review passes. The commit history shows the steps, in commit messages such as "Agents (Phases 4-5): run history and log viewer, tool-call test, pipelines". The ADRs record the decisions, and the [ADR index](adr/README.md) lists them. Security-relevant code, such as the vault boundary, staging, apply and undo, has tests that try the unsafe cases (see `test/staging-safety.test.ts` and `test/apply.test.ts`).

## Release checklist

The full checklist is in [release-readiness.md](release-readiness.md). At minimum, before a release:

1. `npm run build` succeeds, and `npm test` passes.
2. The headless scripts that cover what changed have been run against a scratch vault and a real model.
3. The Obsidian-bound changes have been checked by hand in a scratch vault, including approval, staging, review, apply, and undo.
4. `manifest.json` and `versions.json` agree on the version.

## Known gaps and backlog

Each item was checked against the repository.

| Item | Status | Evidence |
|---|---|---|
| Lint or format check | Not set up. `tsc --noEmit` is the only static check. | `package.json` has no lint or format script. |
| macOS and Linux | Not tested. The code has platform branches (for example, PATH is read from the login shell on macOS and Linux), but the repository records no runs there. | [Overview, section 9](overview.md#9-extension-points-and-constraints), "Platform". |
| Mobile | Not supported. | `manifest.json` has `isDesktopOnly: true`. |
| Semantic (embedding) search | Not built. | No embedding or vector code in `src/`. |
| Constrained autonomous delegation | Deferred. | The motivation docs list it under deferred work. |
| Automated tests for Obsidian-bound code | Not built. Covered by manual checks. | See [Test layers](#test-layers). |
| Tool-call test | Advisory. It informs the approval window but does not block runs. | README, "Tool-calling test". |

`retries` in agent files only retries a run that finished normally without its `output` note. It does not retry other failures. See the [agents reference](agents-reference.md#frontmatter-reference).

## Lint checks

`npm run lint` runs the official Obsidian recommended configuration on `src` and `manifest.json`. `npm run lint:scanner` approximates the newest community scanner layer on `src`, `pi-ext` and `manifest.json`, checking the extension without type-aware rules. It does not implement the scanner's separate manifest/license validation or all postprocessing; the actual directory scanner remains authoritative. Tests and scripts are outside this lint scope. See [Obsidian scanner configuration](https://github.com/obsidianmd/eslint-plugin/blob/master/docs/configuration.md#community-plugin-scanner-configuration).
