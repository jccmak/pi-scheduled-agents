# ADR 0015: Name, license and distribution

> Historical decision record: later release work removed dependency installation, enforced Pi offline mode and explicit project trust, and identified limits in child-agent coverage. See the [current release plan](../release-readiness.md).

- **Status:** Accepted
- **Date:** 2026-12-05
- **Deciders:** the author

## Context

The plugin needs a distinct name and a stable plugin ID so that Obsidian can
install it and preserve existing vault settings. Its license must also cover
the project's original code and give users the required notices for bundled
dependencies.

## Decision

- **Display name:** Pi Scheduled Agents. Keep the name short and descriptive,
  without suggesting that the project is an official Obsidian product.
- **Plugin ID:** `pi-copilot`. Keep this ID to preserve existing installs and
  vault settings. Verify its availability before directory submission.
- **Repository:** `obsidian-pi-scheduled-agents`.
- **License:** MIT for this project's code. Keep the license file in the
  repository and attribute bundled third-party code under its original license.
- **Third-party notice:** the `diff` dependency is BSD-3-Clause. Keep its full
  notice in `THIRD-PARTY-NOTICES.md` and in the distributed `main.js` bundle.
- **Platform:** mark the plugin desktop only because it uses Node.js and
  Electron APIs.
- **Release:** use matching semantic version `x.y.z` values in the manifest,
  compatibility table and GitHub release tag. Attach `main.js`,
  `manifest.json`, and `styles.css`.
- **Public disclosures:** describe network requests, model data, and access to
  files outside the vault in the README.

## Consequences

Good:

- Existing users keep their plugin folder and settings.
- The plugin's name and license are explicit, and the bundled dependency's
  terms travel with the executable bundle.

Follow-up obligations:

- Check plugin ID availability in the Community directory before submission.
- Keep the manifest, compatibility table, release tag and release assets in
  sync.
- Update network and file-access disclosures when those behaviors change.

## Evidence

- `manifest.json`, `versions.json`, `package.json`, `LICENSE`,
  `THIRD-PARTY-NOTICES.md`.
- [README](../../../README.md): Network use and files outside the vault,
  Acknowledgements, and License.
- [Obsidian manifest reference](https://docs.obsidian.md/manifest).
- [Obsidian developer policies](https://docs.obsidian.md/community-directory/developer-policies).
