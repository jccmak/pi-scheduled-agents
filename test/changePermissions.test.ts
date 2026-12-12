import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "yaml";
import { classifyNoteEdit, changePermission, effectiveChangePermission } from "../src/agents/changePermissions";

test("default policy applies additive operations, reviews overwrites, and blocks deletion", () => {
	for (const operation of ["create", "folder", "move", "append", "tags", "title"] as const) assert.equal(changePermission({}, operation), "auto");
	assert.equal(changePermission({}, "overwrite"), "review");
	assert.equal(changePermission({}, "delete"), "blocked");
	assert.equal(changePermission({ move: "review" }, "move"), "review");
	assert.equal(changePermission({ delete: "review" }, "delete"), "review");
});

test("agent operation rules may tighten but never loosen vault rules", () => {
	assert.equal(effectiveChangePermission({ create: "auto" }, { create: "review" }, "create"), "review");
	assert.equal(effectiveChangePermission({ create: "review" }, { create: "auto" }, "create"), "review");
	assert.equal(effectiveChangePermission({ delete: "blocked" }, { delete: "auto" }, "delete"), "blocked");
	assert.equal(effectiveChangePermission({ overwrite: "review" }, { overwrite: "blocked" }, "overwrite"), "blocked");
	assert.equal(effectiveChangePermission({}, undefined, "move"), "auto");
});

test("paired renames can add or update only the exact matching leading H1", () => {
	const rename = { from: "Inbox/Old.md", to: "Projects/New.md" };
	const before = "---\ntags: [inbox]\ncustom: exact\n---\n\nBody\nunchanged\n";
	assert.equal(classifyNoteEdit(before, `---\ntags: [inbox]\ncustom: exact\n---\n# New\n\n\nBody\nunchanged\n`, parse, rename), "title");
	const withTitle = "---\ntags: [inbox]\ncustom: exact\n---\n# Old\r\n\r\nBody\r\n";
	assert.equal(classifyNoteEdit(withTitle, withTitle.replace("# Old", "# New"), parse, rename), "title");
	assert.equal(classifyNoteEdit("Body\n", "# New\n\nBody\n", parse, rename), "title");
	assert.equal(classifyNoteEdit("Body\n", "# New\n\nBody", parse, rename), "title");
	assert.equal(classifyNoteEdit("Body\n\n", "# New\n\nBody", parse, rename), "overwrite");
	assert.equal(classifyNoteEdit(before, `---\ntags: [inbox]\ncustom: changed\n---\n# New\n\n\nBody\nunchanged\n`, parse, rename), "overwrite");
	assert.equal(classifyNoteEdit(before, `---\ntags: [inbox]\ncustom: exact\n---\n# Other\n\n\nBody\nunchanged\n`, parse, rename), "overwrite");
	assert.equal(classifyNoteEdit(withTitle, withTitle.replace("# Old", "# New").replace("Body", "Changed"), parse, rename), "overwrite");
});

test("title sync requires a paired rename that changes the basename", () => {
	const before = "# Old\n\nBody\n";
	assert.equal(classifyNoteEdit(before, "# New\n\nBody\n", parse), "overwrite");
	assert.equal(classifyNoteEdit(before, "# New\n\nBody\n", parse, { from: "A/Old.md", to: "B/Old.md" }), "overwrite");
	assert.equal(classifyNoteEdit(before, "# New\n\nBody\n", parse, { from: "Old.md", to: "New.md" }), "title");
	assert.equal(classifyNoteEdit("---\ntitle: open", "# New\n\n---\ntitle: open", parse, { from: "Old.md", to: "New.md" }), "overwrite");
});

test("full rewrites cannot pass as appends or tag additions", () => {
	const before = "---\ntags: [inbox]\nstatus: open\n---\n\nBody\n";
	assert.equal(classifyNoteEdit(before, `${before}\nNew paragraph.`, parse), "append");
	assert.equal(classifyNoteEdit(before, before.replace("[inbox]", "[inbox, task]"), parse), "tags");
	assert.equal(classifyNoteEdit(before, before.replace("[inbox]", "[task]"), parse), "overwrite");
	assert.equal(classifyNoteEdit(before, before.replace("open", "done").replace("[inbox]", "[inbox, task]"), parse), "overwrite");
	assert.equal(classifyNoteEdit(before, before.replace("Body", "Different body"), parse), "overwrite");
	assert.equal(classifyNoteEdit("---\ntitle: unfinished", "---\ntitle: unfinished\ntags: [added]\n---\nBody", parse), "overwrite");
});
