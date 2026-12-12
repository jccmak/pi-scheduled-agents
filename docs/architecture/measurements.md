> Historical measurements: the plugin installer and its test script have since been removed.

# Measurements

This page records what the project has measured, how, and what it has not measured. It is a working record, not a benchmark suite. Every number here comes from a run described in the project's own notes or from a check in the repository. Figures that are arithmetic rather than measurements are labelled as such.

Dates are ISO (UTC). The measurements were taken on 2026-12-05 and 2026-12-06.

## Read this first

- **Single machine.** All timings come from one Windows 11 computer.
- **Single GPU and model.** A 35B mixture-of-experts model (3B active) at Q4 quantisation, on a single local GPU, served by a local OpenAI-compatible inference server.
- **Cold cache.** The first-token figures used prompts the server had not seen, so no prompt cache was warm. Warm-cache behaviour is not measured.
- **Single runs.** The notes record single measurements. No repeat runs, medians or variance figures were recorded.

## Setup

| Item | Value | Source |
|---|---|---|
| Operating system | Windows 11 | Environment record |
| GPU | One local GPU (not named here) | Engineering notes |
| Model server | A local OpenAI-compatible inference server, serving a 35B mixture-of-experts model (3B active) at Q4 | Engineering notes |
| Second server (multi-agent prototype) | LM Studio, Gemma 4 26B-A4B for a `librarian` agent; Gemma 4 E4B for the tool-calling check | Prototype notes, 2026-12-05 and 2026-12-06 |
| Agent engine | pi 1.8.0, the version pinned in `src/runtime.ts` (`PI_TESTED_VERSION`) | `src/runtime.ts` |
| Host app | Obsidian 1.15.1 (Electron 33) | Notes from in-app testing |

A second llama.cpp server on port 8080 appears in early notes. It was down when those tests ran, so it does not appear in any result.

## Time to first token against starting prompt size

These figures come from the local model server described above, with a cold cache. The first-token time was measured from the start of a prompt to its first generated token.

| Starting prompt (tokens) | Time to first token | Notes |
|---|---|---|
| 3,892 | about 2.1 s | pi plus the bridge tools and three skills. The notes do not record the exact timing path for this figure. |
| 3,892 | 2.5 s end to end through pi | The same prompt, timed through the whole pi process chain. |
| 12,600 | 9.9 s | |
| 21,000 | 11.6 s | |
| 42,000 | 18.7 s | |

Derived from the rows above, not separately measured:

- Prompt-reading throughput was about 1.3 to 2.2 thousand tokens per second across the points (12.6K / 9.9 s is about 1.3K/s; 42K / 18.7 s is about 2.2K/s).
- Relative to the 2.1 s first token at the 3,892-token start, the 21K and 42K starts took about 5.5x and 8.9x as long to first token (11.6 / 2.1 and 18.7 / 2.1).

**Estimates for slower hardware (arithmetic, not measurements).** The day-1 analysis says that "on a smaller GPU, or on CPU (often 100-500 tokens/s of prompt reading)" the gap widens. The rows below apply that 100 to 500 tokens per second range as an assumption. They are **not measurements**:

| Starting prompt | At 500 tok/s (estimate) | At 100 tok/s (estimate) |
|---|---|---|
| 4,000 tokens | about 8 s | about 40 s |
| 20,000 tokens | about 40 s | about 200 s |

**pi startup.** pi was ready about 0.28 s after launch and used about 107 MB of memory (one measurement, on the same machine). In the installer test the pinned install was ready in about 0.36 s.

## Installer

Before and after the lean installer, on the same machine with real downloads:

| Case | Before (npm install into a managed folder) | After (pinned tarballs) |
|---|---|---|
| Install, using the user's Node.js | 24 s, 253 MB on disk | 1.8 s, 9 MB download, 29 MB on disk |
| Install, with no Node.js | (same as above) | 4.5 s; downloads only the `node` program, plus pi |
| Upgrade from the 0.1.0 install layout | not applicable | detected and upgraded in place: 228 MB to 29 MB |

Notes on the installer:

- **Pinned version.** The installer installs pi 1.8.0 (`PI_TESTED_VERSION`). It does not update itself or pi automatically.
- **Runtime dependencies.** The lean install contains pi's bundle plus two runtime packages: `jiti` (loads TypeScript extensions) and `@silvia-odwyer/photon-node` (image handling). An earlier estimate of a 15 MB folder covered only the bundle and `jiti`. The image package was added later (the inference that this explains the difference is ours); the measured lean install is 29 MB on disk.
- **Checksums.** npm package tarballs are checked against the registry's `sha512` integrity value. The Node.js archive is checked against the `SHASUMS256.txt` file on nodejs.org. A failed check stops the install.
- **Start check.** Before replacing an existing install, the installer runs `node cli.js --version` with `PI_OFFLINE=1` and requires the expected version string.
- **Full install (not yet tested by script).** When the pi config lists packages, the installer runs `npm install --omit=dev` for pi's dependencies. The engineering summary records the full install at about 125 MB. The install test does not yet cover this case, so the figure is reported, not checked by script.

## Agent runs on a local model

These are runs of the agent engine against the local model server described above. Headless runs used `scripts/agent-run-test.ts`. The "In Obsidian" rows come from manual tests in a scratch vault.

| Run | Date | Source | Starting prompt | Time to first token | Tool calls | Result and quality notes |
|---|---|---|---|---|---|---|
| Inbox organizer, headless | 2026-12-06 | Phase 1 summary; engineering summary (range) | Not recorded per run. The engineering summary gives 692 to 1,093 tokens across agent runs. | Not recorded per run | 11 | Filed all three Inbox notes into the right folders, following the filing rules. Its attempt to read the excluded journal was refused. |
| Daily summary, headless | 2026-12-06 | Phase 1 summary | 745 tokens | about 1.2 s | Not recorded | Staged a report with a correct to-do list. It never saw the excluded journal. |
| Inbox organizer, headless (last two runs before the Phase 2 commit) | 2026-12-06 | Phase 2 summary | Unchanged between runs | about 6 s in the last two runs, against about 1.5 s typical | Not recorded | The slow first token was not explained by prompt size. The cause is suspected to be the server reloading its model; this is **not proven**. |
| Two-step pipeline, headless (Collect, then Summarize) | 2026-12-06 | Phases 4 and 5 summary; `scripts/agent-run-test.ts` | Not recorded per step | Not recorded per step | Summarize made one tool call | Whole pipeline took 9 s. Summarize received Collect's inventory, never touched the Inbox folder, and no real note changed. |
| Two-step pipeline, in Obsidian | 2026-12-06 | UI polish summary | Not recorded | Not recorded | Not recorded | Both steps ran back to back in about 13 s. Staged runs appeared in step order. |
| Tool-calling check, local model server | 2026-12-06 | UI polish summary | Not applicable | Not applicable | Not applicable | Chat and a tool call both succeeded. Request round-trip times were 180 ms for the chat reply and 764 ms for the tool-call reply; these are not time to first token. |
| Tool-calling check, LM Studio, Gemma 4 E4B | 2026-12-06 | UI polish summary | Not applicable | Not applicable | Not applicable | Failed. The model's chat template rejects requests that include tools (a Jinja template error). The check reports this as a failure. |

The engineering summary reports first-token times of 1.2 to 1.6 s across agent runs (the runs it covers are not listed individually).

Multi-agent prototype (2026-12-05, `pi-subagents` package, two servers):

| Step | First token or duration | Notes |
|---|---|---|
| Main chat reply on the local model server | 2.0 s to first token | |
| `librarian` agent on LM Studio, in the background | 45 to 70 s | Mostly LM Studio loading its model. The answer was correct. |

## Test suite size over time

Counts are from running `npm test` on a `git archive` copy of each commit, on 2026-12-06. Each count is the number of tests that passed; none failed.

| Commit | Stage | Unit tests |
|---|---|---|
| `41f1ae8` | Initial commit, before agent work | 16 |
| `311a964` | Background-agent strip and boundary in subagents | 17 |
| `e236ba8` | Agents, Phase 1 (vault-file agents, native tools, staged changes) | 199 |
| `0239f39` | Agents, Phase 2 (review panel, apply, undo) | 251 |
| `62f7736` | Agents, Phase 3 (scheduled runs, approval) | 308 |
| `7f9f9a6` | Agents, Phases 4 and 5 (run history, log viewer, pipelines) | 409 |
| `a8db26d` | Fixes from pipeline and log testing in Obsidian | 409 |

The table lists selected commits only. Commits `9042e88`, `36d4539` and `e6b00d3` are on `main` between the rows above and are not listed. At `41f1ae8` and `311a964` the test script ran only `test/unit.test.ts`. From `e236ba8` on, it runs every `test/*.test.ts` file.

Stated checks: `npm test` runs `test/*.test.ts` through `esbuild` and `node --test`. At the earliest two commits it runs only `test/unit.test.ts`. The Obsidian-only code paths (atomic saves, create-only apply, undo restore) have no unit tests, because the test runner has no Obsidian. They were checked by hand in the scratch vault.

## Headless end-to-end checks

Each script below runs real pi against a local model, outside Obsidian (Obsidian is stubbed where needed). They print results and exit non-zero on a failed assertion, except where noted.

| Script | What it checks |
|---|---|
| `scripts/smoke-test.ts` | Starts pi through the runtime, sends a prompt, and prints the model, thinking level, models, event types and history. It makes one deliberate bad `set_model` call and prints whether it was rejected. **It prints results and has no hard pass/fail assertions.** |
| `scripts/ext-test.ts` | The bundled extension registers its refresh command. The refresh reports success. A model added to `models.json` is visible without restarting pi. The model calls a bridge tool, carrying the bearer token. |
| `scripts/install-test.ts` | Installs the pinned version into a fresh folder, using the system Node (case A) and a forced Node download (case B). Optionally upgrades a legacy 0.1.0 install (case C). Each case checks the version, the `install.json` record, the absence of npm (case B), the removal of the old npm layout (case C), and a real model reply. |
| `scripts/confine-test.ts` | With vault confinement on: a read outside the vault is blocked and its content never reaches the model; a read inside the vault works; an approved shell command reports the scratch folder as its temp folder; a shell command that touches an outside path is flagged and, when declined, blocked. |
| `scripts/agent-run-test.ts` | Headless end-to-end run of the agent engine on a generated vault. Checks: the Inbox organizer finishes ok, stages at least two moves inside its write folders, has its reads of the excluded `Journal` folder refused, and gets the filing rules inlined in its task. The Daily summary stages a draft with a to-do checklist. The journal's content never reaches pi's log. The two-step pipeline finishes ok, step 2 receives step 1's inventory, step 2 never reads `Inbox` (every attempt refused), and step 2 stages its summary. Finally, no real note changed. |

## Not measured

- **Other agents' starting prompts.** No other agent's startup size or first-token time was measured.
- **Head-to-head comparison.** A head-to-head comparison with other plugins' starting prompts and first-token times was not done.
- **CPU-only inference.** The CPU estimates above are arithmetic, not measurements.
- **Other models and other GPUs.** Only the 35B mixture-of-experts model on one local GPU was timed. The Gemma 4 models were used for the multi-agent and tool-calling checks only.
- **Warm cache.** No measurement used a warm prompt cache.
- **Repeat runs.** No medians, ranges across repeated runs, or variance were recorded for first-token times, apart from the ranges quoted above.
- **Mobile.** The plugin is desktop-only.
- **macOS and Linux.** Only Windows has been tested.
- **Full install size and time.** The full install with packages has not been scripted.

## How to reproduce

Prerequisites:

- Node.js 22.19 or newer for building and running the scripts. The bundled pi runtime needs the same (see [pi-integration-findings.md](pi-integration-findings.md)).
- Dependencies installed with `npm install`.
- pi 1.8.0 on the `PATH`, or the self-contained install. The headless scripts use the system `pi`.
- A running local model server reachable from pi, with a provider and model defined in pi's `models.json`. The script's default model is `local/qwen3-30b-a3b`. Pass another `provider/model` as the second argument, or set the `PI_TEST_MODEL` environment variable.

Commands (all defined in `package.json`):

```
npm test
npm run smoke -- system <vault-folder>
npm run ext-test -- <folder-with-hello.md>
npm run install-test -- <scratch-dir> <folder-with-hello.md> [legacy-0.1.0-install-dir]
npm run confine-test -- <vault-folder-with-hello.md>
npm run agent-run-test -- <scratch-dir> [provider/model]
```

Notes on reproducing:

- `smoke` takes `system`, `managed` or `auto` as its first argument (see the header of `scripts/smoke-test.ts`).
- `agent-run-test` deletes and regenerates `<scratch-dir>/agent-vault` each time. Use a scratch directory that can be cleared.
- Timings depend on the server's state. Run once with a cold server and again after a warm-up to see the difference, and record both.

See also: [pi integration findings](pi-integration-findings.md), [overview](overview.md), [security model](security-model.md), [architecture decision records](adr/README.md), and the [vision](../motivation/vision.md).
