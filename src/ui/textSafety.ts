/**
 * Text cleaning for the approval dialog: what the user reads should be what the file says, without characters
 * that hide or reorder text. Pure (no Obsidian imports), so it can be unit tested.
 */

/**
 * Characters shown as a replacement mark: C0/C1 controls, bidi embeddings, overrides and isolates, and the
 * invisible marks that can hide or reorder text (LRM/RLM, ALM, zero-width space, word joiner, BOM).
 * Other format characters are kept on purpose: ZWJ and ZWNJ (emoji sequences, Persian and Indic text), soft
 * hyphens, and the tag characters in flag sequences all show up correctly, and removing them breaks real text.
 */
export const UNSAFE = /\p{Cc}|[‪-‮⁦-⁩‎‏؜​⁠﻿]/gu;

/** A single-line field: line breaks and tabs become spaces, other unsafe characters a replacement mark. */
export function cleanLine(s: string): string {
	return String(s ?? "")
		.replace(/\s*[\r\n]+\s*/g, " ")
		.replace(/\t/g, " ")
		.replace(UNSAFE, "�");
}

/** Text that keeps its line breaks (the instructions box). CRLF becomes LF, tabs become four spaces. */
export function cleanText(s: string): string {
	return String(s ?? "")
		.replace(/\r\n?/g, "\n")
		.replace(UNSAFE, (c) => (c === "\n" ? c : c === "\t" ? "    " : "�"));
}

/** Clip to `max` characters (code points), marking the cut with an ellipsis. */
export function clip(s: string, max: number): string {
	const chars = Array.from(s);
	return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : s;
}
