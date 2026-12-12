import { createHash } from "crypto";
import { diffLines } from "diff";
import type { PipelineInfo } from "./runner";
import { normalizeVaultPath, VaultAccess } from "./vaultAccess";

/**
 * Staged changes for one agent run: a mirror of the vault under
 * `<agents folder>/Staged/<date time> <agent>/`, holding only the notes the agent
 * changed or created, plus `_changes.md` (for people) and `.manifest.json` (for apply).
 */

export type ChangeKind = "edit" | "create" | "move" | "folder" | "delete";

export interface StagedChange {
	kind: ChangeKind;
	/** Vault path of the note (for moves: the source). */
	path: string;
	/** Move destination. */
	to?: string;
	/** Staged copy, relative to the vault (edits and creates). */
	staged?: string;
	/** sha256 of the original when staged; applying refuses if the note changed since. */
	baseHash?: string;
	reason: string;
	added: number;
	removed: number;
	/** Written directly (apply: auto-drafts), not waiting for review. */
	applied?: boolean;
	/** When it was applied (ISO time). */
	appliedAt?: string;
	/** sha256 of the note's content right after applying; undo refuses if the note changed since. */
	appliedHash?: string;
	/** Vault path of the snapshot of the original content (edits), for undo. */
	undo?: string;
	/** Rejected by the user; never applied. */
	discarded?: boolean;
	/** A revision proposal points back to the rejected target(s) that prompted it. */
	parentRunId?: string;
	parentChangeKeys?: string[];
	/** Flagged for revision; the original content remains available until replacement or dismissal. */
	rejected?: boolean;
	revisionComment?: string;
}

export interface RevisionComment {
	changeKey: string;
	comment: string;
}

export interface RevisionRequest {
	requestId: string;
	parentRunId: string;
	changes: RevisionComment[];
}

export interface RevisionRecord extends RevisionRequest {
	status: "queued" | "running" | "failed" | "completed";
	childRunId?: string;
	error?: string;
}

export interface RevisionTarget {
	changeKey: string;
	path: string;
	to?: string;
}

/** Durable record for an apply attempt. An intent remains set across a crash until reconciled. */
export interface ApplyAuditEntry {
	operationId: string;
	timestamp: string;
	source: "review" | "automatic";
	kind: ChangeKind;
	paths: string[];
	outcome: "pending" | "applied" | "skipped" | "interrupted";
	reason?: string;
	undo?: string;
	changeKey: string;
	beforeHash?: string;
	afterHash?: string;
}

export interface StagingManifest {
	version: 1;
	runId: string;
	agent: string;
	agentPath: string;
	model?: string;
	createdAt: string;
	/** First time all changes in this run were resolved. */
	resolvedAt?: string;
	summary: string;
	changes: StagedChange[];
	status: "pending" | "applied" | "partly-applied" | "discarded";
	/** Run authorization identity; old v1 manifests remain readable and require re-approval before application. */
	authorization?: { ownerPath: string; ownerHash: string };
	/** Set by the manifest parser when ownership-related data was present but malformed. */
	ownershipMetadataInvalid?: boolean;
	/** How long the run took, in milliseconds (set at finalize). */
	durationMs?: number;
	/** The run's own status string, e.g. "completed" (set at finalize). */
	runStatus?: string;
	/** Set when the run was a step of a pipeline. */
	pipeline?: PipelineInfo;
	/** Revision requests and their durable retry state. */
	revisionRequests?: RevisionRecord[];
	/** Parent run and rejected targets when this run is a revision. */
	revision?: { parentRunId: string; requestId: string; changeKeys: string[] };
	/** Additive audit fields; absent in v1 manifests. */
	applyAudit?: ApplyAuditEntry[];
	pendingApply?: ApplyAuditEntry;
}

/** Legacy v1 manifests can be reviewed only when their standalone agent identity is unambiguous. */
export function legacyApplyBlocker(manifest: StagingManifest, purpose: "review" | "automatic" | "revision"): string | null {
	if (manifest.version !== 1) return "This run uses an unsupported manifest version; run the agent again before applying its changes.";
	if (manifest.ownershipMetadataInvalid) return "This run has malformed ownership metadata; run the agent again before applying its changes.";
	if (manifest.authorization) return null;
	if (purpose !== "review") return "This legacy proposal has no run authorization for automatic apply or revision.";
	if (!manifest.agentPath || normalizeVaultPath(manifest.agentPath) !== manifest.agentPath) return "This legacy run has an invalid agent identity; run it again before applying its changes.";
	if (manifest.pipeline) return "This legacy pipeline step has no trusted owner authorization; run the pipeline again before applying its changes.";
	if (manifest.revision) return "This legacy revision has no run authorization; run the agent again before applying its changes.";
	return null;
}

/** A revision child succeeds only when it completed normally and staged a linked replacement for every target. */
export function revisionChildSucceeded(
	child: StagingManifest | null | undefined,
	parentRunId: string,
	targets: RevisionTarget[],
): boolean {
	if (!child || child.runStatus !== "ok" || !targets.length) return false;
	return targets.every((target) => child.changes.some((change) => {
		if (change.parentRunId !== parentRunId || !change.parentChangeKeys?.includes(target.changeKey)) return false;
		const targetPaths = [target.path, target.to].filter(Boolean).map((p) => normalizeVaultPath(p!).toLowerCase());
		const proposalPaths = [change.path, change.to].filter(Boolean).map((p) => normalizeVaultPath(p!).toLowerCase());
		return targetPaths.some((p) => proposalPaths.includes(p));
	}));
}

/** Hidden manifest file name inside a run folder. */
export const MANIFEST_FILE = ".manifest.json";

/** A run id names one folder and is written into `_changes.md`: letters, digits, `_` and `-` only. */
export const RUN_ID_PATTERN = /^[\w-]+$/;

/**
 * A pipeline position read from a manifest (which may be hand-edited or crafted): the name as text
 * (at most 200 characters), and step and of as positive integers. Anything else gives undefined.
 */
export function cleanPipeline(v: unknown): PipelineInfo | undefined {
	if (!v || typeof v !== "object") return undefined;
	const p = v as { name?: unknown; step?: unknown; of?: unknown; groupId?: unknown; ownerPath?: unknown; ownerHash?: unknown };
	if (typeof p.name !== "string" && typeof p.name !== "number") return undefined;
	const step = Number(p.step);
	const of = Number(p.of);
	if (!Number.isInteger(step) || step < 1 || !Number.isInteger(of) || of < 1) return undefined;
	return {
		name: String(p.name).slice(0, 200), step, of,
		...(typeof p.groupId === "string" && RUN_ID_PATTERN.test(p.groupId) ? { groupId: p.groupId } : {}),
		...(typeof p.ownerPath === "string" ? { ownerPath: normalizeVaultPath(p.ownerPath) } : {}),
		...(typeof p.ownerHash === "string" ? { ownerHash: p.ownerHash.slice(0, 200) } : {}),
	};
}

export function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

export function lineCounts(before: string, after: string): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const part of diffLines(before, after)) {
		if (part.added) added += part.count ?? 0;
		else if (part.removed) removed += part.count ?? 0;
	}
	return { added, removed };
}

/** Same rules as apply.ts: all applied = "applied", none = "pending", some = "partly-applied". */
export function manifestStatus(changes: StagedChange[]): StagingManifest["status"] {
	const live = changes.filter((c) => !c.discarded);
	if (!live.length) return "discarded";
	if (live.every((c) => c.applied)) return "applied";
	return live.some((c) => c.applied) ? "partly-applied" : "pending";
}

export function stagingFolderName(now: Date, agent: string): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}${pad(now.getMinutes())} ${agent}`;
}

export class StagingSession {
	private changes = new Map<string, StagedChange>();
	private rootPath?: string;

	constructor(
		private vault: VaultAccess,
		private stagedFolder: string,
		readonly runId: string,
		readonly agent: string,
		readonly agentPath: string,
		private now: Date,
		private autoDrafts = false,
		/** The pipeline this run is a step of, if any (finalize's info may also set it). */
		private pipeline?: PipelineInfo,
		private authorization?: { ownerPath: string; ownerHash: string },
		private revision?: { parentRunId: string; requestId: string; changeKeys: string[]; targets?: RevisionTarget[] },
	) {}

	/**
	 * The run's staged folder. Chosen once, on first use, so two runs in the same minute
	 * don't share a folder: an existing one gets " (2)", " (3)"… appended.
	 */
	get root(): string {
		if (!this.rootPath) this.rootPath = this.pickRoot();
		return this.rootPath;
	}

	private pickRoot(): string {
		const base = normalizeVaultPath(`${this.stagedFolder}/${stagingFolderName(this.now, this.agent)}`);
		let candidate = base;
		for (let n = 2; this.vault.isFolder(candidate) || this.vault.stat(candidate); n++) candidate = `${base} (${n})`;
		return candidate;
	}

	get count(): number {
		return this.changes.size;
	}

	list(): StagedChange[] {
		return [...this.changes.values()];
	}

	private revisionKeys(path: string, to?: string): string[] {
		if (!this.revision) return [];
		const p = normalizeVaultPath(path).toLowerCase();
		const dest = to ? normalizeVaultPath(to).toLowerCase() : undefined;
		const matched = this.revision.targets?.filter((target) => {
			const keys = [target.path, target.to].filter(Boolean).map((value) => normalizeVaultPath(value!).toLowerCase());
			return keys.includes(p) || (!!dest && keys.includes(dest));
		}).map((target) => target.changeKey);
		return matched?.length ? [...new Set(matched)] : this.revision.changeKeys;
	}

	/** Content the agent should see for a path: its own staged version if it already proposed one. */
	async current(path: string): Promise<string | null> {
		const c = this.changes.get(normalizeVaultPath(path));
		if (c?.staged && !c.applied) return this.vault.read(c.staged);
		if (c?.kind === "create" && c.applied) return this.vault.read(c.path);
		return this.vault.stat(path) ? this.vault.read(path) : null;
	}

	async proposeEdit(path: string, content: string, reason: string, expectedBaseHash?: string | null): Promise<StagedChange> {
		const p = normalizeVaultPath(path);
		const prior = this.changes.get(p);
		// A pending create is still a new note: the edit replaces its draft.
		const pendingCreate = prior?.kind === "create" && !prior.applied;
		// An auto-draft is already in the vault: edit it as a plain note, and keep the applied create listed under `create:<path>` (as moves use `move:`).
		const autoDraft = prior?.kind === "create" && !!prior.applied;
		if (prior && autoDraft) {
			// Re-keyed (not just set): the create keeps its place before the edit in _changes.md.
			this.changes.delete(p);
			this.changes.set(`create:${p}`, prior);
		}
		const original = pendingCreate ? "" : await this.vault.read(p);
		if (expectedBaseHash !== undefined && (pendingCreate ? expectedBaseHash !== null : sha256(original) !== expectedBaseHash)) {
			throw new Error(`${p} changed while the revision was running. The proposal was not staged; request another revision.`);
		}
		const staged = `${this.root}/${p}`;
		await this.vault.write(staged, content);
		const change: StagedChange = {
			kind: pendingCreate ? "create" : "edit",
			path: p,
			staged,
			baseHash: pendingCreate ? undefined : prior?.baseHash ?? sha256(original),
			reason: reason || (autoDraft ? "" : prior?.reason) || "",
			...lineCounts(original, content),
			...(this.revision ? { parentRunId: this.revision.parentRunId, parentChangeKeys: this.revisionKeys(p) } : {}),
		};
		this.changes.set(p, change);
		return change;
	}

	async createDraft(path: string, content: string, reason: string, expectedBaseHash?: string | null): Promise<StagedChange> {
		const p = normalizeVaultPath(path);
		if (expectedBaseHash !== undefined) {
			const exists = !!this.vault.stat(p);
			if (expectedBaseHash === null ? exists : !exists || sha256(await this.vault.read(p)) !== expectedBaseHash) {
				throw new Error(`${p} changed while the revision was running. The proposal was not staged; request another revision.`);
			}
		}
		if (this.autoDrafts) {
			await this.vault.write(p, content);
			// Recorded like any applied create, so undo can check the note is unchanged before removing it.
			const change: StagedChange = {
				kind: "create",
				path: p,
				reason,
				added: content.split("\n").length,
				removed: 0,
				applied: true,
				appliedAt: new Date().toISOString(),
				appliedHash: sha256(content),
			};
			this.changes.set(p, change);
			return change;
		}
		const staged = `${this.root}/${p}`;
		await this.vault.write(staged, content);
		const change: StagedChange = { kind: "create", path: p, staged, reason, added: content.split("\n").length, removed: 0, ...(this.revision ? { parentRunId: this.revision.parentRunId, parentChangeKeys: this.revisionKeys(p) } : {}) };
		this.changes.set(p, change);
		return change;
	}

	async proposeMove(from: string, to: string, reason: string, expectedBaseHash?: string | null): Promise<StagedChange> {
		const f = normalizeVaultPath(from);
		const t = normalizeVaultPath(to);
		const baseHash = sha256(await this.vault.read(f));
		if (expectedBaseHash !== undefined && baseHash !== expectedBaseHash) throw new Error(`${f} changed while the revision was running. The proposal was not staged; request another revision.`);
		const change: StagedChange = { kind: "move", path: f, to: t, baseHash, reason, added: 0, removed: 0, ...(this.revision ? { parentRunId: this.revision.parentRunId, parentChangeKeys: this.revisionKeys(f, t) } : {}) };
		this.changes.set(`move:${f}`, change);
		return change;
	}

	async proposeFolder(path: string, reason: string): Promise<StagedChange> {
		const p = normalizeVaultPath(path);
		const change: StagedChange = { kind: "folder", path: p, reason, added: 0, removed: 0, ...(this.revision ? { parentRunId: this.revision.parentRunId, parentChangeKeys: this.revisionKeys(p) } : {}) };
		this.changes.set(`folder:${p}`, change);
		return change;
	}

	async proposeDelete(path: string, reason: string, expectedBaseHash?: string | null): Promise<StagedChange> {
		const p = normalizeVaultPath(path);
		const baseHash = sha256(await this.vault.read(p));
		if (expectedBaseHash !== undefined && baseHash !== expectedBaseHash) throw new Error(`${p} changed while the revision was running. The proposal was not staged; request another revision.`);
		const change: StagedChange = { kind: "delete", path: p, baseHash, reason, added: 0, removed: 0, ...(this.revision ? { parentRunId: this.revision.parentRunId, parentChangeKeys: this.revisionKeys(p) } : {}) };
		this.changes.set(`delete:${p}`, change);
		return change;
	}

	/** Planned destination of a note if the agent already proposed moving it. */
	movedTo(path: string): string | undefined {
		return this.changes.get(`move:${normalizeVaultPath(path)}`)?.to;
	}

	/**
	 * Write `_changes.md`, then the manifest (apply reads the manifest, so it goes last: a
	 * run with no manifest is never listed as pending). Returns null when nothing was changed.
	 */
	async finalize(info: { summary: string; model?: string; durationMs: number; status: string; pipeline?: PipelineInfo }): Promise<StagingManifest | null> {
		if (!this.changes.size) return null;
		const changes = this.list();
		const pipeline = info.pipeline ?? this.pipeline;
		const manifest: StagingManifest = {
			version: 1,
			runId: this.runId,
			agent: this.agent,
			agentPath: this.agentPath,
			model: info.model,
			createdAt: new Date().toISOString(),
			summary: info.summary,
			changes,
			status: manifestStatus(changes),
			durationMs: info.durationMs,
			runStatus: info.status,
			...(pipeline ? { pipeline } : {}),
			...(this.authorization ? { authorization: this.authorization } : {}),
			...(this.revision ? { revision: this.revision } : {}),
		};
		await writeRunFiles(this.vault, this.root, manifest);
		return manifest;
	}
}

/**
 * Save a run's manifest (temp file, then rename, so a crash never leaves half a manifest),
 * and regenerate `<root>/_changes.md` from it. The note goes first: the manifest is what
 * lists a run as pending, so it is written last.
 */
export async function writeRunFiles(vault: VaultAccess, root: string, m: StagingManifest): Promise<void> {
	const base = normalizeVaultPath(root);
	await vault.write(`${base}/_changes.md`, renderChangesNote(m));
	const file = `${base}/${MANIFEST_FILE}`;
	await vault.writeHidden(`${file}.tmp`, JSON.stringify(m, null, 2));
	await vault.renameHidden(`${file}.tmp`, file);
}

const link = (path: string, label?: string) => `[[${path.replace(/\.md$/i, "")}${label ? `|${label}` : ""}]]`;

/** Characters a path may not carry into a wikilink: they end the link, start markup, or name a heading or block. */
const UNLINKABLE = /[`<>[\]|^#:]/;

/**
 * A code span for `text` (a path the model chose, so not trusted). The fence is one backtick
 * longer than any backtick run inside, so the text can't close it, and a space is padded on
 * each side when the text starts or ends with a space or backtick (CommonMark strips one).
 */
export function codeSpan(text: string): string {
	const flat = text.replace(/[\r\n]+/g, " ");
	const longest = Math.max(0, ...(flat.match(/`+/g) ?? []).map((run) => run.length));
	const fence = "`".repeat(longest + 1);
	const pad = /^[ `]|[ `]$/.test(flat) ? " " : "";
	return `${fence}${pad}${flat}${pad}${fence}`;
}

/** A wikilink to a note the model named, or, when its path has characters a link would misread, a code span (with the label after it). */
function ref(path: string, label?: string): string {
	if (!UNLINKABLE.test(path)) return link(path, label);
	return label ? `${codeSpan(path)} (${label})` : codeSpan(path);
}

/**
 * Text the agent wrote, made safe to show: no line breaks, no HTML tags, no image embeds (which would
 * load remote content), no wikilinks (which would add backlinks to the user's notes).
 */
function safeInline(text: string): string {
	return text.replace(/\r?\n/g, " ").replace(/</g, "&lt;").replace(/!\[/g, "!\\[").replace(/\[\[/g, "[\\[").trim();
}

/** A fenced code block whose fence is longer than any backtick run in `text`, so the text can't close it. */
function fenced(text: string, info: string): string[] {
	const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
	const fence = "`".repeat(Math.max(3, longest + 1));
	return [`${fence}${info}`, text, fence];
}

const STATUS_WORDS: Record<StagingManifest["status"], string> = {
	pending: "pending review",
	"partly-applied": "partly applied",
	applied: "applied",
	discarded: "discarded",
};

/** A change's state for people: Applied, Discarded, or Pending. */
function stateOf(c: StagedChange): "Applied" | "Discarded" | "Pending" {
	if (c.applied) return "Applied";
	if (c.discarded) return "Discarded";
	return "Pending";
}

/** `_changes.md` for a run, from its manifest. Duration and status default to the manifest's own. */
export function renderChangesNote(m: StagingManifest, durationMs = m.durationMs, status = m.runStatus): string {
	const pipeline = cleanPipeline(m.pipeline);
	const pending = m.changes.filter((c) => stateOf(c) === "Pending");
	const anyApplied = m.changes.some((c) => c.applied);
	const runLine = [status ? `Run ${status}` : "Run finished", durationMs !== undefined ? ` in ${Math.round(durationMs / 1000)}s` : ""].join("");
	const heading = pending.length ? `${pending.length} change${pending.length === 1 ? "" : "s"} to review` : STATUS_WORDS[manifestStatus(m.changes)];
	const lines: string[] = [
		"---",
		`agent: "${m.agent}"`,
		`run: ${m.runId}`,
		...(m.model ? [`model: "${m.model}"`] : []),
		`status: ${pending.length ? STATUS_WORDS.pending : STATUS_WORDS[manifestStatus(m.changes)]}`,
		"---",
		`# ${m.agent}: ${heading}`,
		"",
		...(pipeline ? [`Part of pipeline ${safeInline(pipeline.name)} (step ${pipeline.step} of ${pipeline.of})`, ""] : []),
		`${runLine}${m.model ? ` with ${m.model}` : ""}. Agent file: ${ref(m.agentPath)}.`,
		"",
	];
	if (m.summary.trim()) lines.push("## What the agent says", "", ...fenced(m.summary.trim(), "text"), "");
	lines.push("## Changes", "");
	for (const c of m.changes) {
		const why = c.reason ? `. ${safeInline(c.reason)}` : "";
		const state = ` — **${stateOf(c)}**`;
		// The user's own notes are shown as code, never as wikilinks: a link would make this file a backlink of theirs.
		if (c.kind === "move") lines.push(`- **Move** ${codeSpan(c.path)} → ${codeSpan(c.to ?? "")}${state}${why}`);
		else if (c.kind === "create") {
			const draft = c.staged ? `, ${ref(c.staged, "staged draft")}` : "";
			lines.push(`- **New note** ${codeSpan(c.path)} (${c.added} lines)${c.applied ? ", already created" : draft}${state}${why}`);
		} else if (c.kind === "edit") lines.push(`- **Edit** ${codeSpan(c.path)}: +${c.added} −${c.removed} lines, ${ref(c.staged!, "staged version")}${state}${why}`);
		else if (c.kind === "folder") lines.push(`- **New folder** ${codeSpan(c.path)}${state}${why}`);
		else lines.push(`- **Delete** ${codeSpan(c.path)}${state}${why}`);
	}
	if (m.applyAudit?.length) {
		lines.push("", "## Apply audit", "");
		for (const entry of m.applyAudit) {
			const paths = entry.paths.map((p) => codeSpan(p)).join(" → ");
			const undo = entry.undo ? ` · undo available (${codeSpan(entry.undo)})` : "";
			lines.push(`- ${entry.outcome === "applied" && entry.source === "automatic" ? "Applied automatically" : entry.outcome} · ${entry.kind} · ${paths} · ${safeInline(entry.timestamp)}${entry.reason ? ` · ${safeInline(entry.reason)}` : ""}${undo}`);
		}
	}
	const review = pending.length ? "Review and apply the pending changes from the Pi Copilot Agents panel. " : "";
	const closing = anyApplied ? "Applied changes are already in your notes." : "Nothing in your notes has changed yet.";
	lines.push("", `${review}${closing}`, "");
	return lines.join("\n");
}
