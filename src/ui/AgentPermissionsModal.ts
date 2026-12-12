import { Modal, Setting, TFile } from "obsidian";
import type PiPlugin from "../main";
import { folderList, type AgentSpec } from "../agents/agentFile";

export function openAgentPermissions(plugin: PiPlugin, file: TFile, spec: AgentSpec, suggestedWriteFolder?: string): void {
	const { app } = plugin;
	const keys = ["reads", "writes", "exclude", "filing_threshold"] as const;
	const snapshot = JSON.stringify(keys.map((key) => spec.raw[key]));
	const addSuggestion = !!suggestedWriteFolder && !spec.writes.includes("");
	const suggestedFolder = suggestedWriteFolder?.replace(/[\\/]+$/, "");
	const initialWrites = addSuggestion && suggestedFolder && !spec.writes.includes(suggestedFolder)
		? [...spec.writes, suggestedFolder]
		: spec.writes;
	new (class extends Modal {
		onOpen(): void {
			const { contentEl } = this;
			this.titleEl.setText(`${file.basename} permissions`);
			const field = (label: string, values: string[]) => {
				const text = contentEl.createEl("label", { text: label });
				const input = text.createEl("textarea", { cls: "pi-agent-permission-folders", attr: { rows: "2" } });
				input.value = values.join("\n");
				return input;
			};
			if (addSuggestion && suggestedFolder) contentEl.createEl("p", { text: `Review write access for ${suggestedFolder}/` });
			contentEl.createEl("p", { text: "Vault permissions also apply. Enter one folder or path per line." });
			const reads = field("Read folders", spec.reads ?? []);
			let readAll = spec.reads === null;
			reads.disabled = readAll;
			new Setting(contentEl).setName("Read all allowed folders").addToggle((toggle) => toggle.setValue(readAll).onChange((value) => {
				readAll = value;
				reads.disabled = value;
			}));
			const writes = field("Write folders", initialWrites);
			let writeAll = spec.writes.includes("");
			writes.disabled = writeAll;
			new Setting(contentEl).setName("Write to all allowed folders").addToggle((toggle) => toggle.setValue(writeAll).onChange((value) => {
				writeAll = value;
				writes.disabled = value;
			}));
			const excluded = field("Excluded paths", spec.exclude);
			let filingThreshold = spec.filingThreshold;
			const editFiling = !addSuggestion && spec.tools.includes("propose_move");
			if (editFiling) {
				new Setting(contentEl).setName("Filing threshold").setDesc("How much evidence to require before choosing a folder.").addDropdown((dropdown) => dropdown
					.addOption("file-first", "File first")
					.addOption("best-fit", "Best fit")
					.addOption("file-last", "File last")
					.setValue(filingThreshold)
					.onChange((value) => { filingThreshold = value === "file-last" || value === "best-fit" ? value : "file-first"; }));
			}
			if (spec.output) contentEl.createEl("p", { text: `Declared output: ${spec.output}. Vault write limits still apply.` });
			const feedback = contentEl.createDiv({ cls: "pi-agents-warn", attr: { role: "status" } });
			new Setting(contentEl)
				.addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
				.addButton((button) => button.setButtonText(addSuggestion ? "Save" : "Save permissions").setCta().onClick(async () => {
					const errors: string[] = [];
					const parse = (key: string, input: HTMLTextAreaElement) => folderList(key, input.value.split("\n").map((path) => path.trim()).filter(Boolean), errors) ?? [];
					const nextReads = readAll ? undefined : parse("reads", reads);
					const nextWrites = writeAll ? undefined : parse("writes", writes);
					const nextExcluded = parse("exclude", excluded);
					if (errors.length) { feedback.setText(errors.join(" ")); return; }
					button.setDisabled(true);
					try {
						await app.fileManager.processFrontMatter(file, (fm) => {
							if (JSON.stringify(keys.map((key) => fm[key])) !== snapshot) throw new Error("Permissions changed in the agent note. Reopen this dialog to edit them.");
							if (nextReads) fm.reads = nextReads;
							else delete fm.reads;
							if (nextWrites) fm.writes = nextWrites;
							else delete fm.writes;
							fm.exclude = nextExcluded;
							if (editFiling) {
								if (filingThreshold === "file-first") delete fm.filing_threshold;
								else fm.filing_threshold = filingThreshold;
							}
						});
						plugin.agentsChanged();
						this.close();
					} catch (error) {
						feedback.setText(error instanceof Error ? error.message : String(error));
						button.setDisabled(false);
					}
				}));
		}
		onClose(): void { this.contentEl.empty(); }
	})(app).open();
}
