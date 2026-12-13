import { App, Modal, Notice, TFile } from "obsidian";
import type PiPlugin from "../main";
import { applyAll, changeKey, checkChange, discard, findChange, isCanonicalChangePath, listRuns, loadManifest, PendingRun, reconcilePendingApply, saveManifest, stagedCopyPath, undoChange, withRun } from "../agents/apply";
import { diffForDisplay, DiffLine } from "../agents/diff";
import { RevisionRequest, StagedChange } from "../agents/staging";
import { normalizeVaultPath, VaultAccess } from "../agents/vaultAccess";
import { relativeTime } from "./history";
import { openRunLog } from "./RunLogModal";

/** Review the changes of one staged agent run: apply, discard or undo each, or all at once. */

const MAX_LINES = 400;
const AUTO_EXPAND = 0;
const CONFIRM_MS = 3_000;
const NOTE_MS = 8_000;
const KIND_LABEL: Record<StagedChange["kind"], string> = { edit: "Edit", create: "New note", move: "Move", folder: "New folder", delete: "Delete note" };
const NO_LINE_CHANGES = "Only line endings or the final newline change.";
const isPending = (c: StagedChange) => !c.applied && !c.discarded;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The note after "Apply all": counts, then at most two skip reasons. */
function applyAllNote(applied: number, skipped: Array<{ path: string; reason: string }>): string {
	const done = `Applied ${applied}.`;
	if (!skipped.length) return done;
	const reasons = [...new Set(skipped.map((s) => s.reason))];
	if (reasons.length === 1) return `${done} Skipped ${skipped.length}: ${reasons[0]}`;
	const shown = skipped
		.slice(0, 2)
		.map((s) => `${s.path} (${s.reason})`)
		.join("; ");
	const more = skipped.length > 2 ? `; …and ${skipped.length - 2} more (see the list)` : "";
	return `${done} Skipped ${skipped.length}. ${shown}${more}`;
}

/** Diff of two texts, or a note when there is no line-level change to show. */
function diffOrNote(before: string, after: string): DiffLine[] | string {
	const lines = diffForDisplay(before, after);
	if (!lines.length && before !== after) return NO_LINE_CHANGES;
	return lines;
}

interface Row {
	key: string;
	c: StagedChange;
	/** Why a pending change can't be applied now. */
	conflict?: string;
	/** Diff lines, or a message when there is no diff to show. */
	diff?: DiffLine[] | string;
}

/** What one action leaves behind: the run as saved, and a note for the user. */
interface Outcome {
	run: PendingRun;
	note?: string;
}

export class ReviewModal extends Modal {
	private busy = false;
	private closed = false;
	private renderSeq = 0;
	/** Changes whose diff is open, by changeKey. */
	private expanded: Set<string>;
	/** Changes whose full diff is shown past the line cap. */
	private showAll = new Set<string>();
	private selected = new Set<string>();
	private revisionOpen = new Set<string>();
	private revisionComments = new Map<string, string>();
	private revisionSendButton?: HTMLButtonElement;
	/** Per manifest load: conflicts and diffs don't need recomputing on every toggle. */
	private conflicts = new Map<string, string | undefined>();
	private diffs = new Map<string, DiffLine[] | string>();
	/** The "Discard remaining" button waiting for its second click. */
	private discardArm: { btn: HTMLButtonElement; timer: number } | null = null;
	private bodyEl!: HTMLElement;
	private footEl!: HTMLElement;

	constructor(
		app: App,
		private plugin: PiPlugin,
		private run: PendingRun,
	) {
		super(app);
		const pending = run.manifest.changes.filter((c) => isPending(c) && !c.rejected).map(changeKey);
		this.expanded = new Set(pending.slice(0, AUTO_EXPAND));
		this.selected = new Set(pending);
	}

	onOpen(): void {
		this.modalEl.addClass("pi-review-modal");
		this.setTitle(`${this.run.manifest.agent}: review changes`);
		this.titleEl.addClass("pi-review-title");
		this.titleEl.createEl("button", { text: "Run log" }).onclick = () => this.openLog();
		this.bodyEl = this.contentEl.createDiv("pi-review-body");
		this.footEl = this.contentEl.createDiv("pi-review-foot");
		void this.render();
	}

	onClose(): void {
		this.closed = true;
		this.disarmDiscard();
		this.contentEl.empty();
	}

	// ------------------------------------------------------------ rendering

	private async render(): Promise<void> {
		const seq = ++this.renderSeq;
		const vault = this.plugin.agentVault();
		const { manifest } = this.run;
		const rows: Row[] = [];
		for (const c of manifest.changes) {
			if (c.discarded) continue;
			const key = changeKey(c);
			const row: Row = { key, c };
			if (isPending(c)) row.conflict = await this.conflictOf(vault, c, key);
			if (this.expanded.has(key) && (c.kind === "edit" || c.kind === "create")) row.diff = await this.diffFor(vault, key, c);
			rows.push(row);
		}
		if (this.closed || seq !== this.renderSeq) return;

		// Build in one synchronous pass so the scroll position can be restored.
		this.disarmDiscard();
		const top = this.bodyEl.scrollTop;
		this.bodyEl.empty();
		this.footEl.empty();

		const meta = this.bodyEl.createDiv({ cls: "pi-review-meta" });
		const created = Date.parse(manifest.createdAt);
		const when = Number.isNaN(created) ? "at an unknown time" : relativeTime(created);
		const pipe = manifest.pipeline ? ` · Part of pipeline ${manifest.pipeline.name} (step ${manifest.pipeline.step} of ${manifest.pipeline.of})` : "";
		meta.setText(`Ran ${when}${manifest.model ? ` with ${manifest.model}` : ""}${pipe}`);
		if (!Number.isNaN(created)) meta.title = new Date(created).toLocaleString();

		const summary = manifest.summary.trim();
		if (summary && manifest.applyAudit?.length) {
			const details = this.bodyEl.createEl("details", { cls: "pi-review-summary" });
			details.createEl("summary", { text: "Agent summary" });
			details.createDiv({ cls: "pi-review-summary-text", text: summary });
		} else if (summary) {
			const box = this.bodyEl.createDiv({ cls: "pi-review-summary" });
			// Plain text on purpose: a model-written summary must not load remote content.
			box.createDiv({ cls: "pi-review-summary-text", text: summary });
			if (summary.length > 300 || summary.split("\n").length > 6) {
				box.addClass("is-collapsed");
				this.button(box, "Show more", (toggle) => {
					const collapsed = box.hasClass("is-collapsed");
					box.toggleClass("is-collapsed", !collapsed);
					toggle.setText(collapsed ? "Show less" : "Show more");
				}, "pi-review-link");
			}
		}
		if (manifest.pendingApply) {
			const interrupted = this.bodyEl.createDiv({ cls: "pi-review-conflict", text: "An apply was interrupted. The staged change has not been replayed." });
			this.button(interrupted, "Check interrupted apply", () => void this.act(async (run, vault) => {
				await reconcilePendingApply(vault, run);
				return run.manifest.pendingApply ? "The current note state is inconclusive; the change was preserved." : "The recorded write was reconciled.";
			}));
		}
		if (manifest.applyAudit?.length) {
			const audit = this.bodyEl.createDiv({ cls: "pi-review-meta" });
			audit.createDiv({ cls: "pi-review-kind", text: "Apply audit" });
			for (const entry of manifest.applyAudit) {
				const canUndo = manifest.changes.some((change) => changeKey(change) === entry.changeKey && change.applied);
				audit.createDiv({ text: `${entry.source === "automatic" && entry.outcome === "applied" ? "Applied automatically" : entry.outcome} · ${entry.kind} · ${entry.paths.join(" → ")} · ${entry.timestamp}${entry.reason ? ` · ${entry.reason}` : ""}${canUndo ? " · undo available" : ""}` });
			}
		}
		for (const request of manifest.revisionRequests ?? []) {
			const state = this.bodyEl.createDiv({ cls: "pi-review-revision-state" });
			state.createSpan({ text: `Revision ${request.status}${request.error ? `: ${request.error}` : ""}` });
			if (request.status !== "completed") this.button(state, "Retry", () => void this.sendRevision(request.changes, request.requestId));
			else if (request.childRunId) {
				const child = (await listRuns(vault, this.plugin.agentsFolder)).find((r) => r.manifest.runId === request.childRunId);
				if (child) this.button(state, "Review replacement", () => void openReview(this.plugin, child.root));
			}
		}

		const list = this.bodyEl.createDiv("pi-review-changes");
		for (const row of rows) this.renderChange(list, row);
		const discarded = manifest.changes.length - rows.length;
		if (discarded) list.createDiv({ cls: "pi-review-muted", text: `${discarded} discarded` });
		if (!manifest.changes.length) list.createDiv({ cls: "pi-review-muted", text: "No changes in this run." });

		// Bulk actions only when something is pending; otherwise just Close.
		const pending = manifest.changes.filter(isPending);
		const pendingCount = pending.length;
		const pendingRevisionKeys = new Set(this.pendingRevisionKeys());
		const applyable = pending.filter((c) => !c.rejected && !pendingRevisionKeys.has(changeKey(c)));
		const selected = [...this.selected].filter((key) => applyable.some((c) => changeKey(c) === key));
		if (pendingCount) {
			this.button(this.footEl, "Discard remaining", (el) => this.onDiscardRemaining(el, pendingCount));
			this.button(this.footEl, selected.length === applyable.length ? "Apply all" : `Apply ${selected.length} changes`, () => void this.act(async (run, vault) => {
				const { applied, skipped } = await applyAll(vault, run, this.plugin.undoRoot(), new Set(selected), (change, contents) => this.plugin.stagedApplyBlocker(run.manifest, change, "review", run.root, contents), "review", this.plugin.changePermissionFor("overwrite") !== "blocked");
				return applyAllNote(applied, skipped);
			}).catch((error: unknown) => new Notice(`Could not apply changes: ${error instanceof Error ? error.message : String(error)}`)), "mod-cta", selected.length === 0);
			const revisions = this.pendingRevisionKeys().map((changeKey) => ({ changeKey, comment: this.revisionComments.get(changeKey)?.trim() ?? "" }));
			this.revisionSendButton = undefined;
			if (revisions.length) this.revisionSendButton = this.button(this.footEl, `Send ${revisions.length} for revision`, () => void this.sendRevision(this.currentRevisionChanges()), "", revisions.some((r) => !r.comment));
		}
		this.button(this.footEl, "Close", () => this.close());

		this.bodyEl.scrollTop = top;
	}

	private renderChange(parent: HTMLElement, { key, c, conflict, diff }: Row): void {
		const applied = !!c.applied;
		const card = parent.createDiv({ cls: ["pi-review-change", applied ? "is-applied" : "is-pending"] });

		const head = card.createDiv("pi-review-change-head");
		head.createSpan({ cls: "pi-review-kind", text: KIND_LABEL[c.kind] });
		head.createSpan({ cls: "pi-review-path", text: c.kind === "move" ? `${c.path} → ${c.to}` : c.path });
		if (c.kind === "edit" || c.kind === "create") {
			const stats = head.createSpan({ cls: "pi-review-stats" });
			stats.createSpan({ cls: "is-add", text: `+${c.added}` });
			stats.createSpan({ cls: "is-del", text: `−${c.removed}` });
		}
		const status = head.createSpan({ cls: "pi-review-status" });
		if (applied) {
			status.addClass("is-ok");
			const at = c.appliedAt ? Date.parse(c.appliedAt) : NaN;
			status.setText(Number.isNaN(at) ? "Applied" : `Applied ${relativeTime(at)}`);
			if (!Number.isNaN(at)) status.title = new Date(at).toLocaleString();
		} else if (conflict) {
			status.addClass("is-warn");
			status.setText("Can't apply");
		} else status.setText("Pending");

		if (c.reason) card.createDiv({ cls: "pi-review-reason", text: c.reason });
		if (conflict) card.createDiv({ cls: "pi-review-conflict", text: conflict });
		if (c.rejected) card.createDiv({ cls: "pi-review-conflict", text: "Rejected; original proposal kept until you dismiss it or a replacement is staged." });

		const actions = card.createDiv("pi-review-actions");
		if (!applied) {
			if (c.kind === "move") {
				this.button(actions, "Apply move", () => void this.act(async (run, vault) => {
					const { applied, skipped } = await applyAll(vault, run, this.plugin.undoRoot(), new Set([key]), (change, contents) => this.plugin.stagedApplyBlocker(run.manifest, change, "review", run.root, contents), "review", this.plugin.changePermissionFor("overwrite") !== "blocked");
					return applyAllNote(applied, skipped);
				}), "mod-cta", !!conflict || !!c.rejected || this.revisionOpen.has(key));
			}
			const pick = actions.createEl("input", { attr: { type: "checkbox", "aria-label": `Apply ${c.path}` } });
			pick.checked = this.selected.has(key) && !c.rejected && !this.revisionOpen.has(key);
			pick.disabled = !!c.rejected || this.revisionOpen.has(key);
			pick.onchange = () => { pick.checked ? this.selected.add(key) : this.selected.delete(key); void this.render(); };
			this.button(actions, c.rejected ? "Dismiss" : "Reject", () => {
				this.selected.delete(key);
				void this.onChange(key, async (run, i) => {
					const current = run.manifest.changes[i];
					const vault = this.plugin.agentVault();
					if (current.rejected) {
						await discard(vault, run, i);
						this.revisionOpen.delete(key);
					} else {
						current.rejected = true;
						await saveManifest(vault, run.root, run.manifest);
						this.revisionOpen.add(key);
					}
					return undefined;
				});
			});
			if (c.kind !== "folder" && c.kind !== "delete") this.button(actions, this.revisionOpen.has(key) ? "Remove revision request" : "Request revision", () => {
				if (this.revisionOpen.has(key)) { this.revisionOpen.delete(key); this.selected.add(key); }
				else { this.revisionOpen.add(key); this.selected.delete(key); }
				void this.render();
			});
		} else if (c.appliedHash !== undefined) {
			// An auto-draft has no staged copy to come back to, so undoing it just deletes the draft.
			const draft = c.kind === "create" && !c.staged;
			this.button(actions, draft ? "Delete draft" : "Undo", () => void this.onChange(key, async (run, i, vault) => {
				const r = await undoChange(vault, run, i, this.plugin.undoRoot());
				return r.ok ? undefined : r.reason;
			}));
		}
		if (c.kind !== "folder" && !(c.kind === "delete" && c.applied)) this.button(actions, "Open", () => this.openOne(c));

		if (c.kind === "edit" || c.kind === "create") {
			const open = this.expanded.has(key);
			this.button(actions, open ? "Hide diff" : "Show diff", () => {
				if (open) this.expanded.delete(key);
				else this.expanded.add(key);
				void this.render();
			}, "pi-review-link");
			if (open) this.renderDiff(card, key, diff);
		}
		if (!applied && this.revisionOpen.has(key)) {
			const form = card.createDiv({ cls: "pi-review-revision" });
			const input = form.createEl("textarea", { attr: { rows: "2", placeholder: "What should change?" } });
			input.value = this.revisionComments.get(key) ?? c.revisionComment ?? "";
			input.oninput = () => {
				this.revisionComments.set(key, input.value);
				const allComplete = this.pendingRevisionKeys().every((selected) => !!this.revisionComments.get(selected)?.trim());
				if (this.revisionSendButton) this.revisionSendButton.disabled = !allComplete;
			};
		}
	}

	private pendingRevisionKeys(): string[] {
		return [...this.revisionOpen].filter((key) => this.run.manifest.changes.some((c) => isPending(c) && changeKey(c) === key));
	}

	private currentRevisionChanges(): RevisionRequest["changes"] {
		return this.pendingRevisionKeys().map((changeKey) => ({ changeKey, comment: this.revisionComments.get(changeKey)?.trim() ?? "" }));
	}

	private async sendRevision(changes: RevisionRequest["changes"], requestId = `${this.run.manifest.runId}-${Date.now()}`): Promise<void> {
		const request: RevisionRequest = { requestId, parentRunId: this.run.manifest.runId, changes };
		this.busy = true;
		this.contentEl.querySelectorAll("button").forEach((b) => (b.disabled = true));
		let failure: string | undefined;
		try {
			await this.plugin.queueAgentRevision(request);
		} catch (e) {
			failure = e instanceof Error ? e.message : String(e);
		} finally {
			for (const item of changes) { this.selected.delete(item.changeKey); this.revisionOpen.delete(item.changeKey); }
			this.busy = false;
			this.plugin.agentsChanged();
			await this.reloadAndRender();
		}
		const record = this.run.manifest.revisionRequests?.find((r) => r.requestId === requestId);
		if (record?.status === "completed") new Notice("Replacement proposal staged for review.", NOTE_MS);
		else if (failure) new Notice(`Revision couldn't run: ${failure}`, NOTE_MS);
		else if (record?.status === "failed") new Notice(`Revision failed: ${record.error ?? "no complete replacement was staged."}`, NOTE_MS);
		else if (record && (record.status === "queued" || record.status === "running")) new Notice("Revision queued.", NOTE_MS);
		else new Notice("Revision is already queued or was already handled.", NOTE_MS);
	}

	private async reloadAndRender(): Promise<void> {
		const manifest = await loadManifest(this.plugin.agentVault(), this.run.root);
		if (!manifest) { this.close(); return; }
		this.run = { root: this.run.root, manifest };
		this.conflicts.clear();
		this.diffs.clear();
		await this.render();
	}

	private renderDiff(card: HTMLElement, key: string, diff: DiffLine[] | string | undefined): void {
		const box = card.createDiv("pi-review-diff");
		if (diff === undefined) {
			box.createDiv({ cls: "pi-review-muted", text: "No diff." });
			return;
		}
		if (typeof diff === "string") {
			box.createDiv({ cls: "pi-review-muted", text: diff });
			return;
		}
		if (!diff.length) {
			box.createDiv({ cls: "pi-review-muted", text: "No text changes." });
			return;
		}
		if (diff.length === 1 && diff[0].type === "gap" && diff[0].text) {
			box.createDiv({ cls: "pi-review-muted", text: diff[0].text });
			return;
		}
		const shown = this.showAll.has(key) ? diff : diff.slice(0, MAX_LINES);
		const lines = box.createDiv("pi-review-lines");
		for (const l of shown) {
			if (l.type === "gap") {
				lines.createDiv({ cls: "pi-review-gap", text: `⋯ ${l.skipped} unchanged lines` });
				continue;
			}
			const row = lines.createDiv({ cls: ["pi-review-line", `is-${l.type}`] });
			row.createSpan({ cls: "pi-review-ln", text: l.oldNo ? String(l.oldNo) : "" });
			row.createSpan({ cls: "pi-review-ln", text: l.newNo ? String(l.newNo) : "" });
			row.createSpan({ cls: "pi-review-sign", text: l.type === "add" ? "+" : l.type === "del" ? "−" : " " });
			row.createSpan({ cls: "pi-review-text", text: l.text || " " });
		}
		if (diff.length > shown.length) {
			this.button(box, `Show all (${diff.length} lines)`, () => {
				this.showAll.add(key);
				void this.render();
			}, "pi-review-link");
		}
	}

	/** A button that does nothing while an action is in flight. */
	private button(parent: HTMLElement, text: string, onClick: (el: HTMLButtonElement) => void, cls = "", disabled = false): HTMLButtonElement {
		const el = parent.createEl("button", { text, cls });
		el.disabled = this.busy || disabled;
		el.onclick = () => {
			if (!this.busy) onClick(el);
		};
		return el;
	}

	/** Two-step: the first click asks, a second within a few seconds discards. */
	private onDiscardRemaining(btn: HTMLButtonElement, count: number): void {
		if (this.discardArm) {
			this.disarmDiscard();
			void this.act(async (run, vault) => {
				let n = 0;
				for (const [i, c] of run.manifest.changes.entries()) {
					if (!isPending(c)) continue;
					await discard(vault, run, i);
					n++;
				}
				return `Discarded ${plural(n, "change")}.`;
			});
			return;
		}
		btn.setText(`Discard ${count} pending?`);
		const timer = window.setTimeout(() => this.disarmDiscard(), CONFIRM_MS);
		this.discardArm = { btn, timer };
	}

	private disarmDiscard(): void {
		if (!this.discardArm) return;
		window.clearTimeout(this.discardArm.timer);
		this.discardArm.btn.setText("Discard remaining");
		this.discardArm = null;
	}

	// ------------------------------------------------------------ data

	/** Why a pending change can't be applied now (undefined when it can). Cached until the next action. */
	private async conflictOf(vault: VaultAccess, c: StagedChange, key: string): Promise<string | undefined> {
		if (this.conflicts.has(key)) return this.conflicts.get(key);
		const r = await checkChange(vault, c, this.run);
		const reason = r.ok ? undefined : r.reason;
		this.conflicts.set(key, reason);
		return reason;
	}

	/** Diff for an edit or a new note; cached until the next action. */
	private async diffFor(vault: VaultAccess, key: string, c: StagedChange): Promise<DiffLine[] | string> {
		const cached = this.diffs.get(key);
		if (cached !== undefined) return cached;
		const staged = stagedCopyPath(this.run, c);
		if (!staged && (c.kind !== "create" || !c.applied || c.staged !== undefined || !isCanonicalChangePath(c.path))) return "The staged copy is unavailable in this run.";
		let result: DiffLine[] | string;
		try {
			if (c.kind === "edit") {
				// Applied: the original is in the undo snapshot. Pending: the note as it is now.
				const undo = normalizeVaultPath(`${this.plugin.undoRoot()}/${this.run.manifest.runId}/${c.path}`);
				const before = c.applied ? (c.undo === undo ? await vault.readHidden(undo) : null) : await vault.read(c.path);
				result = before === null ? "The original text is not available for this diff." : diffOrNote(before, await vault.read(staged!));
			} else {
				result = diffOrNote("", await vault.read(staged ?? c.path));
			}
		} catch {
			result = "Could not read the text for this diff.";
		}
		this.diffs.set(key, result);
		return result;
	}

	// ------------------------------------------------------------ actions

	/** Run an action on the change with `key`, as found in the fresh run. */
	private onChange(key: string, step: (run: PendingRun, index: number, vault: VaultAccess) => Promise<string | undefined>): Promise<void> {
		return this.act(async (run, vault) => {
			const i = findChange(run, key);
			if (i < 0) return "That change is no longer in this run; nothing was done.";
			return step(run, i, vault);
		});
	}

	/**
	 * Run one action inside the run's lock on a freshly loaded manifest, then re-render from
	 * what was saved. A run that is gone closes the modal.
	 */
	private async act(task: (run: PendingRun, vault: VaultAccess) => Promise<string | undefined>): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		this.disarmDiscard();
		this.contentEl.querySelectorAll("button").forEach((b) => (b.disabled = true));
		const vault = this.plugin.agentVault();
		let outcome: Outcome | null | undefined;
		try {
			outcome = await withRun(vault, this.run.root, async (run): Promise<Outcome> => {
				try {
					return { run, note: await task(run, vault) };
				} catch (e) {
					return { run, note: `Could not finish: ${e instanceof Error ? e.message : String(e)}` };
				}
			});
		} catch (e) {
			new Notice(`Could not finish: ${e instanceof Error ? e.message : String(e)}`, NOTE_MS);
		}
		this.busy = false;
		this.plugin.agentsChanged();

		if (outcome === null) {
			new Notice("This staged run no longer exists.", NOTE_MS);
			this.close();
			return;
		}
		if (outcome) {
			if (outcome.note) new Notice(outcome.note, NOTE_MS);
			this.run = outcome.run;
		} else {
			// The lock itself failed: reload what is on disk.
			const m = await loadManifest(vault, this.run.root);
			if (!m) {
				this.close();
				return;
			}
			this.run = { root: this.run.root, manifest: m };
		}
		this.conflicts.clear();
		this.diffs.clear();
		if (this.closed) return;
		await this.render();
	}

	/** The run's log file. A missing file is reported by the log modal itself. */
	private openLog(): void {
		try {
			openRunLog(this.plugin, this.plugin.runLogPathFor(this.run.manifest.runId));
		} catch (e) {
			new Notice(`Couldn't open the run log: ${e instanceof Error ? e.message : String(e)}`);
		}
	}

	/** Open the note at its current path, or the staged copy while the change is pending. */
	private openOne(c: StagedChange): void {
		const pending = isPending(c);
		const path = c.kind === "move" && c.applied ? c.to : pending && (c.kind === "edit" || c.kind === "create") ? stagedCopyPath(this.run, c) : c.path;
		if (!isCanonicalChangePath(path)) {
			new Notice("The note path is unavailable for this change.");
			return;
		}
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) {
			new Notice(`${path} is not in the vault.`);
			return;
		}
		void this.app.workspace.getLeaf(true).openFile(file);
		this.close();
	}
}

/** Open the review modal for a staged run. Reports and refreshes when the run is gone. */
export async function openReview(plugin: PiPlugin, root: string): Promise<void> {
	const vault = plugin.agentVault();
	const run = await withRun(vault, root, async (fresh) => {
		if (fresh.manifest.pendingApply) await reconcilePendingApply(vault, fresh);
		return fresh;
	});
	if (!run) {
		new Notice("This staged run no longer exists.");
		plugin.agentsChanged();
		return;
	}
	new ReviewModal(plugin.app, plugin, run).open();
}
