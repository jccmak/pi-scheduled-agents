import { loadManifest, listRuns, PendingRun, withRun, withRunId } from "./apply";
import { MANIFEST_FILE, RUN_ID_PATTERN, StagingManifest, writeRunFiles } from "./staging";
import { normalizeVaultPath, VaultAccess } from "./vaultAccess";

const DAY = 86_400_000;
const JOURNAL = ".retention.json";

export function isWithinTrashRestoreWindow(trashedAt: string, now: Date): boolean {
	return now.getTime() - Date.parse(trashedAt) < 30 * DAY;
}

export interface RetentionOptions { agentsFolder: string; undoRoot: string; }
export interface TrashEntry {
	runId: string;
	trashedAt: string;
	originalRun: string;
	originalUndo: string;
	trashRoot: string;
}
export interface RetentionReport {
	moved: TrashEntry[];
	purged: TrashEntry[];
	skipped: { runId: string; reason: string }[];
	recoverable: TrashEntry[];
}
export interface AgentArtifactCleanupPreview {
	generatedAt: string;
	cutoffAt: string;
	reviewedRunsToTrash: TrashEntry[];
	expiredTrash: TrashEntry[];
}
interface Journal extends TrashEntry { version: 1; phase?: "moving" | "restoring"; hasUndo: boolean; }

const canonical = (p: string) => normalizeVaultPath(p) === p;
const directChild = (root: string, child: string) => canonical(root) && canonical(child) && child.startsWith(`${root}/`) && !child.slice(root.length + 1).includes("/");
const folderExists = async (v: VaultAccess, p: string) => (await v.diskType(p)) === "folder";
const pathExists = async (v: VaultAccess, p: string) => (await v.diskType(p)) !== null;
const entryValid = (value: any): value is Journal => value?.version === 1 && typeof value.runId === "string" && RUN_ID_PATTERN.test(value.runId) &&
	typeof value.trashedAt === "string" && Number.isFinite(Date.parse(value.trashedAt)) && typeof value.originalRun === "string" && typeof value.hasUndo === "boolean" &&
	typeof value.originalUndo === "string" && typeof value.trashRoot === "string" && (value.phase === undefined || value.phase === "moving" || value.phase === "restoring") && canonical(value.originalRun) && canonical(value.originalUndo) && canonical(value.trashRoot);
const isPending = (m: StagingManifest) => !m.changes.length || m.changes.some((c) => !c.applied && !c.discarded || c.applied && c.discarded);
const auditUnsafe = (m: StagingManifest) => !!m.pendingApply || m.applyAudit?.some((a) => a.outcome === "pending" || a.outcome === "interrupted" || a.outcome === "skipped" && /conflict|changed|occupied/i.test(a.reason ?? ""));
const revisionUnsafe = (m: StagingManifest) => !!m.revisionRequests?.some((r) => r.status === "queued" || r.status === "running" || r.status === "failed");

async function readJournal(vault: VaultAccess, root: string): Promise<Journal | null> {
	return readJournalFile(vault, `${root}/${JOURNAL}`);
}

async function readJournalFile(vault: VaultAccess, file: string): Promise<Journal | null> {
	try { const raw = await vault.readHidden(file); if (!raw) return null; const data = JSON.parse(raw); return entryValid(data) ? data : null; }
	catch { return null; }
}

function parseJournal(raw: string | null): Journal | null {
	if (!raw) return null;
	try { const data = JSON.parse(raw); return entryValid(data) ? data : null; } catch { return null; }
}

function sameJournalIdentity(a: Journal, b: Journal): boolean {
	return a.version === b.version && a.runId === b.runId && a.trashedAt === b.trashedAt && a.originalRun === b.originalRun &&
		a.originalUndo === b.originalUndo && a.trashRoot === b.trashRoot && a.hasUndo === b.hasUndo;
}

async function canonicalJournalArtifactsValid(vault: VaultAccess, journal: Journal, folder: string, staged: string, undoRoot: string, runId: string): Promise<boolean> {
	if (journal.runId !== runId || journal.trashRoot !== folder || !directChild(staged, journal.originalRun) || journal.originalUndo !== `${undoRoot}/${runId}` ||
		folder !== `${normalizeVaultPath(`${staged}/.trash`)}/${journal.trashedAt.slice(0, 10)}/${runId}`) return false;
	const runSource = await folderExists(vault, journal.originalRun), runDest = await folderExists(vault, `${folder}/run`);
	const undoSource = await folderExists(vault, journal.originalUndo), undoDest = await folderExists(vault, `${folder}/undo`);
	if (runSource === runDest || journal.hasUndo !== (undoSource || undoDest) || undoSource && undoDest || !journal.hasUndo && (undoSource || undoDest)) return false;
	const runRoot = runSource ? journal.originalRun : `${folder}/run`;
	const manifest = await loadManifest(vault, runRoot);
	if (!manifest || manifest.runId !== runId || isPending(manifest) || auditUnsafe(manifest) || revisionUnsafe(manifest) ||
		await rawIntentUnsafe(vault, runRoot) || !ownedRunPaths(manifest, journal.originalRun, staged, undoRoot) || !await treeMatchesManifest(vault, runRoot, manifest)) return false;
	if (journal.hasUndo && !await undoTreeMatchesManifest(vault, undoSource ? journal.originalUndo : `${folder}/undo`, manifest)) return false;
	return true;
}

/** Recover only a temp journal whose ownership can be proved from its paths and artifacts. */
async function recoverJournal(vault: VaultAccess, folder: string, staged: string, undoRoot: string, runId: string): Promise<Journal | null> {
	const mainPath = `${folder}/${JOURNAL}`, tempPath = `${mainPath}.tmp`;
	const main = await readJournal(vault, folder);
	const tempType = await vault.diskType(tempPath);
	if (tempType === null) return main;
	if (tempType !== "file") return null;
	const tempRaw = await vault.readHidden(tempPath);
	const temp = parseJournal(tempRaw);
	if (main) {
		if (!await canonicalJournalArtifactsValid(vault, main, folder, staged, undoRoot, runId)) return null;
		if (temp && !sameJournalIdentity(main, temp)) return null;
		// The validated canonical journal wins over a matching phase update or partial write.
		if (await vault.readHidden(tempPath) !== tempRaw) return null;
		await vault.remove(tempPath);
		return main;
	}
	if (!temp || temp.runId !== runId || temp.trashRoot !== folder || !directChild(staged, temp.originalRun) || temp.originalUndo !== `${undoRoot}/${runId}` ||
		folder !== `${normalizeVaultPath(`${staged}/.trash`)}/${temp.trashedAt.slice(0, 10)}/${runId}`) return null;
	// A first intent may be promoted only while the original artifacts are still wholly in place.
	const runDest = `${folder}/run`, undoDest = `${folder}/undo`;
	if (!await folderExists(vault, temp.originalRun) || await pathExists(vault, runDest) || temp.hasUndo !== await folderExists(vault, temp.originalUndo) ||
		await pathExists(vault, undoDest)) return null;
	const manifest = await loadManifest(vault, temp.originalRun);
	if (!manifest || manifest.runId !== runId || isPending(manifest) || auditUnsafe(manifest) || revisionUnsafe(manifest) ||
		await rawIntentUnsafe(vault, temp.originalRun) || !ownedRunPaths(manifest, temp.originalRun, staged, undoRoot) ||
		!await treeMatchesManifest(vault, temp.originalRun, manifest) || temp.hasUndo && !await undoTreeMatchesManifest(vault, temp.originalUndo, manifest)) return null;
	if (await vault.diskType(mainPath) !== null || await vault.readHidden(tempPath) !== tempRaw) return null;
	await vault.renameHidden(tempPath, mainPath);
	return temp;
}

async function writeJournal(vault: VaultAccess, root: string, journal: Journal): Promise<void> {
	const file = `${root}/${JOURNAL}`;
	const temp = `${file}.tmp`;
	if (await vault.readHidden(temp) !== null) throw new Error("An interrupted retention journal write needs recovery.");
	await vault.writeHidden(temp, JSON.stringify(journal, null, 2));
	await vault.renameHidden(temp, file);
}

async function archivedManifest(vault: VaultAccess, entry: Journal): Promise<StagingManifest | null> {
	const run = `${entry.trashRoot}/run`;
	if (!await folderExists(vault, run)) return null;
	return loadManifest(vault, run);
}

function entryFrom(vault: VaultAccess, folder: string, journal: Journal): TrashEntry {
	return { runId: journal.runId, trashedAt: journal.trashedAt, originalRun: journal.originalRun, originalUndo: journal.originalUndo, trashRoot: folder };
}

async function safeToMove(run: PendingRun): Promise<boolean> {
	const m = run.manifest;
	return !isPending(m) && !auditUnsafe(m) && !revisionUnsafe(m);
}

async function rawIntentUnsafe(vault: VaultAccess, root: string): Promise<boolean> {
	if (await vault.readHidden(`${root}/${MANIFEST_FILE}.tmp`) !== null) return true;
	const raw = await vault.readHidden(`${root}/${MANIFEST_FILE}`);
	if (raw === null) return true;
	try {
		const m = JSON.parse(raw);
		if (m.pendingApply) return true;
		if (m.status === "pending" || m.status === "partly-applied" || !Array.isArray(m.changes) || m.changes.some((c: any) => !c || !["edit", "create", "move", "folder", "delete"].includes(c.kind) || typeof c.path !== "string" || c.applied && c.discarded)) return true;
		if (m.applyAudit !== undefined && (!Array.isArray(m.applyAudit) || m.applyAudit.some((a: any) => !a || typeof a.operationId !== "string" || typeof a.timestamp !== "string" || !Number.isFinite(Date.parse(a.timestamp)) ||
			!(["review", "automatic"].includes(a.source)) || !["edit", "create", "move", "folder", "delete"].includes(a.kind) || !Array.isArray(a.paths) || !a.paths.length || !a.paths.every((p: any) => typeof p === "string" && canonical(p)) ||
			!(["applied", "skipped", "pending", "interrupted"].includes(a.outcome)) || typeof a.changeKey !== "string" || a.outcome === "pending" || a.outcome === "interrupted" || a.undo !== undefined && (typeof a.undo !== "string" || !canonical(a.undo))))) return true;
		if (m.revisionRequests !== undefined && (!Array.isArray(m.revisionRequests) || m.revisionRequests.some((r: any) => !r || typeof r.requestId !== "string" || typeof r.parentRunId !== "string" || !Array.isArray(r.changes) || !["queued", "running", "failed", "completed"].includes(r.status)))) return true;
	} catch { return true; }
	return false;
}

function ownedRunPaths(m: StagingManifest, root: string, staged: string, undoRoot: string): boolean {
	if (!directChild(staged, root)) return false;
	for (const c of m.changes) {
		if (typeof c.path !== "string" || !canonical(c.path) || !c.path || (c.to !== undefined && (typeof c.to !== "string" || !canonical(c.to) || !c.to))) return false;
		if (c.staged !== undefined && (typeof c.staged !== "string" || !canonical(c.staged) || c.staged !== `${root}/${c.path}`)) return false;
		if (c.undo !== undefined && (typeof c.undo !== "string" || !canonical(c.undo) || c.undo !== `${undoRoot}/${m.runId}/${c.path}`)) return false;
	}
	for (const audit of m.applyAudit ?? []) if (audit.undo) {
		const marker = `/${m.runId}/`, at = audit.undo.indexOf(marker);
		if (at < 0 || !canonical(audit.undo) || !audit.undo.startsWith(`${undoRoot}/${m.runId}/`)) return false;
	}
	return true;
}

async function treeMatchesManifest(v: VaultAccess, root: string, m: StagingManifest): Promise<boolean> {
	const files = new Set([`${root}/${MANIFEST_FILE}`, `${root}/_changes.md`]);
	const dirs = new Set([root]);
	for (const c of m.changes) if (c.staged && !c.discarded) {
		const p = `${root}/${c.path}`;
		files.add(p);
		let parent = p.slice(0, p.lastIndexOf("/"));
		while (parent && parent !== root && parent.startsWith(`${root}/`)) { dirs.add(parent); parent = parent.slice(0, parent.lastIndexOf("/")); }
	}
	const walk = async (folder: string): Promise<boolean> => {
		for (const f of await v.listFilesStrict(folder)) if (!files.has(f)) return false;
		for (const d of await v.listFoldersStrict(folder)) {
			if (!dirs.has(d)) return false;
			if (!await walk(d)) return false;
		}
		return true;
	};
	return walk(root);
}

async function undoTreeMatchesManifest(v: VaultAccess, root: string, m: StagingManifest): Promise<boolean> {
	const paths = new Set(m.changes.flatMap((c) => c.undo ? [c.path] : []));
	for (const audit of m.applyAudit ?? []) if (audit.undo) {
		const marker = `/${m.runId}/`, at = audit.undo.indexOf(marker);
		if (at >= 0) paths.add(audit.undo.slice(at + marker.length));
	}
	const files = new Set([...paths].map((p) => `${root}/${p}`));
	const dirs = new Set([root]);
	for (const file of files) {
		let parent = file.slice(0, file.lastIndexOf("/"));
		while (parent && parent !== root && parent.startsWith(`${root}/`)) { dirs.add(parent); parent = parent.slice(0, parent.lastIndexOf("/")); }
	}
	const walk = async (folder: string): Promise<boolean> => {
		for (const f of await v.listFilesStrict(folder)) if (!files.has(f)) return false;
		for (const d of await v.listFoldersStrict(folder)) if (!dirs.has(d) || !await walk(d)) return false;
		return true;
	};
	return walk(root);
}

async function ensureResolvedAt(vault: VaultAccess, run: PendingRun, now: Date): Promise<number | null> {
	if (!await safeToMove(run)) return null;
	let timestamp = Date.parse(run.manifest.resolvedAt ?? "");
	if (!Number.isFinite(timestamp)) {
		// A legacy resolved run gets a full retention window from its first observation.
		run.manifest.resolvedAt = now.toISOString();
		await writeRunFiles(vault, run.root, run.manifest);
		timestamp = now.getTime();
	}
	return timestamp;
}

async function moveIntoTrash(vault: VaultAccess, entry: Journal): Promise<boolean> {
	const runDest = `${entry.trashRoot}/run`;
	const undoDest = `${entry.trashRoot}/undo`;
	const runExists = await folderExists(vault, entry.originalRun);
	const runMoved = await folderExists(vault, runDest);
	const undoExists = await folderExists(vault, entry.originalUndo);
	const undoMoved = await folderExists(vault, undoDest);
	if (runExists && runMoved || undoExists && undoMoved) return false;
	if (!runExists && !runMoved) return false;
	if (!runMoved) await vault.moveFolder(entry.originalRun, runDest);
	if (undoExists) await vault.moveFolder(entry.originalUndo, undoDest);
	return await folderExists(vault, runDest) && (!(await folderExists(vault, entry.originalUndo)) || await folderExists(vault, undoDest));
}

/** Sweep resolved staging artifacts to dated, recoverable trash and expire them after 30 days. */
export async function sweepAgentArtifacts(vault: VaultAccess, options: RetentionOptions, now: Date, selectedRunIds?: readonly string[]): Promise<RetentionReport> {
	const staged = normalizeVaultPath(`${options.agentsFolder}/Staged`);
	const trash = `${staged}/.trash`;
	const undo = normalizeVaultPath(options.undoRoot);
	const report: RetentionReport = { moved: [], purged: [], skipped: [], recoverable: [] };
	const seen = new Set<string>();
	const selected = selectedRunIds ? new Set(selectedRunIds) : null;

	// Resume journaled moves before considering new runs or expiring anything.
	for (const dateFolder of await vault.listFolders(trash)) {
		if (!directChild(trash, dateFolder) || !/^\d{4}-\d{2}-\d{2}$/.test(dateFolder.slice(trash.length + 1))) continue;
		for (const folder of await vault.listFolders(dateFolder)) {
			const runId = folder.slice(dateFolder.length + 1);
			if (!directChild(dateFolder, folder) || !RUN_ID_PATTERN.test(runId) || selected && !selected.has(runId)) continue;
			const journal = await readJournal(vault, folder) ?? await readJournalFile(vault, `${folder}/${JOURNAL}.tmp`);
			if (!journal || journal.runId !== runId || journal.trashRoot !== folder || folder !== `${dateFolder}/${runId}` ||
				!directChild(staged, journal.originalRun) || journal.originalUndo !== `${undo}/${runId}`) continue;
			seen.add(runId);
			const outcome = await withRunId(runId, async () => {
				const active = await recoverJournal(vault, folder, staged, undo, runId);
				if (!active || active.runId !== runId || active.originalRun !== journal.originalRun || active.originalUndo !== journal.originalUndo || active.trashRoot !== folder) return "ambiguous";
				const runDest = `${folder}/run`, undoDest = `${folder}/undo`;
				const sourceRun = await folderExists(vault, active.originalRun), destRun = await folderExists(vault, runDest);
				const sourceUndo = await folderExists(vault, active.originalUndo), destUndo = await folderExists(vault, undoDest);
				if (active.phase === "restoring") {
					if (sourceRun && destRun || sourceUndo && destUndo) return "ambiguous";
					const restoreRoot = sourceRun ? active.originalRun : runDest;
					const restoreManifest = await loadManifest(vault, restoreRoot);
					if (!restoreManifest || restoreManifest.runId !== runId || isPending(restoreManifest) || auditUnsafe(restoreManifest) || revisionUnsafe(restoreManifest) ||
						await rawIntentUnsafe(vault, restoreRoot) || !await ownedRunPaths(restoreManifest, active.originalRun, staged, undo) || !await treeMatchesManifest(vault, restoreRoot, restoreManifest)) return "unsafe";
					const undoRoot = sourceUndo ? active.originalUndo : undoDest;
					if (active.hasUndo && (!await folderExists(vault, undoRoot) || !await undoTreeMatchesManifest(vault, undoRoot, restoreManifest))) return "unsafe";
					if (!active.hasUndo && (sourceUndo || destUndo)) return "ambiguous";
					if (destUndo && !sourceUndo) await vault.moveFolder(undoDest, active.originalUndo);
					if (destRun && !sourceRun) await vault.moveFolder(runDest, active.originalRun);
				if (await folderExists(vault, active.originalRun)) {
					const files = await vault.listFilesStrict(folder), dirs = await vault.listFoldersStrict(folder);
						if (files.some((p) => p !== `${folder}/${JOURNAL}`) || dirs.some((p) => p !== runDest && p !== undoDest)) return "unknown";
						await vault.remove(`${folder}/${JOURNAL}`);
						return "restored";
					}
					return "ambiguous";
				}
				if (sourceRun && destRun || sourceUndo && destUndo || !sourceRun && !destRun || active.hasUndo !== (sourceUndo || destUndo)) return "ambiguous";
				const liveRoot = sourceRun ? active.originalRun : runDest;
				const manifest = await loadManifest(vault, liveRoot);
				if (!manifest || manifest.runId !== runId || auditUnsafe(manifest) || isPending(manifest) || revisionUnsafe(manifest) || await rawIntentUnsafe(vault, liveRoot)) return "unsafe";
				if (!ownedRunPaths(manifest, active.originalRun, staged, undo) || !await treeMatchesManifest(vault, liveRoot, manifest)) return "unsafe";
				if (active.hasUndo && !await undoTreeMatchesManifest(vault, sourceUndo ? active.originalUndo : undoDest, manifest)) return "unsafe";
				if (sourceRun) await vault.moveFolder(active.originalRun, runDest);
				if (sourceUndo) await vault.moveFolder(active.originalUndo, undoDest);
				if (sourceRun) return "newly-moved";
				if (isWithinTrashRestoreWindow(journal.trashedAt, now)) return "recoverable";
				const files = await vault.listFilesStrict(folder), dirs = await vault.listFoldersStrict(folder);
				if (files.some((p) => p !== `${folder}/${JOURNAL}`) || dirs.some((p) => p !== runDest && p !== undoDest)) return "unknown";
				const archived = await loadManifest(vault, runDest);
				if (!archived || !active.hasUndo && await folderExists(vault, undoDest) || await rawIntentUnsafe(vault, runDest) || !await treeMatchesManifest(vault, runDest, archived) ||
					!await undoTreeMatchesManifest(vault, undoDest, archived) || auditUnsafe(archived) || isPending(archived) || revisionUnsafe(archived)) return "unsafe";
				await vault.remove(runDest);
				if (await folderExists(vault, undoDest)) await vault.remove(undoDest);
				const remainingFiles = await vault.listFilesStrict(folder), remainingDirs = await vault.listFoldersStrict(folder);
				if (remainingFiles.some((p) => p !== `${folder}/${JOURNAL}`) || remainingDirs.length) return "unknown";
				await vault.remove(`${folder}/${JOURNAL}`);
				return "purged";
			}).catch(() => "ambiguous" as const);
			const entry = entryFrom(vault, folder, journal);
			if (outcome === "newly-moved") report.moved.push(entry);
			else if (outcome === "recoverable") report.recoverable.push(entry);
			else if (outcome === "purged") report.purged.push(entry);
			else if (outcome !== "restored") report.skipped.push({ runId, reason: outcome === "unknown" ? "Trash entry contains unrecognized files." : outcome === "unsafe" ? "Run state is incomplete or unresolved." : "Move is ambiguous; artifacts were preserved." });
		}
	}

	for (const listed of await listRuns(vault, options.agentsFolder)) {
		const runId = listed.manifest.runId;
		if (!RUN_ID_PATTERN.test(runId) || seen.has(runId) || selected && !selected.has(runId) || !directChild(staged, listed.root)) continue;
		const entry = await withRun(vault, listed.root, async (run) => {
			if (await rawIntentUnsafe(vault, run.root) || !ownedRunPaths(run.manifest, run.root, staged, undo) || !await treeMatchesManifest(vault, run.root, run.manifest)) return null;
			const resolvedAt = await ensureResolvedAt(vault, run, now);
			if (resolvedAt === null || now.getTime() - resolvedAt < 30 * DAY) return null;
			if (run.manifest.pendingApply || auditUnsafe(run.manifest) || revisionUnsafe(run.manifest)) return null;
			const folder = `${trash}/${now.toISOString().slice(0, 10)}/${runId}`;
			const originalUndo = `${undo}/${runId}`;
			if (await pathExists(vault, folder) || await vault.readHidden(`${folder}/${JOURNAL}`) !== null || await pathExists(vault, `${folder}/run`) || await pathExists(vault, `${folder}/undo`)) return null;
			const hasUndo = await folderExists(vault, originalUndo);
			if (hasUndo && !await undoTreeMatchesManifest(vault, originalUndo, run.manifest)) return null;
			const journal: Journal = { version: 1, runId, trashedAt: now.toISOString(), originalRun: run.root, originalUndo, trashRoot: folder, hasUndo, phase: "moving" };
			await writeJournal(vault, folder, journal);
			const moved = await moveIntoTrash(vault, journal);
			return moved ? entryFrom(vault, folder, journal) : null;
		}).catch(() => null);
		if (entry) { report.moved.push(entry); seen.add(runId); }
		else report.skipped.push({ runId, reason: "Run is pending, conflicted, unresolved, or has an unsafe location." });
	}
	return report;
}

/** List only valid complete journal entries; the .trash tree stays outside agent-visible paths. */
export async function listTrashedRuns(vault: VaultAccess, agentsFolder: string): Promise<TrashEntry[]> {
	const trash = normalizeVaultPath(`${agentsFolder}/Staged/.trash`);
	const entries: TrashEntry[] = [];
	for (const date of await vault.listFolders(trash)) {
		if (!directChild(trash, date) || !/^\d{4}-\d{2}-\d{2}$/.test(date.slice(trash.length + 1))) continue;
		for (const folder of await vault.listFolders(date)) {
			if (!directChild(date, folder)) continue;
			const journal = await readJournal(vault, folder);
			if (!journal || journal.trashRoot !== folder || folder !== `${date}/${journal.runId}` || !await folderExists(vault, `${folder}/run`)) continue;
			const manifest = await archivedManifest(vault, journal);
			if (!manifest || manifest.runId !== journal.runId || await rawIntentUnsafe(vault, `${folder}/run`) ||
				!await treeMatchesManifest(vault, `${folder}/run`, manifest) ||
				(await folderExists(vault, `${folder}/undo`) && !await undoTreeMatchesManifest(vault, `${folder}/undo`, manifest))) continue;
			entries.push(entryFrom(vault, folder, journal));
		}
	}
	return entries.sort((a, b) => b.trashedAt.localeCompare(a.trashedAt));
}

/** Metadata-only cleanup preview. Unsafe, pending, legacy-uncertain and changed runs are excluded. */
export async function previewAgentArtifactCleanup(vault: VaultAccess, options: RetentionOptions, now: Date): Promise<AgentArtifactCleanupPreview> {
	const staged = normalizeVaultPath(`${options.agentsFolder}/Staged`);
	const undo = normalizeVaultPath(options.undoRoot);
	const cutoff = now.getTime() - 30 * DAY;
	const reviewedRunsToTrash: TrashEntry[] = [];
	for (const listed of await listRuns(vault, options.agentsFolder)) {
		const run = listed;
		const resolved = Date.parse(run.manifest.resolvedAt ?? "");
		if (!RUN_ID_PATTERN.test(run.manifest.runId) || !directChild(staged, run.root) || !Number.isFinite(resolved) || resolved > cutoff) continue;
		const safe = await withRun(vault, run.root, async (current) => {
			if (current.manifest.runId !== run.manifest.runId || !await safeToMove(current) || await rawIntentUnsafe(vault, current.root) ||
				!ownedRunPaths(current.manifest, current.root, staged, undo) || !await treeMatchesManifest(vault, current.root, current.manifest)) return false;
			return true;
		}).catch(() => false);
		if (safe) reviewedRunsToTrash.push({ runId: run.manifest.runId, trashedAt: now.toISOString(), originalRun: run.root, originalUndo: `${undo}/${run.manifest.runId}`, trashRoot: `${staged}/.trash/${now.toISOString().slice(0, 10)}/${run.manifest.runId}` });
	}
	const expiredTrash = (await listTrashedRuns(vault, options.agentsFolder)).filter((entry) => !isWithinTrashRestoreWindow(entry.trashedAt, now));
	return { generatedAt: now.toISOString(), cutoffAt: new Date(cutoff).toISOString(), reviewedRunsToTrash, expiredTrash };
}

/** Resolve archived manifests by durable run ID for local audit display only. */
export async function findTrashedRunsById(vault: VaultAccess, agentsFolder: string, runIds: string[]): Promise<PendingRun[]> {
	const wanted = new Set(runIds.filter((id) => RUN_ID_PATTERN.test(id)));
	const out: PendingRun[] = [];
	for (const entry of await listTrashedRuns(vault, agentsFolder)) {
		if (!wanted.has(entry.runId)) continue;
		const root = `${entry.trashRoot}/run`;
		const manifest = await loadManifest(vault, root);
		if (manifest?.runId === entry.runId) out.push({ root, manifest });
	}
	return out;
}

/** Restore both artifacts to their exact original paths while holding the run's action lock. */
export async function restoreTrashedRun(vault: VaultAccess, agentsFolder: string, undoRoot: string, runId: string): Promise<boolean> {
	if (!RUN_ID_PATTERN.test(runId)) return false;
	const entry = (await listTrashedRuns(vault, agentsFolder)).find((item) => item.runId === runId);
	if (!entry) return false;
	const staged = normalizeVaultPath(`${agentsFolder}/Staged`);
	const undo = normalizeVaultPath(undoRoot);
	if (!directChild(staged, entry.originalRun) || entry.originalUndo !== `${undo}/${runId}` || await pathExists(vault, entry.originalRun) || await pathExists(vault, entry.originalUndo)) return false;
	return withRunId(runId, async () => {
		const runTrash = `${entry.trashRoot}/run`, undoTrash = `${entry.trashRoot}/undo`;
		const journal = await recoverJournal(vault, entry.trashRoot, staged, undo, runId);
			if (!journal || journal.runId !== runId || journal.originalRun !== entry.originalRun || journal.originalUndo !== entry.originalUndo || journal.trashRoot !== entry.trashRoot ||
			!isWithinTrashRestoreWindow(journal.trashedAt, new Date()) || await pathExists(vault, entry.originalRun) || await pathExists(vault, entry.originalUndo)) return false;
		const manifest = await loadManifest(vault, runTrash);
		if (!manifest || manifest.runId !== runId || isPending(manifest) || auditUnsafe(manifest) || revisionUnsafe(manifest) ||
			await rawIntentUnsafe(vault, runTrash) || !ownedRunPaths(manifest, entry.originalRun, staged, undo) || !await treeMatchesManifest(vault, runTrash, manifest)) return false;
		const undoIsThere = await folderExists(vault, undoTrash);
		if (journal.hasUndo !== undoIsThere || journal.hasUndo && !await undoTreeMatchesManifest(vault, undoTrash, manifest)) return false;
		const files = await vault.listFilesStrict(entry.trashRoot), dirs = await vault.listFoldersStrict(entry.trashRoot);
		if (files.some((p) => p !== `${entry.trashRoot}/${JOURNAL}`) || dirs.some((p) => p !== runTrash && p !== undoTrash)) return false;
		journal.phase = "restoring";
		await writeJournal(vault, entry.trashRoot, journal);
		if (journal.hasUndo) {
			await vault.moveFolder(undoTrash, entry.originalUndo);
		}
		await vault.moveFolder(runTrash, entry.originalRun);
		const remainingFiles = await vault.listFiles(entry.trashRoot), remainingDirs = await vault.listFolders(entry.trashRoot);
		if (remainingFiles.some((p) => p !== `${entry.trashRoot}/${JOURNAL}`) || remainingDirs.length) return false;
		await vault.remove(`${entry.trashRoot}/${JOURNAL}`);
		return true;
	}).then((result) => result === true).catch(() => false);
}

/** Permanently remove one currently validated trash entry, including its undo snapshot. */
export async function purgeTrashedRun(vault: VaultAccess, agentsFolder: string, undoRoot: string, runId: string): Promise<boolean> {
	if (!RUN_ID_PATTERN.test(runId)) return false;
	const entry = (await listTrashedRuns(vault, agentsFolder)).find((item) => item.runId === runId);
	if (!entry) return false;
	const staged = normalizeVaultPath(`${agentsFolder}/Staged`), undo = normalizeVaultPath(undoRoot);
	if (!directChild(staged, entry.originalRun) || entry.originalUndo !== `${undo}/${runId}`) return false;
	return withRunId(runId, async () => {
		const journal = await recoverJournal(vault, entry.trashRoot, staged, undo, runId);
		if (!journal || journal.runId !== runId || journal.originalRun !== entry.originalRun || journal.originalUndo !== entry.originalUndo ||
			journal.trashRoot !== entry.trashRoot || !await canonicalJournalArtifactsValid(vault, journal, entry.trashRoot, staged, undo, runId)) return false;
		const run = `${entry.trashRoot}/run`, undoPath = `${entry.trashRoot}/undo`;
		const files = await vault.listFilesStrict(entry.trashRoot), dirs = await vault.listFoldersStrict(entry.trashRoot);
		if (files.some((p) => p !== `${entry.trashRoot}/${JOURNAL}`) || dirs.some((p) => p !== run && p !== undoPath)) return false;
		await vault.remove(run);
		if (journal.hasUndo) await vault.remove(undoPath);
		if (await vault.diskType(run) !== null || await vault.diskType(undoPath) !== null) return false;
		await vault.remove(`${entry.trashRoot}/${JOURNAL}`);
		return await vault.diskType(`${entry.trashRoot}/${JOURNAL}`) === null;
	}).catch(() => false);
}
