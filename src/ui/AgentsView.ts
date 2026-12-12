import { Component, ItemView, Modal, normalizePath, Notice, Setting, setIcon, TFile, WorkspaceLeaf } from "obsidian";
import { askConfirm } from "../modals";
import type PiPlugin from "../main";
import type { AgentEntry, ScheduleStatus } from "../agents/scheduler";
import { PendingRun } from "../agents/apply";
import type { RunResult } from "../agents/runner";
import type { RunHistoryEntry } from "../agents/runLog";
import { parseSchedule } from "../agents/schedule";
import { relativeTime } from "./history";
import type { TrashEntry } from "../agents/retention";
import type { StagingManifest } from "../agents/staging";
import { openReview } from "./ReviewModal";
import { openAgentRunLogs, openRunLog, statusBadge } from "./RunLogModal";
import { AGENTS_ICON } from "./icons";
import { openAgentSchedule } from "./AgentScheduleModal";
import { openAgentCreation } from "./AgentCreationModal";
import { openAgentSettings } from "./AgentSettingsModal";
import { orderAgentReviewRuns } from "../agents/reviewQueue";

export const VIEW_TYPE_PI_AGENTS = "pi-agents";

const RENDER_DEBOUNCE_MS = 150;
const REFRESH_MS = 30_000;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const clip = (s: string, n = 120) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const pad2 = (n: number) => (n < 10 ? `0${n}` : `${n}`);
const hhmm = (d: Date) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;

/** One-line status for a finished run, plus whether it failed. */
function describeResult(r: RunResult, manifest = r.staged): { text: string; failed: boolean } {
	if (r.status === "ok") {
		// The run's own count (for a pipeline, the sum over its steps) when the run reports one.
		const n = manifest?.changes.filter((c) => !c.applied && !c.discarded).length ?? r.stagedCount ?? 0;
		const applied = manifest?.changes.filter((c) => c.applied).length ?? 0;
		const outcomes = [applied ? `${applied} applied` : "", n ? `${n} staged for review` : ""].filter(Boolean);
		return { text: outcomes.join(" · ") || "Completed", failed: false };
	}
	const label = r.status === "timeout" ? "Timed out" : r.status === "no-output" ? "Finished without its output" : "Failed";
	return { text: r.error ? `${label}: ${clip(r.error)}` : label, failed: true };
}

export class AgentsView extends ItemView {
	private panel: AgentManagementPanel | null = null;

	constructor(leaf: WorkspaceLeaf, private plugin: PiPlugin) { super(leaf); }
	getViewType(): string { return VIEW_TYPE_PI_AGENTS; }
	getDisplayText(): string { return "Pi agents"; }
	getIcon(): string { return AGENTS_ICON; }

	async onOpen(): Promise<void> {
		this.panel = this.addChild(new AgentManagementPanel(this.contentEl, this.plugin));
	}

	async onClose(): Promise<void> {
		if (this.panel) this.removeChild(this.panel);
		this.panel = null;
	}
}

export type AgentManagementSection = "review" | "agents" | "history" | "trash";
type ManagementTab = AgentManagementSection;

/** The same management controls in the standalone view and inside chat. */
export class AgentManagementPanel extends Component {
	private bodyEl!: HTMLElement;
	private tabsEl!: HTMLElement;
	/** Bumped on every render; a render that finds a newer generation drops its result. */
	private generation = 0;
	private debounce: number | null = null;
	private agentFilter = "";
	private resultFilter = "";
	private historySort: "newest" | "oldest" | "name" = "newest";

	constructor(
		private contentEl: HTMLElement,
		private plugin: PiPlugin,
		private options: { section?: ManagementTab; actionsEl?: HTMLElement; onNewAgent?: () => void; onManualAgent?: () => void; onSetup?: () => void } = {},
	) {
		super();
	}

	private get app() { return this.plugin.app; }

	onload(): void {
		this.contentEl.empty();
		this.contentEl.addClass("pi-agents-view");
		this.options.section ??= "agents";
		this.buildActions(this.options.actionsEl ?? this.buildHeader());
		this.buildTabs();
		this.bodyEl = this.contentEl.createDiv({ cls: "pi-agents-body" });
		const refresh = () => this.scheduleRender();
		this.registerEvent(this.plugin.events.on("agents-changed", refresh));
		this.registerEvent(this.plugin.events.on("agent-run", refresh));
		// Edits to agent notes and new agent notes show up without a manual refresh. Staged copies don't count.
		this.registerEvent(
			this.app.metadataCache.on("changed", (file: TFile) => {
				if (this.isAgentNote(file)) refresh();
			}),
		);
		// Periodic refresh only while the panel is on screen; otherwise the events cover it. Keeps "Next" fresh.
		this.registerInterval(
			window.setInterval(() => {
				if (this.contentEl.isShown()) void this.render();
			}, REFRESH_MS),
		);
		void this.render();
	}

	onunload(): void {
		this.generation++;
		if (this.debounce !== null) window.clearTimeout(this.debounce);
		this.options.actionsEl?.empty();
		this.contentEl.empty();
		this.contentEl.removeClass("pi-agents-view");
	}

	/** A note directly in the agents folder (not in its Staged/ subfolder). */
	private isAgentNote(file: TFile): boolean {
		const folder = normalizePath(this.plugin.agentsFolder);
		return file.path.startsWith(`${folder}/`) && !file.path.slice(folder.length + 1).includes("/");
	}

	private buildHeader(): HTMLElement {
		const head = this.contentEl.createDiv({ cls: "pi-workspace-strip" });
		head.createSpan({ cls: "pi-agents-title", text: "Agents" });
		return head.createDiv({ cls: "pi-workspace-actions", attr: { role: "group", "aria-label": "Agent actions" } });
	}

	private buildActions(actions: HTMLElement): void {
		this.iconButton(actions, "message-square-plus", "New agent in chat", this.options.onNewAgent ?? (() => void this.plugin.newAgentInChat()));
		this.iconButton(actions, "file-plus", "Create agent manually", () => this.createAgentManually());
		this.iconButton(actions, "refresh-cw", "Refresh", () => void this.render());
		this.iconButton(actions, "settings", "Settings", () => this.openSettings());
	}

	private buildTabs(): void {
		this.tabsEl = this.contentEl.createDiv({ cls: "pi-agents-tabs" });
		const tabList = this.tabsEl.createDiv({ cls: "pi-agents-tab-list", attr: { role: "tablist", "aria-label": "Agent sections" } });
		const tabs: Array<[ManagementTab, string]> = [["agents", "Agents"], ["review", "Review"], ["history", "History"], ["trash", "Trash"]];
		for (const [section, label] of tabs) {
			const tab = tabList.createEl("button", { text: label, attr: { type: "button", role: "tab", "aria-selected": "false", tabindex: "-1" } });
			tab.dataset.section = section;
			tab.onclick = () => this.selectSection(section);
			tab.onkeydown = (event) => {
				const index = tabs.findIndex(([key]) => key === section);
				const next = event.key === "ArrowRight" ? (index + 1) % tabs.length : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
				if (next < 0) return;
				event.preventDefault();
				this.selectSection(tabs[next][0]);
				this.tabsEl.querySelector<HTMLButtonElement>(`[data-section="${tabs[next][0]}"]`)?.focus();
			};
		}
		const actions = this.tabsEl.createDiv({ cls: "pi-agents-tab-actions", attr: { role: "group", "aria-label": "Section actions" } });
		const power = actions.createEl("button", { cls: "clickable-icon pi-agents-toolbar-icon", attr: { type: "button", "aria-label": "Pause scheduled runs on this device", "aria-pressed": "true", title: "Pause scheduled runs on this device" } });
		setIcon(power, "power");
		power.dataset.toolbar = "power";
		power.onclick = () => {
			this.plugin.setScheduledOnDevice(!this.plugin.scheduledOnDevice());
			this.updateTabSelection();
			this.scheduleRender();
		};
		const bulkSchedule = actions.createEl("button", { cls: "clickable-icon pi-agents-toolbar-icon", attr: { type: "button", "aria-label": "Enable all schedules", title: "Enable all schedules" } });
		setIcon(bulkSchedule, "calendar-check");
		bulkSchedule.dataset.toolbar = "schedule-all";
		bulkSchedule.onclick = () => void this.toggleAllSchedules();
		const approveAll = actions.createEl("button", { cls: "clickable-icon pi-agents-toolbar-icon", attr: { type: "button", "aria-label": "Approve all pending changes", title: "Approve all pending changes" } });
		setIcon(approveAll, "check-check"); approveAll.dataset.toolbar = "approve-all";
		approveAll.onclick = () => void this.approveAll();
		const denyAll = actions.createEl("button", { cls: "clickable-icon pi-agents-toolbar-icon", attr: { type: "button", "aria-label": "Deny all pending changes", title: "Deny all pending changes" } });
		setIcon(denyAll, "x"); denyAll.dataset.toolbar = "deny-all";
		denyAll.onclick = () => void this.denyAll();
		this.updateTabSelection();
	}

	private updateTabSelection(): void {
		const selected = this.options.section ?? "agents";
		this.tabsEl.dataset.section = selected;
		this.tabsEl?.querySelectorAll<HTMLButtonElement>("[role=tab]").forEach((tab) => {
			const active = tab.dataset.section === selected;
			tab.setAttribute("aria-selected", String(active));
			tab.tabIndex = active ? 0 : -1;
		});
		const power = this.tabsEl?.querySelector<HTMLButtonElement>("[data-toolbar=power]");
		if (power) {
			const on = this.plugin.scheduledOnDevice();
			power.setAttribute("aria-pressed", String(on));
			power.setAttribute("aria-label", on ? "Pause scheduled runs on this device" : "Resume scheduled runs on this device");
			power.title = on ? "Pause scheduled runs on this device" : "Resume scheduled runs on this device";
		}
		const sectionActions = this.tabsEl?.querySelector<HTMLElement>(".pi-agents-tab-actions");
		sectionActions?.querySelectorAll<HTMLElement>("[data-toolbar]").forEach((button) => {
			const key = (button as HTMLButtonElement).dataset.toolbar;
			button.hidden = selected === "agents" ? key === "approve-all" || key === "deny-all" : selected === "review" ? key === "power" || key === "schedule-all" : true;
		});
	}

	private createAgentManually(): void {
		if (this.options.onManualAgent) this.options.onManualAgent();
		else openAgentCreation(this.plugin);
	}

	private async toggleAllSchedules(): Promise<void> {
		const entries = await this.plugin.agentEntries();
		const eligible = entries.filter(({ spec }) => hasSchedule(spec.schedule) && spec.enabled !== false && !spec.problems.length);
		if (!eligible.length) return;
		const pause = eligible.every(({ path }) => !this.plugin.agentIsPaused(path));
		this.plugin.setAllAgentSchedulesPaused(eligible, pause);
		this.scheduleRender();
	}

	private async approveAll(): Promise<void> {
		const { pending } = await this.plugin.stagedRuns();
		const roots = [...new Set(pending.map((run) => run.root))];
		if (!roots.length) return;
		try {
			const result = await this.plugin.approveAgentRuns(roots);
			if (result.skipped.length) new Notice(`Applied ${result.applied}; ${result.skipped.length} skipped. Review the remaining conflicts.`);
			else new Notice(`Applied ${result.applied} changes.`);
			this.plugin.agentsChanged();
			this.scheduleRender();
		} catch (e) { new Notice(`Couldn't approve pending changes: ${e instanceof Error ? e.message : String(e)}`); }
	}

	private async denyAll(): Promise<void> {
		const { pending } = await this.plugin.stagedRuns();
		const roots = [...new Set(pending.map((run) => run.root))];
		if (!roots.length) return;
		const preview = pending.filter((run) => roots.includes(run.root)).map((run) => `${run.manifest.agent} · ${new Date(run.manifest.createdAt).toLocaleString()}`).join("\n");
		if (!await askConfirm(this.app, "Deny all pending changes?", `Dismiss pending changes from these runs.\n\n${preview}`, { confirmLabel: "Deny all", cancelLabel: "Cancel", warning: true })) return;
		try {
			const result = await this.plugin.denyAgentRuns(roots);
			if (result.skipped.length) new Notice(`Denied ${result.denied}; ${result.skipped.length} could not be denied.`);
			else new Notice(`Denied ${result.denied} pending changes.`);
			this.plugin.agentsChanged();
			this.scheduleRender();
		} catch (e) { new Notice(`Couldn't deny pending changes: ${e instanceof Error ? e.message : String(e)}`); }
	}

	showSection(section: AgentManagementSection): void {
		this.selectSection(section);
	}

	private selectSection(section: ManagementTab): void {
		this.bodyEl.scrollTop = 0;
		if (this.options.section === section) return;
		this.options.section = section;
		this.updateTabSelection();
		void this.render();
	}

	cancelConfirmation(): void {
	}

	private iconButton(parent: HTMLElement, icon: string, label: string, onClick: () => void): void {
		const b = parent.createEl("button", { cls: "clickable-icon", attr: { type: "button", "aria-label": label } });
		setIcon(b, icon);
		b.onclick = onClick;
	}

	private openSettings(): void {
		const setting = (this.app as any).setting;
		setting?.open();
		setting?.openTabById(this.plugin.manifest.id);
	}

	/** Coalesce bursts of change events into one render. */
	private scheduleRender(): void {
		if (this.debounce !== null) window.clearTimeout(this.debounce);
		this.debounce = window.setTimeout(() => {
			this.debounce = null;
			void this.render();
		}, RENDER_DEBOUNCE_MS);
	}

	private async render(): Promise<void> {
		const gen = ++this.generation;
		try {
			const [{ pending, recent }, entries, trash] = await Promise.all([this.plugin.stagedRuns(), this.plugin.agentEntries(), this.plugin.trashedRuns()]);
			if (gen !== this.generation) return;
			this.updateToolbarAvailability(entries, pending);
			// Rebuilding the list would jump the panel back to the top; keep the reader where they were.
			const scrollers = [this.contentEl, this.bodyEl];
			const tops = scrollers.map((el) => el.scrollTop);
			this.bodyEl.empty();
			const body = this.bodyEl;
			switch (this.options.section ?? "agents") {
				case "agents": this.renderAgents(body, entries, new Map([...pending, ...recent].map(({ manifest }) => [manifest.runId, manifest]))); break;
				case "review":
					if (pending.length) this.renderRuns(body, pending);
					else body.createDiv({ cls: "pi-agents-empty", text: "Nothing to review." });
					break;
				case "history":
					this.renderHistory(body, [...pending, ...recent]);
					break;
				case "trash": this.renderTrash(body, trash); break;
			}
			this.tabsEl.style.setProperty("--pi-agents-scrollbar-width", `${body.offsetWidth - body.clientWidth}px`);
			scrollers.forEach((el, i) => (el.scrollTop = tops[i]));
		} catch (e) {
			console.error("[pi-copilot] agents panel render failed", e);
		}
	}

	private updateToolbarAvailability(entries: AgentEntry[], pending: PendingRun[]): void {
		this.updateTabSelection();
		const schedule = this.tabsEl.querySelector<HTMLButtonElement>("[data-toolbar=schedule-all]");
		if (schedule) {
			const eligible = entries.filter(({ spec }) => hasSchedule(spec.schedule) && spec.enabled !== false && !spec.problems.length);
			const anyPaused = eligible.some(({ path }) => this.plugin.agentIsPaused(path));
			schedule.disabled = eligible.length === 0;
			schedule.setAttribute("aria-label", anyPaused ? "Enable all schedules" : "Pause all schedules");
			schedule.title = anyPaused ? "Enable all schedules" : "Pause all schedules";
			setIcon(schedule, anyPaused ? "calendar-check" : "calendar-x");
		}
		for (const key of ["approve-all", "deny-all"]) {
			const button = this.tabsEl.querySelector<HTMLButtonElement>(`[data-toolbar=${key}]`);
			if (button) button.disabled = pending.length === 0;
		}
	}

	// ------------------------------------------------------------ to review

	private renderRuns(body: HTMLElement, runs: PendingRun[]): void {
		const sec = body.createDiv({ cls: "pi-agents-section" });
		for (const run of orderAgentReviewRuns(runs)) this.runCard(sec, run);
	}

	private runCard(parent: HTMLElement, run: PendingRun): void {
		const m = run.manifest;
		const card = parent.createDiv({ cls: "pi-agents-card" });

		const head = card.createDiv({ cls: "pi-agents-card-head" });
		head.createSpan({ cls: "pi-agents-name", text: m.agent });
		const t = Date.parse(m.createdAt);
		if (!Number.isNaN(t)) head.createSpan({ cls: "pi-agents-time", text: relativeTime(t) });

		const live = m.changes.filter((c) => !c.discarded);
		const applied = live.filter((c) => c.applied).length;
		const counts = plural(live.length, "change") + (applied ? ` · ${applied} applied` : "");
		const revisions = m.revisionRequests ?? [];
		const revisionCount = revisions.length ? ` · ${revisions.filter((r) => r.status === "completed").length}/${revisions.length} revisions completed` : "";
		const step = m.pipeline ? `pipeline ${m.pipeline.name} · step ${m.pipeline.step} of ${m.pipeline.of}` : "";
		card.createDiv({ cls: "pi-agents-meta", text: [step, `${counts}${revisionCount}`].filter(Boolean).join(" · ") });
		if (m.pipeline) card.createDiv({ cls: "pi-agents-muted", text: "Review in step order; later steps build on earlier ones." });

		if (m.summary.trim()) card.createDiv({ cls: "pi-agents-summary", text: m.summary.trim() });

		const actions = card.createDiv({ cls: "pi-agents-actions pi-agents-review-actions" });
		this.rowIcon(actions, "scan-eye", "Review changes", () => void openReview(this.plugin, run.root));
		this.rowIcon(actions, "check", "Approve pending changes", () => void this.approveOne(run.root));
		this.rowIcon(actions, "x", "Deny pending changes or request revision", () => void this.denyOne(run));

	}

	private rowIcon(parent: HTMLElement, icon: string, label: string, onClick: () => void): HTMLButtonElement {
		const button = parent.createEl("button", { cls: "clickable-icon pi-agents-row-icon", attr: { type: "button", "aria-label": label, title: label } });
		setIcon(button, icon);
		button.onclick = onClick;
		return button;
	}

	private async approveOne(root: string): Promise<void> {
		try {
			const result = await this.plugin.approveAgentRuns([root]);
			if (result.skipped.length) new Notice(`Some changes remain: ${result.skipped.join("; ")}`);
			else new Notice(`Applied ${result.applied} changes.`);
			this.plugin.agentsChanged(); this.scheduleRender();
		} catch (e) { new Notice(`Couldn't approve this run: ${e instanceof Error ? e.message : String(e)}`); }
	}

	private async denyOne(run: PendingRun): Promise<void> {
		const canRevise = run.manifest.changes.some((change) => !change.applied && !change.discarded && change.kind !== "folder" && change.kind !== "delete");
		const feedback = await new Promise<string | null>((resolve) => {
			new (class extends Modal {
				onOpen(): void {
					this.titleEl.setText(`Deny changes · ${run.manifest.agent}`);
					const actions = new Setting(this.contentEl).addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()));
					actions.addButton((button) => button.setButtonText("Deny").setWarning().onClick(() => { resolve(""); this.close(); }));
					if (!canRevise) return;
					const field = this.contentEl.createEl("textarea", { cls: "pi-agent-revision-feedback", attr: { rows: "3", "aria-label": "Revision feedback", placeholder: "What should the agent do differently?" } });
					this.contentEl.insertBefore(field, actions.settingEl);
					actions.addButton((button) => {
						button.setButtonText("Deny and request revision").setCta().setDisabled(true);
						field.oninput = () => button.setDisabled(!field.value.trim());
						button.onClick(() => { if (field.value.trim()) { resolve(field.value.trim()); this.close(); } });
					});
				}
				onClose(): void { resolve(null); this.contentEl.empty(); }
			})(this.app).open();
		});
		if (feedback === null) return;
		try {
			if (feedback.trim()) {
				const result = await this.plugin.queueAgentRunRevision(run.root, feedback);
				if (!result) new Notice("The revision couldn't be queued. The run may no longer be pending.");
			} else {
				const result = await this.plugin.denyAgentRuns([run.root]);
				if (result.skipped.length) new Notice(`Could not deny this run: ${result.skipped.join("; ")}`);
			}
			this.plugin.agentsChanged(); this.scheduleRender();
		} catch (e) { new Notice(`Couldn't deny this run: ${e instanceof Error ? e.message : String(e)}`); }
	}

	private renderTrash(body: HTMLElement, entries: TrashEntry[]): void {
		const sec = body.createDiv({ cls: "pi-agents-section pi-agents-trash" });
		const retention = this.plugin.getLogRetention();
		const form = sec.createDiv({ cls: "pi-agents-retention" });
		form.createEl("h3", { text: "Log retention" });
		const field = (label: string, id: string, value: number, description?: string) => {
			const wrap = form.createEl("label", { text: label, attr: description ? { title: description } : {} });
			const input = wrap.createEl("input", { attr: { type: "number", min: "1", max: id.endsWith("count") ? "10000" : "36500", step: "1", required: "true", "aria-label": label, ...(description ? { "aria-description": description } : {}) } });
			input.id = id; input.value = String(value); return input;
		};
		field("Newest logs to keep", "pi-agent-retain-count", retention.keep, "Keep this many newest logs protected from age based cleanup.");
		field("Expire logs after (days)", "pi-agent-retain-days", retention.maxAgeDays, "Logs outside the newest protected set qualify after this many days.");
		const actions = form.createDiv({ cls: "pi-agents-retention-actions" });
		actions.createEl("button", { text: "Clean up…", attr: { type: "button" } }).onclick = () => void this.previewCleanup();
		actions.createEl("button", { text: "Save retention", cls: "mod-cta", attr: { type: "button" } }).onclick = () => void this.saveRetention();
		if (!entries.length) { sec.createDiv({ cls: "pi-agents-muted", text: "Trash is empty." }); return; }
		for (const entry of entries) this.trashCard(sec, entry);
	}

	private trashCard(parent: HTMLElement, entry: TrashEntry): void {
		const row = parent.createDiv({ cls: "pi-agents-trash-row" });
		const info = row.createDiv();
		const run = this.plugin.runHistory().find((item) => item.runId === entry.runId);
		info.createDiv({ cls: "pi-agents-name", text: run?.agent ?? entry.runId, attr: { title: entry.runId } });
		const deadline = new Date(Date.parse(entry.trashedAt) + 30 * 86_400_000);
		info.createDiv({ cls: "pi-agents-meta", text: `Restore until ${deadline.toLocaleString()}` });
		const actions = row.createDiv({ cls: "pi-agents-row-tools" });
		this.rowIcon(actions, "undo-2", "Restore run from Trash", () => {
			void this.plugin.restoreTrashedRun(entry.runId).then((restored) => {
				if (!restored) new Notice("This run could not be restored because its original location is occupied.");
				this.scheduleRender();
			});
		});
		this.rowIcon(actions, "trash-2", "Delete this trashed run permanently", () => void this.purgeTrash(entry.runId));
	}

	private async saveRetention(): Promise<void> {
		const keep = this.bodyEl.querySelector<HTMLInputElement>("#pi-agent-retain-count");
		const maxAgeDays = this.bodyEl.querySelector<HTMLInputElement>("#pi-agent-retain-days");
		if (!keep?.reportValidity() || !maxAgeDays?.reportValidity()) return;
		try { await this.plugin.setLogRetention({ keep: keep.valueAsNumber, maxAgeDays: maxAgeDays.valueAsNumber }); new Notice("Log retention saved."); this.scheduleRender(); }
		catch (e) { new Notice(`Couldn't save retention settings: ${e instanceof Error ? e.message : String(e)}`); }
	}

	private async previewCleanup(): Promise<void> {
		try {
			const preview = await this.plugin.previewAgentCleanup();
			const counts = preview.counts;
			const names = (runs: Array<{ runId: string }>) => runs.map((run) => run.runId).join(", ") || "None";
			const detail = `Cutoff: ${new Date(preview.cutoffAt).toLocaleString()}\n\nReviewed runs to move to Trash (${counts.reviewedRunsToTrash}): ${names(preview.reviewedRunsToTrash)}\nExpired Trash entries to remove (${counts.expiredTrash}): ${names(preview.expiredTrash)}\nOld logs to delete (${counts.oldLogs}): ${preview.oldLogs.map((run) => run.runId).join(", ") || "None"}\n\nThis preview protects running logs, pending reviews, and recoverable audit records.`;
			if (!await askConfirm(this.app, "Clean up agent history?", detail, { confirmLabel: "Clean up", cancelLabel: "Cancel", warning: true })) return;
			const result = await this.plugin.applyAgentCleanup(preview);
			new Notice(`Cleanup moved ${result.moved.length}, removed ${result.purged.length} expired entries, and deleted ${result.deletedLogs.length} logs.${result.skipped.length ? ` ${result.skipped.length} skipped.` : ""}`);
			this.scheduleRender();
		} catch (e) { new Notice(`Couldn't clean up agent history: ${e instanceof Error ? e.message : String(e)}`); }
	}

	private async purgeTrash(runId: string): Promise<void> {
		if (!await askConfirm(this.app, "Delete trashed run permanently?", `Remove ${runId} and its undo data.`, { confirmLabel: "Delete permanently", cancelLabel: "Cancel", warning: true })) return;
		try {
			const purged = await this.plugin.purgeTrashedAgentRun(runId);
			new Notice(purged ? "Trashed run deleted permanently." : "This Trash entry changed or is no longer available.");
			this.scheduleRender();
		} catch (e) { new Notice(`Couldn't delete the trashed run: ${e instanceof Error ? e.message : String(e)}`); }
	}

	/** Recent runs across all agents, from their run logs. Collapsed by default; no section when there are none. */
	private renderHistory(body: HTMLElement, stagedRecent: PendingRun[]): void {
		const logs = this.plugin.runHistory();
		const byId = new Map(stagedRecent.map((run) => [run.manifest.runId, run]));
		const names = [...new Set([...logs.map((run) => run.agent), ...stagedRecent.map((run) => run.manifest.agent)])].sort((a, b) => a.localeCompare(b));
		const sec = body.createDiv({ cls: "pi-agents-section pi-agents-history" });
		const filters = sec.createDiv({ cls: "pi-agents-history-filters" });
		const select = (label: string, id: string, values: Array<[string, string]>, current: string, apply: (value: string) => void) => {
			const el = filters.createEl("select", { attr: { "aria-label": label } });
			for (const [value, text] of values) el.createEl("option", { value, text });
			el.value = current; el.onchange = () => { apply(el.value); void this.render(); };
		};
		select("Filter by agent", "agent", [["", "All agents"], ...names.map((name) => [name, name] as [string, string])], this.agentFilter, (v) => this.agentFilter = v);
		select("Filter by result", "result", [["", "Any result"], ...[...new Set([...logs.map((run) => run.status), ...stagedRecent.map((run) => run.manifest.applyAudit?.some((a) => a.outcome === "applied") ? "Applied" : "Needs review")])].sort().map((status) => [status, status] as [string, string])], this.resultFilter, (v) => this.resultFilter = v);
		select("Sort runs", "sort", [["newest", "Newest"], ["oldest", "Oldest"], ["name", "Agent name"]], this.historySort, (v) => this.historySort = v as typeof this.historySort);
		const rows = new Map<string, { entry?: RunHistoryEntry; pending?: PendingRun; agent: string; time: string; status: string }>();
		for (const entry of logs) {
			const pending = byId.get(entry.runId);
			rows.set(entry.runId, { entry, pending, agent: pending?.manifest.agent ?? entry.agent, time: entry.finishedAt ?? entry.startedAt, status: entry.status });
		}
		for (const pending of stagedRecent) {
			const m = pending.manifest;
			if (rows.has(m.runId)) { rows.get(m.runId)!.pending = pending; continue; }
			rows.set(m.runId, { pending, agent: m.agent, time: m.createdAt, status: m.applyAudit?.some((a) => a.outcome === "applied") ? "Applied" : m.changes.some((c) => !c.discarded && !c.applied) ? "Needs review" : "Reviewed" });
		}
		let ordered = [...rows.values()].filter((row) => (!this.agentFilter || row.agent === this.agentFilter) && (!this.resultFilter || row.status === this.resultFilter));
		ordered.sort((a, b) => this.historySort === "name" ? a.agent.localeCompare(b.agent) || Date.parse(b.time) - Date.parse(a.time) : (Date.parse(a.time) - Date.parse(b.time)) * (this.historySort === "oldest" ? 1 : -1));
		for (const row of ordered) this.unifiedHistoryRow(sec, row);
		if (!ordered.length) sec.createDiv({ cls: "pi-agents-empty", text: logs.length || stagedRecent.length ? "No runs match these filters." : "No run history yet." });
	}

	private unifiedHistoryRow(parent: HTMLElement, row: { entry?: RunHistoryEntry; pending?: PendingRun; agent: string; time: string; status: string }): void {
		const element = parent.createDiv({ cls: "pi-agents-history-row" });
		const head = element.createDiv({ cls: "pi-agents-history-head" });
		const when = new Date(row.time);
		const stamp = Number.isNaN(when.getTime()) ? "------ --:--" : `${String(when.getFullYear()).slice(-2)}${pad2(when.getMonth() + 1)}${pad2(when.getDate())}-${pad2(when.getHours())}${pad2(when.getMinutes())}`;
		const date = head.createSpan({ cls: "pi-agents-history-date", text: stamp, attr: { title: Number.isNaN(when.getTime()) ? row.time : when.toLocaleString() } });
		date.setAttribute("aria-label", Number.isNaN(when.getTime()) ? row.time : when.toLocaleString());
		head.createSpan({ cls: "pi-agents-name", text: row.agent });
		const tools = head.createDiv({ cls: "pi-agents-history-tools" });
		if (row.pending) this.rowIcon(tools, "scan-eye", "Review changes", () => void openReview(this.plugin, row.pending!.root));
		const summary = row.pending?.manifest.summary.trim() || row.entry?.summary.trim();
		if (summary) this.rowIcon(tools, "file-text", "Open summary", () => {
			if (row.pending) this.openSummary(row.pending.root);
			else this.showHistorySummary(row.agent, summary);
		});
		if (row.entry?.logPath) this.rowIcon(tools, "scroll-text", "Open run log", () => openRunLog(this.plugin, row.entry!.logPath));
		if (row.entry) this.rowIcon(tools, "trash-2", "Delete log permanently", () => void this.deleteLog(row.entry!));
		statusBadge(head, row.status);
		if (!row.entry) element.createSpan({ cls: "pi-agents-meta", text: "Log unavailable" });
		if (row.entry?.pipeline) element.createDiv({ cls: "pi-agents-meta", text: row.entry.steps !== undefined ? `Pipeline · ${row.entry.pipeline.of} steps` : `Step ${row.entry.pipeline.step}/${row.entry.pipeline.of} · ${row.entry.pipeline.name}` });
		if (row.entry?.error) element.createDiv({ cls: "pi-agents-meta", text: row.entry.error });
	}

	private showHistorySummary(agent: string, summary: string): void {
		const modal = new (class extends Modal {
			onOpen(): void {
				this.titleEl.setText(`${agent} summary`);
				this.contentEl.createDiv({ cls: "pi-agents-summary", text: summary });
				this.contentEl.createEl("button", { text: "Close" }).onclick = () => this.close();
			}
		})(this.app);
		modal.open();
	}

	private async deleteLog(run: RunHistoryEntry): Promise<void> {
		if (!await askConfirm(this.app, "Delete run log permanently?", `${run.agent} · ${new Date(run.finishedAt ?? run.startedAt).toLocaleString()}`, { confirmLabel: "Delete log", cancelLabel: "Cancel", warning: true })) return;
		try {
			const deleted = await this.plugin.deleteAgentRunLog(run);
			new Notice(deleted ? "Run log deleted." : "The log changed or is no longer available; nothing was deleted.");
			this.scheduleRender();
		} catch (e) { new Notice(`Couldn't delete the run log: ${e instanceof Error ? e.message : String(e)}`); }
	}

	private openSummary(root: string): void {
		const f = this.app.vault.getAbstractFileByPath(`${root}/_changes.md`);
		if (!(f instanceof TFile)) {
			new Notice("No summary file for this run.");
			return;
		}
		void this.app.workspace.getLeaf(true).openFile(f);
	}

	// ------------------------------------------------------------ agents

	private renderAgents(body: HTMLElement, entries: AgentEntry[], manifests: ReadonlyMap<string, StagingManifest>): void {
		const sec = body.createDiv({ cls: "pi-agents-section" });

		if (!entries.length) {
			sec.createDiv({ cls: "pi-agents-empty", text: "No agents yet." });
			sec.createEl("button", { text: "New agent in chat", cls: "mod-cta" }).onclick = this.options.onNewAgent ?? (() => void this.plugin.newAgentInChat());
			sec.createEl("button", { text: "Create agent manually" }).onclick = () => this.createAgentManually();
			return;
		}
		const rows = entries.map((entry) => ({ entry, status: this.plugin.agentScheduleStatus(entry) }));
		const priority = ({ entry, status }: (typeof rows)[number]) => Number(this.plugin.agentNeedsApproval(entry, status) || status.kind === "invalid" || status.kind === "waiting" || this.plugin.lastRuns.get(entry.path)?.status === "failed");
		rows.sort((a, b) => (this.options.section === "agents" ? priority(b) - priority(a) : 0) || a.entry.spec.name.localeCompare(b.entry.spec.name));
		for (const { entry, status } of rows) {
			const last = this.plugin.lastRuns.get(entry.path);
			this.agentRow(sec, entry, status, last, last && manifests.get(last.runId));
		}
	}

	private agentRow(parent: HTMLElement, entry: AgentEntry, status: ScheduleStatus, last?: RunResult, lastManifest?: StagingManifest): void {
		const { plugin } = this;
		const { spec, path } = entry;
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return;
		const row = parent.createDiv({ cls: "pi-agents-card pi-agents-agent-card" });
		const running = plugin.runningAgent === file.path;
		const queued = plugin.queuedAgents.has(file.path);
		const top = row.createDiv({ cls: "pi-agents-card-head" });
		const name = top.createSpan({ cls: "pi-agents-name is-link", text: spec.name, attr: { title: file.path } });
		name.onclick = () => void this.app.workspace.getLeaf(false).openFile(file);
		const controls = top.createDiv({ cls: "pi-agents-agent-tools", attr: { role: "group", "aria-label": `${spec.name} controls` } });
		const icon = (glyph: string, label: string, action: () => void, disabled = false, pressed?: boolean) => {
			const button = controls.createEl("button", { cls: "clickable-icon pi-agents-row-icon", attr: { type: "button", "aria-label": label, title: label, ...(pressed === undefined ? {} : { "aria-pressed": String(pressed) }) } });
			setIcon(button, glyph); button.disabled = disabled; button.onclick = action; return button;
		};
		icon("play", `Queue one run of ${spec.name}`, () => void plugin.runAgentManually(file), running || queued || spec.enabled === false || spec.problems.length > 0);
		const paused = plugin.agentIsPaused(path);
		const manual = !hasSchedule(spec.schedule);
		const scheduleUnavailable = spec.enabled === false || spec.problems.length > 0 || status.kind === "invalid";
		const scheduleEnabled = !manual && !paused && !scheduleUnavailable;
		const scheduleActive = scheduleEnabled && status.kind === "scheduled";
		const repeat = icon("repeat-2", manual ? `Set a schedule for ${spec.name}` : `${paused ? "Resume" : "Pause"} ${spec.name}'s schedule`, () => {
			if (manual) openAgentSchedule(plugin, file, spec.schedule);
			else { plugin.setAgentPaused(path, !paused); this.scheduleRender(); }
		}, !manual && scheduleUnavailable, manual ? undefined : scheduleEnabled);
		repeat.addClass("pi-agents-repeat");
		repeat.dataset.scheduleState = scheduleActive ? "active" : scheduleEnabled ? "suppressed" : "inactive";
		icon("scroll-text", `Open logs for ${spec.name}`, () => openAgentRunLogs(plugin, path));
		icon("settings", `Agent settings for ${spec.name}`, () => openAgentSettings(plugin, file, spec, { onSetup: this.options.onSetup }));

		const description = row.createDiv({ cls: "pi-agents-description" });
		description.createSpan({ cls: "pi-agents-muted", text: spec.description || "No description", attr: { title: spec.description || "No description" } });
		this.rowIcon(description, `edit-3`, `Edit ${spec.name} description`, () => void this.app.workspace.getLeaf(false).openFile(file));
		for (const p of spec.problems) row.createDiv({ cls: "pi-agents-warn", text: p });
		const footer = row.createDiv({ cls: "pi-agents-agent-footer" });
		const lastSlot = footer.createDiv({ cls: "pi-agents-agent-last" });
		const result = last ? describeResult(last, lastManifest) : undefined;
		const lastAt = last?.finishedAt ? Date.parse(last.finishedAt) : last?.startedAt ? Date.parse(last.startedAt) : NaN;
		const shortResult = last?.status === "timeout" ? "Timeout" : result?.failed ? "Failed" : /staged/.test(result?.text ?? "") ? "Review" : /applied/.test(result?.text ?? "") ? "Applied" : "OK";
		const shortLastTime = Number.isNaN(lastAt) ? "" : ` ${hhmm(new Date(lastAt))}`;
		const lastTime = Number.isNaN(lastAt) ? "" : `${new Date(lastAt).toLocaleString()} · `;
		lastSlot.createSpan({ cls: result?.failed ? "pi-agents-status is-failed" : "pi-agents-status", text: last ? `Last${shortLastTime} · ${shortResult}` : "Never run", attr: { title: result ? `${lastTime}${result.text}` : "" } });
		const center = footer.createSpan({ cls: "pi-agents-agent-progress", attr: { "aria-live": "polite" } });
		const progress = plugin.runProgress;
		if (progress?.path === entry.path) { center.setText(`Step ${progress.step}/${progress.of}`); center.title = `Running step ${progress.step} of ${progress.of}: ${progress.name}`; }
		else if (running) { center.setText("Running"); center.title = "This agent is running."; }
		else if (queued) { center.setText("Queued"); center.title = "This agent is queued to run."; }
		const label = this.agentNextLabel(entry, status);
		if (label.text === "Needs approval") {
			const approve = footer.createEl("button", { cls: "pi-agents-agent-next pi-agents-approve", text: label.text,
				attr: { type: "button", title: label.title, "aria-label": `Approve ${spec.name} to run on this device` } });
			approve.onclick = () => void plugin.approveAgent(file).then(() => this.scheduleRender()).catch((error) => new Notice(`Couldn't approve ${spec.name}: ${error instanceof Error ? error.message : String(error)}`));
		} else {
			footer.createSpan({ cls: `pi-agents-agent-next${scheduleActive ? " is-scheduled" : ""}`, text: label.text, attr: { title: label.title } });
		}
	}

	private agentNextLabel(entry: AgentEntry, status: ScheduleStatus): { text: string; title: string } {
		const paused = this.plugin.agentIsPaused(entry.path);
		if (entry.spec.enabled === false || status.kind === "disabled") return { text: "Disabled", title: "This agent is disabled in its settings." };
		if (status.kind === "invalid") return { text: "Config error", title: status.error };
		if (hasSchedule(entry.spec.schedule)) {
			if (paused || status.kind === "paused") return { text: "Paused", title: "Resume this schedule to enable its next run." };
			if (!this.plugin.scheduledOnDevice() || status.kind === "off-device") return { text: "Scheduler off", title: "Scheduled runs are paused on this device." };
		}
		if (this.plugin.agentNeedsApproval(entry, status)) return { text: "Needs approval", title: "Approve this agent to run on this device." };
		if (status.kind === "waiting") return { text: "Waiting for model", title: status.detail };
		if (status.kind === "scheduled") {
			return status.next ? { text: `Scheduled ${hhmm(status.next)}`, title: `Next run ${status.next.toLocaleString()}` } :
				{ text: "Scheduled", title: "No upcoming run is known." };
		}
		return { text: "Manual", title: "This agent runs on demand." };
	}

}

/** Whether schedule text asks for anything other than manual runs. Unreadable text counts as no schedule. */
function hasSchedule(text: string): boolean {
	const parsed = parseSchedule(text);
	return "schedule" in parsed && parsed.schedule.kind !== "manual";
}
