import test from "node:test";
import assert from "node:assert/strict";
import { agentDraftActionSaves, agentDraftMarkdown, agentDraftPath, validateAgentDraft, validateAgentDraftScope } from "../src/agents/agentDraft";

const valid = { name: "Daily digest", instructions: "Summarize recent notes.", reads: ["Inbox"], writes: ["Reports"] };

test("validates a typed draft and optional parsed schedule", () => {
	const result = validateAgentDraft({ ...valid, suggestedSchedule: "daily 09:00" });
	assert.equal(result.ok, true);
	if (result.ok) assert.equal(result.draft.suggestedSchedule, "daily 09:00");
});

test("rejects missing fields and malformed schedules", () => {
	assert.equal(validateAgentDraft({}).ok, false);
	assert.equal(validateAgentDraft({ ...valid, suggestedSchedule: "tomorrowish" }).ok, false);
});

test("rejects empty, unsafe, and traversing filenames and folders", () => {
	for (const name of ["", "../escape", "foo/bar", "bad:name", "CON"]) assert.equal(validateAgentDraft({ ...valid, name }).ok, false);
	for (const folder of ["../Private", "/Private", "C:/Private"]) assert.equal(validateAgentDraft({ ...valid, reads: [folder] }).ok, false);
});

test("ignores model supplied permissions and apply configuration", () => {
	const result = validateAgentDraft({ ...valid, permissions: ["admin"], apply: "auto-drafts", credentials: { token: "secret" } });
	assert.equal(result.ok, true);
	if (result.ok) assert.equal("apply" in result.draft, false);
});

test("rejects folders outside the configured scope and permits output-only drafts within write scope", () => {
	const result = validateAgentDraft({ ...valid, writes: [], output: "Reports/Digest.md" });
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.deepEqual(validateAgentDraftScope(result.draft, { reads: ["Inbox"], writes: ["Reports"], blockedPaths: [] }), []);
	assert.ok(validateAgentDraftScope(result.draft, { reads: ["Inbox"], writes: ["Private"], blockedPaths: [] }).length > 0);
	assert.ok(validateAgentDraftScope({ ...result.draft, reads: ["Private"] }, { reads: ["Inbox"], writes: ["Reports"], blockedPaths: [] }).length > 0);
	assert.ok(validateAgentDraftScope({ ...result.draft, reads: ["Passwords"] }, { reads: null, writes: null, blockedPaths: ["Password*"] }).length > 0);
});

test("create-only path refuses an existing note and a repeated proposal", () => {
	assert.equal(agentDraftPath("Agents", "Inbox helper", []), "Agents/Inbox helper.md");
	assert.throws(() => agentDraftPath("Agents", "Inbox helper", ["agents/Inbox helper.md"]), /already exists/i);
	const first = agentDraftPath("Agents", "Inbox helper", []);
	assert.throws(() => agentDraftPath("Agents", "Inbox helper", [first]), /already exists/i);
});

test("saved drafts use the UI's model and apply mode and persist the validated schedule", () => {
	assert.equal(agentDraftActionSaves("cancel"), false);
	assert.equal(agentDraftActionSaves("save"), true);
	const markdown = agentDraftMarkdown({ ...valid, suggestedSchedule: "daily 09:00", apply: "auto-drafts", model: "other/untrusted", permissions: ["all"] }, { model: "local/selected", apply: "auto" });
	assert.match(markdown, /^schedule: "daily 09:00"$/m);
	assert.match(markdown, /^apply: auto$/m);
	assert.match(markdown, /model: "local\/selected"/);
	assert.doesNotMatch(markdown, /auto-drafts|other\/untrusted|permissions/);
	assert.match(agentDraftMarkdown(valid, { model: "local/selected", apply: "staged" }), /^schedule: manual$/m);
});
