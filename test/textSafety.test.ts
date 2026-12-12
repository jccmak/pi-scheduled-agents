// Unit tests for the approval dialog's text cleaning (src/ui/textSafety.ts). Bundled with esbuild and run with `node --test`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { clip, cleanLine, cleanText } from "../src/ui/textSafety";

test("cleanLine: line breaks and tabs become spaces", () => {
	assert.equal(cleanLine("a\nb\tc"), "a b c");
	assert.equal(cleanLine("a \r\n  b"), "a b");
});

test("cleanLine: C0/C1 controls become a replacement mark", () => {
	assert.equal(cleanLine("a\u0007b"), "a�b");
	assert.equal(cleanLine("a\u0000b"), "a�b");
	assert.equal(cleanLine("a\u0085b"), "a�b", "C1 control");
});

test("cleanLine: bidi overrides, isolates and invisible marks become a replacement mark", () => {
	for (const c of ["‪", "‫", "‬", "‭", "‮", "⁦", "⁧", "⁨", "⁩", "‎", "‏", "؜", "​", "⁠", "﻿"]) {
		assert.equal(cleanLine(`a${c}b`), "a�b", `U+${c.codePointAt(0)!.toString(16).toUpperCase()}`);
	}
	// The reordering trick: a right-to-left override must not survive.
	assert.equal(cleanLine("invoice‮gpj.exe"), "invoice�gpj.exe");
});

test("cleanLine: ZWJ emoji sequences, tag-sequence flags, ZWNJ and soft hyphens are kept intact", () => {
	const family = "\u{1F468}‍\u{1F469}‍\u{1F467}";
	const england = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";
	const persian = "می‌خواهم";
	const soft = "soft­hyphen";
	for (const s of [family, england, persian, soft]) assert.equal(cleanLine(s), s);
});

test("cleanText: keeps line breaks, turns CRLF into LF and tabs into four spaces", () => {
	assert.equal(cleanText("one\r\ntwo\rthree\n\tfour"), "one\ntwo\nthree\n    four");
});

test("cleanText: unsafe characters are replaced, emoji sequences are kept", () => {
	assert.equal(cleanText("x‮y\u0007\n"), "x�y�\n");
	const family = "\u{1F468}‍\u{1F469}‍\u{1F467}";
	assert.equal(cleanText(family), family);
});

test("clip: counts code points and marks the cut", () => {
	assert.equal(clip("hello", 10), "hello");
	assert.equal(clip("hello", 3), "he…");
	assert.equal(clip("\u{1F600}\u{1F600}\u{1F600}", 2), "\u{1F600}…");
});
