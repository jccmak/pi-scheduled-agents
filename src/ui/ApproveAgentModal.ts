import { App, Modal, Setting, TFile } from "obsidian";
import type { AgentSpec } from "../agents/agentFile";
import type { AgentEntry } from "../agents/scheduler";
import { describeSchedule, parseSchedule } from "../agents/schedule";
import { cleanLine, cleanText, clip } from "./textSafety";
import { pipelineWarnings, WarnStep } from "./pipelineWarnings";

/** A model's tool-calling test, as the models tab records it. */
export interface ToolTestResult {
	ok: boolean;
	/** Epoch ms of the test. */
	at: number;
	error?: string;
}

/** What one pipeline step's run uses, beyond the step file's own text. */
export interface StepFacts {
	/** The step's model: its own, else the vault default. Empty = pi's own default. */
	model: string;
	modelLocal: boolean;
	/** Vault paths of the notes the step inlines from the agents folder. */
	linked: string[];
	destination?: string;
	policy?: string;
	reads?: string[] | null;
	exclude?: string[];
}

/** What the approval covers beyond the agent file's own text. */
export interface ApprovalFacts {
	/** The model the run will use: the file's, else the vault default. Empty = pi's own default. */
	model: string;
	/** The model's server is on this computer. False for remote servers and for an unknown default. */
	modelLocal: boolean;
	/** Vault paths of the notes the run inlines from the agents folder (the instructions "follow"). */
	linked: string[];
	/** For a pipeline: each resolved step's facts, in the same order as the entry's steps. */
	steps?: StepFacts[];
	/** Effective vault and agent folders. */
	policy?: string;
	destination?: string;
}

export interface ApproveOptions {
	/** Label of the confirm button. */
	cta: "Approve" | "Approve and run";
	/** The agent was approved before and its text has changed since. */
	changed: boolean;
	/** The tool-calling test for a model, if it has one. */
	toolTest?: (model: string) => ToolTestResult | undefined;
	/** Called exactly once: true when approved, false when cancelled or closed. */
	onDecide: (ok: boolean) => void;
}

const FIELD_MAX = 200;
const DESCRIPTION_MAX = 300;
const WARNING_MAX = 400;

/** "3 min ago", "2 h ago", "4 days ago", or the date for older tests. */
function relativeTime(at: number, now = Date.now()): string {
	const minutes = Math.round(Math.max(0, now - at) / 60_000);
	if (minutes < 2) return "just now";
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 36) return `${hours} h ago`;
	const days = Math.round(hours / 24);
	if (days < 30) return days === 1 ? "1 day ago" : `${days} days ago`;
	return new Date(at).toLocaleDateString();
}

/** Shows what an agent may read, change and run, before it runs on its own or on request. */
export class ApproveAgentModal extends Modal {
	private decided = false;

	constructor(
		app: App,
		private entry: AgentEntry,
		private facts: ApprovalFacts,
		private opts: ApproveOptions,
	) {
		super(app);
	}

	private finish(ok: boolean): void {
		if (this.decided) return;
		this.decided = true;
		this.opts.onDecide(ok);
		this.close();
	}

	onOpen(): void {
		const { contentEl, entry, facts, opts } = this;
		const { spec } = entry;
		const pipeline = spec.steps.length > 0;
		const name = clip(cleanLine(spec.name), FIELD_MAX);
		this.titleEl.setText(opts.changed ? `${name} changed since you approved it` : `Approve ${name}`);

		// What the agent can do comes first: the rows answer "what can this touch and where does it run?".
		if (pipeline) {
			this.row("Pipeline", clip(spec.steps.map((s) => cleanLine(s)).join(" → "), FIELD_MAX));
			this.row("Schedule", this.scheduleText());
			const steps = entry.steps ?? [];
			this.pipelineWarningBlock(steps, facts);
			steps.forEach((step, i) => {
				const f: StepFacts = facts.steps?.[i] ?? { model: "", modelLocal: false, linked: [] };
				contentEl.createEl("p", { cls: "pi-approve-step", text: `Step ${i + 1}: ${clip(cleanLine(step.name), FIELD_MAX)}` });
				if (i > 0) {
					contentEl.createEl("p", {
						cls: "pi-approve-row",
						text: `The pipeline stops before this step when the earlier step's summary or drafts fall outside this step's approved readable scope.`,
					});
				}
				this.modelRows(step.spec, f.model, f.modelLocal);
				if (f.destination) this.row("Destination", f.destination);
				if (f.policy) this.row("Effective access", f.policy, undefined, false);
				this.capabilityDetails(step.spec, f.linked, step.path);
			});
		} else {
			this.modelRows(spec, facts.model, facts.modelLocal);
			if (facts.destination) this.row("Destination", facts.destination);
			this.row("Schedule", this.scheduleText());
		}
		if ("enabled" in spec.raw) this.row("Enabled", spec.enabled ? "yes" : "no");
		if (facts.policy) this.row("Effective access", facts.policy, undefined, false);
		const apply = spec.apply === "auto" ? (pipeline ? "Apply after all steps succeed" : "Apply after a successful run")
			: spec.apply === "auto-drafts" && !pipeline ? "Apply new notes only" : "Review changes";
		this.row("Apply mode", apply);
		if (facts.linked.length) this.row("Includes linked notes", this.list(facts.linked), undefined, false);
		if ("catch_up" in spec.raw || "catchUp" in spec.raw) this.row("Catch up on missed runs", spec.catchUp ? "yes" : "no");
		if (spec.problems.length) this.row("Problems", spec.problems.map(cleanLine).join(" "));

		this.capabilityDetails(spec, [], entry.path);

		contentEl.createEl("p", {
			cls: "pi-approve-note",
			text: (pipeline ? "Approval covers each step. " : "") +
				"This approval covers manual and scheduled runs on this device. Changes still follow your permissions.",
		});

		new Setting(contentEl)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.finish(false)))
			.addButton((b) =>
				b
					.setButtonText(opts.cta)
					.setCta()
					.onClick(() => this.finish(true)),
			);
	}

	onClose(): void {
		this.contentEl.empty();
		this.finish(false);
	}

	/** Warnings about the steps as a group, shown above the steps in the warning color. Nothing when there are none. */
	private pipelineWarningBlock(steps: NonNullable<AgentEntry["steps"]>, facts: ApprovalFacts): void {
		const warnSteps: WarnStep[] = steps.map((step, i) => {
			const f: StepFacts = facts.steps?.[i] ?? { model: "", modelLocal: false, linked: [] };
			return {
				name: cleanLine(step.name),
				model: f.model,
				modelLocal: f.modelLocal,
				reads: f.reads !== undefined ? f.reads : step.spec.reads,
				exclude: f.exclude ?? step.spec.exclude,
				apply: step.spec.apply,
			};
		});
		const warnings = pipelineWarnings(warnSteps);
		if (!warnings.length) return;
		const box = this.contentEl.createDiv({ cls: "pi-approve-warnings" });
		box.createEl("p", { cls: "pi-approve-warning-title", text: "Check before approving" });
		for (const w of warnings) box.createEl("p", { cls: "pi-approve-warning", text: clip(cleanLine(w), WARNING_MAX) });
	}

	private capabilityDetails(spec: AgentSpec, linked: string[], path: string): void {
		const details = this.contentEl.createEl("details", { cls: "pi-approve-details" });
		details.createEl("summary", { text: "Instructions and tools" });
		if (spec.description) details.createEl("p", { text: clip(cleanLine(spec.description), DESCRIPTION_MAX) });
		const body = cleanText(spec.instructions);
		if (body.trim()) details.createDiv({ cls: "pi-approve-instructions", text: body });
		if (!spec.steps.length) {
			this.row("Tools", spec.tools.length ? spec.tools.join(", ") : "none", details);
			this.row("Budget", `${spec.budget.toolCalls} tool calls, ${spec.budget.minutes} min, ${spec.budget.retries} retries`, details);
			if (spec.thinking) this.row("Thinking", spec.thinking, details);
		}
		if (linked.length) this.row("Includes linked notes", this.list(linked), details, false);
		this.openNote(details, path, "Open agent note");
	}

	/** An "Open note" link to a vault file. Does nothing when the file is gone. */
	private openNote(parent: HTMLElement, path: string, text: string, cls = "pi-approve-open"): void {
		const link = parent.createEl("a", { cls, text, href: "#" });
		link.onclick = (e) => {
			e.preventDefault();
			const file = this.app.vault.getAbstractFileByPath(path);
			if (file instanceof TFile) void this.app.workspace.getLeaf(true).openFile(file);
		};
	}

	private row(label: string, value: string, parent = this.contentEl, truncate = true): void {
		const p = parent.createEl("p", { cls: "pi-approve-row" });
		p.createSpan({ cls: "pi-approve-label", text: `${label}: ` });
		p.createSpan({ text: truncate ? clip(cleanLine(value), FIELD_MAX) : cleanLine(value) });
	}

	private list(items: string[]): string {
		return items.map((i) => clip(cleanLine(i), FIELD_MAX)).join(", ");
	}

	/** The model row, then the tool-calling row for that model (when it has a model to test). */
	private modelRows(spec: AgentSpec, model: string, modelLocal: boolean): void {
		this.row("Model", this.modelText(spec, model, modelLocal));
		if (model) this.row("Tool calling", this.toolCallingText(model));
	}

	private modelText(spec: AgentSpec, model: string, modelLocal: boolean): string {
		const where = !model
			? "pi's default model, location unknown"
			: modelLocal
				? "on this computer"
				: "remote server — your notes are sent to it";
		if (spec.model) return `${model} (${where})`;
		return `vault default: ${model || "pi's default"} (${where})`;
	}

	private toolCallingText(model: string): string {
		const t = this.opts.toolTest?.(model);
		if (!t) return "not tested — test it in Settings → Models";
		if (t.ok) return `works (tested ${relativeTime(t.at)})`;
		return `failed: ${t.error ?? "unknown error"}`;
	}

	private scheduleText(): string {
		const { schedule } = this.entry.spec;
		const parsed = parseSchedule(schedule);
		if ("error" in parsed) return `${schedule} (${parsed.error})`;
		return parsed.schedule.kind === "manual" ? "manual" : describeSchedule(parsed.schedule);
	}
}
