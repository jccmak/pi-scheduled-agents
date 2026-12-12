import { App, Notice, PluginSettingTab, Setting, setIcon } from "obsidian";
import type PiPlugin from "./main";
import {
	DEFAULT_MANAGED_DIR,
	openInTerminal,
	PiSource,
	resolveLaunch,
	SHELL_POLICY_LABELS,
	terminalCommand,
	type ShellPolicy,
} from "./runtime";
import { renderModelsTab } from "./settings/modelsTab";
import { renderSkillsTab } from "./settings/skillsTab";
import { CHANGE_OPERATION_LABELS, type ChangeOperation, type ChangePermission } from "./agents/changePermissions";

type TabId = "general" | "models" | "skills" | "advanced";
const TABS: Array<{ id: TabId; label: string; icon: string }> = [
	{ id: "general", label: "General", icon: "settings" },
	{ id: "models", label: "Models", icon: "cpu" },
	{ id: "skills", label: "Skills & tools", icon: "wand-2" },
	{ id: "advanced", label: "Advanced", icon: "sliders-horizontal" },
];

export class PiSettingTab extends PluginSettingTab {
	private tab: TabId = "general";

	constructor(
		app: App,
		private plugin: PiPlugin,
	) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		containerEl.addClass("pi-settings");

		const bar = containerEl.createDiv({ cls: "pi-settings-tabs" });
		for (const t of TABS) {
			const b = bar.createDiv({ cls: "pi-settings-tab" + (t.id === this.tab ? " is-active" : "") });
			setIcon(b.createSpan({ cls: "pi-settings-tab-icon" }), t.icon);
			b.createSpan({ text: t.label });
			b.onclick = () => {
				this.tab = t.id;
				this.display();
			};
		}
		const body = containerEl.createDiv({ cls: "pi-settings-body" });
		const rerender = () => this.display();
		switch (this.tab) {
			case "general":
				this.renderGeneral(body);
				break;
			case "models":
				renderModelsTab(body, this.plugin, rerender);
				break;
			case "skills":
				renderSkillsTab(body, this.plugin, rerender);
				break;
			case "advanced":
				this.renderAdvanced(body);
				break;
		}
	}

	private renderGeneral(el: HTMLElement): void {
		const s = this.plugin.settings;
		const save = () => this.plugin.saveSettings();

		// ------------------------------------------------------------ agent status
		const card = el.createDiv({ cls: "pi-provider-card pi-agent-card" });
		const head = card.createDiv({ cls: "pi-provider-head" });
		setIcon(head.createSpan({ cls: "pi-provider-icon" }), "bot");
		const title = head.createDiv({ cls: "pi-provider-title" });
		title.createDiv({ cls: "pi-provider-name", text: "pi coding agent" });
		const pathLine = title.createDiv({ cls: "pi-provider-url", text: "Checking…" });
		const pill = head.createSpan({ cls: "pi-pill pi-pill-checking", text: "Checking…" });
		void resolveLaunch(s).then(
			(spec) => {
				pathLine.setText(spec.describe);
				pill.className = "pi-pill pi-pill-up";
				pill.setText(this.plugin.client.running ? "Running" : "Ready");
			},
			(e) => {
				pathLine.setText((e as Error).message);
				pill.className = "pi-pill pi-pill-down";
				pill.setText("Not set up");
			},
		);

		new Setting(el)
			.setName("Guided setup")
			.setDesc("Find an existing pi installation, select a local model server, and test the first reply.")
			.addButton((b) =>
				b.setButtonText("Open setup").onClick(async () => {
					(this.app as any).setting?.close();
					(await this.plugin.activateView())?.showSetup();
				}),
			);

		new Setting(el)
			.setName("Which pi to use")
			.setDesc("Auto uses pi from your PATH if found, otherwise a previous self-contained installation.")
			.addDropdown((d) =>
				d
					.addOptions({ auto: "Auto", system: "My installed pi", managed: "Previous self-contained installation" })
					.setValue(s.piSource)
					.onChange(async (v) => {
						s.piSource = v as PiSource;
						await save();
						this.display();
					}),
			);

		if (s.piSource !== "managed") {
			new Setting(el)
				.setName("pi path")
				.setDesc("Optional. The pi executable, npm shim, or cli.js. Empty = search PATH.")
				.addText((t) =>
					t
						.setPlaceholder("auto-detect")
						.setValue(s.piPath)
						.onChange(async (v) => {
							s.piPath = v.trim();
							await save();
						}),
				);
			new Setting(el)
				.setName("Node.js path")
				.setDesc("Optional. Node 22.19+ for an npm-installed pi. Empty = search PATH.")
				.addText((t) =>
					t
						.setPlaceholder("auto-detect")
						.setValue(s.nodePath)
						.onChange(async (v) => {
							s.nodePath = v.trim();
							await save();
						}),
				);
		}

		new Setting(el)
			.setName("Cloud providers")
			.setDesc("For hosted models, log in once from a terminal: run pi and use /login, or `pi auth login <provider>`. Local servers are set up under Models.")
			.addButton((b) =>
				b.setButtonText("Copy command").onClick(async () => {
					try {
						await navigator.clipboard.writeText(terminalCommand(await resolveLaunch(s)));
						new Notice("Command copied.");
					} catch (e) {
						new Notice((e as Error).message);
					}
				}),
			)
			.addButton((b) =>
				b.setButtonText("Open terminal").onClick(async () => {
					try {
						if (!openInTerminal(await resolveLaunch(s), [], this.plugin.vaultPath)) throw new Error("Couldn't open a terminal.");
					} catch (e) {
						new Notice((e as Error).message);
					}
				}),
			);

		// ------------------------------------------------------------ chat behaviour
		// ------------------------------------------------------------ vault boundary
		new Setting(el).setName("Vault boundary").setHeading();
		const restartHint = async () => {
			await save();
			if (this.plugin.client.running) new Notice("Saved. Restart pi to apply.");
		};
		new Setting(el)
			.setName("Keep pi inside the vault")
			.setDesc("Blocks pi's file tools from reading or changing anything outside this vault and its scratch folder. Skill folders stay readable so skills keep working.")
			.addToggle((t) =>
				t.setValue(s.confineToVault).onChange(async (v) => {
					s.confineToVault = v;
					await restartHint();
				}),
			);
		new Setting(el)
			.setName("Scratch folder")
			.setDesc(
				"Where pi keeps temporary files, instead of your system's temp folder. A relative path is inside the vault; dot-folders don't show in Obsidian. If you sync the vault with Syncthing or similar, you may want to exclude it.",
			)
			.addText((t) =>
				t
					.setPlaceholder(".pi-temp")
					.setValue(s.scratchDir)
					.onChange(async (v) => {
						s.scratchDir = v.trim() || ".pi-temp";
						await restartHint();
					}),
			);
		new Setting(el)
			.setName("Shell commands")
			.setDesc("Also available under Command permissions in Chat. A shell can reach outside the vault. Allow still asks about detected outside paths.")
			.addDropdown((d) =>
				d
					.addOptions(SHELL_POLICY_LABELS)
					.setValue(s.shellPolicy)
					.onChange(async (v) => {
						try {
							await this.plugin.setShellPolicy(v as ShellPolicy);
							if (this.plugin.shellPolicyNeedsRestart()) new Notice("Restart Pi to apply this change.");
						} catch {
							d.setValue(s.shellPolicy);
							new Notice("Couldn't save command permissions.");
						}
					}),
			);

		new Setting(el).setName("Chat").setHeading();
		new Setting(el)
			.setName("Send with")
			.addDropdown((d) =>
				d
					.addOptions({ enter: "Enter (Shift+Enter for newline)", "mod-enter": "Ctrl/Cmd+Enter (Enter for newline)" })
					.setValue(s.sendShortcut)
					.onChange(async (v) => {
						s.sendShortcut = v as typeof s.sendShortcut;
						await save();
					}),
			);
		new Setting(el)
			.setName("Attach active note")
			.setDesc("Each message tells pi which note you have open. pi reads it only if it needs to.")
			.addToggle((t) =>
				t.setValue(s.includeActiveNote).onChange(async (v) => {
					s.includeActiveNote = v;
					await save();
				}),
			);
		new Setting(el)
			.setName("Continue last chat on start")
			.setDesc("Resume the most recent pi session for this vault instead of starting fresh.")
			.addToggle((t) =>
				t.setValue(s.continueSession).onChange(async (v) => {
					s.continueSession = v;
					await save();
				}),
			);

		// ------------------------------------------------------------ agents
		new Setting(el).setName("Agents").setHeading();
		new Setting(el).setName("Agent permissions").setHeading();
		new Setting(el).setName("Require agent approval")
			.setDesc("Ask once before running a new or changed agent on this device. Your change permissions still apply.")
			.addToggle((toggle) => toggle.setValue(s.requireAgentApproval).onChange(async (value) => {
				s.requireAgentApproval = value;
				await save();
				this.plugin.agentsChanged();
			}));
		for (const [operation, label] of Object.entries(CHANGE_OPERATION_LABELS) as [ChangeOperation, string][]) {
			new Setting(el).setName(label).addDropdown((dropdown) => dropdown
				.addOption("auto", "Allow automatically").addOption("review", "Ask or review").addOption("blocked", "Block")
				.setValue(this.plugin.changePermissionFor(operation)).onChange(async (value) => {
					s.changePermissions = { ...s.changePermissions, [operation]: value as ChangePermission };
					await save();
					this.plugin.agentsChanged();
				}));
		}
		const folders = (value: string[] | null | undefined) => (value ?? []).join("\n");
		const parseFolders = (value: string): string[] | null => {
			const entries = value.split(/[\n,]/).map((v) => v.trim().replace(/^\/+|\/+$/g, "")).filter(Boolean);
			return entries.length ? [...new Set(entries)] : null;
		};
		new Setting(el).setName("Allowed read folders").setDesc("Blank inherits each agent's read scope. Otherwise, agents can only read within these folders.")
			.addTextArea((t) => { t.setValue(folders(s.agentReadFolders)).onChange(async (v) => { s.agentReadFolders = parseFolders(v); await save(); }); t.inputEl.rows = 2; });
		new Setting(el).setName("Reset agent read limits").setDesc("Clear saved read lists so existing agents use vault permissions, including new folders.")
			.addButton((button) => button.setButtonText("Review and reset").onClick(async () => {
				button.setDisabled(true);
				try { await this.plugin.resetAgentReadLimits(); }
				catch (error) { new Notice(`Couldn't reset agent read limits: ${(error as Error).message}`); }
				finally { button.setDisabled(false); }
			}));
		new Setting(el).setName("Allowed write folders").setDesc("Blank inherits each agent's write scope. Otherwise, agents can only propose changes within these folders.")
			.addTextArea((t) => { t.setValue(folders(s.agentWriteFolders)).onChange(async (v) => { s.agentWriteFolders = parseFolders(v); await save(); }); t.inputEl.rows = 2; });
		new Setting(el).setName("Blocked paths").setDesc("Always denied to agents, including declared outputs. One folder or path per line.")
			.addTextArea((t) => { t.setValue(folders(s.agentBlockedPaths)).onChange(async (v) => { s.agentBlockedPaths = parseFolders(v) ?? []; await save(); }); t.inputEl.rows = 2; });
		new Setting(el)
			.setName("Agents folder")
			.setDesc(
				`Agent files live here. Each is a note whose frontmatter sets its model, schedule and folders. Proposed changes are staged in ${this.plugin.agentsFolder}/Staged/ for you to review.`,
			)
			.addText((t) =>
				t
					.setPlaceholder("Agents")
					.setValue(s.agentsFolder)
					.onChange(async (v) => {
						s.agentsFolder = v.trim().replace(/^\/+|\/+$/g, "");
						await save();
					}),
			);
		new Setting(el)
			.setName("Example agents")
			.setDesc("Adds two starter agents to the agents folder. Existing files are left alone.")
			.addButton((b) =>
				b.setButtonText("Create examples").onClick(async () => {
					await this.plugin.createExampleAgents();
				}),
			);
		new Setting(el)
			.setName("Run scheduled agents on this device")
			.setDesc(
				"Runs agents on their schedule while Obsidian is open. Stored on this device only, so a synced vault doesn't run each job on every device.",
			)
			.addToggle((t) =>
				t.setValue(this.plugin.scheduledOnDevice()).onChange((v) => this.plugin.setScheduledOnDevice(v)),
			);
	}

	private renderAdvanced(el: HTMLElement): void {
		const s = this.plugin.settings;
		const save = () => this.plugin.saveSettings();
		new Setting(el)
			.setName("Assets and previous installation folder")
			.setDesc("Holds bundled extensions and skills and any previous managed installation. Keep it outside your vault.")
			.addText((t) =>
				t
					.setPlaceholder(DEFAULT_MANAGED_DIR)
					.setValue(s.managedDir)
					.onChange(async (v) => {
						s.managedDir = v.trim() || DEFAULT_MANAGED_DIR;
						await save();
					}),
			);
		new Setting(el)
			.setName("Extra arguments")
			.setDesc("Appended to the pi command line, e.g. --thinking low --no-mcp.")
			.addText((t) =>
				t.setValue(s.extraArgs).onChange(async (v) => {
					s.extraArgs = v;
					await save();
				}),
			);
		new Setting(el)
			.setName("Environment variables")
			.setDesc("One KEY=VALUE per line. Stored in this plugin's data.json inside your vault — avoid secrets if the vault is shared. PI_OFFLINE=1 and PI_TELEMETRY=0 are enforced for Pi.")
			.addTextArea((t) => {
				t.setPlaceholder("KEY=VALUE")
					.setValue(s.env)
					.onChange(async (v) => {
						s.env = v;
						await save();
					});
				t.inputEl.rows = 4;
				t.inputEl.addClass("pi-settings-env");
			});
		new Setting(el).setName("Apply").setDesc("Most changes here need pi to restart.").addButton((b) =>
			b
				.setButtonText("Restart pi")
				.setCta()
				.onClick(async () => {
					await this.plugin.restart();
					new Notice("pi restarted.");
				}),
		);
	}
}
