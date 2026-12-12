// Bundled with esbuild (obsidian stubbed) and run with `node --test`. See `npm test`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { diffForDisplay, DiffLine, summarizeDiff } from "../src/agents/diff";

const lines = (n: number, prefix = "line") => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join("\n") + "\n";

test("identical inputs give no lines", () => {
	assert.deepEqual(diffForDisplay("a\nb\n", "a\nb\n"), []);
	assert.deepEqual(diffForDisplay("", ""), []);
});

test("pure addition into an empty note", () => {
	const d = diffForDisplay("", "one\ntwo\n");
	assert.deepEqual(d, [
		{ type: "add", text: "one", newNo: 1 },
		{ type: "add", text: "two", newNo: 2 },
	]);
	assert.deepEqual(summarizeDiff(d), { added: 2, removed: 0 });
});

test("pure deletion", () => {
	const d = diffForDisplay("one\ntwo\n", "");
	assert.deepEqual(d, [
		{ type: "del", text: "one", oldNo: 1 },
		{ type: "del", text: "two", oldNo: 2 },
	]);
	assert.deepEqual(summarizeDiff(d), { added: 0, removed: 2 });
});

test("change in the middle of a long file: context and gaps with counts", () => {
	const before = lines(30);
	const after = before.replace("line 15\n", "changed 15\n");
	const d = diffForDisplay(before, after, 2);
	// Changed line 15 with 2 lines of context either side (13..17), gaps before and after.
	assert.deepEqual(d, [
		{ type: "gap", text: "", skipped: 12 },
		{ type: "ctx", text: "line 13", oldNo: 13, newNo: 13 },
		{ type: "ctx", text: "line 14", oldNo: 14, newNo: 14 },
		{ type: "del", text: "line 15", oldNo: 15 },
		{ type: "add", text: "changed 15", newNo: 15 },
		{ type: "ctx", text: "line 16", oldNo: 16, newNo: 16 },
		{ type: "ctx", text: "line 17", oldNo: 17, newNo: 17 },
		{ type: "gap", text: "", skipped: 13 },
	]);
	assert.deepEqual(summarizeDiff(d), { added: 1, removed: 1 });
});

test("two changes far apart keep a gap between them with the right count", () => {
	const before = lines(20);
	const after = before.replace("line 2\n", "x\n").replace("line 19\n", "y\n");
	const d = diffForDisplay(before, after, 1);
	const gaps = d.filter((l): l is DiffLine & { skipped: number } => l.type === "gap").map((l) => l.skipped);
	// Context keeps lines 1-3 and 18-20; the 14 lines 4-17 in between are one gap.
	assert.deepEqual(gaps, [14]);
	const changed = d.filter((l) => l.type === "add" || l.type === "del").map((l) => l.newNo ?? l.oldNo);
	assert.deepEqual(changed, [2, 2, 19, 19]);
});

test("final newline does not add an empty line; a missing final newline is the same text", () => {
	assert.deepEqual(diffForDisplay("a\nb", "a\nb\n"), []);
	const d = diffForDisplay("a\nb\n", "a\nc\n");
	assert.ok(!d.some((l) => l.text === ""), "no empty line artifacts");
	assert.equal(d.at(-1)?.type, "add");
});

test("blank lines are real lines", () => {
	const d = diffForDisplay("a\n\nb\n", "a\n\nc\n");
	assert.deepEqual(
		d.map((l) => `${l.type}:${l.text}`),
		["ctx:a", "ctx:", "del:b", "add:c"],
	);
	assert.deepEqual(summarizeDiff(d), { added: 1, removed: 1 });
});

test("CRLF input is treated like LF", () => {
	assert.deepEqual(diffForDisplay("a\r\nb\r\n", "a\nb\n"), []);
	const d = diffForDisplay("a\r\nb\r\n", "a\nc\r\n");
	assert.deepEqual(d, [
		{ type: "ctx", text: "a", oldNo: 1, newNo: 1 },
		{ type: "del", text: "b", oldNo: 2 },
		{ type: "add", text: "c", newNo: 2 },
	]);
});

test("context 0 shows only the changed lines", () => {
	const d = diffForDisplay("a\nb\nc\n", "a\nX\nc\n", 0);
	assert.deepEqual(d, [
		{ type: "gap", text: "", skipped: 1 },
		{ type: "del", text: "b", oldNo: 2 },
		{ type: "add", text: "X", newNo: 2 },
		{ type: "gap", text: "", skipped: 1 },
	]);
});

test("change on the first line: no leading gap", () => {
	const d = diffForDisplay("a\nb\nc\nd\n", "A\nb\nc\nd\n", 1);
	assert.deepEqual(d, [
		{ type: "del", text: "a", oldNo: 1 },
		{ type: "add", text: "A", newNo: 1 },
		{ type: "ctx", text: "b", oldNo: 2, newNo: 2 },
		{ type: "gap", text: "", skipped: 2 },
	]);
});

test("change on the last line: no trailing gap", () => {
	const d = diffForDisplay("a\nb\nc\nd\n", "a\nb\nc\nD\n", 1);
	assert.deepEqual(d, [
		{ type: "gap", text: "", skipped: 2 },
		{ type: "ctx", text: "c", oldNo: 3, newNo: 3 },
		{ type: "del", text: "d", oldNo: 4 },
		{ type: "add", text: "D", newNo: 4 },
	]);
});

test("two nearby changes merge into one hunk with no gap between them", () => {
	const before = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
	const after = before.replace("line 3\n", "x3\n").replace("line 5\n", "x5\n");
	const d = diffForDisplay(before, after, 1);
	const middle = d.slice(1, -1);
	assert.ok(middle.every((l) => l.type !== "gap"), "no gap between the two changes");
	assert.deepEqual(
		d.filter((l): l is DiffLine & { skipped: number } => l.type === "gap").map((l) => l.skipped),
		[1, 4],
	);
	assert.deepEqual(summarizeDiff(d), { added: 2, removed: 2 });
});

test("too large to diff: one note line instead of a diff", () => {
	const before = lines(50, "a");
	const after = lines(50, "b");
	const d = diffForDisplay(before, after, 3, 5);
	assert.deepEqual(d, [{ type: "gap", text: "Too large to diff here; open the staged copy.", skipped: 0 }]);
});

test("a diff within the limit is still a real diff", () => {
	const d = diffForDisplay("a\nb\n", "a\nc\n", 3, 5);
	assert.equal(d.some((l) => l.type === "add" && l.text === "c"), true);
});
