import { Modal, Notice, Setting, TFile } from "obsidian";
import type PiPlugin from "../main";

export function openAgentModel(plugin: PiPlugin, file: TFile, options: { selected?: string; preferred?: string; onSetup?: () => void } = {}): void {
	const config = plugin.piConfig;
	let models: Array<{ id: string; label: string }>;
	let hasDefault: boolean;
	try {
		models = Object.entries(config.readModels().providers ?? {}).flatMap(([provider, entry]) =>
			(entry.models ?? []).map((model) => ({ id: `${provider}/${model.id}`, label: `${model.name ?? model.id} · ${provider}` })),
		).filter((model) => !!config.resolveDestination(model.id));
		hasDefault = !!config.resolveDestination(plugin.settings.vaultDefaultModel);
	} catch (error) {
		new Notice(`Couldn't read configured models: ${(error as Error).message}`);
		return;
	}
	const setup = options.onSetup ?? (() => void plugin.activateView().then((view) => view?.showSetup()));
	new (class extends Modal {
		onOpen(): void {
			this.titleEl.setText(`Model for ${file.basename}`);
			const { contentEl } = this;
			if (!models.length) {
				contentEl.createEl("p", { text: "Connect a local model before choosing one for this agent." });
				contentEl.createEl("button", { cls: "mod-cta", text: "Connect a model" }).onclick = () => { this.close(); setup(); };
				return;
			}
			const input = contentEl.createEl("label", { cls: "pi-agent-draft-field", text: "Model" }).createEl("select");
			if (hasDefault) input.createEl("option", { value: "", text: "Vault default" });
			for (const model of models) input.createEl("option", { value: model.id, text: model.label });
			const selected = [options.selected, options.preferred].find((id) => models.some((model) => model.id === id));
			if (selected) input.value = selected;
			if (plugin.settings.requireAgentApproval) contentEl.createDiv({ cls: "pi-muted", text: "A new model requires fresh approval." });
			const feedback = contentEl.createDiv({ cls: "pi-agents-warn", attr: { role: "status" } });
			new Setting(contentEl)
				.addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
				.addButton((button) => button.setButtonText("Save model").setCta().onClick(async () => {
					button.setDisabled(true);
					try { await plugin.setAgentModel(file, input.value); this.close(); }
					catch (error) { feedback.setText((error as Error).message); button.setDisabled(false); }
				}));
		}
	})(plugin.app).open();
}
