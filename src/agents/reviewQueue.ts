import { applyAll, changeKey, listPendingRuns, PendingRun, resolveDisplacedChanges, withRun } from "./apply";
import { StagedChange } from "./staging";
import { VaultAccess } from "./vaultAccess";

function pipelineGroup(run: PendingRun): string | undefined {
	const pipeline = run.manifest.pipeline;
	if (pipeline?.groupId) return JSON.stringify([pipeline.groupId, pipeline.ownerPath, pipeline.ownerHash]);
}

export function orderAgentReviewRuns(runs: readonly PendingRun[]): PendingRun[] {
	const groups = new Map<string, PendingRun[]>();
	for (const run of runs) {
		const group = pipelineGroup(run);
		if (!group) continue;
		const steps = groups.get(group) ?? [];
		steps.push(run);
		groups.set(group, steps);
	}
	for (const steps of groups.values()) steps.sort((a, b) => b.manifest.pipeline!.step - a.manifest.pipeline!.step);
	return runs.map((run) => {
		const group = pipelineGroup(run);
		return (group && groups.get(group)?.pop()) || run;
	});
}

const pending = (change: StagedChange): boolean => !change.applied && !change.discarded;

function activeRevisionKeys(run: PendingRun): Set<string> {
	return new Set((run.manifest.revisionRequests ?? [])
		.filter(({ status }) => status === "queued" || status === "running")
		.flatMap(({ changes }) => changes.map((change) => change.changeKey)));
}

export async function approveAgentReview(
	vault: VaultAccess,
	agentsFolder: string,
	undoRoot: string,
	roots: readonly string[],
	authorize: (change: StagedChange, run: PendingRun, contents?: { before: string; after: string }) => Promise<string | null>,
): Promise<{ applied: number; skipped: string[] }> {
	const selected = new Set(roots);
	const blockedGroups = new Set<string>();
	const runs = orderAgentReviewRuns((await listPendingRuns(vault, agentsFolder)).reverse());
	let applied = 0;
	const skipped: string[] = [];
	for (const item of runs) {
		const group = pipelineGroup(item);
		const chosen = selected.delete(item.root);
		if (group && blockedGroups.has(group)) {
			if (chosen) skipped.push(`${item.manifest.agent}: Review the earlier pipeline step first.`);
			continue;
		}
		if (!chosen && !group) continue;
		try {
			const remainsPending = await withRun(vault, item.root, async (run) => {
				if (chosen) {
					const revising = activeRevisionKeys(run);
					const changes = run.manifest.changes.filter(pending);
					const keys = new Set(changes.filter((change) => !revising.has(changeKey(change))).map(changeKey));
					if (keys.size < changes.length) skipped.push(`${run.manifest.agent}: A revision is in progress.`);
					const outcome = await applyAll(vault, run, undoRoot, keys, (change, contents) => authorize(change, run, contents), "review", false);
					applied += outcome.applied;
					skipped.push(...outcome.skipped.map(({ path, reason }) => `${path}: ${reason}`));
				}
				return run.manifest.changes.some(pending);
			});
			if (remainsPending && group) blockedGroups.add(group);
			if (remainsPending === null && chosen) skipped.push(`${item.manifest.agent}: This proposal is unavailable.`);
		} catch (error) {
			if (group) blockedGroups.add(group);
			if (chosen) skipped.push(`${item.manifest.agent}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (selected.size) skipped.push("Some proposals no longer need review.");
	return { applied, skipped };
}

export async function denyAgentReview(vault: VaultAccess, agentsFolder: string, roots: readonly string[]): Promise<{ denied: number; skipped: string[] }> {
	const selected = new Set(roots);
	let denied = 0;
	const skipped: string[] = [];
	for (const item of await listPendingRuns(vault, agentsFolder)) {
		if (!selected.delete(item.root)) continue;
		try {
			const resolved = await withRun(vault, item.root, async (run) => {
				if (run.manifest.pendingApply) {
					skipped.push(`${run.manifest.agent}: Check the interrupted apply before denying changes.`);
					return 0;
				}
				const revising = activeRevisionKeys(run);
				const keys = run.manifest.changes.filter(pending).map(changeKey);
				if (keys.some((key) => revising.has(key))) skipped.push(`${run.manifest.agent}: A revision is in progress.`);
				return resolveDisplacedChanges(vault, run, keys.filter((key) => !revising.has(key)));
			});
			if (resolved === null) skipped.push(`${item.manifest.agent}: This proposal is unavailable.`);
			denied += resolved ?? 0;
		} catch (error) {
			skipped.push(`${item.manifest.agent}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (selected.size) skipped.push("Some proposals no longer need review.");
	return { denied, skipped };
}
