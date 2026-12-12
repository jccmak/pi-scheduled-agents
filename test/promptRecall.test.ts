import assert from "node:assert/strict";
import { test } from "node:test";
import { browsePrompts, promptHistoryDirection } from "../src/ui/promptRecall";

test("prompt recall leaves plain arrows, selection, and composition alone", () => {
	const up = { key: "ArrowUp", altKey: false, metaKey: false, ctrlKey: false, shiftKey: false, isComposing: false };
	assert.equal(promptHistoryDirection(up, false), undefined);
	assert.equal(promptHistoryDirection({ ...up, altKey: true }, false), -1);
	assert.equal(promptHistoryDirection({ ...up, key: "ArrowDown", altKey: true }, false), 1);
	assert.equal(promptHistoryDirection({ ...up, altKey: true, shiftKey: true }, false), undefined);
	assert.equal(promptHistoryDirection({ ...up, altKey: true, isComposing: true }, false), undefined);
	assert.equal(promptHistoryDirection({ ...up, altKey: true }, true), undefined);
	assert.equal(promptHistoryDirection({ ...up, altKey: true, metaKey: true }, true), -1);
});

test("recalling past prompts restores an unfinished multiline draft and its selection", () => {
	const prompts = ["First prompt", "Second\nprompt"];
	const draft = { text: "Keep this\nunsent", start: 1, end: 4 };
	const recent = browsePrompts(prompts, -1, draft, null)!;
	assert.equal(recent.value.text, "Second\nprompt");
	const older = browsePrompts(prompts, -1, recent.value, recent.recall)!;
	assert.equal(older.value.text, "First prompt");
	assert.equal(browsePrompts(prompts, -1, older.value, older.recall), undefined);
	const newer = browsePrompts(prompts, 1, older.value, older.recall)!;
	assert.deepEqual(browsePrompts(prompts, 1, newer.value, newer.recall), { value: draft, recall: null });
	assert.equal(browsePrompts(["Another chat"], 1, newer.value, newer.recall), undefined);
});
