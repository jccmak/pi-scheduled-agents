import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { NodeVault } from "../src/agents/nodeVault";
import { changeKey, listPendingRuns, saveManifest } from "../src/agents/apply";
import { approveAgentReview, denyAgentReview } from "../src/agents/reviewQueue";
import { StagingSession } from "../src/agents/staging";

test("bulk review leaves a later pipeline step pending when its predecessor is blocked", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-bulk-review-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const vault = new NodeVault(dir, parse);
	const anchor = new Date("2026-12-08T12:00:00Z");
	const owner = { name: "Pipeline", of: 2, groupId: "pipeline-bulk-test" };
	const first = new StagingSession(vault, "Agents/Staged", "first-test", "First", "Agents/First.md", anchor, false, { ...owner, step: 1 });
	const second = new StagingSession(vault, "Agents/Staged", "second-test", "Second", "Agents/Second.md", new Date(anchor.getTime() + 60000), false, { ...owner, step: 2 });
	await first.createDraft("A.md", "first", "test");
	await second.createDraft("B.md", "second", "test");
	await first.finalize({ summary: "A", durationMs: 1, status: "ok" });
	await second.finalize({ summary: "B", durationMs: 1, status: "ok" });
	const roots = [second.root, first.root];
	const blocked = await approveAgentReview(vault, "Agents", ".pi-temp/undo", roots, async (change) => change.path === "A.md" ? "Review blocked A." : null);
	assert.equal(blocked.applied, 0);
	assert.equal(blocked.skipped.length, 2);
	assert.equal(vault.stat("B.md"), null);
	assert.deepEqual(await approveAgentReview(vault, "Agents", ".pi-temp/undo", roots, async () => null), { applied: 2, skipped: [] });
	assert.equal(await vault.read("B.md"), "second");
});

test("bulk denial dismisses pending changes and preserves the proposal for History", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-deny-review-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const vault = new NodeVault(dir, parse);
	const stage = new StagingSession(vault, "Agents/Staged", "deny-test", "Draft", "Agents/Draft.md", new Date("2026-12-08T12:00:00Z"));
	await stage.createDraft("Draft.md", "pending", "test");
	await stage.finalize({ summary: "Draft", durationMs: 1, status: "ok" });
	assert.deepEqual(await denyAgentReview(vault, "Agents", [stage.root]), { denied: 1, skipped: [] });
	assert.equal(vault.stat("Draft.md"), null);
	assert.equal(JSON.parse((await vault.readHidden(stage.root + "/.manifest.json"))!).status, "discarded");
});

test("row and bulk review leave changes with an active revision untouched", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-active-revision-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const vault = new NodeVault(dir, parse);
	const stage = new StagingSession(vault, "Agents/Staged", "revision-test", "Draft", "Agents/Draft.md", new Date("2026-12-08T12:00:00Z"));
	await stage.createDraft("Draft.md", "pending", "test");
	await stage.finalize({ summary: "Draft", durationMs: 1, status: "ok" });
	const [proposal] = await listPendingRuns(vault, "Agents");
	const [change] = proposal.manifest.changes;
	proposal.manifest.revisionRequests = [{
		requestId: "revision-request",
		parentRunId: proposal.manifest.runId,
		status: "running",
		changes: [{ changeKey: changeKey(change), comment: "Expand the description." }],
	}];
	await saveManifest(vault, proposal.root, proposal.manifest);
	const roots = [proposal.root];
	const approve = await approveAgentReview(vault, "Agents", ".pi-temp/undo", roots, async () => null);
	const deny = await denyAgentReview(vault, "Agents", roots);
	assert.equal(approve.applied, 0);
	assert.equal(deny.denied, 0);
	assert.match(approve.skipped.join(" "), /revision is in progress/);
	assert.match(deny.skipped.join(" "), /revision is in progress/);
	assert.equal((await listPendingRuns(vault, "Agents")).length, 1);
});
