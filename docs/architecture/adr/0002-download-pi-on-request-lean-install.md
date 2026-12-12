# ADR 0002: Download pi on request with a lean, checked install

> Historical decision record: later release work removed dependency installation, enforced Pi offline mode and explicit project trust, and identified limits in child-agent coverage. See the [current release plan](../release-readiness.md).

- **Status:** Accepted
- **Date:** 2026-12-05
- **Deciders:** the author, with Claude

## Context

Pi may not already be installed. Setup should help users connect an existing Pi installation to a local model without bundling Pi into the plugin release.

Obsidian community plugins ship only `main.js`, `manifest.json` and `styles.css`. Putting pi's bundle into `main.js` would slow every Obsidian start, even for users who already have pi. It would also tie pi's updates to plugin releases. pi also needs Node.js 22.19 or newer, and Obsidian's Electron runtime does not provide that.

The first version of the installer used npm to install pi with all its dependencies. It took about 24 s and put about 253 MB on disk, with about 100 MB of Node.js and about 153 MB from npm. Most of that is not needed at runtime. pi ships a self-contained bundle (`dist/bundle/cli.js`). At runtime it only needs two small packages: `jiti` (loads TypeScript extensions) and `@silvia-odwyer/photon-node` (image resizing).

## Decision

pi is not bundled. The plugin installs it only when the user presses **Install** (or the setup card's install button). The installer lives in `src/runtime.ts` (`installManaged`).

- **Which pi runs.** The default is *Auto*: pi on PATH first, then the self-contained install. The user can choose *My installed pi* with an explicit path, or *Self-contained* only.
- **Pinned version.** The install downloads `@earendil-works/pi-coding-agent` at `PI_TESTED_VERSION` (1.8.0). It fetches the package metadata from the npm registry and checks the tarball's SHA-512 integrity hash. The download fails if the hash does not match.
- **Runtime dependencies.** The installer fetches `jiti` and `@silvia-odwyer/photon-node` at the versions in pi's `package.json`, each checked the same way. No npm and no dependency resolution are needed for the lean install.
- **Node.js.** If a Node.js of 22.19 or newer is found, it is used. Otherwise the installer downloads the current LTS Node.js release from nodejs.org, checks it against `SHASUMS256.txt`, and extracts only the `node` program (`ensureNode`, `nodeDistTarget`).
- **Checked before it replaces anything.** pi is started once with `--version` and `PI_OFFLINE=1`. The reported version must match. Only then does the new install replace the old one and the older version folders are removed.
- **Full install when packages are configured.** If the user's pi `settings.json` lists `packages`, the installer runs `npm install --omit=dev --ignore-scripts` in the install folder, so packages such as pi-subagents find pi's libraries (`piConfigUsesPackages`). Without packages the install stays lean.
- **No automatic updates.** Nothing updates itself. Running **Install** again moves to the version the plugin release is tested with.
- **Location.** The install lives in `~/.obsidian-pi` by default, outside the vault, so sync tools do not pick up `node_modules`.

Measured results from the author's machine (README and development notes): with a system Node.js, 1.8 s, a 9 MB download and 29 MB on disk; with no Node.js, 4.5 s; an older 0.1.0 install upgraded in place went from 228 MB to 29 MB. A full install (with packages) is about 125 MB.

## Consequences

Good:

- The lean install is about 9 MB to download and 29 MB on disk, instead of about 250 MB.
- pi's version is known. Each download is checked, and a failed check leaves the working install in place.
- Users who already have pi see no download at all.

Bad and follow-up obligations:

- **Policy risk.** Obsidian's plugin guidelines say a plugin must not "install or update themselves or their dependencies." A reviewer could read the **Install** button that way. Mitigations: it runs only on a click, the README discloses the two download hosts, checksums are verified, and nothing updates on its own. If review objects, the fallback is to replace the button with one that opens pi's official installer in a terminal, where the user can see and approve each step.
- **npm is not pinned in the full install.** When a full install is needed and no npm exists beside the chosen Node.js, `ensureNpm` fetches the *latest* npm from the registry, checks its integrity, and uses it. Only pi itself is pinned. A future change could pin npm too.
- **Node.js from nodejs.org.** The downloaded Node.js is the current LTS release that meets the minimum, so it is not pinned either. The SHA-256 check guards the download, not the version.
- Re-check the installer on macOS and Linux. Only Windows has been tested end to end, and tar extraction uses the system `tar.exe` on Windows.

## Alternatives considered

- **Bundle pi inside `main.js`.** Rejected. It adds about 10 MB to every Obsidian start, cannot run under Obsidian's Node.js version without a separate Node.js anyway, and couples pi updates to plugin releases.
- **Install all of pi with npm every time.** Rejected. It took about 24 s and about 250 MB, and resolving about 120 dependencies is needless for the runtime. It is kept only as the full install for users with pi packages.
- **Require the user to install pi.** Rejected as the only path. It is the right default for people who already have pi, so *Auto* uses an installed pi first, but a new user should be able to get to a reply from the setup card.

## Evidence

- `src/runtime.ts`: `PI_TESTED_VERSION`, `PI_RUNTIME_DEPS`, `MIN_NODE`, `fetchNpmPackage` (SHA-512 check), `ensureNode` and the `nodeDistTarget` download (SHA-256 check), `installManaged`, `piConfigUsesPackages`, `ensureNpm`.
- `src/assets.ts` (the bundled extension and skills written to `~/.obsidian-pi/assets`).
- `scripts/install-test.ts` (`npm run install-test`): real downloads for the lean installer, then a real pi run. It does not yet cover the full install with packages, which is a follow-up.
- Figures: [README](../../../README.md) ("Which pi it runs"), and the development notes on install timings.
- [ADR 0001](0001-use-pi-as-the-agent-harness.md) for why pi is run as a child process at all.
