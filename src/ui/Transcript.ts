import { App, Component, MarkdownRenderer, setIcon, TFile } from "obsidian";
import * as path from "path";
import { describeAgentResult } from "./AgentsStrip";
import { FriendlyError } from "./errors";
import { CHAT_STARTERS, ChatStarter } from "./chatStarters";
import { AgentDraft, agentDraftActionSaves, validateAgentDraft } from "../agents/agentDraft";
import type { RunResult } from "../agents/runner";

export const CONTEXT_RE = /^<obsidian-context>\n([\s\S]*?)\n<\/obsidian-context>\n\n/;

export interface TranscriptHost {
	app: App;
	component: Component;
	vaultPath: string;
	sourcePath(): string;
	onEdit(userIndex: number, text: string): void;
	onRegenerate(userIndex: number): void;
	onErrorAction(action: FriendlyError["actions"][number]): void;
	insertText(text: string, mode: "insert" | "replace"): void;
	canReplace(): boolean;
	copy(text: string): void;
	openPath(vaultRelative: string): void;
	suggest(starter: ChatStarter): void;
	saveAgentDraft(draft: AgentDraft, config: { model: string; apply: "auto" | "staged" }): Promise<TFile>;
	previewAgent(file: TFile): Promise<RunResult | null>;
	runAgent(file: TFile): Promise<RunResult | null>;
	setAgentSchedule(file: TFile, suggested?: string): void;
	openAgents(): void;
	reviewPreview(root: string): void;
}

export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n");
	return "";
}

// ------------------------------------------------------------------ tool labels

type Category = "command" | "read" | "edit" | "search" | "other";

interface ToolLabel {
	icon: string;
	verb: string;
	target: string;
	category: Category;
	/** Vault-relative path when the tool touched a single note/file. */
	file?: string;
}

function str(v: unknown): string {
	return typeof v === "string" ? v : "";
}

export function toolLabel(name: string, args: any, vaultPath: string): ToolLabel {
	const a = args ?? {};
	const rel = (p: string) => {
		if (!p) return p;
		const abs = path.isAbsolute(p) ? p : path.join(vaultPath, p);
		const r = path.relative(vaultPath, abs);
		return r.startsWith("..") ? p : r.split(path.sep).join("/");
	};
	const file = rel(str(a.path) || str(a.file_path) || str(a.file));
	switch (name) {
		case "bash":
		case "powershell":
		case "shell":
			return { icon: "terminal", verb: "Ran", target: str(a.command).split("\n")[0], category: "command" };
		case "read":
			return { icon: "file-text", verb: "Read", target: file, category: "read", file };
		case "edit":
			return { icon: "pencil", verb: "Edited", target: file, category: "edit", file };
		case "write":
			return { icon: "file-plus", verb: "Wrote", target: file, category: "edit", file };
		case "grep":
		case "rg":
			return { icon: "search", verb: "Searched", target: str(a.pattern) || str(a.query), category: "search" };
		case "find":
		case "glob":
		case "ls":
			return { icon: "folder-search", verb: name === "ls" ? "Listed" : "Found", target: str(a.pattern) || str(a.path) || ".", category: "search" };
		case "obsidian_search":
			return { icon: "search", verb: "Searched vault for", target: str(a.query), category: "search" };
		case "obsidian_tags":
			return { icon: "tags", verb: a.tag ? "Listed notes tagged" : "Listed tags", target: a.tag ? `#${str(a.tag).replace(/^#/, "")}` : "", category: "search" };
		case "obsidian_links":
			return { icon: "link", verb: "Followed links of", target: str(a.path), category: "read", file: str(a.path) };
		case "obsidian_properties":
			return a.set && Object.keys(a.set).length
				? { icon: "list-plus", verb: "Updated properties of", target: str(a.path), category: "edit", file: str(a.path) }
				: { icon: "list", verb: "Read properties of", target: str(a.path), category: "read", file: str(a.path) };
		case "obsidian_create_note":
		case "obsidian_create_file":
			return { icon: "file-plus", verb: "Created", target: str(a.path), category: "edit", file: str(a.path) };
		case "obsidian_move":
			return { icon: "folder-input", verb: "Moved", target: `${str(a.from)} → ${str(a.to)}`, category: "edit", file: str(a.to) };
		case "obsidian_open":
			return { icon: "external-link", verb: "Opened", target: str(a.path), category: "other", file: str(a.path) };
		case "obsidian_context":
			return { icon: "eye", verb: "Checked what you're looking at", target: "", category: "read" };
		default: {
			const first = Object.values(a).find((v) => typeof v === "string") as string | undefined;
			return { icon: "wrench", verb: name, target: first ? first.slice(0, 80) : "", category: "other" };
		}
	}
}

// ------------------------------------------------------------------ activity groups

interface ThinkingStep {
	kind: "thinking";
	text: string;
	startedAt?: number;
	endedAt?: number;
	el: HTMLElement;
	body: HTMLElement;
	label: HTMLElement;
}

interface ToolStep {
	kind: "tool";
	id: string;
	name: string;
	args: any;
	done: boolean;
	isError: boolean;
	el: HTMLElement;
	status: HTMLElement;
	label: HTMLElement;
	argsEl: HTMLElement;
	outEl: HTMLElement;
}

type Step = ThinkingStep | ToolStep;

class ActivityGroup {
	el: HTMLElement;
	private header: HTMLElement;
	private summaryEl: HTMLElement;
	private liveEl: HTMLElement;
	private spinner: HTMLElement;
	private body: HTMLElement;
	steps: Step[] = [];
	private open = false;

	constructor(
		parent: HTMLElement,
		private t: Transcript,
	) {
		this.el = parent.createDiv({ cls: "pi-activity" });
		this.header = this.el.createDiv({ cls: "pi-activity-head" });
		const icon = this.header.createSpan({ cls: "pi-activity-icon" });
		setIcon(icon, "layers");
		const text = this.header.createDiv({ cls: "pi-activity-text" });
		this.summaryEl = text.createDiv({ cls: "pi-activity-summary" });
		this.liveEl = text.createDiv({ cls: "pi-activity-live" });
		this.spinner = this.header.createSpan({ cls: "pi-activity-spinner" });
		setIcon(this.spinner, "loader");
		const chev = this.header.createSpan({ cls: "pi-activity-chevron" });
		setIcon(chev, "chevron-right");
		this.body = this.el.createDiv({ cls: "pi-activity-body" });
		this.body.hide();
		this.header.onclick = () => {
			this.open = !this.open;
			this.body.toggle(this.open);
			this.el.toggleClass("is-open", this.open);
		};
	}

	addThinking(): ThinkingStep {
		const el = this.body.createDiv({ cls: "pi-step pi-step-thinking" });
		const head = el.createDiv({ cls: "pi-step-head" });
		setIcon(head.createSpan({ cls: "pi-step-icon" }), "brain");
		const label = head.createSpan({ cls: "pi-step-label", text: "Thinking…" });
		const body = el.createDiv({ cls: "pi-step-detail pi-thinking-text" });
		body.hide();
		head.onclick = () => body.toggle(!body.isShown());
		const s: ThinkingStep = { kind: "thinking", text: "", startedAt: Date.now(), el, body, label };
		this.steps.push(s);
		this.update();
		return s;
	}

	addTool(id: string, name: string, args: any): ToolStep {
		const el = this.body.createDiv({ cls: "pi-step pi-step-tool" });
		const head = el.createDiv({ cls: "pi-step-head" });
		const status = head.createSpan({ cls: "pi-step-icon" });
		const label = head.createSpan({ cls: "pi-step-label" });
		const detail = el.createDiv({ cls: "pi-step-detail" });
		detail.hide();
		const argsEl = detail.createEl("pre", { cls: "pi-step-args" });
		const outEl = detail.createEl("pre", { cls: "pi-step-out" });
		outEl.hide();
		head.onclick = (e) => {
			if ((e.target as HTMLElement).closest(".pi-file-link")) return;
			detail.toggle(!detail.isShown());
		};
		const s: ToolStep = { kind: "tool", id, name, args, done: false, isError: false, el, status, label, argsEl, outEl };
		this.steps.push(s);
		this.renderTool(s);
		this.update();
		return s;
	}

	renderTool(s: ToolStep): void {
		const l = toolLabel(s.name, s.args, this.t.host.vaultPath);
		s.status.empty();
		setIcon(s.status, s.done ? (s.isError ? "x-circle" : l.icon) : "loader");
		s.el.toggleClass("is-running", !s.done);
		s.el.toggleClass("is-error", s.isError);
		s.label.empty();
		s.label.createSpan({ text: l.verb + (l.target ? " " : "") });
		if (l.target) {
			if (l.file && s.done && !s.isError && this.t.host.app.vault.getAbstractFileByPath(l.file)) {
				const a = s.label.createEl("a", { cls: "pi-file-link", text: l.target });
				a.onclick = (e) => {
					e.stopPropagation();
					this.t.host.openPath(l.file!);
				};
			} else s.label.createSpan({ cls: "pi-step-target", text: l.target });
		}
		if (s.args) s.argsEl.setText(typeof s.args === "string" ? s.args : JSON.stringify(s.args, null, 2));
	}

	setOutput(s: ToolStep, text: string): void {
		if (!text) return;
		s.outEl.show();
		s.outEl.setText(text.length > 20000 ? text.slice(0, 20000) + "\n… (truncated)" : text);
	}

	/** Close thinking steps that never got a thinking_end (some servers skip it). */
	finish(): void {
		let changed = false;
		for (const s of this.steps) {
			if (s.kind === "thinking" && s.startedAt !== undefined && s.endedAt === undefined) {
				s.endedAt = Date.now();
				const secs = Math.round((s.endedAt - s.startedAt) / 1000);
				s.label.setText(secs ? `Thought for ${secs}s` : "Thought");
				changed = true;
			}
		}
		if (changed || this.el.hasClass("is-running")) this.update();
	}

	running(): boolean {
		return this.steps.some((s) => (s.kind === "tool" ? !s.done : s.endedAt === undefined && s.startedAt !== undefined));
	}

	update(): void {
		const files = { read: new Set<string>(), edit: new Set<string>() };
		let commands = 0;
		let searches = 0;
		let others = 0;
		let failed = 0;
		let thoughtMs = 0;
		let thoughts = 0;
		const icons = new Set<string>();
		for (const s of this.steps) {
			if (s.kind === "thinking") {
				thoughts++;
				if (s.startedAt && s.endedAt) thoughtMs += s.endedAt - s.startedAt;
				icons.add("brain");
				continue;
			}
			const l = toolLabel(s.name, s.args, this.t.host.vaultPath);
			icons.add(l.icon);
			if (s.isError) failed++;
			if (l.category === "command") commands++;
			else if (l.category === "search") searches++;
			else if (l.category === "read") files.read.add(l.file || l.target || s.id);
			else if (l.category === "edit") {
				if (!s.isError) files.edit.add(l.file || l.target || s.id);
			} else others++;
		}
		const parts: string[] = [];
		const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
		if (commands) parts.push(`ran ${plural(commands, "command")}`);
		if (searches) parts.push(`searched ${searches === 1 ? "once" : `${searches} times`}`);
		if (files.read.size) parts.push(`read ${plural(files.read.size, "file")}`);
		if (files.edit.size) parts.push(`edited ${plural(files.edit.size, "file")}`);
		if (others) parts.push(`used ${plural(others, "tool")}`);
		if (thoughts) parts.push(thoughtMs > 1000 ? `thought for ${Math.round(thoughtMs / 1000)}s` : "thought");
		let summary = parts.join(", ") || "Working";
		summary = summary[0].toUpperCase() + summary.slice(1);
		this.summaryEl.empty();
		this.summaryEl.createSpan({ text: summary });
		if (failed) this.summaryEl.createSpan({ cls: "pi-activity-failed", text: ` · ${failed} failed` });

		const iconEl = this.header.querySelector(".pi-activity-icon") as HTMLElement;
		iconEl.empty();
		setIcon(iconEl, icons.size === 1 ? [...icons][0] : "layers");

		const busy = this.running();
		this.spinner.toggle(busy);
		this.el.toggleClass("is-running", busy);
		const last = this.steps[this.steps.length - 1];
		if (busy && last) {
			this.liveEl.show();
			this.liveEl.setText(last.kind === "thinking" ? "Thinking…" : (() => {
				const l = toolLabel(last.name, last.args, this.t.host.vaultPath);
				return `${l.verb} ${l.target}`.trim();
			})());
		} else this.liveEl.hide();
	}
}

// ------------------------------------------------------------------ transcript

interface TextBlock {
	el: HTMLElement;
	text: string;
	timer?: number;
}

interface Turn {
	el: HTMLElement;
	userIndex: number;
	group: ActivityGroup | null;
	/** Every activity group in this turn, for finalising at the end. */
	groups: ActivityGroup[];
	texts: TextBlock[];
	startedAt: number;
	/** Time from send to the first streamed token, when measured. */
	firstTokenMs?: number;
}

export class Transcript {
	readonly el: HTMLElement;
	private prompts: string[] = [];
	private turn: Turn | null = null;
	private pendingAgentDraftCard: HTMLElement | null = null;
	/** contentIndex → block for the assistant message currently streaming. */
	private blocks = new Map<number, { kind: "text"; block: TextBlock | null; pending: string } | { kind: "thinking"; step: ThinkingStep; group: ActivityGroup } | { kind: "tool"; step: ToolStep }>();
	private tools = new Map<string, { step: ToolStep; group: ActivityGroup }>();
	private follow = true;
	private jumpBtn: HTMLElement;

	constructor(
		parent: HTMLElement,
		readonly host: TranscriptHost,
	) {
		const wrap = parent.createDiv({ cls: "pi-transcript-wrap" });
		this.el = wrap.createDiv({ cls: "pi-transcript" });
		this.jumpBtn = wrap.createDiv({ cls: "pi-jump-btn", attr: { "aria-label": "Jump to latest" } });
		setIcon(this.jumpBtn, "arrow-down");
		this.jumpBtn.hide();
		this.jumpBtn.onclick = () => {
			this.follow = true;
			this.scroll(true);
		};
		this.el.addEventListener("scroll", () => {
			const atEnd = this.el.scrollHeight - this.el.scrollTop - this.el.clientHeight < 40;
			this.follow = atEnd;
			this.jumpBtn.toggle(!atEnd);
		});
		this.el.addEventListener("click", (e) => {
			const a = (e.target as HTMLElement).closest("a.internal-link") as HTMLAnchorElement | null;
			if (!a) return;
			e.preventDefault();
			const href = a.getAttribute("data-href") ?? a.getAttribute("href");
			if (href) void host.app.workspace.openLinkText(href, host.sourcePath(), e.ctrlKey || e.metaKey);
		});
	}

	clear(): void {
		this.el.empty();
		this.prompts = [];
		this.turn = null;
		this.blocks.clear();
		this.tools.clear();
		this.follow = true;
	}

	isEmpty(): boolean {
		return this.prompts.length === 0 && !this.el.querySelector(".pi-msg, .pi-turn");
	}

	get pastPrompts(): readonly string[] { return this.prompts; }

	renderEmpty(): void {
		const el = this.el.createDiv({ cls: "pi-empty" });
		el.createDiv({ cls: "pi-empty-title", text: "Ask pi about your vault" });
		const chips = el.createDiv({ cls: "pi-empty-chips" });
		for (const starter of CHAT_STARTERS) {
			const c = chips.createEl("button", { cls: "pi-chip-suggest", text: starter.label, attr: { type: "button" } });
			c.onclick = () => this.host.suggest(starter);
		}
	}

	/** A live status response from the plugin, independent of the chat model. */
	addAgentCheckResult(title: string, details: string[], action: { label: string; run: () => void }): void {
		this.el.querySelector(".pi-empty")?.remove();
		const card = this.el.createDiv({ cls: "pi-agent-draft", attr: { role: "status" } });
		card.createEl("h3", { text: title });
		for (const detail of details) card.createDiv({ text: detail });
		card.createDiv({ cls: "pi-agent-draft-actions" }).createEl("button", { text: action.label }).onclick = action.run;
		this.scroll(true);
	}

	addAgentRunStatus(name: string): HTMLElement {
		this.el.querySelector(".pi-empty")?.remove();
		const card = this.el.createDiv({ cls: "pi-agent-draft", attr: { role: "status" } });
		card.createEl("h3", { text: name });
		card.createDiv({ cls: "pi-agent-run-status", text: "Starting run…" });
		this.scroll(true);
		return card;
	}

	finishAgentRunStatus(card: HTMLElement, result: RunResult | null, actions: { checkAgents(): void; openLog(path: string): void; review(root: string): void }): void {
		const status = card.querySelector<HTMLElement>(".pi-agent-run-status");
		const buttons = card.createDiv({ cls: "pi-agent-draft-actions" });
		if (!result) {
			status?.setText("The run did not start.");
		} else {
			const pending = result.staged?.changes.filter((change) => !change.applied && !change.discarded).length ?? 0;
			const applied = result.staged?.changes.filter((change) => change.applied).length ?? 0;
			const parts = [];
			if (applied) parts.push(`${applied} applied`);
			if (pending) parts.push(`${pending} to review`);
			if (result.status === "ok") status?.setText(`Finished · ${parts.join(" · ") || "no changes"}`);
			else {
				const outcome = result.status === "timeout" ? "Timed out" : result.status === "no-output" ? "Finished without output" : "Failed";
				status?.setText(result.error ? `${outcome} · ${result.error}` : outcome);
			}
			if (result.logPath) buttons.createEl("button", { text: "Log" }).onclick = () => actions.openLog(result.logPath);
			const root = result.stagedRoot;
			if (root) buttons.createEl("button", { text: pending ? "Review changes" : "View changes" }).onclick = () => actions.review(root);
		}
		buttons.createEl("button", { text: "Check agent" }).onclick = actions.checkAgents;
		this.scroll(true);
	}

	/** Editable proposal form; saving is create-only and does not run or approve the agent. */
	addAgentDraft(input: AgentDraft, model: { id: string; name: string }): void {
		const checked = validateAgentDraft(input);
		if (!checked.ok) {
			this.ensureTurn().el.createDiv({ cls: "pi-error", text: checked.errors.join(" ") });
			return;
		}
		const draft = checked.draft;
		this.pendingAgentDraftCard?.remove();
		const card = this.ensureTurn().el.createDiv({ cls: "pi-agent-draft" });
		this.pendingAgentDraftCard = card;
		card.createEl("h3", { text: "Agent proposal" });
		card.createDiv({ cls: "pi-muted", text: `Model: ${model.name}` });
		const field = (label: string, value: string, multiline = false, parent: HTMLElement = card): HTMLInputElement | HTMLTextAreaElement => {
			const wrap = parent.createDiv({ cls: "pi-agent-draft-field" });
			const id = `pi-agent-draft-${Math.random().toString(36).slice(2)}`;
			wrap.createEl("label", { text: label, attr: { for: id } });
			const control = multiline ? wrap.createEl("textarea", { attr: { id } }) : wrap.createEl("input", { type: "text", attr: { id } });
			control.value = value;
			return control;
		};
		const name = field("Name", draft.name) as HTMLInputElement;
		const instructions = field("Instructions", draft.instructions, true) as HTMLTextAreaElement;
		const output = field("Output note path (optional)", draft.output ?? "") as HTMLInputElement;
		const suggested = field("Schedule", draft.suggestedSchedule ?? "manual") as HTMLInputElement;
		const apply = card.createEl("label", { cls: "pi-agent-draft-field", text: "Apply mode" }).createEl("select");
		apply.createEl("option", { value: "auto", text: "Apply automatically" });
		apply.createEl("option", { value: "staged", text: "Review changes" });
		const limits = card.createEl("details");
		limits.createEl("summary", { text: "Folder limits (optional)" });
		const reads = field("Read folders", "", false, limits) as HTMLInputElement;
		const noFolders = (label: string, input: HTMLInputElement) => {
			const row = limits.createEl("label", { cls: "pi-agent-draft-read-scope" });
			const checkbox = row.createEl("input", { type: "checkbox" });
			row.createSpan({ text: label });
			checkbox.onchange = () => { input.disabled = checkbox.checked; };
			return checkbox;
		};
		const noReads = noFolders("Read no folders", reads);
		const writes = field("Write folders", "", false, limits) as HTMLInputElement;
		const noWrites = noFolders("Write no folders", writes);
		reads.placeholder = writes.placeholder = "Vault defaults";
		limits.createDiv({ cls: "pi-muted", text: "Enter folder names separated by commas. Leave blank to use vault permissions." });
		limits.createDiv({ cls: "pi-muted", text: "A declared output note has its own write access within vault permissions." });
		const feedback = card.createDiv({ cls: "pi-agent-draft-feedback", attr: { role: "status", "aria-live": "polite" } });
		const buttons = card.createDiv({ cls: "pi-agent-draft-actions" });
		const save = buttons.createEl("button", { cls: "mod-cta", text: "Save agent" });
		const cancel = buttons.createEl("button", { text: "Cancel" });
		cancel.onclick = () => {
			if (agentDraftActionSaves("cancel")) return;
			card.remove();
			if (this.pendingAgentDraftCard === card) this.pendingAgentDraftCard = null;
		};
		save.onclick = async () => {
			if (!agentDraftActionSaves("save")) return;
			const readFolders = reads.value.split(",").map((path) => path.trim()).filter(Boolean);
			const writeFolders = writes.value.split(",").map((path) => path.trim()).filter(Boolean);
			const result = validateAgentDraft({
				name: name.value,
				instructions: instructions.value,
				reads: noReads.checked ? [] : readFolders.length ? readFolders : undefined,
				writes: noWrites.checked ? [] : writeFolders.length ? writeFolders : undefined,
				output: output.value.trim() || undefined,
				suggestedSchedule: suggested.value.trim() || undefined,
			});
			if (!result.ok) { feedback.setText(result.errors.join(" ")); return; }
			save.disabled = true;
			try {
				const applyMode = apply.value === "auto" ? "auto" : "staged";
				const file = await this.host.saveAgentDraft(result.draft, { model: model.id, apply: applyMode });
				if (this.pendingAgentDraftCard === card) this.pendingAgentDraftCard = null;
				card.empty();
				const savedMessage = card.createDiv({ text: `Saved ${file.basename}.` });
				const actions = card.createDiv({ cls: "pi-agent-draft-actions" });
				const runNow = actions.createEl("button", { cls: "mod-cta", text: "Run now" });
				const preview = actions.createEl("button", { text: "Run preview" });
				const review = actions.createEl("button", { cls: "mod-cta", text: "Review changes" });
				review.hide();
				const setSchedule = actions.createEl("button", { text: "Set schedule" });
				actions.createEl("button", { text: "Manage agents" }).onclick = () => this.host.openAgents();
				const execute = async (previewOnly: boolean) => {
					runNow.disabled = preview.disabled = true;
					review.hide();
					try {
						const run = await (previewOnly ? this.host.previewAgent(file) : this.host.runAgent(file));
						if (run?.status === "ok") {
							const root = run.stagedRoot;
							if (root && run.stagedCount) {
								savedMessage.setText(previewOnly ? "Preview ready. Review its proposed changes." : "Some changes are ready for review.");
								review.onclick = () => this.host.reviewPreview(root);
								review.show();
							} else if (run.staged?.applyAudit?.some((entry) => entry.outcome === "applied")) savedMessage.setText("Changes applied. See History to review or undo them.");
							else savedMessage.setText(previewOnly ? "Preview finished with no changes." : "Run finished with no changes.");
						}
						else savedMessage.setText(`Saved ${file.basename}. ${previewOnly ? "The preview" : "The run"} did not finish.`);
					} catch (e) { savedMessage.setText((e as Error).message); }
					finally { runNow.disabled = preview.disabled = false; }
				};
				runNow.onclick = () => void execute(false);
				preview.onclick = () => void execute(true);
				setSchedule.onclick = () => this.host.setAgentSchedule(file, result.draft.suggestedSchedule);
			} catch (e) {
				feedback.setText((e as Error).message);
				save.disabled = false;
			}
		};
		this.scroll();
	}

	private scroll(force = false): void {
		if (force || this.follow) this.el.scrollTop = this.el.scrollHeight;
	}

	scrollToEnd(): void {
		this.follow = true;
		this.scroll(true);
	}

	// ------------------------------------------------------------ messages

	addUser(raw: string): void {
		this.el.querySelector(".pi-empty")?.remove();
		this.endTurn();
		const index = this.prompts.length;
		const el = this.el.createDiv({ cls: "pi-msg pi-user" });
		const ctx = CONTEXT_RE.exec(raw);
		const text = ctx ? raw.slice(ctx[0].length) : raw;
		this.prompts.push(text);
		if (ctx) {
			const chips = el.createDiv({ cls: "pi-user-ctx" });
			for (const line of ctx[1].split("\n")) {
				const m = /^(Active note|Attached notes|Attached folders): (.+)$/.exec(line);
				if (m) {
					for (const p of m[2].split(", ")) {
						const chip = chips.createSpan({ cls: "pi-ctx-badge pi-ctx-badge-static", attr: { title: p } });
						setIcon(chip.createSpan({ cls: "pi-ctx-badge-icon" }), m[1] === "Attached folders" ? "folder" : "file-text");
						chip.createSpan({ cls: "pi-ctx-badge-label", text: p.replace(/\/$/, "").split("/").pop()!.replace(/\.md$/, "") });
					}
				} else if (/^Selected text/.test(line)) {
					const chip = chips.createSpan({ cls: "pi-ctx-badge pi-ctx-badge-static" });
					setIcon(chip.createSpan({ cls: "pi-ctx-badge-icon" }), "text-select");
					chip.createSpan({ cls: "pi-ctx-badge-label", text: "selection" });
				}
			}
		}
		const body = el.createDiv({ cls: "pi-user-body" });
		void MarkdownRenderer.render(this.host.app, text, body, this.host.sourcePath(), this.host.component);
		if (text.split("\n").length > 12 || text.length > 900) {
			body.addClass("is-collapsed");
			const more = el.createDiv({ cls: "pi-show-more", text: "Show more" });
			more.onclick = () => {
				const c = body.hasClass("is-collapsed");
				body.toggleClass("is-collapsed", !c);
				more.setText(c ? "Show less" : "Show more");
			};
		}
		const bar = el.createDiv({ cls: "pi-msg-actions pi-msg-actions-float" });
		this.action(bar, "copy", "Copy", () => this.host.copy(text));
		this.action(bar, "pencil", "Edit and resend", () => this.host.onEdit(index, text));
		this.scroll(true);
	}

	private ensureTurn(): Turn {
		if (!this.turn) {
			this.el.querySelector(".pi-empty")?.remove();
			const el = this.el.createDiv({ cls: "pi-turn" });
			this.turn = { el, userIndex: this.prompts.length - 1, group: null, groups: [], texts: [], startedAt: Date.now() };
		}
		return this.turn;
	}

	private group(): ActivityGroup {
		const t = this.ensureTurn();
		if (!t.group) {
			t.group = new ActivityGroup(t.el, this);
			t.groups.push(t.group);
		}
		return t.group;
	}

	assistantStart(): void {
		this.ensureTurn();
		this.blocks.clear();
	}

	assistantUpdate(ev: any): void {
		if (!ev) return;
		const idx = ev.contentIndex;
		switch (ev.type) {
			case "text_start":
				this.blocks.set(idx, { kind: "text", block: null, pending: "" });
				break;
			case "text_delta": {
				const b = this.blocks.get(idx);
				if (b?.kind !== "text") return;
				if (!b.block) {
					b.pending += ev.delta ?? "";
					if (!b.pending.trim()) return;
					b.block = this.newText();
					b.block.text = b.pending;
				} else b.block.text += ev.delta ?? "";
				this.renderText(b.block);
				break;
			}
			case "text_end": {
				const b = this.blocks.get(idx);
				if (b?.kind !== "text") return;
				const content = ev.content ?? b.block?.text ?? b.pending;
				if (!content.trim()) return;
				if (!b.block) b.block = this.newText();
				b.block.text = content;
				this.renderText(b.block, 0);
				break;
			}
			case "thinking_start": {
				const group = this.group();
				this.blocks.set(idx, { kind: "thinking", step: group.addThinking(), group });
				break;
			}
			case "thinking_delta": {
				const b = this.blocks.get(idx);
				if (b?.kind !== "thinking") return;
				b.step.text += ev.delta ?? "";
				b.step.body.setText(b.step.text);
				break;
			}
			case "thinking_end": {
				const b = this.blocks.get(idx);
				if (b?.kind !== "thinking") return;
				b.step.text = ev.content ?? b.step.text;
				b.step.endedAt = Date.now();
				b.step.body.setText(b.step.text);
				const secs = Math.round((b.step.endedAt - (b.step.startedAt ?? b.step.endedAt)) / 1000);
				b.step.label.setText(secs ? `Thought for ${secs}s` : "Thought");
				b.group.update();
				break;
			}
			case "toolcall_start": {
				const g = this.group();
				const step = g.addTool(ev.id, ev.toolName, null);
				this.blocks.set(idx, { kind: "tool", step });
				this.tools.set(ev.id, { step, group: g });
				break;
			}
			case "toolcall_end": {
				const tc = ev.toolCall;
				const entry = tc && this.tools.get(tc.id);
				if (entry) {
					entry.step.args = tc.arguments;
					entry.group.renderTool(entry.step);
					entry.group.update();
				}
				break;
			}
		}
		this.scroll();
	}

	assistantEnd(m: any): void {
		if (!m || m.role !== "assistant") return;
		// Authoritative final content for text blocks (covers missed deltas).
		(m.content ?? []).forEach((c: any, i: number) => {
			const b = this.blocks.get(i);
			if (c.type === "text" && b?.kind === "text" && c.text?.trim()) {
				if (!b.block) b.block = this.newText();
				b.block.text = c.text;
				this.renderText(b.block, 0);
			}
		});
		this.blocks.clear();
		this.turn?.groups.forEach((g) => g.finish());
		if (m.stopReason === "aborted") this.ensureTurn().el.createDiv({ cls: "pi-muted pi-note-line", text: "Stopped." });
		if (m.stopReason === "length") this.ensureTurn().el.createDiv({ cls: "pi-muted pi-note-line", text: "Reply cut off: it hit the model's output limit." });
	}

	toolStart(id: string, name: string, args: any): void {
		let entry = this.tools.get(id);
		if (!entry) {
			const g = this.group();
			entry = { step: g.addTool(id, name, args), group: g };
			this.tools.set(id, entry);
		}
		entry.step.args = args ?? entry.step.args;
		entry.group.renderTool(entry.step);
		entry.group.update();
		this.scroll();
	}

	toolUpdate(id: string, partial: any): void {
		const entry = this.tools.get(id);
		if (entry) entry.group.setOutput(entry.step, textOf(partial?.content));
	}

	toolEnd(id: string, result: any, isError: boolean): void {
		const entry = this.tools.get(id);
		if (!entry) return;
		entry.step.done = true;
		entry.step.isError = isError;
		entry.group.setOutput(entry.step, textOf(result?.content));
		entry.group.renderTool(entry.step);
		entry.group.update();
	}

	private newText(): TextBlock {
		const t = this.ensureTurn();
		t.group = null; // later activity starts a new group below this text
		const block: TextBlock = { el: t.el.createDiv({ cls: "pi-text" }), text: "" };
		t.texts.push(block);
		return block;
	}

	private renderText(b: TextBlock, delay = 80): void {
		if (b.timer !== undefined) window.clearTimeout(b.timer);
		b.timer = window.setTimeout(() => {
			b.timer = undefined;
			b.el.empty();
			void MarkdownRenderer.render(this.host.app, b.text, b.el, this.host.sourcePath(), this.host.component).then(() => this.scroll());
		}, delay);
	}

	/** Record time to first token for the turn now streaming (shown in its footer). */
	setFirstToken(ms: number): void {
		this.ensureTurn().firstTokenMs = ms;
	}

	/** Close the current turn: footer with timing and actions. */
	endTurn(): void {
		const t = this.turn;
		if (!t) return;
		this.turn = null;
		t.groups.forEach((g) => g.finish());
		for (const s of this.tools.values()) {
			if (!s.step.done) {
				s.step.done = true;
				s.group.renderTool(s.step);
				s.group.update();
			}
		}
		const text = t.texts.map((b) => b.text).join("\n\n").trim();
		if (!text) return;
		const footer = t.el.createDiv({ cls: "pi-msg-actions pi-turn-footer" });
		this.action(footer, "copy", "Copy", () => this.host.copy(text));
		this.action(footer, "file-input", "Insert at cursor", () => this.host.insertText(text, "insert"));
		if (this.host.canReplace()) this.action(footer, "replace", "Replace selection", () => this.host.insertText(text, "replace"));
		if (t.userIndex >= 0) this.action(footer, "refresh-cw", "Regenerate", () => this.host.onRegenerate(t.userIndex));
		if (t.firstTokenMs !== undefined) {
			footer.createSpan({
				cls: "pi-turn-timing",
				text: `first token ${(t.firstTokenMs / 1000).toFixed(1)} s`,
				attr: { title: "Time from sending your message to the first streamed token" },
			});
		}
	}

	private action(parent: HTMLElement, icon: string, label: string, onClick: () => void): void {
		const b = parent.createDiv({ cls: "clickable-icon", attr: { "aria-label": label } });
		setIcon(b, icon);
		b.onclick = onClick;
	}

	// ------------------------------------------------------------ notes & errors

	note(text: string, icon = "info"): HTMLElement {
		const el = this.ensureTurnOrRoot().createDiv({ cls: "pi-note-row" });
		setIcon(el.createSpan({ cls: "pi-note-icon" }), icon);
		el.createSpan({ text });
		this.scroll();
		return el;
	}

	private ensureTurnOrRoot(): HTMLElement {
		return this.turn?.el ?? this.el;
	}

	/** A background agent's result (pi-subagents), labelled with who produced it. */
	agentResult(title: string, body: string, failed: boolean): void {
		this.el.querySelector(".pi-empty")?.remove();
		const card = this.ensureTurnOrRoot().createDiv({ cls: "pi-agent-result" + (failed ? " is-failed" : "") });
		const det = card.createEl("details");
		const sum = det.createEl("summary");
		setIcon(sum.createSpan({ cls: "pi-agent-result-icon" }), failed ? "alert-triangle" : "bot");
		sum.createSpan({ text: title });
		const bodyEl = det.createDiv({ cls: "pi-agent-result-body" });
		if (body) void MarkdownRenderer.render(this.host.app, body, bodyEl, this.host.sourcePath(), this.host.component);
		this.scroll();
	}

	error(err: FriendlyError): void {
		this.el.querySelector(".pi-empty")?.remove();
		const card = this.ensureTurnOrRoot().createDiv({ cls: "pi-error-card" });
		const head = card.createDiv({ cls: "pi-error-head" });
		setIcon(head.createSpan({ cls: "pi-error-icon" }), "alert-triangle");
		head.createSpan({ text: err.title });
		if (err.hint) card.createDiv({ cls: "pi-error-hint", text: err.hint });
		const btns = card.createDiv({ cls: "pi-error-actions" });
		const labels = { retry: "Retry", "choose-model": "Choose another model", settings: "Open model settings", "new-chat": "New chat" };
		for (const a of err.actions) {
			const b = btns.createEl("button", { text: labels[a] });
			b.onclick = () => this.host.onErrorAction(a);
		}
		if (err.raw && err.raw !== err.title) {
			const det = card.createEl("details", { cls: "pi-error-raw" });
			det.createEl("summary", { text: "Details" });
			det.createEl("pre", { text: err.raw });
		}
		this.scroll(true);
	}

	// ------------------------------------------------------------ history

	renderHistory(messages: any[]): void {
		this.clear();
		for (const m of messages) {
			switch (m.role) {
				case "user":
					this.addUser(textOf(m.content));
					break;
				case "assistant": {
					this.ensureTurn();
					for (const c of m.content ?? []) {
						if (c.type === "text" && c.text?.trim()) {
							const b = this.newText();
							b.text = c.text;
							void MarkdownRenderer.render(this.host.app, c.text, b.el, this.host.sourcePath(), this.host.component);
						} else if (c.type === "thinking" && c.thinking?.trim()) {
							const s = this.group().addThinking();
							s.text = c.thinking;
							s.startedAt = undefined;
							s.endedAt = undefined;
							s.body.setText(c.thinking);
							s.label.setText("Thought");
						} else if (c.type === "toolCall") {
							const g = this.group();
							this.tools.set(c.id, { step: g.addTool(c.id, c.name, c.arguments), group: g });
						}
					}
					this.turn?.group?.update();
					if (m.stopReason === "error" && m.errorMessage) this.note(m.errorMessage, "alert-triangle");
					break;
				}
				case "toolResult":
					this.toolEnd(m.toolCallId, m, !!m.isError);
					break;
				case "custom":
					if (m.customType === "subagent-notify") {
						const d = describeAgentResult(m.details, textOf(m.content));
						this.agentResult(d.title, d.body, d.failed);
					} else if (m.display) {
						const el = this.ensureTurnOrRoot().createDiv({ cls: "pi-msg pi-custom" });
						void MarkdownRenderer.render(this.host.app, textOf(m.content), el, this.host.sourcePath(), this.host.component);
					}
					break;
				case "compactionSummary":
					this.note("Earlier conversation was compacted to save context.", "fold-vertical");
					break;
			}
		}
		this.endTurn();
		this.scroll(true);
	}
}
