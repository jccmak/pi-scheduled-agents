import * as fs from "fs";
import { App, Modal, Notice } from "obsidian";
import type PiPlugin from "../main";
import { ParsedRunLog, parseRunLog, RunLogEnd, RunHistoryEntry, runHistoryMatchesAgent, startedAtFromRunId } from "../agents/runLog";
import type { PipelineInfo } from "../agents/runner";
import type { PendingRun } from "../agents/apply";
import { openReview } from "./ReviewModal";

/** Read-only view of one run's log file: facts, result, tool calls, and the prompts and policy it ran with. */

/** Text longer than this is cut short in a block until "Show all" is pressed. */
const CLIP = 4000;
const ARGS_PREVIEW = 120;

const TRIGGER_LABEL: Record<string, string> = {
	manual: "Started by you",
	scheduled: "Started by its schedule",
	"catch-up": "Catching up a missed run",
	pipeline: "As a pipeline step",
	revision: "Revision request",
};
const STATUS_LABEL: Record<string, string> = { ok: "ok", failed: "failed", timeout: "timed out", "no-output": "no output" };

export function statusLabel(status: string): string {
	return STATUS_LABEL[status] ?? status;
}

/** Status pill: green for ok, amber for a run that finished without its output, red for failed or timed out. */
export function statusBadge(parent: HTMLElement, status: string): HTMLElement {
	const tone = status === "ok" ? "is-ok" : status === "no-output" ? "is-warn" : status === "failed" || status === "timeout" ? "is-failed" : "";
	return parent.createSpan({ cls: tone ? `pi-runlog-badge ${tone}` : "pi-runlog-badge", text: statusLabel(status) });
}

function triggerText(trigger: string | undefined, pipeline: PipelineInfo | undefined): string | undefined {
	if (trigger && TRIGGER_LABEL[trigger]) return TRIGGER_LABEL[trigger];
	if (pipeline) return TRIGGER_LABEL.pipeline;
	return trigger || undefined;
}

function fmtDuration(ms: number): string {
	if (!Number.isFinite(ms)) return "Not recorded";
	if (ms < 1000) return `${Math.round(ms)} ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
	const s = Math.round(ms / 1000);
	return `${Math.floor(s / 60)} min ${s % 60} s`;
}

function clip(s: string, n: number): string {
	return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/** Compact one-line preview of a tool call's arguments. */
function argsPreview(args: unknown): string {
	if (args === undefined) return "";
	const text = typeof args === "string" ? args : (JSON.stringify(args) ?? "");
	return clip(text.replace(/\s+/g, " ").trim(), ARGS_PREVIEW);
}

function prettyJson(value: unknown): string {
	if (value === undefined) return "Not recorded";
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value, null, 2) ?? "Not recorded";
	} catch {
		return String(value);
	}
}

/** A monospace block, cut at CLIP characters with a "Show all" button when longer. */
function clippedBlock(parent: HTMLElement, text: string, cls = ""): void {
	const pre = parent.createEl("pre", { cls: cls ? `pi-runlog-pre ${cls}` : "pi-runlog-pre" });
	if (text.length <= CLIP) {
		pre.setText(text);
		return;
	}
	pre.setText(`${text.slice(0, CLIP)}\n…`);
	const btn = parent.createEl("button", { cls: "pi-runlog-link", text: `Show all (${text.length.toLocaleString()} characters)` });
	btn.onclick = () => {
		pre.setText(text);
		btn.remove();
	};
}

/** Collapsed-by-default block with a summary line. */
function collapsible(parent: HTMLElement, title: string, fill: (body: HTMLElement) => void): void {
	const d = parent.createEl("details", { cls: "pi-runlog-details" });
	d.createEl("summary", { text: title });
	fill(d.createDiv({ cls: "pi-runlog-details-body" }));
}

function section(parent: HTMLElement, title: string): HTMLElement {
	const sec = parent.createDiv({ cls: "pi-runlog-section" });
	sec.createDiv({ cls: "pi-runlog-section-title", text: title });
	return sec;
}

/** Logs larger than this are read in part: the start and the end only. */
const LARGE_BYTES = 20 * 1024 * 1024;
const LARGE_HEAD_BYTES = 2 * 1024 * 1024;
const LARGE_TAIL_BYTES = 4 * 1024 * 1024;
/** Keep a click-to-copy from allocating an unreasonable string or overwhelming the clipboard. */
const COPY_MAX_BYTES = 50 * 1024 * 1024;

type Loaded = { ok: true; log: ParsedRunLog; large: boolean } | { ok: false; message: string };

/**
 * The log's text. A large file gives its first 2 MB and last 4 MB, joined by a line break: parseRunLog skips the
 * cut lines, and the middle of a log is mostly streamed message updates.
 */
async function readLogText(logPath: string): Promise<{ text: string; large: boolean }> {
	const stat = await fs.promises.stat(logPath);
	if (stat.size <= LARGE_BYTES) return { text: await fs.promises.readFile(logPath, "utf8"), large: false };
	const fh = await fs.promises.open(logPath, "r");
	try {
		const head = Buffer.alloc(LARGE_HEAD_BYTES);
		const headRead = (await fh.read(head, 0, LARGE_HEAD_BYTES, 0)).bytesRead;
		const tail = Buffer.alloc(LARGE_TAIL_BYTES);
		const tailRead = (await fh.read(tail, 0, LARGE_TAIL_BYTES, stat.size - LARGE_TAIL_BYTES)).bytesRead;
		const text = `${head.subarray(0, headRead).toString("utf8")}\n${tail.subarray(0, tailRead).toString("utf8")}`;
		return { text, large: true };
	} finally {
		await fh.close();
	}
}

async function loadLog(logPath: string): Promise<Loaded> {
	let read: { text: string; large: boolean };
	try {
		read = await readLogText(logPath);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException).code;
		return {
			ok: false,
			message: code === "ENOENT" ? "The log file is missing. It may have been cleaned up." : `Couldn't read the log: ${(e as Error).message}`,
		};
	}
	const log = parseRunLog(read.text);
	return log ? { ok: true, log, large: read.large } : { ok: false, message: "This file isn't a readable run log." };
}

class RunLogModal extends Modal {
	/** Set when the modal closes before its log has been read. */
	private closedEarly = false;

	constructor(
		app: App,
		private logPath: string,
		private plugin: PiPlugin,
		private history: RunHistoryEntry[] = [],
		private selectedRunId?: string,
	) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass("pi-runlog-modal");
		this.contentEl.addClass("pi-runlog");
		this.setTitle("Run log");
		if (this.history.length) this.runSelector();
		void this.loadSelected(this.logPath);
	}

	private loadToken = 0;
	private async loadSelected(logPath: string): Promise<void> {
		this.logPath = logPath;
		const token = ++this.loadToken;
		this.contentEl.querySelectorAll(".pi-runlog-loading").forEach((el) => el.remove());
		this.contentEl.querySelectorAll(".pi-runlog-content").forEach((el) => el.remove());
		const loading = this.contentEl.createDiv({ cls: "pi-runlog-muted pi-runlog-loading", text: "Reading log…" });
		void Promise.all([
			loadLog(logPath),
			this.plugin.stagedRuns().catch(() => ({ pending: [], recent: [] })),
		]).then(async ([loaded, staged]) => {
			if (this.closedEarly || token !== this.loadToken) return;
			loading.remove();
			if (!loaded.ok) {
				const content = this.contentEl.createDiv({ cls: "pi-runlog-content" });
				content.createDiv({ cls: "pi-runlog-warn", text: loaded.message });
				content.createDiv({ cls: "pi-runlog-path", text: this.logPath });
				this.copyActions(content);
				this.footer(content);
				return;
			}
			const stepIds = new Set((loaded.log.end?.steps ?? []).map((step) => step.runId));
			const ids = [loaded.log.runId, ...stepIds];
			const audited = [...staged.pending, ...staged.recent].filter((run) => ids.includes(run.manifest.runId));
			let archived: PendingRun[] = [];
			try {
				archived = await this.plugin.trashedAuditRuns(ids);
			} catch {
				// The log itself remains useful when audit metadata cannot be looked up.
			}
			if (this.closedEarly || token !== this.loadToken) return;
			this.contentEl.querySelectorAll(".pi-runlog-content").forEach((el) => el.remove());
			const content = this.contentEl.createDiv({ cls: "pi-runlog-content" });
			this.render(content, loaded.log, loaded.large, [...audited, ...archived], new Set(archived.map((run) => run.root)));
		});
	}

	private runSelector(): void {
		const row = this.contentEl.createDiv({ cls: "pi-runlog-selector" });
		row.createEl("label", { text: "Run" });
		const select = row.createEl("select", { attr: { "aria-label": "Choose a run log" } });
		for (const run of this.history) {
			const when = new Date(run.finishedAt ?? run.startedAt).toLocaleString();
			const trigger = run.trigger ?? "legacy";
			const option = select.createEl("option", { text: `${when} · ${trigger} · ${run.status}` });
			option.value = run.runId;
			option.selected = run.runId === this.selectedRunId;
		}
		select.onchange = () => {
			const run = this.history.find((entry) => entry.runId === select.value);
			if (!run) return;
			this.selectedRunId = run.runId;
			void this.loadSelected(run.logPath);
		};
	}

	onClose(): void {
		this.closedEarly = true;
		this.contentEl.empty();
	}

	private render(contentEl: HTMLElement, log: ParsedRunLog, large: boolean, audited: PendingRun[], archivedRoots: Set<string>): void {
		const end = log.end;
		this.setTitle(`${log.agent}: run log`);
		contentEl.createDiv({ cls: "pi-runlog-path", text: this.logPath });
		this.copyActions(contentEl);
		if (large) contentEl.createDiv({ cls: "pi-runlog-muted", text: "This log is large; showing the start and end." });

		this.facts(contentEl, log, end);

		const result = section(contentEl, "Result");
		if (!end) {
			result.createDiv({ cls: "pi-runlog-warn", text: "This run didn't finish: Obsidian may have closed during it." });
		} else {
			if (end.error) result.createDiv({ cls: "pi-runlog-error", text: end.error });
			for (const path of end.blockedWrites ?? []) result.createDiv({ cls: "pi-runlog-warn", text: `Write blocked by permissions: ${path}` });
			const summary = end.summary.trim();
			if (summary) result.createDiv({ cls: "pi-runlog-text", text: summary });
			else if (!end.error) result.createDiv({ cls: "pi-runlog-muted", text: "No summary." });
		}

		this.toolCalls(section(contentEl, `Tool calls (${log.toolCalls.length})`), log);
		this.auditSection(contentEl, audited, archivedRoots);

		collapsible(contentEl, "Task prompt", (body) => clippedBlock(body, log.task || "Not recorded"));
		collapsible(contentEl, "System prompt", (body) => clippedBlock(body, log.systemPrompt || "Not recorded"));
		collapsible(contentEl, "Policy", (body) => clippedBlock(body, prettyJson(log.policy)));

		this.footer(contentEl);
	}

	private auditSection(parent: HTMLElement, runs: PendingRun[], archivedRoots: Set<string>): void {
		const entries = runs.flatMap((run) => run.manifest.applyAudit?.map((entry) => ({ run, entry })) ?? []);
		if (!entries.length) return;
		const sec = section(parent, "Apply audit");
		for (const { run, entry } of entries) {
			const line = sec.createDiv({ cls: "pi-runlog-text" });
			const applied = entry.source === "automatic" && entry.outcome === "applied";
			const archived = archivedRoots.has(run.root);
			const canUndo = !archived && run.manifest.changes.some((change) => change.kind === entry.kind && `${change.kind}:${change.path}->${change.to ?? ""}` === entry.changeKey && change.applied);
			line.setText(`${applied ? "Applied automatically" : entry.outcome} · ${entry.kind} · ${entry.paths.join(" → ")} · ${entry.timestamp}${entry.reason ? ` · ${entry.reason}` : ""}${archived ? " · in trash" : canUndo ? " · undo available in View changes" : ""}`);
			if (!archived) sec.createEl("button", { text: "View changes" }).onclick = () => void openReview(this.plugin, run.root);
		}
	}

	private facts(parent: HTMLElement, log: ParsedRunLog, end: RunLogEnd | undefined): void {
		const grid = parent.createDiv({ cls: "pi-runlog-facts" });
		const cell = (label: string, fill: (value: HTMLElement) => void) => {
			const c = grid.createDiv({ cls: "pi-runlog-fact" });
			c.createDiv({ cls: "pi-runlog-fact-label", text: label });
			fill(c.createDiv({ cls: "pi-runlog-fact-value" }));
		};
		const text = (label: string, value: string | undefined) => cell(label, (v) => v.setText(value ?? "Not recorded"));

		cell("Status", (v) => {
			if (end) statusBadge(v, end.status);
			else v.setText("Unfinished");
		});
		text("Model", end?.model ?? log.model);
		text("Trigger", triggerText(end?.trigger, end?.pipeline) ?? "Not recorded");
		const started = end?.startedAt ?? startedAtFromRunId(log.runId);
		const startedMs = started ? Date.parse(started) : NaN;
		text("Started", Number.isNaN(startedMs) ? undefined : new Date(startedMs).toLocaleString());
		text("Duration", end ? fmtDuration(end.durationMs) : undefined);
		text("First token", end?.ttftMs !== undefined ? fmtDuration(end.ttftMs) : undefined);
		text("Prompt size", end?.firstTurnTokens !== undefined ? `${end.firstTurnTokens.toLocaleString()} tokens` : undefined);
		text("Tool calls", String(end?.toolCalls ?? log.toolCalls.length));
		text("Attempts", end?.attempts !== undefined ? String(end.attempts) : undefined);
		if (end?.staged) text("Staged", `${end.staged.changes} ${end.staged.changes === 1 ? "change" : "changes"}`);
		if (end?.pipeline) text("Pipeline", `Step ${end.pipeline.step} of ${end.pipeline.of} of ${end.pipeline.name}`);
	}

	private toolCalls(sec: HTMLElement, log: ParsedRunLog): void {
		if (!log.toolCalls.length) {
			sec.createDiv({ cls: "pi-runlog-muted", text: "No tool calls." });
			return;
		}
		const list = sec.createEl("ol", { cls: "pi-runlog-calls" });
		for (const call of log.toolCalls) {
			const li = list.createEl("li", { cls: "pi-runlog-call" });
			const head = li.createDiv({ cls: "pi-runlog-call-head" });
			head.createSpan({ cls: "pi-runlog-call-name", text: call.name });
			head.createSpan({ cls: "pi-runlog-call-args", text: argsPreview(call.args) });
			head.createSpan({
				cls: call.error ? "pi-runlog-mark is-error" : "pi-runlog-mark is-ok",
				text: call.error ? "✗" : "✓",
				attr: { "aria-label": call.error ? "Refused or failed" : "Succeeded" },
			});
			if (call.durationMs !== undefined) head.createSpan({ cls: "pi-runlog-muted", text: fmtDuration(call.durationMs) });
			collapsible(li, "Details", (body) => {
				body.createDiv({ cls: "pi-runlog-label", text: "Arguments" });
				clippedBlock(body, prettyJson(call.args));
				body.createDiv({ cls: "pi-runlog-label", text: "Result" });
				clippedBlock(body, call.result ?? "No result recorded.", call.error ? "is-error" : "");
				if (call.resultClipped) body.createDiv({ cls: "pi-runlog-muted", text: "(result clipped; open the raw log for the full text)" });
			});
		}
	}

	private copyActions(parent: HTMLElement): void {
		const foot = parent.createDiv({ cls: "pi-runlog-foot" });
		const copy = foot.createEl("button", { cls: "mod-cta", text: "Copy full log" });
		copy.setAttribute("aria-label", "Copy the complete raw JSONL run log");
		copy.onclick = async () => {
			copy.disabled = true;
			copy.setText("Reading log…");
			try {
				const stat = await fs.promises.stat(this.logPath);
				if (stat.size > COPY_MAX_BYTES) {
					new Notice(`This log is too large to copy here (${(stat.size / 1024 / 1024).toFixed(0)} MB). Use Copy log path to open it in a text editor.`);
					return;
				}
				const raw = await fs.promises.readFile(this.logPath, "utf8");
				if (!navigator.clipboard?.writeText) throw new Error("Clipboard access is unavailable");
				await navigator.clipboard.writeText(raw);
				new Notice("Copied the full run log.");
			} catch (e) {
				new Notice(`Couldn't copy the run log: ${(e as Error).message || "unknown error"}`);
			} finally {
				copy.disabled = false;
				copy.setText("Copy full log");
			}
		};
		foot.createEl("button", { text: "Copy log path" }).onclick = () => {
			if (!navigator.clipboard?.writeText) {
				new Notice("Couldn't copy the log path: clipboard access is unavailable.");
				return;
			}
			void navigator.clipboard.writeText(this.logPath).then(
				() => new Notice("Copied the log path."),
				() => new Notice("Couldn't copy the log path."),
			);
		};
	}

	private footer(parent: HTMLElement): void {
		const foot = parent.createDiv({ cls: "pi-runlog-foot" });
		foot.createEl("button", { text: "Close" }).onclick = () => this.close();
	}
}

/** Open the run log at `logPath` (absolute). Missing or unreadable files show a message instead. */
export function openRunLog(plugin: PiPlugin, logPath: string): void {
	const selected = plugin.runHistory().find((entry) => entry.logPath === logPath);
	let history = selected ? historyForAgent(plugin, selected.agentPath, selected.agent) : [];
	if (selected && !history.some((entry) => entry.runId === selected.runId)) history = [selected];
	new RunLogModal(plugin.app, logPath, plugin, history, selected?.runId).open();
}

/** Open a selected agent's retained logs; new records match by canonical path, legacy only by unique name. */
export function openAgentRunLogs(plugin: PiPlugin, agentPath: string): void {
	const name = agentPath.split("/").at(-1)?.replace(/\.md$/i, "") ?? "";
	const history = historyForAgent(plugin, agentPath, name);
	const selected = history[0];
	if (!selected) {
		new Notice("This agent has no retained run logs.");
		return;
	}
	new RunLogModal(plugin.app, selected.logPath, plugin, history, selected.runId).open();
}

function historyForAgent(plugin: PiPlugin, agentPath: string | undefined, name: string): RunHistoryEntry[] {
	const matching = plugin.agentFiles().filter((file) => agentPath ? file.path === agentPath : file.basename === name);
	return matching.length === 1 ? plugin.runHistory().filter((entry) => runHistoryMatchesAgent(entry, matching[0])) : [];
}
