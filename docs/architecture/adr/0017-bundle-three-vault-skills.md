# ADR 0017: Bundle three vault skills

- **Status:** Accepted
- **Date:** 2026-12-05
- **Deciders:** the author, with Claude

## Context

pi loads skills: short instruction files, each with a name and a description, that tell the model how to do a kind of task. Three kinds of task come up again and again in an Obsidian vault: writing Obsidian-flavoured Markdown (wikilinks, embeds, callouts, properties), answering questions by following links and backlinks, and organizing a vault (triaging an inbox, filing notes, tagging, finding orphans and broken links).

Small local models have limited context. Each skill adds its name and description to Pi's starting prompt, and measurements show that longer prompts take more time to first token ([measurements](../measurements.md)). A 3,892-token start took about 2.1 seconds, compared with 9.9 seconds for 12,600 tokens.

The forces:

- The chat should start with the vault's conventions, without the user installing anything.
- The starting prompt should stay small.
- A user with their own skills should be able to turn the bundled ones off.
- The plugin should not depend on the user's pi configuration for these skills to exist.

## Decision

- **Three skills in `skills/`.** Each has a `SKILL.md` with a name and description: `obsidian-markdown`, `vault-navigator` and `vault-organizer`. The text is imported with `?raw` into `src/assets.ts` (`BUNDLED_SKILLS`), so it ships inside `main.js`.
- **Written to the managed folder, outside the vault.** `ensureAssets` writes each skill to `<managed dir>/assets/skills/<name>/SKILL.md`. The managed directory defaults to `~/.obsidian-pi` (`DEFAULT_MANAGED_DIR` in `src/runtime.ts`), so sync tools that watch the vault do not pick it up. A file is rewritten only when its text changes.
- **Passed to pi by path.** `src/main.ts` adds `--skill <dir>` for each bundled skill that is not in `disabledSkills`.
- **Each skill can be turned off.** The Skills settings tab has one toggle per skill (`src/settings/skillsTab.ts`).
- **Scheduled runs do not load them.** The scheduled-agent runner starts pi with `--no-skills` ([ADR 0014](0014-support-pi-subagents-for-chat-delegation.md)).
- **User skills still work.** pi also reads skills from its own folders, including `~/.agents/skills`, which `src/main.ts` lists among the skill folders.

## Consequences

Good:

- The chat knows the vault's conventions from the first message.
- The skills are versioned with the plugin, and each one can be switched off.
- Users keep their own skills in the folders pi already reads.

Bad:

- Each bundled skill's name and description add to the starting prompt, so the three skills cost first-token time on every chat start. The measured 3,892-token start is the cost of the bridge tools and these skills together; the notes do not separate the two.
- The skill text is fixed at each release. Changing it needs a plugin release, or a user copy outside the bundle.
- Nothing tests that the model uses the skills. No unit test covers `ensureAssets` or `BUNDLED_SKILLS`.

Follow-up obligations:

- Keep the descriptions short. A longer description is paid on every chat start.
- When a skill is added, measure the starting prompt and first-token time again, and update [measurements](../measurements.md).
- Keep `--no-skills` on the scheduled runner. Otherwise a scheduled run would load skills that its approval did not cover.

## Alternatives considered

- **No skills.** Rejected. Without them the model has to infer the vault's conventions on each chat, which small models do poorly, and the chat would miss the link-following and organizing guidance.
- **A large skill library.** Rejected. Every extra description adds to the starting prompt, and the small local models the plugin targets have little context to spare ([project vision](../../motivation/vision.md), "Limited context windows").
- **Skills as prompt text in the plugin.** Rejected. Text put straight into the prompt cannot be switched off one piece at a time, and pi already has a skill mechanism to use.

## Evidence

- Code: `src/assets.ts` (`BUNDLED_SKILLS`, `ensureAssets`, `writeIfChanged`), `src/runtime.ts` (`DEFAULT_MANAGED_DIR`), `src/main.ts` (`--skill` arguments, `disabledSkills`, skill folders read by pi), `src/settings/skillsTab.ts` (per-skill toggle), `src/agents/runner.ts` (`--no-skills` for scheduled runs).
- Skills: `skills/obsidian-markdown/SKILL.md`, `skills/vault-navigator/SKILL.md`, `skills/vault-organizer/SKILL.md`.
- Measurements: [measurements](../measurements.md), "Time to first token against starting prompt size" (3,892 tokens with tools and three skills).
- Docs: [README](../../../README.md#vault-navigator-and-organizer) describes the navigator and organizer. [ADR 0006](0006-local-models-first-with-models-json-editing.md) covers the small local models the starting prompt is weighed against.
- Tests: none for the bundled skills or `ensureAssets`.
