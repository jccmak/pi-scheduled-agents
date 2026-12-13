# Pi Scheduled Agents

<img src="docs/images/pi-robot-chat.svg" alt="Pi Scheduled Agents robot in a chat bubble" width="160">

Bring your own [Pi](https://pi.dev) and schedule agents in Obsidian using a local model. Start from chat, save an agent as a Markdown note, and preview its changes before running it on a schedule.

## A note on safety

Back up your vault and review AI-generated changes before applying them. Chat tools and approved agent runs can change files, while shell commands and extensions run with your account's permissions. Your choice of model provider determines where model requests are sent. Choose Pi packages and extensions you trust. The project is provided under the [MIT license](LICENSE).

## Bring your own Pi

Install Pi and Node.js separately. Pi 1.8.0 has been tested; other versions and third-party extensions have not been verified for the offline and package behavior below.

1. Install [Node.js](https://nodejs.org/) 22.19 or newer with npm. In a new terminal, check `node --version` and `npm --version`.
2. Install Pi using its [official instructions](https://github.com/earendil-works/pi/tree/main/packages/coding-agent#installation):

   ```sh
   npm install -g --ignore-scripts @earendil-works/pi-coding-agent
   ```

3. Check the version and paths. On Windows PowerShell, run `pi.cmd --version`, `Get-Command pi.cmd`, and `Get-Command node`. On macOS or Linux, run `pi --version`, `command -v pi`, and `command -v node`.
4. Restart Obsidian if needed. Under **Settings → Pi Scheduled Agents → General**, leave **Which pi to use** on **Auto**, or choose **My installed pi** and enter the Pi and Node paths. Open setup and choose **Check again**.

The plugin forces Pi offline: in Pi 1.8.0 this skips automatic package installation and model-catalog refresh. Configure needed model IDs manually if absent. Local or hosted model servers still receive requests, and packages and extensions can make network requests and run code with your permissions.

## Install in a vault

1. Download `main.js`, `manifest.json` and `styles.css` from the [latest GitHub release](https://github.com/jccmak/pi-scheduled-agents/releases/latest). To build from this repository instead, run `npm ci` and `npm run build` at its root.
2. Copy the three files into `<vault>/.obsidian/plugins/pi-copilot/`. Create the `pi-copilot` folder if needed.
3. Reopen the vault and enable **Pi Scheduled Agents** under **Settings → Community plugins**.

Repeat for each vault. To update an existing install, replace the same three files and reload Obsidian. Keep the vault's `data.json` to retain its settings.

## Get started

1. Open **Pi Scheduled Agents: Open chat** from the command palette.
2. Choose your local model and select **Test connection**. Pi checks a reply and a tool call using sample text. **Diagnostic details** shows which check failed, the API dialect, and the request structure.
3. Ask chat to create an agent, type `/create-agent`, or choose a starter such as **Give me a daily digest**. Pi drafts the agent without shell or file tools.
4. Check the draft's model, folders, schedule and apply mode. Choose **Save agent**, then **Run preview**. From chat you can review the preview, adjust the schedule, and approve scheduled runs or automatic writes separately.

Turn on **Run scheduled agents on this device** in **Settings → Pi Scheduled Agents → General → Agents**. Scheduled runs need Obsidian to be open.

## Local models

Use **Settings → Pi Scheduled Agents → Models** to choose the vault's default model and manage providers. Setup finds common local servers including llama.cpp, Ollama, LM Studio and vLLM. You can also enter a custom endpoint and add a known model ID manually.

- **Authentication** accepts a Pi key reference such as an environment variable. Prefer a reference over saving a literal key. Keep secrets out of the plugin's **Environment variables** field, which stores entries in vault settings.
- **Advanced** exposes the API dialect, bearer authentication, custom headers and Pi compatibility options. Pi constructs the request. Provider tests display header names and the request shape with values redacted.
- **Response timeout**, context size, image support, thinking and compaction are configurable. Settings update Pi's config, preserve unrelated keys, and back up existing files before changing them. The model picker shows local server health and keeps your draft if the selected model is unavailable.

## Vault navigator and organizer

The plugin ships a pi extension, loaded with `-e`. It gives pi tools backed by Obsidian's own index, served over a private localhost bridge (random port, per-session token):

| Tool | What it does |
|---|---|
| `obsidian_search` | Find notes by title, alias, heading, `#tag` or `key:value` property |
| `obsidian_links` | Outgoing links, backlinks, unresolved links |
| `obsidian_tags` | Tag counts, or the notes carrying a tag (including nested tags) |
| `obsidian_properties` | Read frontmatter, or edit it safely through `processFrontMatter` |
| `obsidian_move` | Move or rename notes and folders through Obsidian, with permission to update links (never `mv`) |
| `obsidian_create_note` | Create a Markdown note without overwriting an existing file |
| `obsidian_create_file` | Create a new text file without overwriting; its parent vault folder must already exist |
| `obsidian_create_folder` | Create a vault folder |
| `obsidian_open` | Open a note (at a line or heading) for you |
| `obsidian_context` | Active note, selection, open tabs, recent notes |

Vault-changing tools follow the configured change permissions. Moving a note may update links in other notes and therefore also requires overwrite permission. Native Pi writes to new paths are blocked because they cannot guarantee create-only behavior; use the create tools instead. The text-file tool supports local filesystem vaults and requires an existing parent folder.

It also ships three skills, loaded with `--skill`: **vault-navigator** (answer from your notes, citing `[[sources]]`), **vault-organizer** (inbox triage, maps of content, tagging, orphans and broken links), and **obsidian-markdown**.

**Skills & tools** settings:
- Toggle each tool and skill.
- See everything pi has loaded.
- Trust the vault's own `.pi/` folder. The plugin passes `--approve` when enabled and `--no-approve` when disabled. Pi may still read context files such as `AGENTS.md`; explicit extension paths in Extra arguments can load code independently. Trust flags in Extra arguments are rejected.
- Create a starter `AGENTS.md`.
- Manage Pi packages separately using Pi; packages run code with your permissions.

The extension and skills are embedded in `main.js` and written to `~/.obsidian-pi/assets` at startup, outside the vault. Community plugin releases only ship `main.js`, `manifest.json` and `styles.css`.

## Chat

- **Message box:**
  - The top strip shows the active note (*Current*) when active-note context is enabled, attachments, and selected text. Scroll those badges horizontally while the model picker stays on the right. Each badge has an ✕ on hover.
  - **+ Add context**, `[[` to search notes, `@` for notes and folders, `/` for pi commands and skills.
  - The model picker also contains the thinking-level setting when the model supports it.
  - The context-size ring sits beside the Send/Stop button. Esc stops.
- **While pi works:**
  - Tool calls and thinking fold into one activity row, e.g. "Ran 2 commands, read 3 files, edited 1 file, thought for 12s". Open it for each step's arguments and output.
  - Messages you send while pi works wait in a queue: "pi reads these at its next step", with **Withdraw** and **Send now**.
  - Compaction and retry rows and a jump-to-latest button.
- **Hover actions:**
  - Your messages: Copy, Edit. Edit branches the chat with pi's `fork`.
  - pi's replies: Copy, Insert at cursor, Replace selection, Regenerate.
- Press **Alt+↑/↓** in the chat box (**⌘⌥↑/↓** on macOS) to recall prompts from the current chat. Go forward past the latest prompt to restore your draft. The arrow keys still move the cursor.
- **Chat history** comes from pi's session files for this vault. **⋯** offers rename, compact now, export HTML, and restart.

## Which pi it runs

General → **Which pi to use**:

- **Auto:** your installed Pi from PATH, otherwise a previous self-contained installation if one exists.
- **My installed pi:** optionally set an explicit Pi or Node path.
- **Previous self-contained installation:** use an installation created by an older plugin version. The plugin does not install or update Pi, Node.js or packages.

On macOS and Linux, PATH is read from your login shell, because GUI apps often miss nvm or Homebrew. On Windows, npm's `.cmd` shim is bypassed and `cli.js` is run with Node directly.

## Network use and files outside the vault

**Network:**
- **Models.** Requests go to the model server you choose. By default, that can be a server on your computer or local network. Hosted providers receive the data below under their account and privacy terms, and may require payment.
- **What is sent.** By default, prompts include the current note's path when one is open. They may also include selected text, attached note or folder context, and tool results. Pi can read vault notes with its built-in or Obsidian tools and include that content in later requests. Configured credentials are sent for authentication.
- **Server checks.** Setup and Models settings probe standard localhost endpoints and any servers you've configured.
- **Pi packages.** Pi can normally fetch configured missing packages at startup. The plugin forces `PI_OFFLINE=1`; Pi 1.8.0 was checked to skip those installs, but behavior of other Pi versions and extensions is not verified.
- **A localhost bridge.** The plugin runs a small HTTP server on `127.0.0.1` (random port, per-session token) so pi's Obsidian tools can query your vault. It isn't reachable from other machines.
- **Pi startup.** The plugin enforces `PI_OFFLINE=1` and `PI_TELEMETRY=0`. Pi 1.8.0 skips automatic update checks and model-catalog refresh; the telemetry setting disables known install/update reporting in Pi 1.6. This does not prevent network access by configured model providers or arbitrary extensions.

**Files outside the vault:**
- `~/.pi/agent/`: Pi's config, shared with terminal Pi. The Models tab edits `models.json` and a few keys in `settings.json`. Existing files are backed up before the plugin changes them. Pi stores chat sessions here.
- `PI_CODING_AGENT_DIR` can relocate Pi's config, credentials and session files. A `.bak` is created when the plugin updates existing configuration files.
- `~/.obsidian-pi/` (configurable): any previous self-contained Pi installation, plus the plugin's bundled Pi extension and skills, written there at startup.
- `~/.agents/skills/` and configured Pi skill or package folders may be read when Pi starts.
- Connection diagnostics write a temporary JSON result to the operating system's temp folder and delete it when finished.

## Optional chat delegation with pi-subagents

Scheduled agents are built in. If your Pi setup includes [pi-subagents](https://www.npmjs.com/package/pi-subagents), the chat can delegate to your agents. Each agent can use a different model, including one on another local server: for example, a quick "librarian" on LM Studio while the main chat runs on llama.cpp.

- **Agents strip.** While agents work in the background, a strip above the message box shows each one's name, model (with a health dot for local servers), state and elapsed time, plus a stop button.
- **Labeled results.** When an agent finishes, its result appears as a labeled row ("librarian finished in 43s · Gemma 4 26B") that expands to its answer.
- **Vault boundary.** For an unversioned, unfiltered `npm:pi-subagents` declaration, the plugin attempts to register its guard with the configured package. Known subagent tools are blocked if registration fails or no supported hook is found. A different active package copy, slash command or arbitrary extension can bypass this check. Treat child-agent confinement as best effort; it is not an OS sandbox.

## Scheduled agents

Agent approvals include protected folder boundaries. This update changes the approval fingerprint, so previously approved agents and pipelines need approval again before running. Pending changes tied to an earlier fingerprint cannot be applied under the new approval; review or discard them and run the agent again.

Each agent is a Markdown note in `Agents/`. Its instructions and frontmatter define its schedule, model, and optional folder limits. A chat-created agent saves the selected chat model and starts with the schedule shown in its draft. **Run now** applies permitted changes automatically by default. **Run preview** stages them for inspection.

Select **Agents** in the tab strip or type `/agents`. Use **Agents** to edit schedules, models, and permissions, **Review** for proposed changes, **History** for logs and undo, and **Trash** for recoverable runs. Select **Chat** to return to your conversation and draft.

Use **Run now** on an agent card to run it once, **Repeat** to pause or resume its schedule, and the gear to open its settings. The power icon pauses scheduled runs on this device. The adjacent icon enables all configured schedules when some are paused, or pauses them all when they're enabled. Manual runs remain available.

The **Agent attention** icon in Chat shows a red dot when something needs action. Select an item to fill in a prompt, or use its direct action, such as **Choose model**, **Review changes**, or allowing a folder that blocked a move. `/check-agents` and **What needs attention?** open the same menu. Pi can answer broader status questions using the read-only `obsidian_agent_status` tool when the Obsidian bridge is enabled. It reports metadata and counts without note bodies, diff contents, or log contents.

Use **New agent in chat** for an editable starter prompt, or **Create agent manually** to fill in the task, model, schedule, and permissions yourself. A new chat also offers starter prompts for working with notes and creating agents.

Use regular Chat for one-off vault requests such as summarizing a folder. While drafting an agent, select **Back to chat** to leave the draft. Chat also returns to regular mode when a draft is ready to save.

- **Permissions.** Agents inherit vault access by default. Creating notes and folders, moving notes, appending text, and adding tags apply automatically. Overwrites go to review. Deletion is blocked. Set vault-wide rules in **General → Agent permissions** or tighten them in the agent's gear menu. An empty custom folder list grants no access for that list. Turn on **Require agent approval** for one approval per unchanged agent. Scheduled agents run without a shell.
- **New folders.** Agents that inherit vault read permissions can see newly added folders on their next run. Use **General → Agent permissions → Reset agent read limits** to clear older read lists together. Exclusions and vault-wide limits still apply. An agent's instructions continue to control where it files notes.
- **Filing.** **File first** chooses the best available folder or a suitable fallback. Under **Filing threshold** in the agent's settings, choose **Best fit** to require a reasonable match or **File last** to move only clear misfiles.
- **Run from Chat.** Enter `/run-agent` to choose a saved agent or `/run-agent Agent name` to start it directly. Its schedule stays as configured.
- **Renaming notes.** An agent can sync the top heading with the new filename as part of an automatic rename. Other changes to existing text still follow the overwrite setting. Adjust **Sync note title** under **General → Agent permissions**.
- **Review.** Approve or deny an entire run from its row, or use the matching icons above the list for all pending runs. Open a diff to review individual changes. To request a revision, add feedback when denying a run or change. Replacements return to Review.
- **History.** Filter by agent or result and sort by time or agent. Open a run's changes to see what applied and undo it. The log picker lists retained runs and can copy the selected JSONL. Deleting a raw log preserves the run's review and undo record when it has one.
- **Cleanup.** Resolved runs and undo data go to **Trash** after 30 days and can be restored for another 30 days. The default log policy protects the newest 100 logs and expires older logs after 60 days. Set retention in **Trash** and choose **Clean up…** to preview the cutoff and affected runs. Pending reviews stay available.
- **Pipelines.** Define a `steps:` list in the agent note to run multiple agents in order. Each step keeps its own scope and model. [Agent file reference](docs/architecture/agents-reference.md)

## Vault boundary

Settings → General → **Vault boundary**:

- **Keep pi inside the vault** (on by default). The bundled extension checks every tool call before it runs. Any path argument (`path`, `file_path`, `from`, `to`, …) must resolve inside the vault or its scratch folder, after following symlinks and junctions. Anything else is blocked, and pi is told why. This applies to pi's built-in tools and to any extension or MCP tool that takes a path. Skill folders stay readable, because pi reads `SKILL.md` files with its `read` tool.
- **Scratch folder** (default `.pi-temp` in the vault). pi's `TEMP`/`TMP`/`TMPDIR` point here, so its temp files stay in the vault instead of the system temp folder. That covers temp files for long shell output, its extension compile cache, and anything its commands create. It gets a `.gitignore`, and Obsidian hides dot-folders. If you sync the vault with Syncthing or similar, consider excluding it.
- **Shell commands.** Choose **Command permissions** beside the attachment button in the chat entry box or in a shell approval prompt. The choice applies to this vault. A shell can reach anything your account can.
  - **Ask each time** (the default) shows every command for approval and flags paths outside the vault.
  - **Allow, ask for outside paths** runs commands without asking unless Pi detects an outside path.
  - **Block commands** blocks new shell calls while the live Obsidian bridge is enabled. It does not stop a command already running. Restart Pi to apply the setting when Obsidian tools are disabled.

Changes apply to the next command when Obsidian tools are enabled. If Pi started with shell tools off, restart it to turn those tools back on. With Obsidian tools disabled, restart Pi to apply a change.

This is a guard on pi's tools, not an operating-system sandbox. A shell command you approve runs with your permissions.

## Development

```powershell
npm install
npm run build     # type-check + bundle → main.js
npm test          # unit tests (models.json round-trip, discovery, error mapping, …)
npm run smoke -- system C:\path\to\folder-with-hello.md
npm run ext-test -- C:\path\to\folder-with-hello.md   # real pi + extension: refresh-models, bridge tools
npm run confine-test -- C:\path\to\vault-with-hello.md   # real pi + local model: vault boundary blocks outside paths
```

For automatic development updates, install the plugin in your test vault once, then put the vault's absolute path on a single line in `.obsidian-dev-vault` at the root of this checkout. `npm run dev` deploys while watching for source, manifest, or stylesheet changes. `npm run build` creates the production bundle without deploying it. The vault keeps its own `data.json`. Each distinct set of development build files gets a `-dev.h…` version in the vault.

To reload the plugin in an open test vault, enable [Hot Reload](https://github.com/pjeby/hot-reload) there and add an empty `.hotreload` file in `.obsidian/plugins/pi-copilot/`. For a release version bump, run `npm version patch --no-git-tag-version` to update the package, lockfile, manifest, and Obsidian compatibility table together.

## Layout

| Path | What it holds |
|---|---|
| `src/main.ts` | Plugin entry point: commands, views, scheduler wiring, the agent run queue, approval |
| `src/rpc.ts` | pi subprocess and JSONL framing (splits on LF only) |
| `src/runtime.ts` | Finds existing Pi and Node installations |
| `src/bridge.ts` | Localhost server that gives pi's extension access to Obsidian tools |
| `src/assets.ts` | Writes the bundled extension and skills out for pi |
| `src/modals.ts` | Replies for pi's extension dialogs |
| `src/settings.ts`, `src/settings/` | Tabbed settings: General, Models, Skills & tools |
| `src/models/` | Model servers: `models.json` editing, discovery and presets, health checks |
| `src/agents/` | Scheduled agents: agent files, schedules, policy, native tools, runner, pipelines, staging, apply, scheduler, run logs |
| `src/ui/` | Chat view, composer, transcript, agents panel, approval and review dialogs, run log, errors |
| `pi-ext/obsidian-bridge.ts` | The pi extension: Obsidian tools, agent run tools, vault guard, shell policy, tool budget |
| `skills/` | Bundled skills: Obsidian Markdown, vault navigator, vault organizer |
| `scripts/` | Manual headless checks (smoke, extension, vault boundary, agent runs) and test stubs |
| `test/` | Unit tests (`npm test`) and fixtures |
| `docs/` | Documentation, starting at `docs/README.md` |
| `manifest.json`, `versions.json`, `styles.css` | Plugin manifest, version table and styles |
| `esbuild.config.mjs`, `tsconfig.json`, `package.json` | Build, type-check and npm scripts |

`main.js` is built by `npm run build` and is not committed.

## Documentation

- [Documentation index](docs/README.md): where to start, by role.
- [Vision](docs/motivation/vision.md): why the project exists, its scope and status.
- [Architecture overview](docs/architecture/overview.md): how the plugin is put together.
- [Security model](docs/architecture/security-model.md): what is trusted, what is enforced (the vault boundary, approvals, staging), and the limits.
- [Agents reference](docs/architecture/agents-reference.md): agent files, schedules, tools, policy, pipelines and examples.
- [Development guide](docs/architecture/development.md): building, the test layers, npm scripts, the repository layout and known gaps.
- [Architecture decision records](docs/architecture/adr/README.md): why the main decisions were made.

## Acknowledgements

- [pi](https://pi.dev) by Earendil Works (MIT) is the agent this plugin hosts. The plugin doesn't bundle pi. It runs your separately installed copy, or a previous installation made by an older version of the plugin.
- The chat and settings UX is inspired by [Copilot for Obsidian](https://github.com/logancyang/obsidian-copilot) by Logan Yang. Copilot is AGPL-3.0. This plugin was written from scratch and contains none of Copilot's code. The resemblance is in interaction patterns only.
- Written by jccmak with the help of Claude (Anthropic).

Pi Scheduled Agents is an independent project. It isn't affiliated with or endorsed by Earendil Works (pi), Obsidian, Microsoft (Copilot), or Copilot for Obsidian. Their names are used only to describe what this plugin works with or was inspired by.

## License

[MIT](LICENSE) © 2026 jccmak

### Third-party notices

- The plugin bundles [diff](https://github.com/kpdecker/jsdiff) (jsdiff), used to stage changes to notes. Its BSD-3-Clause copyright and license terms are in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
