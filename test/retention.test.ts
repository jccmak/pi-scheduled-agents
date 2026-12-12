import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import { StagingSession } from "../src/agents/staging";
import { NodeVault } from "../src/agents/nodeVault";
import { listRuns, saveManifest } from "../src/agents/apply";
import { sweepAgentArtifacts, restoreTrashedRun, listTrashedRuns, purgeTrashedRun } from "../src/agents/retention";

const STAGED = "Agents/Staged";
const UNDO = `${STAGED}/.undo`;
const NOW = new Date("2026-12-07T12:00:00.000Z");

function vault(): NodeVault { return new NodeVault(fs.mkdtempSync(path.join(os.tmpdir(), "pi-retention-")), parseYaml); }

async function resolvedRun(v: NodeVault, id: string, resolvedAt?: string) {
	await v.write("Notes/a.md", "before\n");
	const s = new StagingSession(v, STAGED, id, "Digest", "Agents/Digest.md", NOW);
	await s.proposeEdit("Notes/a.md", "after\n", "edit");
	const m = await s.finalize({ summary: "done", durationMs: 1, status: "ok" });
	assert.ok(m);
	const root = s.root;
	m.changes[0].applied = true;
	m.changes[0].appliedAt = resolvedAt ?? "2026-10-01T00:00:00.000Z";
	m.changes[0].appliedHash = "x";
	m.changes[0].undo = `${UNDO}/${id}/Notes/a.md`;
	m.status = "applied";
	if (resolvedAt) m.resolvedAt = resolvedAt;
	await saveManifest(v, root, m);
	await v.writeHidden(`${UNDO}/${id}/Notes/a.md`, "before\n");
	return { root, m };
}

test("sweep archives an old resolved run with its undo data and restores both", async () => {
	const v = vault();
	const { root, m } = await resolvedRun(v, "run-archive", "2026-10-01T00:00:00.000Z");
	const report = await sweepAgentArtifacts(v, { agentsFolder: "Agents", undoRoot: UNDO }, NOW);
	assert.equal(report.moved.length, 1);
	assert.equal(v.isFolder(root), false);
	assert.deepEqual((await listTrashedRuns(v, "Agents")).map((x) => x.runId), ["run-archive"]);
	const restored = await restoreTrashedRun(v, "Agents", UNDO, "run-archive");
	assert.equal(restored, true);
	assert.equal((await listRuns(v, "Agents"))[0].manifest.runId, "run-archive");
	assert.equal(await v.readHidden(`${UNDO}/run-archive/Notes/a.md`), "before\n");
	assert.equal(m.resolvedAt, "2026-10-01T00:00:00.000Z");
});

test("a recent resolution stays even when its run folder is old", async () => {
	const v = vault();
	const { root } = await resolvedRun(v, "run-recent-resolved", "2026-12-01T00:00:00.000Z");
	const report = await sweepAgentArtifacts(v, { agentsFolder: "Agents", undoRoot: UNDO }, NOW);
	assert.equal(report.moved.length, 0);
	assert.equal(v.isFolder(root), true);
});

test("a legacy resolved run starts its window on first observation", async () => {
	const v = vault();
	const { root, m } = await resolvedRun(v, "run-legacy");
	delete m.resolvedAt;
	await saveManifest(v, root, m);
	const first = await sweepAgentArtifacts(v, { agentsFolder: "Agents", undoRoot: UNDO }, NOW);
	assert.equal(first.moved.length, 0);
	assert.equal((await listRuns(v, "Agents"))[0].manifest.resolvedAt, NOW.toISOString());
	const later = await sweepAgentArtifacts(v, { agentsFolder: "Agents", undoRoot: UNDO }, new Date(NOW.getTime() + 31 * 86_400_000));
	assert.equal(later.moved.length, 1);
});

test("pending revisions, conflicted audit, and malformed owned paths stay untouched", async () => {
	for (const [id, mutate] of [
		["run-revision", (m: any) => { m.revisionRequests = [{ requestId: "r", parentRunId: "x", changes: [], status: "queued" }]; }],
		["run-conflict", (m: any) => { m.applyAudit = [{ operationId: "op", timestamp: NOW.toISOString(), source: "review", kind: "edit", paths: ["Notes/a.md"], outcome: "skipped", reason: "Conflict: file changed", changeKey: "edit:Notes/a.md->" }]; }],
		["run-malformed", (m: any) => { m.changes[0].staged = "../outside.md"; }],
	] as const) {
		const v = vault();
		const { root, m } = await resolvedRun(v, id, "2026-10-01T00:00:00.000Z");
		mutate(m);
		await saveManifest(v, root, m);
		const report = await sweepAgentArtifacts(v, { agentsFolder: "Agents", undoRoot: UNDO }, NOW);
		assert.equal(report.moved.length, 0, id);
		assert.equal(v.isFolder(root), true, id);
	}
});

test("two concurrent sweeps archive a run only once", async () => {
	const v = vault();
	await resolvedRun(v, "run-concurrent", "2026-10-01T00:00:00.000Z");
	const reports = await Promise.all([
		sweepAgentArtifacts(v, { agentsFolder: "Agents", undoRoot: UNDO }, NOW),
		sweepAgentArtifacts(v, { agentsFolder: "Agents", undoRoot: UNDO }, NOW),
	]);
	assert.equal(reports.reduce((n, r) => n + r.moved.length, 0), 1);
	assert.equal((await listTrashedRuns(v, "Agents")).length, 1);
});

test("restore refuses an occupied original location without overwriting it", async () => {
	const v = vault();
	const { root } = await resolvedRun(v, "run-collision", "2026-10-01T00:00:00.000Z");
	await sweepAgentArtifacts(v, { agentsFolder: "Agents", undoRoot: UNDO }, NOW);
	await v.writeHidden(`${root}/unexpected`, "keep");
	assert.equal(await restoreTrashedRun(v, "Agents", UNDO, "run-collision"), false);
	assert.equal(await v.readHidden(`${root}/unexpected`), "keep");
	assert.equal((await listTrashedRuns(v, "Agents")).length, 1);
});

test("an interrupted run move resumes from its journal on the next sweep", async () => {
	class FaultVault extends NodeVault {
		failAt = 0;
		moves = 0;
		async moveFolder(from: string, to: string): Promise<void> {
			this.moves++;
			if (this.failAt && this.moves === this.failAt) throw new Error("simulated interruption");
			return super.moveFolder(from, to);
		}
	}
	const v = new FaultVault(fs.mkdtempSync(path.join(os.tmpdir(), "pi-retention-fault-")), parseYaml);
	const { root } = await resolvedRun(v, "run-interrupt", "2026-10-01T00:00:00.000Z");
	v.failAt = 2;
	const interrupted = await sweepAgentArtifacts(v, { agentsFolder: "Agents", undoRoot: UNDO }, NOW);
	assert.equal(interrupted.moved.length, 0);
	assert.equal(v.isFolder(root), false);
	v.failAt = 0;
	const resumed = await sweepAgentArtifacts(v, { agentsFolder: "Agents", undoRoot: UNDO }, NOW);
	assert.equal(resumed.moved.length, 0, "recovery is not counted as newly archived");
	assert.equal((await listTrashedRuns(v, "Agents")).length, 1);
	assert.equal(await v.readHidden(`${STAGED}/.trash/2026-12-07/run-interrupt/undo/Notes/a.md`), "before\n");
});

test("an interrupted restore resumes from its durable restoring phase", async () => {
	class FaultVault extends NodeVault {
		failAt = 0;
		moves = 0;
		async moveFolder(from: string, to: string): Promise<void> {
			this.moves++;
			if (this.failAt && this.moves === this.failAt) throw new Error("simulated interruption");
			return super.moveFolder(from, to);
		}
	}
	const v = new FaultVault(fs.mkdtempSync(path.join(os.tmpdir(), "pi-retention-restore-")), parseYaml);
	const { root } = await resolvedRun(v, "run-restore-interrupt", "2026-10-01T00:00:00.000Z");
	await sweepAgentArtifacts(v, { agentsFolder: "Agents", undoRoot: UNDO }, NOW);
	v.moves = 0;
	v.failAt = 1;
	assert.equal(await restoreTrashedRun(v, "Agents", UNDO, "run-restore-interrupt"), false);
	assert.equal(v.isFolder(`${STAGED}/.trash/2026-12-07/run-restore-interrupt/run`), true);
	v.failAt = 0;
	const resumed = await sweepAgentArtifacts(v, { agentsFolder: "Agents", undoRoot: UNDO }, NOW);
	assert.equal(resumed.moved.length, 0);
	assert.equal(v.isFolder(root), true);
	assert.equal(await v.readHidden(`${UNDO}/run-restore-interrupt/Notes/a.md`), "before\n");
	assert.equal(await v.readHidden(`${STAGED}/.trash/2026-12-07/run-restore-interrupt/.retention.json`), null);
});

test("an interrupted journal phase update is cleared using the intact journal as authority", async () => {
	class JournalFaultVault extends NodeVault {
		failNextJournalRename = false;
		async renameHidden(from: string, to: string): Promise<void> {
			if (this.failNextJournalRename && from.endsWith(".retention.json.tmp") && to.endsWith(".retention.json")) {
				this.failNextJournalRename = false;
				throw new Error("simulated journal rename interruption");
			}
			return super.renameHidden(from, to);
		}
	}
	const v = new JournalFaultVault(fs.mkdtempSync(path.join(os.tmpdir(), "pi-retention-journal-")), parseYaml);
	await resolvedRun(v, "run-journal-update", "2026-10-01T00:00:00.000Z");
	await sweepAgentArtifacts(v, { agentsFolder: "Agents", undoRoot: UNDO }, NOW);
	const trashRoot = `${STAGED}/.trash/2026-12-07/run-journal-update`;
	v.failNextJournalRename = true;
	assert.equal(await restoreTrashedRun(v, "Agents", UNDO, "run-journal-update"), false);
	assert.notEqual(await v.readHidden(`${trashRoot}/.retention.json.tmp`), null);
	const recovered = await sweepAgentArtifacts(v, { agentsFolder: "Agents", undoRoot: UNDO }, NOW);
	assert.equal(recovered.recoverable.length, 1);
	assert.equal(await v.readHidden(`${trashRoot}/.retention.json.tmp`), null);
	assert.equal(await restoreTrashedRun(v, "Agents", UNDO, "run-journal-update"), true);
});

test("a validated canonical journal allows restore past a partial phase temp", async () => {
	const v = vault();
	const { root } = await resolvedRun(v, "run-partial-journal", "2026-10-01T00:00:00.000Z");
	await sweepAgentArtifacts(v, { agentsFolder: "Agents", undoRoot: UNDO }, NOW);
	const trashRoot = `${STAGED}/.trash/2026-12-07/run-partial-journal`;
	await v.writeHidden(`${trashRoot}/.retention.json.tmp`, '{"version":1,');
	assert.equal(await restoreTrashedRun(v, "Agents", UNDO, "run-partial-journal"), true);
	assert.equal(v.isFolder(root), true);
	assert.equal(await v.readHidden(`${UNDO}/run-partial-journal/Notes/a.md`), "before\n");
	assert.equal(await v.readHidden(`${trashRoot}/.retention.json.tmp`), null);
});

test("expired trash is purged only when every file is recognized", async () => {
	const v = vault();
	await resolvedRun(v, "run-expired", "2026-10-01T00:00:00.000Z");
	await sweepAgentArtifacts(v, { agentsFolder: "Agents", undoRoot: UNDO }, NOW);
	const entry = `${STAGED}/.trash/2026-12-07/run-expired`;
	await v.writeHidden(`${entry}/unexpected.txt`, "keep\n");
	const report = await sweepAgentArtifacts(v, { agentsFolder: "Agents", undoRoot: UNDO }, new Date(NOW.getTime() + 31 * 86_400_000));
	assert.equal(report.purged.length, 0);
	assert.equal(await v.readHidden(`${entry}/unexpected.txt`), "keep\n");
	assert.notEqual(await v.readHidden(`${entry}/run/.manifest.json`), null, "the run stays when unknown data is present");
});

test("manual purge removes only a validated selected trashed run and its undo data", async () => {
	const v = vault();
	await resolvedRun(v, "run-manual-purge", "2026-10-01T00:00:00.000Z");
	await sweepAgentArtifacts(v, { agentsFolder: "Agents", undoRoot: UNDO }, NOW);
	assert.equal(await purgeTrashedRun(v, "Agents", UNDO, "run-manual-purge"), true);
	assert.equal((await listTrashedRuns(v, "Agents")).length, 0);
	assert.equal(v.isFolder(`${UNDO}/run-manual-purge`), false);
});
