import assert from "node:assert/strict";
import { test } from "node:test";
import { findWriteBlocker, legacyWriteBlockers } from "../src/agents/writeBlocker";
import type { RunPolicy } from "../src/agents/policy";

const restricted: RunPolicy = { reads: ["Scratch", "Inbox"], writes: ["Scratch"], exclude: [], hidden: ["Agents"] };

test("the filing run's reported destination is checked against the current write scope", () => {
	const summary = "I cannot propose writing to Inbox/. The note remains in Scratch.";
	const candidates = legacyWriteBlockers(summary, ["Scratch", "Inbox"]);
	assert.deepEqual(candidates, ["Inbox"]);
	assert.deepEqual(findWriteBlocker(candidates, restricted, (folder) => ({ ...restricted, writes: [...restricted.writes, folder] })), {
		path: "Inbox", suggestedFolder: "Inbox",
	});
	assert.equal(findWriteBlocker(candidates, { ...restricted, writes: ["Scratch", "Inbox"] }, () => restricted), undefined);
});

test("a vault-wide denial remains in force when the agent adds a folder", () => {
	const denied = { ...restricted, denied: ["Inbox"] };
	assert.deepEqual(findWriteBlocker(["Inbox/Request.md"], denied, (folder) => ({ ...denied, writes: [folder] })), { path: "Inbox/Request.md" });
	assert.deepEqual(legacyWriteBlockers("I cannot write to a random folder/.", ["Inbox"]), []);
	assert.deepEqual(findWriteBlocker(["[[Inbox]]/Request.md"], restricted, (folder) => ({ ...restricted, writes: [folder] })), { path: "[[Inbox]]/Request.md" });
});
