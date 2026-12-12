import { Modal, Notice, TFile } from "obsidian";
import { describeSchedule, nextRun, parseSchedule } from "../agents/schedule";
import type PiPlugin from "../main";

export function openAgentSchedule(plugin: PiPlugin, file: TFile, schedule = "manual"): void {
	new (class extends Modal {
		onOpen(): void {
			this.titleEl.setText(`Schedule for ${file.basename}`);
			const { contentEl } = this;
			const defaults: Record<string, string> = { manual: "manual", daily: "daily 09:00", weekdays: "weekdays 09:00", every: "every 6h", custom: schedule, cron: "0 9 * * *" };
			const cadenceLabel = contentEl.createEl("label", { cls: "pi-agent-draft-field", text: "Repeat" });
			const cadence = cadenceLabel.createEl("select");
			for (const [value, label] of [["manual", "Manual"], ["daily", "Daily"], ["weekdays", "Weekdays"], ["every", "Every…"], ["custom", "Custom"], ["cron", "Cron"]]) {
				cadence.createEl("option", { value, text: label });
			}
			const scheduleLabel = contentEl.createEl("label", { cls: "pi-agent-draft-field", text: "Schedule" });
			const input = scheduleLabel.createEl("input", { type: "text", placeholder: "every 6h" });
			input.value = schedule;
			const normalized = schedule.trim().toLowerCase();
			const parsed = parseSchedule(schedule);
			cadence.value = "error" in parsed ? "custom" : parsed.schedule.kind === "manual" ? "manual"
				: parsed.schedule.kind === "interval" ? "every" : parsed.schedule.source ? "cron"
					: /^(daily|every day)\s/.test(normalized) ? "daily" : normalized.startsWith("weekdays ") ? "weekdays" : "custom";
			const feedback = contentEl.createDiv({ cls: "pi-muted", attr: { role: "status", "aria-live": "polite" } });
			const actions = contentEl.createDiv({ cls: "pi-agent-draft-actions" });
			const save = actions.createEl("button", { cls: "mod-cta", text: "Save schedule" });
			actions.createEl("button", { text: "Cancel" }).onclick = () => this.close();
			const update = () => {
				const result = parseSchedule(input.value);
				save.disabled = "error" in result;
				if ("error" in result) { feedback.setText(result.error); return; }
				const now = new Date();
				const next = nextRun(result.schedule, now);
				feedback.setText(next ? `${describeSchedule(result.schedule)} · ${next.toLocaleString()}${plugin.settings.requireAgentApproval ? " after approval" : ""}` : "Runs when you choose Run now.");
			};
			cadence.onchange = () => { input.value = defaults[cadence.value]; update(); input.focus(); };
			input.oninput = update;
			save.onclick = async () => {
				save.disabled = true;
				try {
					await plugin.setAgentSchedule(file, input.value);
					this.close();
					new Notice(plugin.settings.requireAgentApproval ? "Schedule saved. Review approval before the next run." : "Schedule saved.");
				} catch (error) {
					feedback.setText((error as Error).message);
					save.disabled = false;
				}
			};
			update();
		}
	})(plugin.app).open();
}
