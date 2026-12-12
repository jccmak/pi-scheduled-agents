// Bundled with esbuild and run with `node --test`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { pipelineWarnings, WarnStep } from "../src/ui/pipelineWarnings";

const step = (over: Partial<WarnStep> & { name: string }): WarnStep => ({
	model: "local/a",
	modelLocal: true,
	reads: ["Projects"],
	exclude: [],
	apply: "staged",
	...over,
});

const has = (msgs: string[], part: string) => msgs.some((m) => m.includes(part));

test("a later step on pi's default model (location unknown) warns after an earlier local step", () => {
	const msgs = pipelineWarnings([step({ name: "Collect", model: "local/a", modelLocal: true }), step({ name: "Draft", model: "", modelLocal: false })]);
	assert.ok(has(msgs, "Draft may use a remote model (pi's default); earlier steps are local. Handoffs stop"));
	// No earlier step runs locally, so pi's default is not flagged.
	const remoteFirst = pipelineWarnings([step({ name: "A", model: "p/x", modelLocal: false }), step({ name: "B", model: "", modelLocal: false })]);
	assert.equal(has(remoteFirst, "pi's default"), false);
	// A default model before a local step has nothing to say: the warning is about the later step.
	const defaultFirst = pipelineWarnings([step({ name: "Draft", model: "", modelLocal: false }), step({ name: "Collect", model: "local/a", modelLocal: true })]);
	assert.equal(has(defaultFirst, "pi's default"), false);
});

test("a single step has no warnings", () => {
	assert.deepEqual(pipelineWarnings([step({ name: "Collect", reads: null })]), []);
});

test("same folders in every step: no warnings", () => {
	const msgs = pipelineWarnings([step({ name: "A" }), step({ name: "B" }), step({ name: "C" })]);
	assert.deepEqual(msgs, []);
});

test("a later step that reads a narrower folder than an earlier step warns", () => {
	const msgs = pipelineWarnings([step({ name: "A", reads: ["Projects"] }), step({ name: "B", reads: ["Projects/Alpha"] })]);
	// Projects/Alpha is narrower than Projects: the earlier step reads a folder this one doesn't cover.
	assert.ok(has(msgs, "B can't read all of A's permitted source scope"));
});

test("earlier reads the whole vault, later reads a folder: narrower", () => {
	const msgs = pipelineWarnings([step({ name: "Collect", reads: null }), step({ name: "Summarize", reads: ["Projects"] })]);
	assert.ok(has(msgs, "Summarize can't read all of Collect's permitted source scope (the whole vault)"));
});

test("earlier reads a folder the later step doesn't cover: narrower, naming the folder", () => {
	const msgs = pipelineWarnings([step({ name: "A", reads: ["Journal", "Projects"] }), step({ name: "B", reads: ["Projects"] })]);
	assert.ok(has(msgs, "B can't read all of A's permitted source scope (Journal)"));
});

test("later reads the whole vault: never narrower", () => {
	const msgs = pipelineWarnings([step({ name: "A", reads: ["Projects"] }), step({ name: "B", reads: null })]);
	assert.deepEqual(msgs, []);
});

test("later step excludes something an earlier step may read", () => {
	const msgs = pipelineWarnings([step({ name: "A", reads: null }), step({ name: "B", reads: null, exclude: ["Journal"] })]);
	assert.ok(has(msgs, "B excludes journal, which A may read; the pipeline stops before handing off its summary or drafts"));
});

test("later step excludes something the earlier step excludes too: no warning", () => {
	const msgs = pipelineWarnings([
		step({ name: "A", reads: null, exclude: ["Journal"] }),
		step({ name: "B", reads: null, exclude: ["Journal"] }),
	]);
	assert.deepEqual(msgs, []);
});

test("later step excludes a folder the earlier step only reads elsewhere: no exclude warning", () => {
	const msgs = pipelineWarnings([step({ name: "A", reads: ["Projects"] }), step({ name: "B", reads: ["Projects"], exclude: ["Journal"] })]);
	assert.equal(msgs.length, 0);
});

test("remote step after a local step warns", () => {
	const msgs = pipelineWarnings([
		step({ name: "Collect", model: "local/a", modelLocal: true }),
		step({ name: "Report", model: "cloud/b", modelLocal: false }),
	]);
	assert.ok(has(msgs, "Report uses a remote model, while Collect is local"));
});

test("remote step after remote steps: no local-to-remote warning", () => {
	const msgs = pipelineWarnings([
		step({ name: "A", model: "cloud/a", modelLocal: false }),
		step({ name: "B", model: "cloud/b", modelLocal: false }),
	]);
	assert.ok(!has(msgs, "remote model"));
});

test("local step after a remote step: no warning", () => {
	const msgs = pipelineWarnings([
		step({ name: "A", model: "cloud/a", modelLocal: false }),
		step({ name: "B", model: "local/b", modelLocal: true }),
	]);
	assert.ok(!has(msgs, "remote model"));
});

test("the vault default (empty model) counts as not remote for the step after it", () => {
	const msgs = pipelineWarnings([
		step({ name: "A", model: "", modelLocal: false }),
		step({ name: "B", model: "cloud/b", modelLocal: false }),
	]);
	assert.ok(has(msgs, "B uses a remote model, while A is local"));
});

test("a later step with a narrower scope warns that the pipeline handoff stops", () => {
	const msgs = pipelineWarnings([
		step({ name: "Collect", reads: null }),
		step({ name: "Draft", reads: ["Projects"], apply: "auto-drafts" }),
	]);
	assert.ok(has(msgs, "pipeline stops before handing off its summary or drafts"), "the warning is about blocked data handoff, not automatic application");
});

test("auto-drafts after steps that read no more than it does: no auto-draft warning", () => {
	const msgs = pipelineWarnings([
		step({ name: "A", reads: ["Projects"] }),
		step({ name: "Draft", reads: ["Projects"], apply: "auto-drafts" }),
	]);
	assert.ok(!has(msgs, "without review"));
});

test("auto-drafts as the first step: no warning (nothing earlier)", () => {
	const msgs = pipelineWarnings([step({ name: "Draft", reads: null, apply: "auto-drafts" })]);
	assert.ok(!has(msgs, "without review"));
});

test("warnings are listed once each, in step order", () => {
	const msgs = pipelineWarnings([
		step({ name: "A", reads: null, model: "local/a", modelLocal: true }),
		step({ name: "B", reads: ["Projects"], model: "cloud/b", modelLocal: false, apply: "auto-drafts" }),
		step({ name: "C", reads: ["Projects"], model: "cloud/c", modelLocal: false }),
	]);
	assert.equal(new Set(msgs).size, msgs.length);
	assert.ok(msgs.findIndex((m) => m.startsWith("B ")) < msgs.findIndex((m) => m.startsWith("C ")));
	assert.ok(has(msgs, "C can't read all of A's permitted source scope"));
});
