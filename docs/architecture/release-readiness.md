# Community directory readiness

Updated 2026-12-12. This is a preparation checklist, not evidence that the
plugin has passed Obsidian's review.

## Requirements and current state

| Requirement | Current state |
|---|---|
| Public repository with root `README.md`, `LICENSE`, and `manifest.json` | Present in the project. The currently published default branch must be checked separately from this working tree. |
| Manifest name and ID | `Pi Scheduled Agents` and `pi-copilot`. Neither had an exact match in the published plugin list on 2026-12-12. Check reservation and uniqueness in the submission portal. |
| Manifest description | Updated for 0.2.18 to an action statement under 250 characters, with a final period. |
| Minimum Obsidian version | 1.8.7, based on APIs used. Manual testing recorded so far is on 1.15.1, so test the declared minimum before claiming support. |
| Desktop-only declaration | `isDesktopOnly: true`, required by Node.js and Electron use. |
| README disclosures | Describes model requests, network contacts, provider choice, and files outside the vault. Keep it aligned with any changes to runtime, skills, packages, or model requests. |
| License notices | MIT project license is present. The bundled `diff` dependency's full BSD-3-Clause notice is in `THIRD-PARTY-NOTICES.md` and embedded in `main.js` for in-app binary distribution. |
| Release assets | No submission release verified. A release needs a plain `x.y.z` tag matching `manifest.json`, with `main.js`, `manifest.json`, and optionally `styles.css` attached. |

## Install policy and runtime

Plugin-operated Pi, Node and package installers have been removed; users install Pi separately. Plugin-started Pi receives `PI_OFFLINE=1` and `PI_TELEMETRY=0` after user environment overrides. Earlier isolated Pi 1.8.0 checks showed missing configured packages were not installed offline; behavior in other Pi versions and third-party extensions remains unverified. Offline mode disables automatic model-catalog refresh. Review these controls against current directory policy and test this revision on each supported platform before submission.

The vault trust setting explicitly selects `--approve` or `--no-approve`. This does not prevent explicit extension paths or Pi context files. Subagent guard registration is best effort: slash commands and different package copies are not proven covered. Treat the vault boundary as a tool guard, not an OS sandbox.

## Validation status

On 2026-12-12, the release candidate built on Windows and Linux with identical `main.js` hashes. The clean test run passed 543 tests with five link tests skipped on Windows; all 548 passed on Linux. In Obsidian 1.15.1 on Windows, version 0.2.18 loaded in a synthetic vault, opened its chat and agents panels, and received a local-model reply. Isolated Pi 1.8.0 tests covered offline missing-package behavior, project trust on and off, and a foreground pi-subagents 0.90.0 child blocked from reading outside its vault. The prior candidate passed Windows, macOS, and Linux CI after fixing a macOS path-alias issue; rerun CI for subsequent changes. Other Pi versions, slash commands, background children, a real macOS Obsidian session and the declared minimum Obsidian version still need testing.

The scanner approximation (`npm run lint:scanner`) reported 0 errors and 880 warnings on Windows. It has a reviewed line-scoped suppression for dynamically importing an explicitly declared local Pi subagents hook after trust and path checks. These checks do not establish the identity of the active extension; slash-command and alternate-copy paths remain open and require directory review. The npm audit of development-only lint dependencies also reports four moderate transitive advisories; reassess before release. The directory's own scanner remains authoritative.

## Repository and trust cleanup

- The working tree ignores local private notes, plans, research, and test
  artifacts. Audit all reachable public Git history as well: ignoring or
  deleting a file does not remove it from earlier commits. If it contains
  material that should not be public, publish from cleaned history or remove
  that material from the public repository history before continuing. The current
  `main` history contains `docs/motivation/vision-original-notes.md` in an earlier
  commit; do not make this history public without reviewing it.
- Verify Pi version compatibility and whether explicit project-trust overrides behave as documented.
- Run `npm run lint:scanner` and review remaining findings with the official [Obsidian ESLint plugin](https://github.com/obsidianmd/eslint-plugin). The local approximation is not the directory scanner. The directory also checks manifest, releases,
  source code, and build verification. See the [review FAQ](https://docs.obsidian.md/community-directory/faq).
- Verify `npm ci`, `npm run build`, and `npm test`. Exercise a real Pi install
  and plugin run, then check Obsidian 1.8.7 and each desktop platform you claim
  to support. Current manual UI testing is recorded on Windows with Obsidian
  1.15.1.
- Build the exact release from a clean checkout. Do not attach development
  vault artifacts or a `-dev` version.
- Verify the latest public default branch contains the intended manifest and
  README, then create the matching release. Directory submission is through
  the [Community site](https://community.obsidian.md), after linking the
  submitter's GitHub account. The directory uses `manifest.json` from the default
  branch and downloads release assets by matching version tag.

## Clean public snapshot

`git archive HEAD` exports tracked files from the chosen commit without old history, ignored files, untracked files or uncommitted changes. Commit the intended tree first or deliberately copy and review an equivalent snapshot including desired changes. Audit every included file and third-party notice for secrets and private information; automated scans are not proof of safety. Build and test the clean snapshot independently.

```powershell
git status --short
git archive --format=zip --output=../pi-scheduled-agents-public.zip HEAD
```

Extract to a new empty directory, inspect it, then initialize its repository only after review. Publishing the existing repository instead requires auditing all reachable branches, tags and commits: deleting a file or adding it to `.gitignore` does not erase old history. Rotate any exposed secrets.

## Official references

- [Plugin submission requirements](https://docs.obsidian.md/community-directory/submission-requirements-for-plugins)
- [Developer policies](https://docs.obsidian.md/community-directory/developer-policies)
- [Submit your plugin](https://docs.obsidian.md/Plugins/Releasing/Submit%20your%20plugin)
- [Manifest reference](https://docs.obsidian.md/manifest)
- [Community directory review FAQ](https://docs.obsidian.md/community-directory/faq)
