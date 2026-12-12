import * as fs from "fs";
import * as path from "path";
import { Notice, Setting } from "obsidian";
import { BUNDLED_SKILLS } from "../assets";
import { BRIDGE_TOOLS, BridgeTool } from "../bridge";
import type PiPlugin from "../main";

const TOOL_INFO: Record<BridgeTool, string> = {
	obsidian_search: "Find notes by title, alias, heading, tag or property",
	obsidian_links: "Outgoing links, backlinks, unresolved links",
	obsidian_tags: "Tag counts and notes by tag",
	obsidian_properties: "Read and safely edit frontmatter",
	obsidian_move: "Move or rename notes and update links",
	obsidian_create_note: "Create a note without overwriting an existing file",
	obsidian_create_file: "Create a text file without overwriting an existing file",
	obsidian_create_folder: "Create a vault folder",
	obsidian_append: "Append text to an existing note",
	obsidian_add_tags: "Add tags without removing existing tags",
	obsidian_delete_note: "Move a note to trash when permitted",
	obsidian_open: "Open a note in Obsidian for you",
	obsidian_context: "Active note, selection, open tabs, recent notes",
	obsidian_agent_status: "Read agent issues, approvals, pending reviews, and trash",
};

const AGENTS_TEMPLATE = `# Vault guide for pi

This is an Obsidian vault. Notes are Markdown with [[wikilinks]].

## Structure
<!-- Describe your folders, e.g.:
- Inbox/ — unsorted captures; triage weekly
- Projects/ — one note per active project
- Areas/ — ongoing responsibilities
- Resources/ — reference material
- Archive/ — finished or inactive
-->

## Conventions
<!-- e.g. note titles in sentence case; daily notes in Daily/YYYY-MM-DD.md; tags are lowercase and nested like #area/topic; every note has a \`type\` property. -->

## Rules for pi
- Move or rename notes only with the obsidian_move tool so links stay intact.
- Ask before restructuring more than a handful of notes.
- Never delete notes; move them to Archive/ instead.
`;

function openPath(p: string): void {
	const shell = (window as any).require?.("electron")?.shell;
	if (shell?.openPath) void shell.openPath(p);
	else new Notice(p);
}

export function renderSkillsTab(el: HTMLElement, plugin: PiPlugin, rerender: () => void): void {
	const s = plugin.settings;
	const save = async (restartHint = true) => {
		await plugin.saveSettings();
		if (restartHint && plugin.client.running) new Notice("Saved. Restart pi to apply.");
	};

	// ---------------------------------------------------------- Obsidian tools
	new Setting(el).setName("Chat permissions").setHeading();
	el.createDiv({
		cls: "setting-item-description",
		text: "These permissions apply to chat sessions. Scheduled agents have separate folder limits under Agent permissions.",
	});
	new Setting(el).setName("Obsidian tools").setHeading();
	new Setting(el).setName("Enable Obsidian tools").addToggle((t) =>
		t.setValue(s.bridgeEnabled).onChange(async (v) => {
			s.bridgeEnabled = v;
			await save();
			rerender();
		}),
	);
	if (s.bridgeEnabled) {
		new Setting(el)
			.setName("Confirm vault changes")
			.setDesc("Ask before pi moves/renames notes or edits properties through these tools.")
			.addToggle((t) =>
				t.setValue(s.confirmVaultChanges).onChange(async (v) => {
					s.confirmVaultChanges = v;
					await save(false); // read live by the bridge
				}),
			);
		const grid = el.createDiv({ cls: "pi-tool-grid" });
		for (const tool of BRIDGE_TOOLS) {
			new Setting(grid)
				.setName(tool)
				.setDesc(TOOL_INFO[tool])
				.addToggle((t) =>
					t.setValue(!s.disabledTools.includes(tool)).onChange(async (v) => {
						s.disabledTools = v ? s.disabledTools.filter((x) => x !== tool) : [...s.disabledTools, tool];
						await save();
					}),
				);
		}
	}

	// ---------------------------------------------------------- bundled skills
	new Setting(el).setName("Built-in skills").setHeading();
	el.createDiv({ cls: "setting-item-description", text: "pi loads a skill's instructions when a task calls for it. You can also run one directly with /skill:name." });
	for (const [name, info] of Object.entries(BUNDLED_SKILLS)) {
		new Setting(el)
			.setName(name)
			.setDesc(info.summary)
			.addToggle((t) =>
				t.setValue(!s.disabledSkills.includes(name)).onChange(async (v) => {
					s.disabledSkills = v ? s.disabledSkills.filter((x) => x !== name) : [...s.disabledSkills, name];
					await save();
				}),
			);
	}

	// ---------------------------------------------------------- vault resources
	new Setting(el).setName("Your skills, prompts and extensions").setHeading();
	const vaultPi = path.join(plugin.vaultPath, ".pi");
	new Setting(el)
		.setName("Trust this vault's .pi folder")
		.setDesc(
			"Load trust-gated skills, prompt templates, extensions and settings from .pi/ inside this vault. When off, Pi is started with --no-approve; context files and explicitly passed extensions have separate behavior. Extensions run code with your permissions — only enable for a vault you control.",
		)
		.addToggle((t) =>
			t.setValue(s.trustVaultPi).onChange(async (v) => {
				s.trustVaultPi = v;
				await save();
			}),
		);
	new Setting(el)
		.setName("Folders")
		.setDesc("Vault skills go in .pi/skills/<name>/SKILL.md, prompt templates in .pi/prompts/*.md. Your personal ones live in ~/.pi/agent.")
		.addButton((b) =>
			b.setButtonText("Open vault .pi/skills").onClick(() => {
				const dir = path.join(vaultPi, "skills");
				fs.mkdirSync(dir, { recursive: true });
				openPath(dir);
			}),
		)
		.addButton((b) => b.setButtonText("Open ~/.pi/agent").onClick(() => openPath(plugin.piConfig.dir)));

	const agentsPath = path.join(plugin.vaultPath, "AGENTS.md");
	new Setting(el)
		.setName("Vault guide (AGENTS.md)")
		.setDesc("pi always reads AGENTS.md at the vault root. Describe your folders and conventions there so pi organises things your way.")
		.addButton((b) =>
			b.setButtonText(fs.existsSync(agentsPath) ? "Open" : "Create starter").onClick(async () => {
				if (!fs.existsSync(agentsPath)) await plugin.app.vault.create("AGENTS.md", AGENTS_TEMPLATE);
				await plugin.app.workspace.openLinkText("AGENTS.md", "", true);
			}),
		);

	const listEl = el.createDiv({ cls: "pi-resource-list" });
	const renderResources = async () => {
		listEl.empty();
		if (!plugin.client.running) {
			listEl.createDiv({ cls: "pi-muted", text: "Open the chat to see what pi has loaded." });
			return;
		}
		const { commands } = await plugin.client.request("get_commands").catch(() => ({ commands: [] }));
		const groups: Record<string, any[]> = {};
		for (const c of commands as any[]) {
			if (c.name === "obsidian-refresh-models") continue;
			const scope = c.sourceInfo?.path?.includes(path.join(".obsidian-pi", "assets")) ? "built-in" : c.sourceInfo?.scope ?? "other";
			(groups[`${c.source} · ${scope}`] ??= []).push(c);
		}
		if (!Object.keys(groups).length) listEl.createDiv({ cls: "pi-muted", text: "Nothing loaded besides the built-ins." });
		for (const [group, items] of Object.entries(groups).sort()) {
			listEl.createDiv({ cls: "pi-section-label", text: group });
			for (const c of items) {
				const row = listEl.createDiv({ cls: "pi-resource-row" });
				row.createSpan({ cls: "pi-resource-name", text: "/" + c.name });
				if (c.description) row.createSpan({ cls: "pi-muted", text: c.description });
				row.title = c.sourceInfo?.path ?? "";
			}
		}
	};
	new Setting(el).setName("Loaded right now").addExtraButton((b) => b.setIcon("refresh-cw").setTooltip("Refresh").onClick(renderResources));
	el.appendChild(listEl);
	void renderResources();

	new Setting(el).setName("pi packages").setDesc("Manage pi packages separately using pi. Packages can run code with your permissions.");
}
