import { diffArrays } from "diff";

/**
 * Line diff for showing staged changes. Pure: no Obsidian imports, so it's tested with node.
 */

export interface DiffLine {
	type: "add" | "del" | "ctx" | "gap";
	text: string;
	/** Line number in the old text (del, ctx). */
	oldNo?: number;
	/** Line number in the new text (add, ctx). */
	newNo?: number;
	/** For gaps: how many unchanged lines were left out. A gap with text is a note instead. */
	skipped?: number;
}

/** Edit distance (changed lines, both sides) above which the diff gives up. */
export const MAX_EDIT_LENGTH = 1000;
/** Wall-clock budget for one diff, in milliseconds; past it the diff gives up like an oversized one. */
export const DIFF_TIMEOUT_MS = 200;
/** The note shown in place of a diff that gave up. */
export const TOO_LARGE = "Too large to diff here; open the staged copy.";

/** Split into lines: CRLF counts as LF, and a final newline doesn't start an extra empty line. */
function splitLines(text: string): string[] {
	if (text === "") return [];
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	if (text.endsWith("\n")) lines.pop();
	return lines;
}

/**
 * Unified-style diff of two texts. Changed lines are shown with `context` unchanged lines
 * either side; each longer run of unchanged lines becomes one "gap" line with its count.
 * @returns [] when the texts are the same. When the texts differ too much to diff here, a
 *   single gap line carrying TOO_LARGE.
 */
export function diffForDisplay(before: string, after: string, context = 3, maxEditLength = MAX_EDIT_LENGTH): DiffLine[] {
	const parts = diffArrays(splitLines(before), splitLines(after), { maxEditLength, timeout: DIFF_TIMEOUT_MS });
	if (!parts) return [{ type: "gap", text: TOO_LARGE, skipped: 0 }];

	const ops: DiffLine[] = [];
	let oldNo = 0;
	let newNo = 0;
	for (const part of parts) {
		for (const text of part.value) {
			if (part.added) ops.push({ type: "add", text, newNo: ++newNo });
			else if (part.removed) ops.push({ type: "del", text, oldNo: ++oldNo });
			else ops.push({ type: "ctx", text, oldNo: ++oldNo, newNo: ++newNo });
		}
	}

	if (ops.every((op) => op.type === "ctx")) return [];

	// Keep changed lines and the context around them; everything else is a gap.
	const keep = ops.map(() => false);
	ops.forEach((op, i) => {
		if (op.type === "ctx") return;
		for (let j = Math.max(0, i - context); j <= Math.min(ops.length - 1, i + context); j++) keep[j] = true;
	});

	const out: DiffLine[] = [];
	let skipped = 0;
	ops.forEach((op, i) => {
		if (keep[i]) {
			if (skipped) out.push({ type: "gap", text: "", skipped });
			skipped = 0;
			out.push(op);
		} else skipped++;
	});
	if (skipped) out.push({ type: "gap", text: "", skipped });
	return out;
}

/** Count added and removed lines in a diff from diffForDisplay. */
export function summarizeDiff(lines: DiffLine[]): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const l of lines) {
		if (l.type === "add") added++;
		else if (l.type === "del") removed++;
	}
	return { added, removed };
}
