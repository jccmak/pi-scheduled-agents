import { Modal, Setting, TFile } from "obsidian";
import type PiPlugin from "../main";
import { CHANGE_OPERATION_LABELS, effectiveChangePermission, type ChangeOperation, type ChangePermission } from "../agents/changePermissions";
import { folderList, type AgentSpec } from "../agents/agentFile";
import { describeSchedule, nextRun, parseSchedule } from "../agents/schedule";

const operations: ChangeOperation[] = ["create", "folder", "move", "append", "tags", "title", "overwrite", "delete"];
const modes = ["staged", "auto", "auto-drafts"] as const;
const permissionLabel: Record<ChangePermission, string> = { auto: "Automatic", review: "Review", blocked: "Blocked" };

export function openAgentSettings(plugin: PiPlugin, file: TFile, spec: AgentSpec, options: { onSetup?: () => void } = {}): void {
	const { app } = plugin;
	const keys = ["schedule", "model", "reads", "writes", "exclude", "filing_threshold", "apply", "change_permissions"] as const;
	const snapshot = JSON.stringify(keys.map((key) => spec.raw[key]));
	const sourcePath = file.path;
	const configured = (): Array<{ id: string; label: string }> => Object.entries(plugin.piConfig.readModels().providers ?? [])
		.flatMap(([provider, entry]) => (entry.models ?? []).map((model) => ({ id: `${provider}/${model.id}`, label: `${model.name ?? model.id} · ${provider}` })))
		.filter((model) => !!plugin.piConfig.resolveDestination(model.id));
	new (class extends Modal {
		onOpen(): void {
			this.titleEl.setText(`Agent settings · ${file.basename}`);
			const { contentEl } = this;
			contentEl.addClass("pi-agent-settings");
			const section = (title: string) => contentEl.createEl("h3", { cls: "pi-agent-settings-section", text: title });
			section("Schedule");
			const schedule = contentEl.createEl("input", { type: "text", cls: "pi-agent-settings-schedule", attr: { "aria-label": "Schedule" } });
			schedule.value = spec.schedule;
			const preview = contentEl.createDiv({ cls: "pi-muted", attr: { role: "status", "aria-live": "polite" } });
			const updatePreview = () => {
				const parsed = parseSchedule(schedule.value);
				if ("error" in parsed) { preview.setText(parsed.error); saveButton?.setDisabled(true); return; }
				const due = nextRun(parsed.schedule, new Date());
				preview.setText(due ? `${describeSchedule(parsed.schedule)} · Next: ${due.toLocaleString()}` : "Manual · runs when you choose Run now.");
				saveButton?.setDisabled(false);
			};
			schedule.oninput = updatePreview;
			section("Model");
			const model = contentEl.createEl("select", { attr: { "aria-label": "Model" } });
			model.createEl("option", { value: "", text: "Vault default" });
			let modelOptions: Array<{ id: string; label: string }> = [];
			try {
				modelOptions = configured();
				for (const item of modelOptions) model.createEl("option", { value: item.id, text: item.label });
			} catch { contentEl.createDiv({ cls: "pi-muted", text: "Configured models could not be loaded." }); }
			if (spec.model && !modelOptions.some((entry) => entry.id === spec.model)) {
				model.createEl("option", { value: spec.model, text: `${spec.model} · unavailable` });
			}
			model.value = spec.model ?? "";
			model.hidden = spec.steps.length > 0;
			if (spec.steps.length) {
				contentEl.createDiv({ cls: "pi-muted", text: "Each step uses its own model." });
				const steps = contentEl.createEl("ol");
				for (const step of spec.steps) steps.createEl("li", { text: step });
			} else if (!modelOptions.length) {
				const models = contentEl.createDiv({ cls: "pi-muted" });
				models.setText("Connect a local model before choosing one for this agent.");
				const setup = contentEl.createEl("button", { text: "Connect a model" });
				setup.onclick = () => { this.close(); (options.onSetup ?? (() => void plugin.activateView().then((view) => view?.showSetup())))(); };
			}
			section("Folder permissions");
			const limits = (paths: string[] | null | undefined, empty: string, all = "All folders") => paths == null ? all : paths.join(", ") || empty;
			contentEl.createEl("p", { cls: "pi-muted", text: spec.steps.length ? "Pipeline steps use their own folder and operation rules." : "One path per line. An empty custom list grants no folder access." });
			if (!spec.steps.length) {
				contentEl.createDiv({ cls: "pi-muted", text: `Vault read: ${limits(plugin.settings.agentReadFolders, "None")} · Write: ${limits(plugin.settings.agentWriteFolders, "None")} · Blocked: ${limits(plugin.settings.agentBlockedPaths, "None", "None")}` });
			}
			const field = (label: string, values: string[]) => {
				const wrapper = contentEl.createEl("label", { cls: "pi-agent-settings-field", text: label });
				wrapper.hidden = spec.steps.length > 0;
				const input = wrapper.createEl("textarea", { cls: "pi-agent-permission-folders", attr: { rows: "2" } });
				input.value = values.join("\n");
				return input;
			};
			const scope = (label: string, folders: string[] | null) => {
				const option = contentEl.createEl("label", { cls: "pi-agent-settings-inherit" });
				option.hidden = spec.steps.length > 0;
				const inherit = option.createEl("input", { type: "checkbox" });
				option.createSpan({ text: `Use vault ${label.toLowerCase()} limits` });
				inherit.checked = folders === null;
				const input = field(`${label} folders`, folders ?? []);
				const update = () => { input.disabled = inherit.checked; };
				inherit.onchange = update;
				update();
				return { input, inherit };
			};
			const reads = scope("Read", spec.reads);
			const writes = scope("Write", spec.writes.includes("") ? null : spec.writes);
			const excluded = field("Excluded paths", spec.exclude);
			section("Write permissions");
			let applyMode: AgentSpec["apply"] = spec.apply;
			new Setting(contentEl).setName("Apply mode").setDesc("Automatic mode still follows each operation rule and vault limit.").addDropdown((dd) => dd
				.addOption("staged", "Stage for review").addOption("auto", "Automatic").addOption("auto-drafts", "New notes only").setValue(spec.apply).onChange((v) => { applyMode = modes.includes(v as typeof modes[number]) ? v as AgentSpec["apply"] : "staged"; }));
			let filingThreshold = spec.filingThreshold;
			if (!spec.steps.length && spec.tools.includes("propose_move")) new Setting(contentEl).setName("Filing threshold").setDesc("How much evidence to require before choosing a folder.").addDropdown((dd) => dd
				.addOption("file-first", "File first").addOption("best-fit", "Best fit").addOption("file-last", "File last").setValue(spec.filingThreshold).onChange((v) => { filingThreshold = v === "best-fit" || v === "file-last" ? v : "file-first"; }));
			const rules = contentEl.createEl("details", { cls: "pi-agent-settings-rules" });
			rules.hidden = spec.steps.length > 0;
			rules.createEl("summary", { text: "Operation rules" });
			const ruleRows: Array<{ operation: ChangeOperation; select: HTMLSelectElement }> = [];
			const overrides = spec.changePermissions;
			for (const operation of spec.steps.length ? [] : operations) {
				const row = rules.createDiv({ cls: "pi-agent-settings-operation" });
				row.createEl("span", { text: CHANGE_OPERATION_LABELS[operation] });
				const select = row.createEl("select", { attr: { "aria-label": `${CHANGE_OPERATION_LABELS[operation]} rule` } });
				select.createEl("option", { value: "", text: "Inherit vault rule" });
				for (const rule of ["auto", "review", "blocked"] as const) select.createEl("option", { value: rule, text: permissionLabel[rule] });
				select.value = overrides[operation] ?? "";
				const effective = row.createEl("small", { cls: "pi-agent-settings-effective" });
				const update = () => {
					const vaultValue = plugin.changePermissionFor(operation);
					const candidate = select.value as ChangePermission | "";
					const eff = effectiveChangePermission(plugin.settings.changePermissions, candidate ? { [operation]: candidate } : undefined, operation);
					effective.setText(`Effective: ${permissionLabel[eff]} · vault: ${permissionLabel[vaultValue]}`);
					for (const option of Array.from(select.options)) {
						const rule = option.value as ChangePermission | "";
						option.disabled = !!rule && rule !== candidate && effectiveChangePermission(plugin.settings.changePermissions, { [operation]: rule }, operation) !== rule;
					}
				};
				select.onchange = update;
				update();
				ruleRows.push({ operation, select });
			}
			rules.createEl("p", { cls: "pi-muted", text: "Agent rules can tighten vault rules." });
			const feedback = contentEl.createDiv({ cls: "pi-agents-warn", attr: { role: "status" } });
			const actions = contentEl.createDiv({ cls: "pi-agent-settings-actions" });
			let saveButton: import("obsidian").ButtonComponent | undefined;
			new Setting(actions).addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
				.addButton((b) => b.setButtonText("Save settings").setCta().onClick(async () => {
					saveButton = b;
					const errors: string[] = [];
					const parse = (key: string, input: HTMLTextAreaElement) => folderList(key, input.value.split("\n").map((v) => v.trim()).filter(Boolean), errors) ?? [];
					const nextReads = reads.inherit.checked ? null : parse("reads", reads.input);
					const nextWrites = writes.inherit.checked ? null : parse("writes", writes.input);
					const nextExclude = parse("exclude", excluded);
					const parsedSchedule = parseSchedule(schedule.value);
					if ("error" in parsedSchedule) errors.push(parsedSchedule.error);
					if (errors.length) { feedback.setText(errors.join(" ")); return; }
					b.setDisabled(true);
					try {
						await app.fileManager.processFrontMatter(file, (fm) => {
							if (file.path !== sourcePath || JSON.stringify(keys.map((key) => fm[key])) !== snapshot) throw new Error("Agent settings changed in the note. Reopen this dialog to edit them.");
							const nextSchedule = schedule.value.trim() || "manual";
							if (nextSchedule !== spec.schedule) fm.schedule = nextSchedule;
							if (applyMode !== spec.apply) fm.apply = applyMode;
							if (spec.steps.length) return;
							if (model.value !== (spec.model ?? "")) {
								if (model.value) fm.model = model.value; else delete fm.model;
							}
							const saveFolders = (key: "reads" | "writes" | "exclude", before: string[] | null, after: string[] | null) => {
								if (JSON.stringify(before) === JSON.stringify(after)) return;
								if (after === null) delete fm[key]; else fm[key] = after;
							};
							saveFolders("reads", spec.reads, nextReads);
							saveFolders("writes", spec.writes.includes("") ? null : spec.writes, nextWrites);
							saveFolders("exclude", spec.exclude, nextExclude);
							if (filingThreshold !== spec.filingThreshold) fm.filing_threshold = filingThreshold;
							const nextRules: Record<string, string> = {};
							for (const { operation, select } of ruleRows) if (select.value) nextRules[operation] = select.value;
							if (JSON.stringify(nextRules) !== JSON.stringify(overrides)) {
								if (Object.keys(nextRules).length) fm.change_permissions = nextRules; else delete fm.change_permissions;
							}
						});
						plugin.agentsChanged();
						this.close();
					} catch (error) { feedback.setText(error instanceof Error ? error.message : String(error)); b.setDisabled(false); }
				}));
			updatePreview();
			section("Delete agent");
			const deleteZone = contentEl.createDiv({ cls: "pi-agent-settings-delete" });
			const deleteButton = deleteZone.createEl("button", { text: "Delete agent…" });
			deleteButton.disabled = plugin.isAgentBusy(sourcePath);
			if (deleteButton.disabled) deleteZone.createEl("small", { text: "This agent is queued or running." });
			deleteButton.onclick = async () => {
				let originalText: string;
				try { originalText = await app.vault.read(file); }
				catch { feedback.setText("The agent note is unavailable."); return; }
				const confirm = new Modal(app);
				confirm.titleEl.setText(`Delete ${file.basename}?`);
				confirm.contentEl.createEl("p", { text: "Move this agent note to Obsidian Trash? Past logs and pending reviews will remain." });
				const name = confirm.contentEl.createEl("input", { type: "text", attr: { placeholder: file.basename, "aria-label": "Agent name confirmation" } });
				const status = confirm.contentEl.createDiv({ cls: "pi-agents-warn", attr: { role: "status" } });
				new Setting(confirm.contentEl).addButton((b) => b.setButtonText("Cancel").onClick(() => confirm.close()))
					.addButton((b) => b.setButtonText("Move to Trash").setWarning().onClick(async () => {
						b.setDisabled(true);
						try {
							const latestText = await app.vault.read(file);
							if (file.path !== sourcePath || app.vault.getAbstractFileByPath(sourcePath) !== file || plugin.isAgentBusy(sourcePath) || latestText !== originalText) throw new Error("The agent changed or became busy. Reopen settings and try again.");
							await app.fileManager.trashFile(file);
							plugin.agentsChanged();
							confirm.close(); this.close();
						} catch (error) { status.setText(error instanceof Error ? error.message : String(error)); b.setDisabled(false); }
					}));
				const confirmBtn = confirm.contentEl.querySelector("button.mod-warning") as HTMLButtonElement | null;
				name.oninput = () => { if (confirmBtn) confirmBtn.disabled = name.value !== file.basename; };
				if (confirmBtn) confirmBtn.disabled = true;
				confirm.open();
			};
		}
		onClose(): void { this.contentEl.empty(); }
	})(app).open();
}
