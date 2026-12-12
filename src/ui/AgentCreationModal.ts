import { ButtonComponent, Modal, Notice, Setting } from "obsidian";
import type { AgentDraft } from "../agents/agentDraft";
import type PiPlugin from "../main";

export function openAgentCreation(plugin: PiPlugin, options: { preferredModel?: string; onSetup?: () => void } = {}): void {
	let models: Array<{ id: string; label: string }>;
	try {
		models = Object.entries(plugin.piConfig.readModels().providers ?? []).flatMap(([provider, entry]) =>
			(entry.models ?? []).map((model) => ({ id: `${provider}/${model.id}`, label: `${model.name ?? model.id} · ${provider}` })),
		).filter((model) => !!plugin.piConfig.resolveDestination(model.id));
	} catch (error) {
		new Notice(`Couldn't read configured models: ${(error as Error).message}`);
		return;
	}
	const setup = options.onSetup ?? (() => void plugin.activateView().then((view) => view?.showSetup()));
	new (class extends Modal {
		onOpen(): void {
			this.titleEl.setText("Create agent");
			const { contentEl } = this;
			if (!models.length) {
				contentEl.createEl("p", { text: "Connect a model before creating an agent." });
				contentEl.createEl("button", { cls: "mod-cta", text: "Connect a model" }).onclick = () => { this.close(); setup(); };
				new Setting(contentEl).addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()));
				return;
			}

			const field = (parent: HTMLElement, name: string, type: "input" | "textarea", placeholder: string, rows?: number) => {
				const label = parent.createEl("label", { cls: "pi-agent-draft-field", text: name });
				const input = type === "input" ? label.createEl("input", { type: "text", placeholder }) : label.createEl("textarea", { placeholder, attr: { rows: String(rows ?? 3) } });
				return input;
			};
			const name = field(contentEl, "Name", "input", "Daily review");
			const instructions = field(contentEl, "Task instructions", "textarea", "Describe what the agent should do each run", 4);
			const modelLabel = contentEl.createEl("label", { cls: "pi-agent-draft-field", text: "Model" });
			const model = modelLabel.createEl("select");
			for (const item of models) model.createEl("option", { value: item.id, text: item.label });
			const preferred = options.preferredModel;
			const fallback = plugin.settings.vaultDefaultModel;
			model.value = [preferred, fallback].find((candidate) => candidate && models.some((item) => item.id === candidate)) ?? models[0].id;

			const scheduleLabel = contentEl.createEl("label", { cls: "pi-agent-draft-field", text: "Schedule" });
			const schedule = scheduleLabel.createEl("input", { type: "text", placeholder: "manual or daily 09:00" });
			schedule.value = "manual";
			const applyLabel = contentEl.createEl("label", { cls: "pi-agent-draft-field", text: "Apply" });
			const apply = applyLabel.createEl("select");
			apply.createEl("option", { value: "auto", text: "Apply automatically" });
			apply.createEl("option", { value: "staged", text: "Review changes" });

			const details = contentEl.createEl("details");
			details.createEl("summary", { text: "Folders and output (optional)" });
			const reads = field(details, "Read folders", "textarea", "Blank uses vault settings", 2);
			const writes = field(details, "Write folders", "textarea", "Blank uses vault settings", 2);
			const output = field(details, "Output note", "input", "Reports/Daily review.md");
			const feedback = contentEl.createDiv({ cls: "pi-agents-warn", attr: { role: "status", "aria-live": "polite" } });
			const split = (value: string) => value.split(/\r?\n/).map((part) => part.trim()).filter(Boolean);
			let cancel: ButtonComponent;
			new Setting(contentEl)
				.addButton((button) => { cancel = button.setButtonText("Cancel").onClick(() => this.close()); })
				.addButton((button) => button.setButtonText("Save agent").setCta().onClick(async () => {
					if (button.disabled) return;
					button.setDisabled(true);
					cancel.setDisabled(true);
					feedback.empty();
					const draft: AgentDraft = {
						name: name.value,
						instructions: instructions.value,
						reads: reads.value.trim() ? split(reads.value) : undefined,
						writes: writes.value.trim() ? split(writes.value) : undefined,
						...(output.value.trim() ? { output: output.value.trim() } : {}),
						...(schedule.value.trim() && schedule.value.trim() !== "manual" ? { suggestedSchedule: schedule.value.trim() } : {}),
					};
					try {
						await plugin.saveAgentDraft(draft, { model: model.value, apply: apply.value === "staged" ? "staged" : "auto" });
						this.close();
						new Notice("Agent saved.");
					} catch (error) {
						feedback.setText((error as Error).message);
						button.setDisabled(false);
						cancel.setDisabled(false);
					}
				}));
		}
		onClose(): void { this.contentEl.empty(); }
	})(plugin.app).open();
}
