// Bundled with esbuild (obsidian stubbed) and run with `node --test`. See `npm test`.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import {
	applyAll,
	applyChange,
	changeKey,
	checkChange,
	cleanupResolvedRuns,
	discard,
	findChange,
	listPendingRuns,
	listRuns,
	loadManifest,
	reconcilePendingApply,
	resolveDisplacedChanges,
	PendingRun,
	saveManifest,
	undoChange,
	withRun,
} from "../src/agents/apply";
import { NodeVault } from "../src/agents/nodeVault";
import { MANIFEST_FILE, renderChangesNote, revisionChildSucceeded, sha256, StagingManifest, StagingSession } from "../src/agents/staging";
import { isContentChanged } from "../src/agents/vaultAccess";

const AGENTS = "Agents";
const STAGED = "Agents/Staged";
const UNDO = ".pi-temp/undo";

function newVault(): NodeVault {
	return new NodeVault(fs.mkdtempSync(path.join(os.tmpdir(), "pi-apply-")), parseYaml);
}

function session(vault: NodeVault, runId: string, minute: number): StagingSession {
	return new StagingSession(vault, STAGED, runId, "Digest", "Agents/Digest.md", new Date(2026, 11, 5, 9, minute), false);
}

async function finish(s: StagingSession): Promise<void> {
	await s.finalize({ summary: "test run", durationMs: 1000, status: "ok" });
}

/** The newest pending run, or the run with `runId` among all runs. */
async function firstRun(vault: NodeVault, runId?: string): Promise<PendingRun> {
	const runs = runId ? await listRuns(vault, AGENTS) : await listPendingRuns(vault, AGENTS);
	const run = runId ? runs.find((r) => r.manifest.runId === runId) : runs[0];
	assert.ok(run, "expected a run");
	return run;
}

function indexOf(run: PendingRun, kind: string, notePath: string): number {
	const i = run.manifest.changes.findIndex((c) => c.kind === kind && c.path === notePath);
	assert.notEqual(i, -1, `${kind} ${notePath} not in run`);
	return i;
}

test("folder proposals apply only into a free path and undo only while the folder stays empty", async () => {
	const v = newVault();
	const s = session(v, "run-folder-create", 31);
	await s.proposeFolder("notes/new", "organize notes");
	await finish(s);
	const run = await firstRun(v, "run-folder-create");
	const i = indexOf(run, "folder", "notes/new");
	assert.equal((await checkChange(v, run.manifest.changes[i], run)).ok, true);
	assert.deepEqual(await applyChange(v, run, i, UNDO), { ok: true });
	assert.equal(v.isFolder("notes/new"), true);
	assert.equal((await undoChange(v, run, i, UNDO)).ok, true);
	assert.equal(v.isFolder("notes/new"), false);

	const s2 = session(v, "run-folder-nonempty", 32);
	await s2.proposeFolder("notes/new", "organize notes");
	await finish(s2);
	const run2 = await firstRun(v, "run-folder-nonempty");
	const i2 = indexOf(run2, "folder", "notes/new");
	assert.equal((await applyChange(v, run2, i2, UNDO)).ok, true);
	await v.write("notes/new/keep.md", "keep\n");
	const undone = await undoChange(v, run2, i2, UNDO);
	assert.equal(undone.ok, false);
	assert.equal(await v.read("notes/new/keep.md"), "keep\n");
});

test("delete proposals stage without deleting, apply reversibly, and refuse changed notes", async () => {
	const v = newVault();
	await v.write("notes/remove.md", "original\n");
	const s = session(v, "run-delete-safe", 33);
	await s.proposeDelete("notes/remove.md", "obsolete", sha256("original\n"));
	await finish(s);
	assert.equal(await v.read("notes/remove.md"), "original\n", "proposal is staged only");
	const run = await firstRun(v, "run-delete-safe");
	const i = indexOf(run, "delete", "notes/remove.md");
	assert.deepEqual(await applyChange(v, run, i, UNDO), { ok: true });
	assert.equal(v.stat("notes/remove.md"), null);
	assert.equal((await undoChange(v, run, i, UNDO)).ok, true);
	assert.equal(await v.read("notes/remove.md"), "original\n");

	const changed = session(v, "run-delete-conflict", 34);
	await changed.proposeDelete("notes/remove.md", "obsolete");
	await finish(changed);
	await v.write("notes/remove.md", "changed\n");
	const changedRun = await firstRun(v, "run-delete-conflict");
	const changedIndex = indexOf(changedRun, "delete", "notes/remove.md");
	assert.equal((await checkChange(v, changedRun.manifest.changes[changedIndex], changedRun)).ok, false);
	assert.equal((await applyChange(v, changedRun, changedIndex, UNDO)).ok, false);
	assert.equal(await v.read("notes/remove.md"), "changed\n");
});

test("resolveDisplacedChanges resolves only matching pending originals and keeps staged bytes", async () => {
	const v = newVault();
	for (const p of ["notes/a.md", "notes/b.md", "notes/c.md"]) await v.write(p, `${p}\n`);
	const s = session(v, "run-revision-parent", 1);
	await s.proposeEdit("notes/a.md", "A staged\n", "rejected original");
	await s.proposeEdit("notes/b.md", "B staged\n", "already applied");
	await s.proposeEdit("notes/c.md", "C staged\n", "other pending");
	await finish(s);
	const run = await firstRun(v, "run-revision-parent");
	const applied = run.manifest.changes.find((c) => c.path === "notes/b.md")!;
	applied.applied = true;
	const appliedKey = changeKey(applied);
	const target = run.manifest.changes.find((c) => c.path === "notes/a.md")!;
	const targetStaged = target.staged!;
	assert.equal(await resolveDisplacedChanges(v, run, [changeKey(target), appliedKey]), 1);
	assert.equal(target.discarded, true);
	assert.equal(applied.discarded, undefined, "applied originals are never newly resolved as displaced");
	assert.equal(run.manifest.changes.find((c) => c.path === "notes/c.md")!.discarded, undefined);
	assert.equal(run.manifest.resolvedAt, undefined, "the run stays unresolved while another proposal is pending");
	assert.equal(await v.read(targetStaged), "A staged\n", "the displaced proposal bytes are retained");
});

test("resolving the last displaced target records the run resolution time", async () => {
	const v = newVault();
	await v.write("notes/a.md", "A\n");
	const s = session(v, "run-revision-resolved", 2);
	await s.proposeEdit("notes/a.md", "A staged\n", "rejected original");
	await finish(s);
	const run = await firstRun(v, "run-revision-resolved");
	assert.equal(await resolveDisplacedChanges(v, run, [changeKey(run.manifest.changes[0])]), 1);
	assert.equal(run.manifest.status, "discarded");
	assert.equal(Number.isFinite(Date.parse(run.manifest.resolvedAt!)), true);
	assert.equal(await v.read(run.manifest.changes[0].staged!), "A staged\n");
});

test("listPendingRuns: newest first, skips finished runs and stray folders", async () => {
	const v = newVault();
	await v.write("notes/a.md", "A\n");
	await v.write("notes/b.md", "B\n");

	const older = session(v, "run-old", 0);
	await older.proposeEdit("notes/a.md", "A2\n", "older");
	await finish(older);
	const newer = session(v, "run-new", 5);
	await newer.proposeEdit("notes/b.md", "B2\n", "newer");
	await finish(newer);
	const done = session(v, "run-done", 9);
	await done.proposeEdit("notes/a.md", "A3\n", "done");
	await finish(done);

	// Pin createdAt so the order doesn't depend on the clock.
	for (const [root, createdAt] of [
		[older.root, "2026-12-05T09:00:00.000Z"],
		[newer.root, "2026-12-05T09:05:00.000Z"],
	] as const) {
		const m = (await loadManifest(v, root))!;
		m.createdAt = createdAt;
		await saveManifest(v, root, m);
	}
	const doneManifest = (await loadManifest(v, done.root))!;
	doneManifest.changes[0].applied = true;
	doneManifest.status = "applied";
	await saveManifest(v, done.root, doneManifest);

	await v.write(`${STAGED}/stray/notes.md`, "not a run\n");

	const runs = await listPendingRuns(v, AGENTS);
	assert.deepEqual(
		runs.map((r) => r.manifest.runId),
		["run-new", "run-old"],
	);
});

test("applyChange edit: writes the staged version, snapshots the original, marks applied", async () => {
	const v = newVault();
	await v.write("notes/a.md", "old\n");
	const s = session(v, "run-1", 0);
	await s.proposeEdit("notes/a.md", "new\n", "tidy");
	await finish(s);

	const run = await firstRun(v);
	const i = indexOf(run, "edit", "notes/a.md");
	assert.deepEqual(await applyChange(v, run, i, UNDO), { ok: true });

	assert.equal(await v.read("notes/a.md"), "new\n");
	const c = run.manifest.changes[i];
	assert.equal(c.applied, true);
	assert.equal(c.appliedHash, sha256("new\n"));
	assert.equal(await v.readHidden(c.undo!), "old\n");
	assert.equal(run.manifest.status, "applied");
	const onDisk = (await loadManifest(v, run.root))!;
	assert.equal(onDisk.changes[i].applied, true);
	assert.equal(onDisk.status, "applied");
});

test("automatic apply persists intent first and records an undoable audit result", async () => {
	const v = newVault();
	await v.write("notes/a.md", "old\n");
	const s = session(v, "run-auto", 0);
	await s.proposeEdit("notes/a.md", "new\n", "update"); await finish(s);
	const run = await firstRun(v, "run-auto");
	assert.deepEqual(await applyChange(v, run, 0, UNDO, undefined, "automatic"), { ok: true });
	assert.equal(run.manifest.pendingApply, undefined);
	assert.equal(run.manifest.applyAudit?.[0].source, "automatic");
	assert.equal(run.manifest.applyAudit?.[0].outcome, "applied");
	assert.equal(run.manifest.applyAudit?.[0].undo, run.manifest.changes[0].undo);
});

test("restart reconciliation marks a conclusive write applied without replaying it", async () => {
	const v = newVault();
	const s = session(v, "run-recover", 0);
	await s.createDraft("notes/new.md", "done\n", "create"); await finish(s);
	const run = await firstRun(v, "run-recover");
	const entry = { operationId: "op-1", timestamp: "2026-12-05T09:00:00.000Z", source: "automatic" as const,
		kind: "create" as const, paths: ["notes/new.md"], outcome: "pending" as const, changeKey: changeKey(run.manifest.changes[0]), afterHash: sha256("done\n") };
	run.manifest.pendingApply = entry; run.manifest.applyAudit = [entry]; await saveManifest(v, run.root, run.manifest);
	await v.create("notes/new.md", "done\n");
	assert.equal(await reconcilePendingApply(v, run), true);
	assert.equal(run.manifest.changes[0].applied, true);
	assert.equal(run.manifest.pendingApply, undefined);
	assert.equal(await v.read("notes/new.md"), "done\n");
});

test("automatic audit write failure leaves the vault change pending", async () => {
	class AuditWriteFailure extends NodeVault {
		fail = false;
		async writeHidden(p: string, content: string): Promise<void> {
			if (this.fail && p.endsWith(`${MANIFEST_FILE}.tmp`)) throw new Error("disk full");
			return super.writeHidden(p, content);
		}
	}
	const v = new AuditWriteFailure(fs.mkdtempSync(path.join(os.tmpdir(), "pi-apply-")), parseYaml);
	const s = session(v, "run-audit-fail", 0);
	await s.createDraft("notes/new.md", "draft\n", "create"); await finish(s);
	const run = await firstRun(v, "run-audit-fail");
	v.fail = true;
	await assert.rejects(applyChange(v, run, 0, UNDO, undefined, "automatic"), /disk full/);
	assert.equal(v.stat("notes/new.md"), null);
	assert.equal(run.manifest.pendingApply, undefined);
	assert.equal(run.manifest.changes[0].applied, undefined);
});

test("an unresolved apply intent blocks apply, discard, and undo until reconciliation", async () => {
	const v = newVault();
	const s = session(v, "run-interrupted", 0);
	await s.createDraft("notes/new.md", "draft\n", "create"); await finish(s);
	const run = await firstRun(v, "run-interrupted");
	const entry = { operationId: "op-pending", timestamp: "2026-12-05T09:00:00.000Z", source: "automatic" as const,
		kind: "create" as const, paths: ["notes/new.md"], outcome: "pending" as const, changeKey: changeKey(run.manifest.changes[0]), afterHash: sha256("draft\n") };
	run.manifest.pendingApply = entry; run.manifest.applyAudit = [entry]; await saveManifest(v, run.root, run.manifest);
	assert.equal((await applyChange(v, run, 0, UNDO, undefined, "automatic")).ok, false);
	await assert.rejects(discard(v, run), /Check interrupted apply/);
	assert.equal((await undoChange(v, run, 0, UNDO)).ok, false);
	assert.equal(v.stat("notes/new.md"), null);
	assert.equal(run.manifest.pendingApply?.operationId, "op-pending");
});

test("a write that throws after landing keeps intent for post-restart reconciliation", async () => {
	class CreateThenFail extends NodeVault {
		fail = false;
		async create(p: string, content: string): Promise<void> {
			await super.create(p, content);
			if (this.fail && p === "notes/new.md") throw new Error("interrupted after create");
		}
	}
	const v = new CreateThenFail(fs.mkdtempSync(path.join(os.tmpdir(), "pi-apply-")), parseYaml);
	const s = session(v, "run-reconcile", 0);
	await s.createDraft("notes/new.md", "landed\n", "create"); await finish(s);
	const run = await firstRun(v, "run-reconcile");
	v.fail = true;
	await assert.rejects(applyChange(v, run, 0, UNDO, undefined, "automatic"), /interrupted after create/);
	assert.equal(run.manifest.pendingApply?.operationId, run.manifest.applyAudit?.[0].operationId);
	const fresh = await firstRun(v, "run-reconcile");
	assert.equal(await reconcilePendingApply(v, fresh), true);
	assert.equal(fresh.manifest.applyAudit?.[0].outcome, "applied");
	assert.equal(fresh.manifest.changes[0].applied, true);
});

test("applyAll: applies only selected keys and leaves an unselected edit and its move pending", async () => {
	const v = newVault();
	await v.write("notes/a.md", "old\n");
	const s = session(v, "run-batch", 0);
	await s.proposeEdit("notes/a.md", "edited\n", "edit");
	await s.proposeMove("notes/a.md", "archive/a.md", "move");
	await finish(s);
	const run = await firstRun(v, "run-batch");
	const moveKey = changeKey(run.manifest.changes[1]);
	const result = await applyAll(v, run, UNDO, new Set([moveKey]));
	assert.equal(result.applied, 0);
	assert.equal(result.skipped.length, 1);
	assert.equal(run.manifest.changes[0].applied, undefined);
	assert.equal(run.manifest.changes[1].applied, undefined);
	assert.equal(await v.read("notes/a.md"), "old\n");
});

test("revisionChildSucceeded requires an ok run and a linked proposal for every selected target", () => {
	const targets = [
		{ changeKey: "edit:Notes/a.md->", path: "Notes/a.md" },
		{ changeKey: "create:Notes/b.md->", path: "Notes/b.md" },
	];
	const manifest = (runStatus: string, count: number): StagingManifest => ({
		version: 1, runId: "child", agent: "Digest", agentPath: "Agents/Digest.md", createdAt: "2026-12-07T00:00:00.000Z",
		summary: "", status: "pending", runStatus,
		changes: [
			{ kind: "edit", path: "Notes/a.md", reason: "", added: 1, removed: 0, parentRunId: "parent", parentChangeKeys: [targets[0].changeKey] },
			...(count > 1 ? [{ kind: "create" as const, path: "Notes/b.md", reason: "", added: 1, removed: 0, parentRunId: "parent", parentChangeKeys: [targets[1].changeKey] }] : []),
		],
	});
	assert.equal(revisionChildSucceeded(manifest("ok", 2), "parent", targets), true);
	assert.equal(revisionChildSucceeded(manifest("ok", 1), "parent", targets), false);
	assert.equal(revisionChildSucceeded(manifest("failed", 2), "parent", targets), false);
});

test("applyChange create: writes the staged draft at its path", async () => {
	const v = newVault();
	const s = session(v, "run-1", 0);
	await s.createDraft("notes/new.md", "# New\n", "draft");
	await finish(s);

	const run = await firstRun(v);
	const i = indexOf(run, "create", "notes/new.md");
	assert.deepEqual(await applyChange(v, run, i, UNDO), { ok: true });
	assert.equal(await v.read("notes/new.md"), "# New\n");
	assert.equal(run.manifest.status, "applied");
});

test("applyChange move: relocates the note and keeps its content", async () => {
	const v = newVault();
	await v.write("inbox/idea.md", "idea\n");
	const s = session(v, "run-1", 0);
	await s.proposeMove("inbox/idea.md", "archive/idea.md", "file it");
	await finish(s);

	const run = await firstRun(v);
	const i = indexOf(run, "move", "inbox/idea.md");
	assert.deepEqual(await applyChange(v, run, i, UNDO), { ok: true });
	assert.equal(v.stat("inbox/idea.md"), null);
	assert.equal(await v.read("archive/idea.md"), "idea\n");
	assert.equal(run.manifest.changes[i].appliedHash, sha256("idea\n"));
});

test("conflict: an edit is refused when the note changed after staging", async () => {
	const v = newVault();
	await v.write("notes/a.md", "old\n");
	const s = session(v, "run-1", 0);
	await s.proposeEdit("notes/a.md", "agent\n", "edit");
	await finish(s);
	await v.write("notes/a.md", "typed by the user\n");

	const run = await firstRun(v);
	const i = indexOf(run, "edit", "notes/a.md");
	const r = await applyChange(v, run, i, UNDO);
	assert.equal(r.ok, false);
	assert.match(r.ok ? "" : r.reason, /changed since the agent staged this/);
	assert.equal(await v.read("notes/a.md"), "typed by the user\n");
	assert.equal(run.manifest.changes[i].applied, undefined);
	assert.equal(run.manifest.status, "pending");
	assert.equal((await checkChange(v, run.manifest.changes[i])).ok, false);
});

test("conflict: a create is refused when the target now exists", async () => {
	const v = newVault();
	const s = session(v, "run-1", 0);
	await s.createDraft("notes/new.md", "agent\n", "draft");
	await finish(s);
	await v.write("notes/new.md", "someone else's\n");

	const run = await firstRun(v);
	const r = await applyChange(v, run, indexOf(run, "create", "notes/new.md"), UNDO);
	assert.equal(r.ok, false);
	assert.match(r.ok ? "" : r.reason, /already exists/);
	assert.equal(await v.read("notes/new.md"), "someone else's\n");
});

test("conflict: a move is refused when the destination is taken", async () => {
	const v = newVault();
	await v.write("inbox/idea.md", "idea\n");
	await v.write("archive/idea.md", "already filed\n");
	const s = session(v, "run-1", 0);
	await s.proposeMove("inbox/idea.md", "archive/idea.md", "file it");
	await finish(s);

	const run = await firstRun(v);
	const r = await applyChange(v, run, indexOf(run, "move", "inbox/idea.md"), UNDO);
	assert.equal(r.ok, false);
	assert.match(r.ok ? "" : r.reason, /already exists/);
	assert.equal(await v.read("inbox/idea.md"), "idea\n");
});

test("applyAll: a note moved and edited in one run gets the edit first, then the move", async () => {
	const v = newVault();
	await v.write("notes/a.md", "old\n");
	const s = session(v, "run-1", 0);
	// The move is proposed first, so it is listed first in the manifest; applyAll still edits first.
	await s.proposeMove("notes/a.md", "archive/a.md", "file");
	await s.proposeEdit("notes/a.md", "edited\n", "edit");
	await finish(s);

	const run = await firstRun(v);
	assert.deepEqual(
		run.manifest.changes.map((c) => c.kind),
		["move", "edit"],
	);
	assert.deepEqual(await applyAll(v, run, UNDO), { applied: 2, skipped: [] });
	assert.equal(v.stat("notes/a.md"), null);
	assert.equal(await v.read("archive/a.md"), "edited\n");
	assert.equal(run.manifest.status, "applied");
});

test("applyAll: conflicts are skipped and reported, and the run is partly applied", async () => {
	const v = newVault();
	await v.write("notes/a.md", "old\n");
	const s = session(v, "run-1", 0);
	await s.proposeEdit("notes/a.md", "agent\n", "edit");
	await s.createDraft("notes/c.md", "C\n", "draft");
	await finish(s);
	await v.write("notes/a.md", "user changed it\n");

	const run = await firstRun(v);
	const res = await applyAll(v, run, UNDO);
	assert.equal(res.applied, 1);
	assert.equal(res.skipped.length, 1);
	assert.equal(res.skipped[0].path, "notes/a.md");
	assert.match(res.skipped[0].reason, /changed since the agent staged this/);
	assert.equal(await v.read("notes/c.md"), "C\n");
	assert.equal((await loadManifest(v, run.root))!.status, "partly-applied");
	assert.equal((await listPendingRuns(v, AGENTS)).length, 1, "still pending until the conflict is resolved");
});

test("applyChange: current authorization is rechecked after conflict checks and before a vault mutation", async () => {
	const v = newVault();
	const s = session(v, "authorization-check", 1);
	await s.createDraft("notes/new.md", "draft\n", "new");
	await finish(s);
	const run = await firstRun(v, "authorization-check");
	let checks = 0;
	const result = await applyChange(v, run, 0, UNDO, async () => { checks++; return checks === 3 ? "Permissions changed; run the agent again." : null; }, "automatic");
	assert.deepEqual(result, { ok: false, reason: "Permissions changed; run the agent again." });
	assert.equal(checks, 3);
	assert.equal(v.stat("notes/new.md"), null);
	assert.equal(run.manifest.pendingApply, undefined);
	assert.equal(run.manifest.applyAudit?.[0].outcome, "skipped");
});

test("status: pending -> partly-applied -> applied, with discards counting as done", async () => {
	const v = newVault();
	await v.write("notes/a.md", "a\n");
	await v.write("notes/b.md", "b\n");
	const s = session(v, "run-1", 0);
	await s.proposeEdit("notes/a.md", "A\n", "one");
	await s.proposeEdit("notes/b.md", "B\n", "two");
	await finish(s);

	let run = await firstRun(v);
	assert.equal(run.manifest.status, "pending");

	await applyChange(v, run, indexOf(run, "edit", "notes/a.md"), UNDO);
	assert.equal((await loadManifest(v, run.root))!.status, "partly-applied");

	await discard(v, run, indexOf(run, "edit", "notes/b.md"));
	assert.equal(run.manifest.status, "applied");
	assert.equal((await loadManifest(v, run.root))!.status, "applied");
	assert.equal((await listPendingRuns(v, AGENTS)).length, 0);
});

test("discard one change: deletes its staged copy and refuses to apply it", async () => {
	const v = newVault();
	await v.write("notes/a.md", "a\n");
	await v.write("notes/b.md", "b\n");
	const s = session(v, "run-1", 0);
	await s.proposeEdit("notes/a.md", "A\n", "one");
	await s.proposeEdit("notes/b.md", "B\n", "two");
	await finish(s);

	const run = await firstRun(v);
	const i = indexOf(run, "edit", "notes/a.md");
	const staged = run.manifest.changes[i].staged!;
	await discard(v, run, i);

	assert.equal(v.stat(staged), null);
	assert.equal(run.manifest.changes[i].discarded, true);
	assert.equal(run.manifest.status, "pending");
	const r = await applyChange(v, run, i, UNDO);
	assert.equal(r.ok, false);
	assert.equal(await v.read("notes/a.md"), "a\n");
	assert.equal((await listPendingRuns(v, AGENTS))[0].manifest.runId, "run-1");
});

test("discard the whole run: removes its folder and drops it from the pending list", async () => {
	const v = newVault();
	await v.write("notes/a.md", "a\n");
	const s = session(v, "run-1", 0);
	await s.proposeEdit("notes/a.md", "A\n", "one");
	await finish(s);

	const run = await firstRun(v);
	await discard(v, run);
	assert.equal(v.isFolder(run.root), false);
	assert.equal(run.manifest.status, "discarded");
	assert.deepEqual(await listPendingRuns(v, AGENTS), []);
	assert.equal(await v.read("notes/a.md"), "a\n");
});

test("undo edit: restores the original, and the change can be applied again", async () => {
	const v = newVault();
	await v.write("notes/a.md", "old\n");
	const s = session(v, "run-1", 0);
	await s.proposeEdit("notes/a.md", "new\n", "edit");
	await finish(s);

	const run = await firstRun(v);
	const i = indexOf(run, "edit", "notes/a.md");
	await applyChange(v, run, i, UNDO);
	assert.deepEqual(await undoChange(v, run, i, UNDO), { ok: true });

	assert.equal(await v.read("notes/a.md"), "old\n");
	assert.equal(run.manifest.changes[i].applied, undefined);
	assert.equal(run.manifest.status, "pending");
	assert.deepEqual(await applyChange(v, run, i, UNDO), { ok: true });
	assert.equal(await v.read("notes/a.md"), "new\n");
});

test("undo create: removes the created note", async () => {
	const v = newVault();
	const s = session(v, "run-1", 0);
	await s.createDraft("notes/new.md", "# New\n", "draft");
	await finish(s);

	const run = await firstRun(v);
	const i = indexOf(run, "create", "notes/new.md");
	await applyChange(v, run, i, UNDO);
	assert.deepEqual(await undoChange(v, run, i, UNDO), { ok: true });
	assert.equal(v.stat("notes/new.md"), null);
	assert.equal(run.manifest.status, "pending");
});

test("undo auto-draft: the note was written directly, so undo removes it and the change is discarded", async () => {
	const v = newVault();
	const s = new StagingSession(v, STAGED, "run-auto", "Digest", "Agents/Digest.md", new Date(2026, 11, 5, 9, 0), true);
	await s.createDraft("notes/auto.md", "# Auto\n", "draft");
	await finish(s);

	// Auto-drafts are applied at creation, so the run has nothing pending; load its manifest directly.
	const manifest = (await loadManifest(v, s.root))!;
	const run: PendingRun = { root: s.root, manifest };
	const i = indexOf(run, "create", "notes/auto.md");
	assert.equal(manifest.changes[i].applied, true);
	assert.equal(manifest.changes[i].appliedHash, sha256("# Auto\n"));
	assert.deepEqual(await undoChange(v, run, i, UNDO), { ok: true });
	assert.equal(v.stat("notes/auto.md"), null);
	assert.equal(manifest.changes[i].discarded, true);
	assert.equal(manifest.status, "discarded");
});

test("undo auto-draft: refused when the note was edited after it was created", async () => {
	const v = newVault();
	const s = new StagingSession(v, STAGED, "run-auto2", "Digest", "Agents/Digest.md", new Date(2026, 11, 5, 9, 1), true);
	await s.createDraft("notes/auto.md", "# Auto\n", "draft");
	await finish(s);

	const manifest = (await loadManifest(v, s.root))!;
	const run: PendingRun = { root: s.root, manifest };
	const i = indexOf(run, "create", "notes/auto.md");
	await v.write("notes/auto.md", "# Auto\nedited by hand\n");
	assert.equal((await undoChange(v, run, i, UNDO)).ok, false);
	assert.equal(await v.read("notes/auto.md"), "# Auto\nedited by hand\n");
});

test("undo move: moves the note back to its original path", async () => {
	const v = newVault();
	await v.write("inbox/idea.md", "idea\n");
	const s = session(v, "run-1", 0);
	await s.proposeMove("inbox/idea.md", "archive/idea.md", "file it");
	await finish(s);

	const run = await firstRun(v);
	const i = indexOf(run, "move", "inbox/idea.md");
	await applyChange(v, run, i, UNDO);
	assert.deepEqual(await undoChange(v, run, i, UNDO), { ok: true });
	assert.equal(v.stat("archive/idea.md"), null);
	assert.equal(await v.read("inbox/idea.md"), "idea\n");
});

test("undo an edit and move of one note: undo the move first, then the edit", async () => {
	const v = newVault();
	await v.write("notes/a.md", "old\n");
	const s = session(v, "run-1", 0);
	await s.proposeMove("notes/a.md", "archive/a.md", "file");
	await s.proposeEdit("notes/a.md", "edited\n", "edit");
	await finish(s);

	const run = await firstRun(v);
	const moveI = indexOf(run, "move", "notes/a.md");
	const editI = indexOf(run, "edit", "notes/a.md");
	await applyAll(v, run, UNDO);

	// The edit can't be undone while its note sits at the moved location.
	const early = await undoChange(v, run, editI, UNDO);
	assert.equal(early.ok, false);

	assert.deepEqual(await undoChange(v, run, moveI, UNDO), { ok: true });
	assert.deepEqual(await undoChange(v, run, editI, UNDO), { ok: true });
	assert.equal(await v.read("notes/a.md"), "old\n");
	assert.equal(v.stat("archive/a.md"), null);
});

test("undo refused: the note changed after it was applied", async () => {
	const v = newVault();
	await v.write("notes/a.md", "old\n");
	const s = session(v, "run-1", 0);
	await s.proposeEdit("notes/a.md", "new\n", "edit");
	await finish(s);

	const run = await firstRun(v);
	const i = indexOf(run, "edit", "notes/a.md");
	await applyChange(v, run, i, UNDO);
	await v.write("notes/a.md", "user kept editing\n");

	const r = await undoChange(v, run, i, UNDO);
	assert.equal(r.ok, false);
	assert.match(r.ok ? "" : r.reason, /changed since it was applied/);
	assert.equal(await v.read("notes/a.md"), "user kept editing\n");
	assert.equal(run.manifest.changes[i].applied, true);
	assert.equal(run.manifest.status, "applied");
});

// ---------------------------------------------------------------- shared helpers for the tests below

const OLD_DATE = "2026-10-01T00:00:00.000Z";

/** Plain-files vault that records renames of hidden files. */
class RecordingVault extends NodeVault {
	calls: string[] = [];
	async renameHidden(from: string, to: string): Promise<void> {
		this.calls.push(`rename:${from}->${to}`);
		return super.renameHidden(from, to);
	}
}

/** Vault whose first manifest read returns a half-written file. */
class FlakyManifestVault extends NodeVault {
	manifestReads = 0;
	async readHidden(p: string): Promise<string | null> {
		if (p.endsWith("/.manifest.json") && this.manifestReads++ === 0) return '{"version": 1, "chan';
		return super.readHidden(p);
	}
}

/** Vault where another writer changes the note just before the write lands (a race after the check). */
class RacyVault extends NodeVault {
	fired = false;
	constructor(root: string, parseYaml: (y: string) => unknown, private target: string) {
		super(root, parseYaml);
	}
	async write(p: string, content: string, expectedHash?: string): Promise<void> {
		if (!this.fired && p === this.target) {
			this.fired = true;
			await super.write(p, "typed by the user\n");
		}
		return super.write(p, content, expectedHash);
	}
}

async function pinCreatedAt(v: NodeVault, root: string, createdAt: string): Promise<void> {
	const m = (await loadManifest(v, root))!;
	m.createdAt = createdAt;
	await saveManifest(v, root, m);
}

// ---------------------------------------------------------------- withRun, changeKey, findChange

test("withRun: two actions on stale copies of one run keep both applied records", async () => {
	const v = newVault();
	await v.write("notes/a.md", "a\n");
	await v.write("notes/b.md", "b\n");
	const s = session(v, "run-1", 0);
	await s.proposeEdit("notes/a.md", "A\n", "one");
	await s.proposeEdit("notes/b.md", "B\n", "two");
	await finish(s);

	// Two copies loaded before either action, as two UI actions would hold them.
	const copyA = await firstRun(v);
	const copyB = await firstRun(v);
	const ia = indexOf(copyA, "edit", "notes/a.md");
	const ib = indexOf(copyB, "edit", "notes/b.md");
	const [ra, rb] = await Promise.all([
		withRun(v, copyA.root, (r) => applyChange(v, r, ia, UNDO)),
		withRun(v, copyB.root, (r) => applyChange(v, r, ib, UNDO)),
	]);
	assert.deepEqual(ra, { ok: true });
	assert.deepEqual(rb, { ok: true });
	const onDisk = (await loadManifest(v, copyA.root))!;
	assert.equal(onDisk.changes.filter((c) => c.applied).length, 2, "both applied records are on disk");
	assert.equal(onDisk.status, "applied");
});

test("withRun: the callback gets the manifest as it is on disk now, not a stale copy", async () => {
	const v = newVault();
	await v.write("notes/a.md", "a\n");
	const s = session(v, "run-1", 0);
	await s.proposeEdit("notes/a.md", "A\n", "one");
	await finish(s);

	const stale = await firstRun(v);
	const i = indexOf(stale, "edit", "notes/a.md");
	await discard(v, await firstRun(v), i); // a different copy discards the change
	const seen = await withRun(v, stale.root, async (r) => r.manifest.changes[i].discarded === true);
	assert.equal(seen, true);
});

test("withRun: null when the run folder no longer exists", async () => {
	const v = newVault();
	await v.write("notes/a.md", "a\n");
	const s = session(v, "run-1", 0);
	await s.proposeEdit("notes/a.md", "A\n", "one");
	await finish(s);
	const run = await firstRun(v);
	await discard(v, run);
	assert.equal(await withRun(v, run.root, async () => "ran"), null);
});

test("withRun: a failed action does not stop the next one queued on the same run", async () => {
	const v = newVault();
	await v.write("notes/a.md", "a\n");
	const s = session(v, "run-1", 0);
	await s.proposeEdit("notes/a.md", "A\n", "one");
	await finish(s);
	const run = await firstRun(v);
	const failing = withRun(v, run.root, async () => {
		throw new Error("boom");
	});
	const next = withRun(v, run.root, async () => "still ran");
	await assert.rejects(failing, /boom/);
	assert.equal(await next, "still ran");
});

test("changeKey and findChange: a change is found by its key, -1 when absent", async () => {
	const v = newVault();
	await v.write("notes/a.md", "a\n");
	await v.write("inbox/idea.md", "idea\n");
	const s = session(v, "run-1", 0);
	await s.proposeEdit("notes/a.md", "A\n", "one");
	await s.proposeMove("inbox/idea.md", "archive/idea.md", "file");
	await finish(s);
	const run = await firstRun(v);
	const edit = run.manifest.changes[indexOf(run, "edit", "notes/a.md")];
	const move = run.manifest.changes[indexOf(run, "move", "inbox/idea.md")];
	assert.equal(changeKey(edit), "edit:notes/a.md->");
	assert.equal(changeKey(move), "move:inbox/idea.md->archive/idea.md");
	assert.equal(findChange(run, changeKey(move)), indexOf(run, "move", "inbox/idea.md"));
	assert.equal(findChange(run, "edit:nope.md->"), -1);
});

// ---------------------------------------------------------------- listRuns and cleanup

test("listRuns: every valid run newest first, including resolved ones; listPendingRuns keeps only pending", async () => {
	const v = newVault();
	await v.write("notes/a.md", "a\n");
	await v.write("notes/b.md", "b\n");
	const older = session(v, "run-old", 0);
	await older.proposeEdit("notes/a.md", "A\n", "older");
	await finish(older);
	const newer = session(v, "run-new", 5);
	await newer.proposeEdit("notes/b.md", "B\n", "newer");
	await finish(newer);
	await pinCreatedAt(v, older.root, "2026-12-05T09:00:00.000Z");
	await pinCreatedAt(v, newer.root, "2026-12-05T09:05:00.000Z");
	const resolved = (await loadManifest(v, older.root))!;
	resolved.changes[0].discarded = true;
	resolved.status = "discarded";
	await saveManifest(v, older.root, resolved);

	assert.deepEqual(
		(await listRuns(v, AGENTS)).map((r) => r.manifest.runId),
		["run-new", "run-old"],
	);
	assert.deepEqual(
		(await listPendingRuns(v, AGENTS)).map((r) => r.manifest.runId),
		["run-new"],
	);
});

test("cleanupResolvedRuns: moves old resolved runs and their snapshots to trash only", async () => {
	const v = newVault();
	await v.write("notes/a.md", "old\n");
	await v.write("notes/b.md", "b\n");
	await v.write("notes/c.md", "c\n");
	const oldDone = session(v, "run-old-done", 0);
	await oldDone.proposeEdit("notes/a.md", "new\n", "edit");
	await finish(oldDone);
	const oldPending = session(v, "run-old-pending", 1);
	await oldPending.proposeEdit("notes/b.md", "B\n", "edit");
	await finish(oldPending);
	const recentDone = session(v, "run-recent", 2);
	await recentDone.proposeEdit("notes/c.md", "C\n", "edit");
	await finish(recentDone);

	const doneRun = await firstRun(v, "run-old-done");
	await applyChange(v, doneRun, 0, UNDO);
	await pinCreatedAt(v, oldDone.root, OLD_DATE);
	const doneManifest = (await loadManifest(v, oldDone.root))!;
	doneManifest.resolvedAt = OLD_DATE;
	await saveManifest(v, oldDone.root, doneManifest);
	await pinCreatedAt(v, oldPending.root, OLD_DATE);
	const snapshot = doneRun.manifest.changes[0].undo!;
	assert.equal(await v.readHidden(snapshot), "old\n");

	const moved = await cleanupResolvedRuns(v, AGENTS, UNDO, 30, new Date("2026-12-05T12:00:00Z"));
	assert.equal(moved, 1);
	assert.equal(v.isFolder(oldDone.root), false);
	assert.equal(await v.readHidden(snapshot), null, "the original undo folder moves with the run");
	assert.equal(await v.readHidden(`${STAGED}/.trash/2026-12-05/run-old-done/undo/notes/a.md`), "old\n");
	assert.equal(v.isFolder(oldPending.root), true, "a run with a pending change stays");
	assert.equal(v.isFolder(recentDone.root), true, "a recent run stays");
	assert.equal(await v.read("notes/a.md"), "new\n", "the applied note is untouched");
});

test("cleanupResolvedRuns: a run folder without a readable manifest keeps the undo copies of its runId", async () => {
	const v = newVault();
	// A run folder on disk with no manifest (not indexed or unreadable right now) may still own undo copies.
	await v.writeHidden(`${STAGED}/run-bare/.keep`, "");
	await v.writeHidden(`${UNDO}/run-bare/notes/a.md`, "kept\n");
	await v.write("notes/b.md", "b\n");
	const s = session(v, "run-live", 5);
	await s.proposeEdit("notes/b.md", "B\n", "edit");
	await finish(s);

	await cleanupResolvedRuns(v, AGENTS, UNDO, 30);
	assert.equal(await v.readHidden(`${UNDO}/run-bare/notes/a.md`), "kept\n", "the sweep does nothing while a run folder is unreadable");
	assert.equal(v.isFolder(`${STAGED}/run-bare`), true);
});

// ---------------------------------------------------------------- discard

test("discard the run with applied changes: keeps the folder and manifest, discards only the pending ones", async () => {
	const v = newVault();
	await v.write("notes/a.md", "a\n");
	await v.write("notes/b.md", "b\n");
	const s = session(v, "run-1", 0);
	await s.proposeEdit("notes/a.md", "A\n", "one");
	await s.proposeEdit("notes/b.md", "B\n", "two");
	await finish(s);

	const run = await firstRun(v);
	const ia = indexOf(run, "edit", "notes/a.md");
	const ib = indexOf(run, "edit", "notes/b.md");
	const stagedB = run.manifest.changes[ib].staged!;
	await applyChange(v, run, ia, UNDO);
	await discard(v, run);

	assert.equal(v.isFolder(run.root), true);
	const onDisk = (await loadManifest(v, run.root))!;
	assert.ok(onDisk, "manifest kept");
	assert.equal(onDisk.changes[ia].applied, true);
	assert.equal(onDisk.changes[ib].discarded, true);
	assert.equal(v.stat(stagedB), null, "the discarded change's staged copy is removed");
	assert.equal(onDisk.status, "applied");
	assert.equal(await v.read("notes/a.md"), "A\n");
	assert.deepEqual(await undoChange(v, run, ia, UNDO), { ok: true }, "undo is still possible");
});

test("discard path guard: only a staged copy inside the run folder is removed", async () => {
	const v = newVault();
	await v.write("notes/a.md", "a\n");
	await v.write("notes/b.md", "b\n");
	const s = session(v, "run-1", 0);
	await s.proposeEdit("notes/a.md", "A\n", "one");
	await s.proposeEdit("notes/b.md", "B\n", "two");
	await finish(s);
	const run = await firstRun(v);

	// A tampered manifest pointing outside the run: the note itself must survive.
	run.manifest.changes[0].staged = "notes/a.md";
	await discard(v, run, 0);
	assert.equal(run.manifest.changes[0].discarded, true);
	assert.equal(await v.read("notes/a.md"), "a\n");

	// A sibling folder that only shares the prefix, and a path that climbs out with "..".
	await v.write(`${run.root}-evil/x.md`, "keep\n");
	run.manifest.changes[1].staged = `${run.root}-evil/x.md`;
	await discard(v, run, 1);
	assert.equal(await v.read(`${run.root}-evil/x.md`), "keep\n");

	// A path that climbs out of the run with "..": normalized to notes/c.md, which is outside the run.
	await v.write("notes/c.md", "c\n");
	const climbing = await firstRun(v, "run-1");
	climbing.manifest.changes[1].discarded = undefined;
	climbing.manifest.changes[1].staged = `${climbing.root}/../../notes/c.md`;
	await discard(v, climbing, 1);
	assert.equal(await v.read("notes/c.md"), "c\n");
});

// ---------------------------------------------------------------- undo integrity and ordering rules

test("undo refused: the undo copy was changed or removed", async () => {
	const v = newVault();
	await v.write("notes/a.md", "old\n");
	const s = session(v, "run-1", 0);
	await s.proposeEdit("notes/a.md", "new\n", "edit");
	await finish(s);
	const run = await firstRun(v);
	const i = indexOf(run, "edit", "notes/a.md");
	await applyChange(v, run, i, UNDO);
	const snap = run.manifest.changes[i].undo!;

	await v.writeHidden(snap, "tampered\n");
	const tampered = await undoChange(v, run, i, UNDO);
	assert.deepEqual(tampered, { ok: false, reason: "The undo copy was changed or removed; can't undo safely." });
	assert.equal(await v.read("notes/a.md"), "new\n");

	await v.remove(snap);
	const removed = await undoChange(v, run, i, UNDO);
	assert.equal(removed.ok, false);
	assert.equal(run.manifest.changes[i].applied, true);
});

test("undo refused with \"Undo the move first.\" when the edit's note was moved by the same run", async () => {
	const v = newVault();
	await v.write("notes/a.md", "old\n");
	const s = session(v, "run-1", 0);
	await s.proposeMove("notes/a.md", "archive/a.md", "file");
	await s.proposeEdit("notes/a.md", "edited\n", "edit");
	await finish(s);
	const run = await firstRun(v);
	await applyAll(v, run, UNDO);
	const r = await undoChange(v, run, indexOf(run, "edit", "notes/a.md"), UNDO);
	assert.deepEqual(r, { ok: false, reason: "Undo the move first." });
});

test("apply of a move refused with \"Apply the edit first.\" while its note has a pending edit", async () => {
	const v = newVault();
	await v.write("notes/a.md", "old\n");
	const s = session(v, "run-1", 0);
	await s.proposeEdit("notes/a.md", "edited\n", "edit");
	await s.proposeMove("notes/a.md", "archive/a.md", "file");
	await finish(s);
	const run = await firstRun(v);
	const mi = indexOf(run, "move", "notes/a.md");
	const direct = await applyChange(v, run, mi, UNDO);
	assert.deepEqual(direct, { ok: false, reason: "Apply the edit first." });
	assert.deepEqual(await checkChange(v, run.manifest.changes[mi], run), { ok: false, reason: "Apply the edit first." });
	assert.equal(v.stat("notes/a.md") !== null, true, "the note did not move");

	await applyChange(v, run, indexOf(run, "edit", "notes/a.md"), UNDO);
	assert.deepEqual(await applyChange(v, run, mi, UNDO), { ok: true });
	assert.equal(await v.read("archive/a.md"), "edited\n");
});

test("checkChange with a run matches applyChange: a move after its applied edit is accepted only with the run", async () => {
	const v = newVault();
	await v.write("notes/a.md", "old\n");
	const s = session(v, "run-1", 0);
	await s.proposeEdit("notes/a.md", "edited\n", "edit");
	await s.proposeMove("notes/a.md", "archive/a.md", "file");
	await finish(s);
	const run = await firstRun(v);
	await applyChange(v, run, indexOf(run, "edit", "notes/a.md"), UNDO);
	const mv = run.manifest.changes[indexOf(run, "move", "notes/a.md")];

	assert.equal((await checkChange(v, mv)).ok, false, "without the run, the edited content is a change");
	const withRunCheck = await checkChange(v, mv, run);
	assert.deepEqual(withRunCheck, { ok: true });
	assert.deepEqual(await applyChange(v, run, indexOf(run, "move", "notes/a.md"), UNDO), withRunCheck);
});

// ---------------------------------------------------------------- write-if-hash and the race after the check

test("write with expectedHash: refused on a mismatch, nothing written", async () => {
	const v = newVault();
	await v.write("notes/a.md", "current\n");
	await assert.rejects(v.write("notes/a.md", "overwrite\n", sha256("something else")), (e) => isContentChanged(e));
	assert.equal(await v.read("notes/a.md"), "current\n");
	await v.write("notes/a.md", "overwrite\n", sha256("current\n"));
	assert.equal(await v.read("notes/a.md"), "overwrite\n");
});

test("applyChange edit: a note changed between the check and the write is refused, not overwritten", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-race-"));
	const plain = new NodeVault(dir, parseYaml);
	await plain.write("notes/a.md", "old\n");
	const s = new StagingSession(plain, STAGED, "run-1", "Digest", "Agents/Digest.md", new Date(2026, 11, 5, 9, 0), false);
	await s.proposeEdit("notes/a.md", "agent\n", "edit");
	await finish(s);

	const racy = new RacyVault(dir, parseYaml, "notes/a.md");
	const run = await firstRun(racy);
	const i = indexOf(run, "edit", "notes/a.md");
	const r = await applyChange(racy, run, i, UNDO);
	assert.deepEqual(r, { ok: false, reason: "notes/a.md changed since the agent staged this." });
	assert.equal(await racy.read("notes/a.md"), "typed by the user\n");
	assert.equal(run.manifest.changes[i].applied, undefined);
});

test("undo: a note changed between the check and the restore is refused", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-race-undo-"));
	const plain = new NodeVault(dir, parseYaml);
	await plain.write("notes/a.md", "old\n");
	const s = new StagingSession(plain, STAGED, "run-1", "Digest", "Agents/Digest.md", new Date(2026, 11, 5, 9, 0), false);
	await s.proposeEdit("notes/a.md", "new\n", "edit");
	await finish(s);
	const run = await firstRun(plain);
	const i = indexOf(run, "edit", "notes/a.md");
	await applyChange(plain, run, i, UNDO);

	// The restore write sees a different note than the one undo checked.
	class RaceOnWrite extends NodeVault {
		fired = false;
		async write(p: string, content: string, expectedHash?: string): Promise<void> {
			if (!this.fired && content === "old\n") {
				this.fired = true;
				await super.write(p, "typed after the check\n");
			}
			return super.write(p, content, expectedHash);
		}
	}
	const racy = new RaceOnWrite(dir, parseYaml);
	const r = await undoChange(racy, run, i, UNDO);
	assert.deepEqual(r, { ok: false, reason: "notes/a.md changed since it was applied; not undone." });
	assert.equal(await racy.read("notes/a.md"), "typed after the check\n");
});

// ---------------------------------------------------------------- manifest file: temp then rename, retry

test("saveManifest writes a temp file and renames it into place", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-rename-"));
	const v = new RecordingVault(dir, parseYaml);
	await v.write("notes/a.md", "a\n");
	const s = new StagingSession(v, STAGED, "run-1", "Digest", "Agents/Digest.md", new Date(2026, 11, 5, 9, 0), false);
	await s.proposeEdit("notes/a.md", "A\n", "one");
	await finish(s);
	const file = `${s.root}/.manifest.json`;
	assert.ok(v.calls.includes(`rename:${file}.tmp->${file}`), v.calls.join(", "));
	assert.equal(v.stat(`${file}.tmp`), null);
	assert.equal(await v.readHidden(`${file}.tmp`), null);
	assert.ok((await loadManifest(v, s.root))?.changes.length === 1);
});

test("loadManifest retries a half-written manifest once and then reads it", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retry-"));
	const plain = new NodeVault(dir, parseYaml);
	await plain.write("notes/a.md", "a\n");
	const s = new StagingSession(plain, STAGED, "run-1", "Digest", "Agents/Digest.md", new Date(2026, 11, 5, 9, 0), false);
	await s.proposeEdit("notes/a.md", "A\n", "one");
	await finish(s);

	const flaky = new FlakyManifestVault(dir, parseYaml);
	const warned: unknown[] = [];
	const warn = console.warn;
	console.warn = (...args: unknown[]) => warned.push(args);
	try {
		const m = await loadManifest(flaky, s.root);
		assert.ok(m, "the second read succeeds");
		assert.equal(flaky.manifestReads, 2);
		assert.equal(warned.length, 0);
	} finally {
		console.warn = warn;
	}
});

test("loadManifest logs a warning and returns null when the manifest stays unreadable", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bad-"));
	const v = new NodeVault(dir, parseYaml);
	await v.writeHidden(`${STAGED}/bad/.manifest.json`, '{"changes": [');
	const warned: unknown[] = [];
	const warn = console.warn;
	console.warn = (...args: unknown[]) => warned.push(args);
	try {
		assert.equal(await loadManifest(v, `${STAGED}/bad`), null);
		assert.equal(warned.length, 1);
	} finally {
		console.warn = warn;
	}
});

// ---------------------------------------------------------------- crafted manifests

/** A valid manifest with one edit, with `patch` applied on top, written straight to disk. */
async function writeCrafted(v: NodeVault, folder: string, patch: Record<string, unknown>): Promise<void> {
	const m = {
		version: 1,
		runId: "run-crafted",
		agent: "Digest",
		agentPath: "Agents/Digest.md",
		createdAt: "2026-12-05T09:00:00.000Z",
		summary: "",
		status: "pending",
		changes: [{ kind: "edit", path: "notes/a.md", staged: `${folder}/notes/a.md`, baseHash: "0", reason: "", added: 1, removed: 0 }],
		...patch,
	};
	await v.writeHidden(`${folder}/${MANIFEST_FILE}`, JSON.stringify(m));
}

test("loadManifest rejects a manifest whose runId can climb out of the undo root (warns, returns null)", async () => {
	const v = newVault();
	const folder = `${STAGED}/crafted`;
	await writeCrafted(v, folder, { runId: "../../x" });
	const warned: unknown[] = [];
	const warn = console.warn;
	console.warn = (...args: unknown[]) => warned.push(args);
	try {
		assert.equal(await loadManifest(v, folder), null);
		assert.equal(warned.length, 1);
	} finally {
		console.warn = warn;
	}
	assert.equal((await listRuns(v, AGENTS)).length, 0, "the run is not listed");
});

test("loadManifest rejects a runId with Markdown or a path separator in it", async () => {
	for (const runId of ["run]](x", "a/b", "", "run id"]) {
		const v = newVault();
		await writeCrafted(v, `${STAGED}/bad-id`, { runId });
		const warn = console.warn;
		console.warn = () => {};
		try {
			assert.equal(await loadManifest(v, `${STAGED}/bad-id`), null, JSON.stringify(runId));
		} finally {
			console.warn = warn;
		}
	}
});

test("loadManifest drops a pipeline with a step that isn't a positive integer, and keeps the rest of the manifest", async () => {
	const v = newVault();
	const folder = `${STAGED}/crafted`;
	await writeCrafted(v, folder, { pipeline: { name: "Daily", step: "1](javascript:x)", of: 3 } });
	const m = await loadManifest(v, folder);
	assert.ok(m, "the manifest is still read");
	assert.equal(m.pipeline, undefined);
	assert.equal(m.changes.length, 1);
});

test("loadManifest keeps a valid pipeline, with numbers and a name clipped to 200 characters", async () => {
	const v = newVault();
	const folder = `${STAGED}/crafted`;
	await writeCrafted(v, folder, { pipeline: { name: "x".repeat(250), step: "2", of: 3 } });
	const m = await loadManifest(v, folder);
	assert.deepEqual(m?.pipeline, { name: "x".repeat(200), step: 2, of: 3 });
});

test("loadManifest drops a pipeline whose name is an object or whose of is zero", async () => {
	for (const pipeline of [{ name: { toString: 1 }, step: 1, of: 2 }, { name: "p", step: 1, of: 0 }, "not an object", null]) {
		const v = newVault();
		const folder = `${STAGED}/crafted`;
		await writeCrafted(v, folder, { pipeline });
		assert.equal((await loadManifest(v, folder))?.pipeline, undefined, JSON.stringify(pipeline));
	}
});

// ---------------------------------------------------------------- _changes.md

test("_changes.md is regenerated on each save, with per-change state", async () => {
	const v = newVault();
	await v.write("notes/a.md", "a\n");
	await v.write("notes/b.md", "b\n");
	const s = session(v, "run-1", 0);
	await s.proposeEdit("notes/a.md", "A\n", "one");
	await s.proposeEdit("notes/b.md", "B\n", "two");
	await finish(s);
	const run = await firstRun(v);

	const before = await v.read(`${run.root}/_changes.md`);
	assert.match(before, /Nothing in your notes has changed yet\./);
	assert.match(before, /\*\*Edit\*\* `notes\/a\.md`.*— \*\*Pending\*\*/);

	await applyChange(v, run, indexOf(run, "edit", "notes/a.md"), UNDO);
	await discard(v, run, indexOf(run, "edit", "notes/b.md"));
	const after = await v.read(`${run.root}/_changes.md`);
	assert.match(after, /\*\*Edit\*\* `notes\/a\.md`.*— \*\*Applied\*\*/);
	assert.match(after, /\*\*Edit\*\* `notes\/b\.md`.*— \*\*Discarded\*\*/);
	assert.match(after, /Applied changes are already in your notes\./);
	assert.doesNotMatch(after, /Nothing in your notes has changed yet/);
	assert.doesNotMatch(after, /Pending/);
});

test("finalize stores durationMs and runStatus, and the note shows them", async () => {
	const v = newVault();
	await v.write("notes/a.md", "a\n");
	const s = session(v, "run-1", 0);
	await s.proposeEdit("notes/a.md", "A\n", "one");
	await s.finalize({ summary: "x", durationMs: 42000, status: "completed" });
	const run = await firstRun(v);
	assert.equal(run.manifest.durationMs, 42000);
	assert.equal(run.manifest.runStatus, "completed");
	assert.match(await v.read(`${run.root}/_changes.md`), /Run completed in 42s/);
});

test("_changes.md: the agent's summary sits in a fence longer than any backtick run; reasons are made inline-safe", () => {
	const summary = "Ran fine.\n```\ncode\n```\n![](https://evil.example/?q=secret)\n<iframe src=\"https://evil.example\"></iframe>";
	const manifest: StagingManifest = {
		version: 1,
		runId: "r",
		agent: "digest",
		agentPath: "Agents/digest.md",
		createdAt: "",
		summary,
		status: "pending",
		changes: [{ kind: "edit", path: "notes/a.md", staged: "Agents/Staged/x/notes/a.md", reason: "see <img src=x> ![](https://evil.example/x.png)", added: 1, removed: 0 }],
	};
	const text = renderChangesNote(manifest, 1000, "completed");
	assert.ok(text.includes("````text\n" + summary + "\n````"), "summary is fenced with four backticks");
	const reasonLine = text.split("\n").find((l) => l.includes("see "))!;
	assert.ok(reasonLine.includes("&lt;img src=x>"), reasonLine);
	assert.ok(reasonLine.includes("!\\[](https://evil.example/x.png)"), reasonLine);
	assert.doesNotMatch(reasonLine, /<img|!\[\]/);
});
