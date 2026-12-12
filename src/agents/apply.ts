import { ApplyAuditEntry, ChangeKind, cleanPipeline, MANIFEST_FILE, RUN_ID_PATTERN, sha256, StagedChange, StagingManifest, writeRunFiles } from "./staging";
import { isAlreadyExists, isContentChanged, MutationBlockedError, normalizeVaultPath, VaultAccess } from "./vaultAccess";

/**
 * Applying staged changes to the vault: check that each change is still safe, snapshot
 * what it replaces so it can be undone, and keep the run's manifest in step.
 *
 * Decisions (see also the tests):
 * - Edits and creates apply first, then moves (applyAll).
 * - A move of a note that was also edited in the same run is accepted when the note
 *   still has the content that our own applied edit wrote. Applying the edit first
 *   therefore never blocks the move. Applying the move while the edit is still pending
 *   is refused ("Apply the edit first.").
 * - Undo the changes of one note in reverse order: move first, then edit. An edit
 *   can't be undone while its note sits at a moved location ("Undo the move first.").
 * - An edit's undo copy must still hash to the original's baseHash before it is restored.
 * - Undo returns a change to pending, so it can be applied again. A change with no
 *   staged copy (an auto-draft) can't be re-applied, so undoing it discards it.
 * - Writes that replace an existing note pass the hash they expect down to the vault,
 *   so a note changed between the check and the write is refused, not overwritten.
 * - Every action on one run goes through `withRun`, which runs them one at a time and
 *   loads the manifest fresh, so concurrent actions never overwrite each other's records.
 * - Discarding a whole run with nothing applied removes its folder and its undo copies.
 *   If something was applied, only the pending changes are discarded and the folder stays
 *   (undo still works).
 * - Applying a new note creates it only if nothing is at that path; a note created meanwhile
 *   is a conflict, never overwritten.
 */

/** A staged run on disk: its folder (vault path) and its parsed manifest. */
export interface PendingRun {
	root: string;
	manifest: StagingManifest;
}

export type Outcome = { ok: true } | { ok: false; reason: string };

const isPending = (c: StagedChange) => !c.applied && !c.discarded;

/** Stable key for a change within a run: kind, path and (for moves) destination. */
export function changeKey(c: StagedChange): string {
	return `${c.kind}:${c.path}->${c.to ?? ""}`;
}

/** Position of the change with `key` in the run, or -1. */
export function findChange(run: PendingRun, key: string): number {
	return run.manifest.changes.findIndex((c) => changeKey(c) === key);
}

/** Status of a run from its changes. */
function statusOf(changes: StagedChange[]): StagingManifest["status"] {
	const live = changes.filter((c) => !c.discarded);
	if (!live.length) return "discarded";
	if (live.every((c) => c.applied)) return "applied";
	return live.some((c) => c.applied) ? "partly-applied" : "pending";
}

/** Recompute the run's status and save its manifest. */
async function settle(vault: VaultAccess, run: PendingRun): Promise<void> {
	run.manifest.status = statusOf(run.manifest.changes);
	if (run.manifest.changes.some(isPending)) delete run.manifest.resolvedAt;
	else run.manifest.resolvedAt ??= new Date().toISOString();
	await saveManifest(vault, run.root, run.manifest);
}

/** Resolve only still-pending originals displaced by successful revision replacements. Their staged bytes stay available for review/history. */
export async function resolveDisplacedChanges(vault: VaultAccess, run: PendingRun, keys: Iterable<string>): Promise<number> {
	if (run.manifest.pendingApply) return 0;
	const selected = new Set(keys);
	let resolved = 0;
	for (const change of run.manifest.changes) {
		if (!selected.has(changeKey(change)) || !isPending(change)) continue;
		change.discarded = true;
		resolved++;
	}
	if (resolved) await settle(vault, run);
	return resolved;
}

/** Where undo keeps the original of an edited note. */
function snapshotPath(undoRoot: string, runId: string, notePath: string): string {
	return normalizeVaultPath(`${undoRoot}/${runId}/${notePath}`);
}

/** True when `p` lies strictly under `root` (case-insensitive, after normalizing "..", etc.). */
function isInside(root: string, p: string): boolean {
	return normalizeVaultPath(p).toLowerCase().startsWith(`${normalizeVaultPath(root).toLowerCase()}/`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Parse a manifest. `jsonError` tells a half-written file (worth one retry) from a valid file of the wrong shape.
 * A manifest whose runId isn't a plain id is rejected (it could name a folder outside the undo root, or inject
 * Markdown into `_changes.md`). Invalid optional fields are dropped where possible; malformed ownership fields
 * leave a marker so authorization fails closed instead of treating the run as legacy.
 */
function parseManifest(text: string): { manifest: StagingManifest | null; jsonError: boolean } {
	let parsed: any;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { manifest: null, jsonError: true };
	}
	if (!parsed || !Array.isArray(parsed.changes)) return { manifest: null, jsonError: false };
	if (typeof parsed.runId !== "string" || !RUN_ID_PATTERN.test(parsed.runId)) {
		console.warn("Pi Copilot: a staged run has an unsafe run id; the run is skipped.");
		return { manifest: null, jsonError: false };
	}
	if (typeof parsed.resolvedAt !== "string" || !Number.isFinite(Date.parse(parsed.resolvedAt))) delete parsed.resolvedAt;
	let ownershipMetadataInvalid = false;
	const has = (key: string) => Object.prototype.hasOwnProperty.call(parsed, key);
	const rawPipeline = parsed.pipeline;
	const pipeline = cleanPipeline(rawPipeline);
	if (pipeline) parsed.pipeline = pipeline;
	else {
		if (has("pipeline")) ownershipMetadataInvalid = true;
		delete parsed.pipeline;
	}
	if (pipeline && ((pipeline.ownerPath !== undefined && (!pipeline.ownerPath || normalizeVaultPath(pipeline.ownerPath) !== pipeline.ownerPath)) ||
		(pipeline.ownerHash !== undefined && !/^[a-f0-9]{64}$/i.test(pipeline.ownerHash)) || ((pipeline.ownerPath === undefined) !== (pipeline.ownerHash === undefined)))) ownershipMetadataInvalid = true;
	if (pipeline && rawPipeline && typeof rawPipeline === "object" &&
		((Object.prototype.hasOwnProperty.call(rawPipeline, "ownerPath") && rawPipeline.ownerPath !== pipeline.ownerPath) ||
		(Object.prototype.hasOwnProperty.call(rawPipeline, "ownerHash") && rawPipeline.ownerHash !== pipeline.ownerHash))) ownershipMetadataInvalid = true;
	const auth = parsed.authorization;
	if (auth && typeof auth === "object" && typeof auth.ownerPath === "string" && typeof auth.ownerHash === "string") {
		parsed.authorization = { ownerPath: normalizeVaultPath(auth.ownerPath), ownerHash: auth.ownerHash.slice(0, 200) };
		if (!parsed.authorization.ownerPath || normalizeVaultPath(auth.ownerPath) !== auth.ownerPath || !/^[a-f0-9]{64}$/i.test(parsed.authorization.ownerHash)) {
			ownershipMetadataInvalid = true;
			delete parsed.authorization;
		}
	} else {
		if (has("authorization")) ownershipMetadataInvalid = true;
		delete parsed.authorization;
	}
	if (has("revision")) {
		const revision = parsed.revision;
		if (!revision || typeof revision !== "object" || typeof revision.parentRunId !== "string" || !RUN_ID_PATTERN.test(revision.parentRunId) ||
			typeof revision.requestId !== "string" || !RUN_ID_PATTERN.test(revision.requestId) || !Array.isArray(revision.changeKeys) ||
			!revision.changeKeys.every((key: unknown) => typeof key === "string")) ownershipMetadataInvalid = true;
	}
	if (ownershipMetadataInvalid) parsed.ownershipMetadataInvalid = true;
	const cleanAudit = (value: unknown): ApplyAuditEntry | undefined => {
		if (!value || typeof value !== "object") return undefined;
		const a = value as Record<string, unknown>;
		const kinds: ChangeKind[] = ["edit", "create", "move", "folder", "delete"];
		if (typeof a.operationId !== "string" || !/^[\w-]{1,200}$/.test(a.operationId) || typeof a.timestamp !== "string" || !Number.isFinite(Date.parse(a.timestamp)) ||
			(a.source !== "review" && a.source !== "automatic") || !kinds.includes(a.kind as ChangeKind) || !Array.isArray(a.paths) || !a.paths.length || a.paths.length > 2 ||
			!a.paths.every((p) => typeof p === "string" && normalizeVaultPath(p) === p) ||
			!(["pending", "applied", "skipped", "interrupted"] as unknown[]).includes(a.outcome) || typeof a.changeKey !== "string") return undefined;
		const hash = (v: unknown): v is string => v === undefined || (typeof v === "string" && /^[a-f0-9]{64}$/i.test(v));
		if (!hash(a.beforeHash) || !hash(a.afterHash)) return undefined;
		return { operationId: a.operationId, timestamp: a.timestamp, source: a.source, kind: a.kind as ChangeKind, paths: a.paths as string[], outcome: a.outcome as ApplyAuditEntry["outcome"], changeKey: a.changeKey,
			...(typeof a.reason === "string" ? { reason: a.reason.slice(0, 500) } : {}), ...(typeof a.undo === "string" && normalizeVaultPath(a.undo) === a.undo ? { undo: a.undo } : {}),
			...(typeof a.beforeHash === "string" ? { beforeHash: a.beforeHash } : {}), ...(typeof a.afterHash === "string" ? { afterHash: a.afterHash } : {}) };
	};
	if (Array.isArray(parsed.applyAudit)) parsed.applyAudit = parsed.applyAudit.map(cleanAudit).filter(Boolean);
	else delete parsed.applyAudit;
	parsed.pendingApply = cleanAudit(parsed.pendingApply);
	if (!parsed.pendingApply) delete parsed.pendingApply;
	return { manifest: parsed as StagingManifest, jsonError: false };
}

/**
 * Read `<root>/.manifest.json`. Returns null when it is missing or not a manifest. When the
 * manifest is missing but `.manifest.json.tmp` exists (a save was interrupted between writing
 * the temp file and renaming it), the temp file is read and a warning is logged. A parse
 * error is retried once after 50 ms (a save may have been in flight); if it is still bad, it is logged.
 */
export async function loadManifest(vault: VaultAccess, root: string): Promise<StagingManifest | null> {
	const file = `${normalizeVaultPath(root)}/${MANIFEST_FILE}`;
	const read = async (): Promise<{ text: string } | null> => {
		const text = await vault.readHidden(file);
		if (text !== null) return { text };
		const tmp = await vault.readHidden(`${file}.tmp`);
		if (tmp === null) return null;
		console.warn(`Pi Copilot: ${file} is missing; using ${file}.tmp left by an interrupted save.`);
		return { text: tmp };
	};
	const first = await read();
	if (!first) return null;
	let parsed = parseManifest(first.text);
	if (!parsed.jsonError) return parsed.manifest;

	await sleep(50);
	const second = await read();
	if (!second) return null;
	parsed = parseManifest(second.text);
	if (parsed.jsonError) console.warn(`Pi Copilot: the manifest at ${file} is not valid JSON; the run is skipped.`);
	return parsed.manifest;
}

/** Write `<root>/.manifest.json` (temp file, then rename) and regenerate `<root>/_changes.md`. */
export async function saveManifest(vault: VaultAccess, root: string, m: StagingManifest): Promise<void> {
	await writeRunFiles(vault, root, m);
}

/** Reconcile an interrupted apply only when the recorded post-state proves the write landed. Never replays it. */
export async function reconcilePendingApply(vault: VaultAccess, run: PendingRun): Promise<boolean> {
	const intent = run.manifest.pendingApply;
	if (!intent) return false;
	const visible = run.manifest.applyAudit?.find((entry) => entry.operationId === intent.operationId);
	const c = run.manifest.changes.find((change) => changeKey(change) === intent.changeKey);
	const target = intent.kind === "move" ? intent.paths[1] : intent.kind === "delete" ? intent.undo : intent.paths[0];
	const sourceMissing = intent.kind !== "move" && intent.kind !== "delete" || !vault.stat(intent.paths[0]);
	const undoText = (intent.kind === "edit" || intent.kind === "delete") && intent.undo ? await vault.readHidden(intent.undo) : null;
	const undoReady = intent.kind !== "edit" && intent.kind !== "delete" || (undoText !== null && !!intent.beforeHash && sha256(undoText) === intent.beforeHash);
	const conclusive = !!c && !!target && sourceMissing && undoReady && !!intent.afterHash && (
		intent.kind === "folder" ? vault.isFolder(target) && (await vault.listFilesStrict(target)).length === 0 && (await vault.listFoldersStrict(target)).length === 0 && intent.afterHash === sha256("") :
		intent.kind === "delete" ? !!intent.undo && await vault.diskType(intent.undo) === "file" && sha256((await vault.readHidden(intent.undo)) ?? "") === intent.afterHash :
		!!vault.stat(target) && sha256(await vault.read(target)) === intent.afterHash);
	if (conclusive) {
		c!.applied = true; c!.appliedAt = intent.timestamp; c!.appliedHash = intent.afterHash;
		if (intent.undo) c!.undo = intent.undo;
		intent.outcome = "applied"; intent.reason = "Recovered from the recorded post-state after restart.";
		if (visible) { visible.outcome = intent.outcome; visible.reason = intent.reason; }
		run.manifest.pendingApply = undefined;
		await settle(vault, run);
		return true;
	}
	intent.outcome = "interrupted";
	intent.reason = "Check interrupted apply; the change was not replayed.";
	if (visible) { visible.outcome = intent.outcome; visible.reason = intent.reason; }
	await saveManifest(vault, run.root, run.manifest);
	return false;
}

/** Runs directly under `<agentsFolder>/Staged/` with a valid manifest, newest first. */
export async function listRuns(vault: VaultAccess, agentsFolder: string): Promise<PendingRun[]> {
	const staged = normalizeVaultPath(`${agentsFolder}/Staged`);
	const runs: PendingRun[] = [];
	for (const folder of vault.children(staged)) {
		const root = normalizeVaultPath(folder);
		const manifest = await loadManifest(vault, root);
		if (manifest) runs.push({ root, manifest });
	}
	return runs.sort((a, b) => {
		const byTime = b.manifest.createdAt.localeCompare(a.manifest.createdAt);
		return byTime || b.root.localeCompare(a.root);
	});
}

/** Runs under `<agentsFolder>/Staged/` that still have a pending change, newest first. */
export async function listPendingRuns(vault: VaultAccess, agentsFolder: string): Promise<PendingRun[]> {
	return (await listRuns(vault, agentsFolder)).filter((r) => r.manifest.changes.some(isPending));
}

/**
 * Serializes work on one run. `fn` gets the run with its manifest loaded fresh from disk,
 * inside the lock. Resolves null when the run no longer exists. A failed earlier action
 * doesn't stop later ones; a failure in `fn` rejects only that call.
 */
const queues = new Map<string, Promise<void>>();

/** Serializes a retention/restore action against any other action for this run id. */
export async function withRunId<T>(runId: string, fn: () => Promise<T>): Promise<T> {
	const key = `run-id:${runId.toLowerCase()}`;
	const previous = queues.get(key) ?? Promise.resolve();
	const job = previous.then(fn);
	const tail = job.then(() => undefined, () => undefined);
	queues.set(key, tail);
	void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
	return job;
}

export async function withRun<T>(vault: VaultAccess, root: string, fn: (run: PendingRun) => Promise<T>): Promise<T | null> {
	const key = normalizeVaultPath(root).toLowerCase();
	const previous = queues.get(key) ?? Promise.resolve();
	const job = previous.then(async () => {
		const initial = await loadManifest(vault, root);
		if (!initial) return null;
		return withRunId(initial.runId, async () => {
			const manifest = await loadManifest(vault, root);
			if (!manifest || manifest.runId !== initial.runId) return null;
			return fn({ root: normalizeVaultPath(root), manifest });
		});
	});
	// The queue continues whether this job succeeded or not.
	const tail = job.then(
		() => undefined,
		() => undefined,
	);
	queues.set(key, tail);
	void tail.then(() => {
		if (queues.get(key) === tail) queues.delete(key);
	});
	return job;
}

/**
 * Can this change still be applied safely? With `run`, the rules that depend on the other
 * changes of the same run apply too (applyChange uses this same function).
 * @returns `{ ok: true }`, or a plain-language reason why not
 */
export function isCanonicalChangePath(path: unknown): path is string {
	return typeof path === "string" && !!path && normalizeVaultPath(path) === path;
}

export function stagedCopyPath(run: PendingRun, c: StagedChange): string | undefined {
	if (!isCanonicalChangePath(c.path)) return undefined;
	const expected = normalizeVaultPath(`${run.root}/${c.path}`);
	return c.staged === expected ? expected : undefined;
}

export async function checkChange(vault: VaultAccess, c: StagedChange, run?: PendingRun): Promise<Outcome> {
	if (!c || !["edit", "create", "move", "folder", "delete"].includes(c.kind) || !isCanonicalChangePath(c.path)) return { ok: false, reason: "This change has an invalid kind or vault path." };
	if (c.kind === "folder") {
		if (!c.path || vault.stat(c.path) || vault.isFolder(c.path)) return { ok: false, reason: `${c.path || "The root"} already exists.` };
		return { ok: true };
	}
	if (c.kind === "edit") {
		if (!vault.stat(c.path)) return { ok: false, reason: `${c.path} no longer exists; it was moved or deleted after staging.` };
		const staged = run && stagedCopyPath(run, c);
		if (!staged || !vault.stat(staged)) return { ok: false, reason: `The staged copy of ${c.path} is missing or outside its expected run folder.` };
		if (sha256(await vault.read(c.path)) !== c.baseHash) return { ok: false, reason: `${c.path} changed since the agent staged this.` };
		return { ok: true };
	}
	if (c.kind === "create") {
		const staged = run && stagedCopyPath(run, c);
		if (!staged || !vault.stat(staged)) return { ok: false, reason: `The staged draft of ${c.path} is missing or outside its expected run folder.` };
		if (vault.stat(c.path) || vault.isFolder(c.path)) return { ok: false, reason: `${c.path} already exists.` };
		return { ok: true };
	}
	if (c.kind === "delete") {
		if (!vault.stat(c.path)) return { ok: false, reason: `${c.path} no longer exists; it was moved or deleted after staging.` };
		if (!c.baseHash || sha256(await vault.read(c.path)) !== c.baseHash) return { ok: false, reason: `${c.path} changed since the agent staged this deletion.` };
		if (run?.manifest.changes.some((e) => e.kind === "move" && e.path === c.path && isPending(e))) return { ok: false, reason: "Resolve the move first." };
		return { ok: true };
	}
	// move: the source may hold the content of an edit applied earlier in the same run.
	if (run?.manifest.changes.some((e) => e.kind === "edit" && e.path === c.path && isPending(e))) {
		return { ok: false, reason: "Apply the edit first." };
	}
	const to = c.to ?? "";
	if (!isCanonicalChangePath(to)) return { ok: false, reason: "This move has an invalid destination path." };
	if (!vault.stat(c.path)) return { ok: false, reason: `${c.path} no longer exists; it was moved or deleted after staging.` };
	const accepted = [c.baseHash];
	for (const e of run?.manifest.changes ?? []) {
		if (e.kind === "edit" && e.path === c.path && e.applied && e.appliedHash) accepted.push(e.appliedHash);
	}
	if (!accepted.includes(sha256(await vault.read(c.path)))) return { ok: false, reason: `${c.path} changed since the agent staged this move.` };
	if (vault.stat(to) || vault.isFolder(to)) return { ok: false, reason: `${to} already exists.` };
	return { ok: true };
}

/**
 * Apply one change: snapshot what it replaces into `<undoRoot>/<runId>/...` (hidden), then write or move.
 * Marks the change applied and saves the manifest. A conflict is returned, not applied.
 * @param index position of the change in `run.manifest.changes`
 * @param undoRoot vault-relative hidden folder for snapshots, `<agentsFolder>/Staged/.undo`
 */
export async function applyChange(vault: VaultAccess, run: PendingRun, index: number, undoRoot: string, authorize?: (change: StagedChange, contents?: { before: string; after: string }) => Promise<string | null>, source: ApplyAuditEntry["source"] = "review", updateMoveLinks = source !== "automatic"): Promise<Outcome> {
	if (run.manifest.pendingApply) return { ok: false, reason: "Check interrupted apply before changing this run." };
	const c = run.manifest.changes[index];
	if (!c) return { ok: false, reason: "No such change in this run." };
	if (c.applied) return { ok: false, reason: "Already applied." };
	if (c.discarded) return { ok: false, reason: "Discarded; nothing to apply." };
	if (c.rejected) return { ok: false, reason: "Rejected for revision; dismiss it or review its replacement first." };
	const recordSkip = async (reason: string): Promise<Outcome> => {
		if (run.manifest.pendingApply) {
			run.manifest.pendingApply.outcome = "skipped";
			run.manifest.pendingApply.reason = reason;
			run.manifest.pendingApply = undefined;
			await saveManifest(vault, run.root, run.manifest);
			return { ok: false, reason };
		}
		const entry: ApplyAuditEntry = { operationId: `${run.manifest.runId}-${Date.now()}-${index}`, timestamp: new Date().toISOString(), source, kind: c.kind,
			paths: c.kind === "move" ? [c.path, c.to ?? ""] : [c.path], outcome: "skipped", reason, changeKey: changeKey(c) };
		(run.manifest.applyAudit ??= []).push(entry);
		await saveManifest(vault, run.root, run.manifest);
		return { ok: false, reason };
	};
	const check = await checkChange(vault, c, run);
	if (!check.ok) return source === "automatic" ? recordSkip(check.reason) : check;
	const blocked = await authorize?.(c);
	if (blocked) return source === "automatic" ? recordSkip(blocked) : { ok: false, reason: blocked };

	const liveHash = c.kind === "create" || c.kind === "folder" ? undefined : sha256(await vault.read(c.path));
	if (c.kind === "edit" && liveHash !== c.baseHash) return recordSkip(`${c.path} changed immediately before applying.`);
	if (c.kind === "move") {
		const allowed = [c.baseHash, ...run.manifest.changes.filter((e) => e.kind === "edit" && e.path === c.path && e.applied && e.appliedHash).map((e) => e.appliedHash)];
		if (!liveHash || !allowed.includes(liveHash)) return recordSkip(`${c.path} changed immediately before the move.`);
	}
	const beforeHash = c.kind === "edit" || c.kind === "delete" ? c.baseHash : liveHash;
	const afterHash = c.kind === "move" ? beforeHash : c.kind === "folder" ? sha256("") : c.kind === "delete" ? beforeHash : sha256(await vault.read(c.staged!));
	const audit: ApplyAuditEntry = {
		operationId: `${run.manifest.runId}-${Date.now()}-${index}`,
		timestamp: new Date().toISOString(), source, kind: c.kind,
		paths: c.kind === "move" ? [c.path, c.to ?? ""] : [c.path],
		outcome: "pending", changeKey: changeKey(c), beforeHash, afterHash,
	};
	if (c.kind === "edit" || c.kind === "delete") audit.undo = snapshotPath(undoRoot, run.manifest.runId, c.path);
	// The intent is durable before touching the vault. Failure here leaves the staged change pending.
	run.manifest.pendingApply = audit;
	(run.manifest.applyAudit ??= []).push(audit);
	try { await saveManifest(vault, run.root, run.manifest); }
	catch (e) { run.manifest.pendingApply = undefined; run.manifest.applyAudit.pop(); throw e; }
	const stateAfterIntent = await checkChange(vault, c, run);
	if (!stateAfterIntent.ok) {
		audit.outcome = "skipped"; audit.reason = stateAfterIntent.reason; run.manifest.pendingApply = undefined;
		await saveManifest(vault, run.root, run.manifest);
		return stateAfterIntent;
	}
		const authorizationAfterIntent = await authorize?.(c);
	if (authorizationAfterIntent) return recordSkip(authorizationAfterIntent);
	const finalAuthorization = async (contents?: { before: string; after: string }) => {
		const reason = await authorize?.(c, contents);
		if (reason) throw new MutationBlockedError(reason);
	};

	const changed = { ok: false as const, reason: `${c.path} changed since the agent staged this.` };
	try {
		if (c.kind === "folder") {
			if (vault.stat(c.path) || vault.isFolder(c.path)) return recordSkip(`${c.path} already exists.`);
			await finalAuthorization();
			await vault.createFolder(c.path);
			c.appliedHash = sha256("");
		} else if (c.kind === "delete") {
			if (sha256(await vault.read(c.path)) !== c.baseHash) return recordSkip(`${c.path} changed immediately before deleting.`);
			await vault.move(c.path, audit.undo!, c.baseHash, false, finalAuthorization);
			c.undo = audit.undo;
			c.appliedHash = audit.afterHash;
		} else if (c.kind === "move") {
			if (sha256(await vault.read(c.path)) !== audit.beforeHash) return recordSkip(`${c.path} changed immediately before the move.`);
			await vault.move(c.path, c.to ?? "", audit.beforeHash, updateMoveLinks, finalAuthorization);
			c.appliedHash = audit.afterHash;
		} else {
			const content = await vault.read(c.staged!);
			if (sha256(content) !== audit.afterHash) return recordSkip(`The staged copy of ${c.path} changed immediately before applying.`);
			if (c.kind === "edit") {
				// The write is refused if the note no longer has the staged base; the snapshot is taken from that same content.
				const original = await vault.read(c.path);
				if (sha256(original) !== c.baseHash) return recordSkip(changed.reason);
				const snap = audit.undo!;
				await vault.writeHidden(snap, original);
				await vault.write(c.path, content, c.baseHash, () => finalAuthorization({ before: original, after: content }));
				c.undo = snap;
			} else {
				await vault.create(c.path, content, finalAuthorization);
			}
			c.appliedHash = sha256(content);
		}
	} catch (e) {
		if (e instanceof MutationBlockedError) return recordSkip(e.reason);
		if (isContentChanged(e)) { audit.outcome = "skipped"; audit.reason = changed.reason; run.manifest.pendingApply = undefined; await saveManifest(vault, run.root, run.manifest); return changed; }
		if (isAlreadyExists(e)) { audit.outcome = "skipped"; audit.reason = `${c.path} already exists.`; run.manifest.pendingApply = undefined; await saveManifest(vault, run.root, run.manifest); return { ok: false, reason: audit.reason }; }
		throw e;
	}
	c.applied = true;
	c.appliedAt = new Date().toISOString();
	audit.outcome = "applied";
	audit.timestamp = c.appliedAt;
	audit.undo = c.undo;
	run.manifest.pendingApply = undefined;
	await settle(vault, run);
	return { ok: true };
}

/**
 * Apply every pending change: edits and creates first (in run order), then moves.
 * Conflicts are skipped and reported; they stay pending.
 */
export async function applyAll(
	vault: VaultAccess,
	run: PendingRun,
	undoRoot: string,
	selectedOrAuthorize?: ReadonlySet<string> | ((change: StagedChange, contents?: { before: string; after: string }) => Promise<string | null>),
	authorize?: (change: StagedChange, contents?: { before: string; after: string }) => Promise<string | null>,
	source: ApplyAuditEntry["source"] = "review",
	updateMoveLinks = source !== "automatic",
): Promise<{ applied: number; skipped: Array<{ path: string; reason: string }> }> {
	const selected = typeof selectedOrAuthorize === "function" ? undefined : selectedOrAuthorize;
	const checkAuthorization = typeof selectedOrAuthorize === "function" ? selectedOrAuthorize : authorize;
	const pending = run.manifest.changes.map((c, index) => ({ c, index })).filter((x) => isPending(x.c) && (!selected || selected.has(changeKey(x.c))));
	const queue = [...pending.filter((x) => x.c.kind !== "move"), ...pending.filter((x) => x.c.kind === "move")];
	let applied = 0;
	const skipped: Array<{ path: string; reason: string }> = [];
	for (const { c, index } of queue) {
		if (c.kind === "move" && run.manifest.changes.some((e) => e.kind === "edit" && e.path === c.path && isPending(e) && selected && !selected.has(changeKey(e)))) {
			skipped.push({ path: c.path, reason: "Apply the edit first." });
			continue;
		}
		const r = await applyChange(vault, run, index, undoRoot, checkAuthorization, source, updateMoveLinks);
		if (r.ok) applied++;
		else skipped.push({ path: c.path, reason: r.reason });
	}
	return { applied, skipped };
}

/** Mark a pending change discarded and delete its staged copy, if that copy lies inside the run's folder. */
async function dropChange(vault: VaultAccess, run: PendingRun, c: StagedChange): Promise<void> {
	c.discarded = true;
	if (c.staged && isInside(run.root, c.staged)) await vault.remove(c.staged);
}

/** A run's undo folder, `<undoRoot>/<runId>`, or null when the run id can't safely name one. */
function undoFolder(undoRoot: string, runId: string): string | null {
	// A run id must name one folder: never let it climb out of the undo root.
	if (!runId || /[\\/]/.test(runId) || runId === "." || runId === "..") return null;
	const folder = normalizeVaultPath(`${undoRoot}/${runId}`);
	return isInside(undoRoot, folder) ? folder : null;
}

/** Remove a run's undo copies (its `<undoRoot>/<runId>/` folder), if it has one. */
async function removeUndoCopies(vault: VaultAccess, undoRoot: string, runId: string): Promise<void> {
	const folder = undoFolder(undoRoot, runId);
	if (folder) await vault.remove(folder);
}

/**
 * Discard one change (mark it discarded and delete its staged copy), or with `index`
 * undefined, the whole run. With nothing applied, the run's folder is removed, and with
 * `undoRoot` its undo copies too. With some applied, only the pending changes are discarded
 * and the folder and manifest are kept (undo still works).
 */
export async function discard(vault: VaultAccess, run: PendingRun, index?: number, undoRoot?: string): Promise<void> {
	if (run.manifest.pendingApply) throw new Error("Check interrupted apply before discarding this run.");
	if (index === undefined) {
		if (!run.manifest.changes.some((c) => c.applied)) {
			await vault.remove(run.root);
			if (undoRoot) await removeUndoCopies(vault, undoRoot, run.manifest.runId);
			run.manifest.status = "discarded";
			return;
		}
		for (const c of run.manifest.changes) if (isPending(c)) await dropChange(vault, run, c);
		await settle(vault, run);
		return;
	}
	const c = run.manifest.changes[index];
	if (!c || c.applied || c.discarded) return;
	await dropChange(vault, run, c);
	await settle(vault, run);
}

/**
 * Undo an applied change, only if the note still has the content we applied.
 * Edit: restore the original from its snapshot. Create: remove the created note.
 * Move: move it back, if the original path is free.
 * @param index position of the change in `run.manifest.changes`
 * @param undoRoot vault-relative hidden folder that holds the snapshots
 */
export async function undoChange(vault: VaultAccess, run: PendingRun, index: number, undoRoot: string): Promise<Outcome> {
	if (run.manifest.pendingApply) return { ok: false, reason: "Check interrupted apply before undoing this run." };
	const c = run.manifest.changes[index];
	if (!c) return { ok: false, reason: "No such change in this run." };
	if (!c.applied) return { ok: false, reason: "Not applied, so there is nothing to undo." };
	if (c.appliedHash === undefined) return { ok: false, reason: "No record of what was applied, so undo is unsafe." };
	if (c.kind === "edit" && run.manifest.changes.some((m) => m.kind === "move" && m.applied && m.path === c.path)) {
		return { ok: false, reason: "Undo the move first." };
	}

	const location = c.kind === "move" ? c.to ?? "" : c.path;
	if (c.kind !== "folder" && c.kind !== "delete") {
		if (!vault.stat(location)) return { ok: false, reason: `${location} is no longer there; it was moved or deleted since it was applied.` };
		if (sha256(await vault.read(location)) !== c.appliedHash) return { ok: false, reason: `${location} changed since it was applied; not undone.` };
	}

	if (c.kind === "folder") {
		if (!vault.isFolder(c.path)) return { ok: false, reason: `${c.path} is no longer there; it may have been removed.` };
		try { await vault.removeEmptyFolder(c.path); } catch (e) { if (isContentChanged(e)) return { ok: false, reason: `${c.path} is no longer empty; it was left untouched.` }; throw e; }
	} else if (c.kind === "delete") {
		const snapshot = c.undo ?? snapshotPath(undoRoot, run.manifest.runId, c.path);
		if (await vault.diskType(snapshot) !== "file" || vault.stat(c.path) || vault.isFolder(c.path)) return { ok: false, reason: `${c.path} cannot be restored safely because the original path is occupied or the undo copy is missing.` };
		const original = await vault.readHidden(snapshot);
		if (original === null || sha256(original) !== c.appliedHash) return { ok: false, reason: "The undo copy was changed; deletion was not undone." };
		try { await vault.create(c.path, original); } catch (e) { if (isAlreadyExists(e)) return { ok: false, reason: `${c.path} is occupied; deletion was not undone.` }; throw e; }
	} else if (c.kind === "move") {
		if (vault.stat(c.path) || vault.isFolder(c.path)) return { ok: false, reason: `${c.path} is taken, so the move cannot be reversed.` };
		await vault.move(location, c.path);
	} else if (c.kind === "create") {
		await vault.remove(c.path);
	} else {
		const original = await vault.readHidden(c.undo ?? snapshotPath(undoRoot, run.manifest.runId, c.path));
		if (original === null || sha256(original) !== c.baseHash) {
			return { ok: false, reason: "The undo copy was changed or removed; can't undo safely." };
		}
		try {
			await vault.write(c.path, original, c.appliedHash);
		} catch (e) {
			if (isContentChanged(e)) return { ok: false, reason: `${location} changed since it was applied; not undone.` };
			throw e;
		}
	}

	delete c.applied;
	delete c.appliedAt;
	delete c.appliedHash;
	delete c.undo;
	if (c.kind !== "move" && !c.staged) c.discarded = true;
	delete run.manifest.resolvedAt;
	await settle(vault, run);
	return { ok: true };
}

// Resolved run retention is implemented in retention.ts. The old orphan-undo sweep was
// intentionally removed: unknown hidden files are user data and must not be inferred orphaned.
/** @deprecated Use sweepAgentArtifacts; the compatibility wrapper now moves runs into recoverable trash. */
export async function cleanupResolvedRuns(vault: VaultAccess, agentsFolder: string, undoRoot: string, _olderThanDays: number, now = new Date()): Promise<number> {
	const { sweepAgentArtifacts } = await import("./retention");
	return (await sweepAgentArtifacts(vault, { agentsFolder, undoRoot }, now)).moved.length;
}
