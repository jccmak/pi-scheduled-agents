/**
 * Warnings for the approval window about a pipeline's steps: what a later step can receive that it can't read
 * itself, and where the data goes. Pure (no Obsidian imports), so it can be unit tested.
 *
 * A handoff is suppressed when a later step can't read every permitted source folder and handed-off draft.
 */

export interface WarnStep {
	name: string;
	/** "provider/id", or "" for pi's own default. */
	model: string;
	/** The model's server is on this computer. */
	modelLocal: boolean;
	/** Folders it may read; null = the whole vault (minus `exclude`). */
	reads: string[] | null;
	/** Folders or glob patterns it may never read. */
	exclude: string[];
	apply: "staged" | "auto" | "auto-drafts";
}

/** Vault-relative folder or pattern, without slashes at the ends, lower-cased. "" is the vault root. */
function norm(p: string): string {
	const s = p.trim().replace(/\\/g, "/").replace(/^\.?\/+|\/+$/g, "").toLowerCase();
	return s === "." ? "" : s;
}

/** `p` is `folder` or inside it. */
function under(p: string, folder: string): boolean {
	return folder === "" || p === folder || p.startsWith(`${folder}/`);
}

function excluded(p: string, exclude: string[]): boolean {
	return exclude.some((e) => under(p, norm(e)) || norm(e) === p);
}

/**
 * Whether `s` (a later step) reads less than `e` (an earlier step) and, if so, what it can't read that `e` may.
 * Returns the first such reason: a folder `e` reads that `s` can't, or an exclude of `s` that `e` may read.
 */
function narrowerThan(s: WarnStep, e: WarnStep): { kind: "reads" | "exclude"; item?: string } | undefined {
	const sExclude = s.exclude.map(norm);
	const eExclude = e.exclude.map(norm);

	// Folders the earlier step reads that this step can't (only a list can be compared; null = whole vault).
	if (e.reads === null) {
		if (s.reads !== null) return { kind: "reads", item: "the whole vault" };
	} else {
		const sReads = s.reads === null ? null : s.reads.map(norm);
		for (const folder of e.reads) {
			const f = norm(folder);
			const covered = sReads === null || sReads.some((g) => under(f, g));
			if (!covered) return { kind: "reads", item: f === "" ? "the vault root" : folder.trim() };
		}
	}

	// Something this step excludes that the earlier step may read.
	for (const x of sExclude) {
		if (eExclude.includes(x)) continue;
		if (e.reads === null) {
			if (!excluded(x, eExclude)) return { kind: "exclude", item: x };
			continue;
		}
		const overlaps = e.reads.map(norm).some((f) => under(f, x) || under(x, f) || /[*?[]/.test(x));
		if (overlaps && !excluded(x, eExclude)) return { kind: "exclude", item: x };
	}
	return undefined;
}

/** The warnings for a pipeline's steps, in step order. Empty when nothing stands out. */
export function pipelineWarnings(steps: WarnStep[]): string[] {
	const out: string[] = [];
	const add = (m: string) => {
		if (!out.includes(m)) out.push(m);
	};

	steps.forEach((s, j) => {
		const earlier = steps.slice(0, j);

		// (a) Reads less than an earlier step: the first earlier step that it is narrower than, for each kind.
		let readsGap: { e: WarnStep; item: string } | undefined;
		let excludeGap: { e: WarnStep; item: string } | undefined;
		for (const e of earlier) {
			const gap = narrowerThan(s, e);
			if (!gap) continue;
			if (gap.kind === "reads" && !readsGap) readsGap = { e, item: gap.item ?? "" };
			if (gap.kind === "exclude" && !excludeGap) excludeGap = { e, item: gap.item ?? "" };
		}
		if (readsGap) {
			add(`${s.name} can't read all of ${readsGap.e.name}'s permitted source scope (${readsGap.item}); the pipeline stops before handing off its summary or drafts.`);
		}
		if (excludeGap) {
			add(`${s.name} excludes ${excludeGap.item}, which ${excludeGap.e.name} may read; the pipeline stops before handing off its summary or drafts.`);
		}

		// (b) A remote model after an earlier step that doesn't use one.
		const remote = s.model !== "" && !s.modelLocal;
		const earlierNotRemote = earlier.find((e) => e.model === "" || e.modelLocal);
		if (remote && earlierNotRemote) {
			add(`${s.name} uses a remote model, while ${earlierNotRemote.name} is local. The next step receives the earlier summary and drafts only when its approved scope can read them.`);
		}

		// (b2) pi's own default model (its location is unknown) after an earlier step that runs locally.
		if (s.model === "" && earlier.some((e) => e.modelLocal)) {
			add(`${s.name} may use a remote model (pi's default); earlier steps are local. Handoffs stop when its approved scope cannot read their source.`);
		}

	});
	return out;
}
