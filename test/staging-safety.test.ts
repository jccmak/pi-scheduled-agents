// Safety checks for staged runs: manifest reads, path rendering, undo copies, create-only apply, diff limits.
// Bundled with esbuild (obsidian stubbed) and run with `node --test`. See `npm test`.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import { applyChange, checkChange, cleanupResolvedRuns, discard, listRuns, loadManifest, PendingRun, saveManifest, undoChange } from "../src/agents/apply";
import { diffForDisplay, TOO_LARGE } from "../src/agents/diff";
import { NodeVault } from "../src/agents/nodeVault";
import { cleanPipeline, codeSpan, legacyApplyBlocker, MANIFEST_FILE, renderChangesNote, StagingManifest, StagingSession } from "../src/agents/staging";
import { checkRawPath } from "../src/agents/tools";
import { isAlreadyExists } from "../src/agents/vaultAccess";

const AGENTS = "Agents";
const STAGED = "Agents/Staged";
const UNDO = "Agents/Staged/.undo";
const OLD = "2026-10-01T00:00:00.000Z";

function newVault(): NodeVault {
	return new NodeVault(fs.mkdtempSync(path.join(os.tmpdir(), "pi-safety-")), parseYaml);
}

function session(v: NodeVault, runId: string, minute: number): StagingSession {
	return new StagingSession(v, STAGED, runId, "Digest", "Agents/Digest.md", new Date(2026, 11, 5, 9, minute), false);
}

async function finish(s: StagingSession): Promise<void> {
	await s.finalize({ summary: "test run", durationMs: 1000, status: "ok" });
}

async function runOf(v: NodeVault, runId: string): Promise<PendingRun> {
	const run = (await listRuns(v, AGENTS)).find((r) => r.manifest.runId === runId);
	assert.ok(run, `run ${runId} not listed`);
	return run;
}

async function pinCreatedAt(v: NodeVault, root: string, createdAt: string): Promise<void> {
	const m = (await loadManifest(v, root))!;
	m.createdAt = createdAt;
	await saveManifest(v, root, m);
}

/** Vault where another writer creates the note just before our create lands. */
class CreateRacyVault extends NodeVault {
	fired = false;
	constructor(root: string, private target: string) {
		super(root, parseYaml);
	}
	async create(p: string, content: string): Promise<void> {
		if (!this.fired && p === this.target) {
			this.fired = true;
			await super.write(p, "typed by the user\n");
		}
		return super.create(p, content);
	}
}

/** Vault whose manifest gains a pending change on its second read (the read taken inside the run's lock). */
class FlipVault extends NodeVault {
	reads = 0;
	constructor(root: string, private target: string) {
		super(root, parseYaml);
	}
	async readHidden(p: string): Promise<string | null> {
		const text = await super.readHidden(p);
		if (p !== this.target || text === null || ++this.reads < 2) return text;
		const m = JSON.parse(text) as StagingManifest;
		m.changes.push({ kind: "edit", path: "notes/z.md", staged: "Agents/Staged/x/notes/z.md", baseHash: "0", reason: "", added: 0, removed: 0 });
		return JSON.stringify(m);
	}
}

// ---------------------------------------------------------------- manifest reads

test("loadManifest: a missing manifest is read from the temp file an interrupted save left, with a warning", async () => {
	const v = newVault();
	await v.write("notes/a.md", "a\n");
	const s = session(v, "run-tmp", 0);
	await s.proposeEdit("notes/a.md", "A\n", "one");
	await finish(s);
	const text = await v.readHidden(`${s.root}/${MANIFEST_FILE}`);
	await v.writeHidden(`${s.root}/${MANIFEST_FILE}.tmp`, text!);
	await v.remove(`${s.root}/${MANIFEST_FILE}`);

	const warned: unknown[] = [];
	const warn = console.warn;
	console.warn = (...args: unknown[]) => warned.push(args);
	try {
		const m = await loadManifest(v, s.root);
		assert.equal(m?.runId, "run-tmp");
		assert.equal(warned.length, 1);
	} finally {
		console.warn = warn;
	}
});

test("readHidden: a missing file is null, not an error", async () => {
	const v = newVault();
	assert.equal(await v.readHidden("Agents/Staged/nope/.manifest.json"), null);
});

// ---------------------------------------------------------------- create-only apply

test("create: refuses an existing note and writes nothing; otherwise creates the note and its folders", async () => {
	const v = newVault();
	await v.write("notes/a.md", "keep\n");
	await assert.rejects(v.create("notes/a.md", "new\n"), (e) => isAlreadyExists(e));
	assert.equal(await v.read("notes/a.md"), "keep\n");
	await v.create("notes/deep/b.md", "b\n");
	assert.equal(await v.read("notes/deep/b.md"), "b\n");
});

test("apply of a new note: a note that appeared after the check is never overwritten; the change reports the conflict", async () => {
	const v = newVault();
	const s = session(v, "run-create", 1);
	await s.createDraft("notes/new.md", "draft\n", "new");
	await finish(s);

	const racy = new CreateRacyVault(v.root, "notes/new.md");
	const run = await runOf(racy, "run-create");
	const i = run.manifest.changes.findIndex((c) => c.kind === "create");
	const r = await applyChange(racy, run, i, UNDO);
	assert.deepEqual(r, { ok: false, reason: "notes/new.md already exists." });
	assert.equal(await racy.read("notes/new.md"), "typed by the user\n");
	assert.equal(run.manifest.changes[i].applied, undefined);
});

// ---------------------------------------------------------------- undo copies

test("discard the whole run: undo copies go with it, including a copy an undone change left behind", async () => {
	const v = newVault();
	await v.write("notes/a.md", "old\n");
	const s = session(v, "run-undo-discard", 2);
	await s.proposeEdit("notes/a.md", "new\n", "edit");
	await finish(s);

	const run = await runOf(v, "run-undo-discard");
	const i = run.manifest.changes.findIndex((c) => c.kind === "edit");
	assert.equal((await applyChange(v, run, i, UNDO)).ok, true);
	const snap = run.manifest.changes[i].undo!;
	assert.equal((await undoChange(v, run, i, UNDO)).ok, true);
	assert.equal(await v.readHidden(snap), "old\n", "the copy is still there after the undo");

	await discard(v, run, undefined, UNDO);
	assert.equal(v.isFolder(run.root), false);
	assert.equal(await v.readHidden(snap), null);
	assert.equal(v.isFolder(`${UNDO}/run-undo-discard`), false);
});

test("cleanupResolvedRuns: unknown undo folders are preserved; a live run's copies are kept", async () => {
	const v = newVault();
	await v.writeHidden(`${UNDO}/run-gone/notes/a.md`, "x\n");
	await v.write("notes/b.md", "b\n");
	const s = session(v, "run-live", 3);
	await s.proposeEdit("notes/b.md", "B\n", "edit");
	await finish(s);

	const live = await runOf(v, "run-live");
	const i = live.manifest.changes.findIndex((c) => c.kind === "edit");
	assert.equal((await applyChange(v, live, i, UNDO)).ok, true);
	const snap = live.manifest.changes[i].undo!;

	await cleanupResolvedRuns(v, AGENTS, UNDO, 30);
	assert.equal(await v.readHidden(`${UNDO}/run-gone/notes/a.md`), "x\n", "an unrecognized folder is preserved");
	assert.equal(await v.readHidden(snap), "b\n", "copy of a run that still exists is kept");
});

test("cleanupResolvedRuns: a run that gains a pending change after it was listed is kept", async () => {
	const v = newVault();
	await v.write("notes/a.md", "old\n");
	const s = session(v, "run-flip", 4);
	await s.proposeEdit("notes/a.md", "new\n", "edit");
	await finish(s);
	const done = await runOf(v, "run-flip");
	assert.equal((await applyChange(v, done, 0, UNDO)).ok, true);
	await pinCreatedAt(v, s.root, OLD);
	const resolved = (await loadManifest(v, s.root))!;
	resolved.resolvedAt = OLD;
	await saveManifest(v, s.root, resolved);

	const flip = new FlipVault(v.root, `${s.root}/${MANIFEST_FILE}`);
	assert.equal(await cleanupResolvedRuns(flip, AGENTS, UNDO, 30, new Date("2026-12-05T12:00:00Z")), 0);
	assert.equal(flip.isFolder(s.root), true, "the run with the new pending change stays");
});

// ---------------------------------------------------------------- _changes.md paths

/** Text outside code spans (CommonMark: a backtick run closes at the next run of the same length). */
function outsideCodeSpans(text: string): string {
	return text.replace(/(?<!`)(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/g, "");
}

test("codeSpan: the fence is longer than any backtick run inside, and padded when the text starts or ends with a backtick", () => {
	assert.equal(codeSpan("notes/a.md"), "`notes/a.md`");
	assert.equal(codeSpan("a`b"), "``a`b``");
	assert.equal(codeSpan("`x"), "`` `x ``");
	assert.equal(codeSpan("x ``` y"), "````x ``` y````");
});

test("_changes.md: a model-chosen move target can't inject live markup; unsafe paths show as code spans, not links", () => {
	const evil = "Ideas/a` ![](https:/evil.example/p.png) <img src=x> `.md";
	const m: StagingManifest = {
		version: 1,
		runId: "r",
		agent: "digest",
		agentPath: "Agents/digest.md",
		createdAt: "",
		summary: "",
		status: "pending",
		changes: [
			{ kind: "move", path: "notes/a.md", to: evil, reason: "", added: 0, removed: 0 },
			{ kind: "create", path: "Ideas/x|y#z.md", staged: "Agents/Staged/r/Ideas/x|y#z.md", reason: "", added: 1, removed: 0 },
		],
	};
	const text = renderChangesNote(m, 1000, "completed");
	assert.doesNotMatch(outsideCodeSpans(text), /!\[|<img/, "no image embed or HTML outside code spans");
	assert.ok(text.includes("``Ideas/a` ![](https:/evil.example/p.png) <img src=x> `.md``"), "the target is one code span with its exact text");
	assert.doesNotMatch(text, /\[\[Ideas\/x\|y/, "no wikilink built from an unsafe path");
	assert.ok(text.includes("`Ideas/x|y#z.md`"), "the unsafe create path is a code span");
});

test("_changes.md: no wikilink reaches a note outside the run's staged folder, even from a reason that names one", () => {
	const root = "Agents/Staged/r";
	const m: StagingManifest = {
		version: 1,
		runId: "r",
		agent: "digest",
		agentPath: "Agents/digest.md",
		createdAt: "",
		summary: "",
		status: "pending",
		changes: [
			{ kind: "edit", path: "Projects/Garden.md", staged: `${root}/Projects/Garden.md`, reason: "See [[Garden]] and [[Inbox/Idea]]", added: 1, removed: 0 },
			{ kind: "create", path: "Inbox/New.md", staged: `${root}/Inbox/New.md`, reason: "from [[Garden]]", added: 1, removed: 0 },
			{ kind: "create", path: "Inbox/Auto.md", reason: "auto [[Garden]]", added: 1, removed: 0, applied: true, appliedAt: "", appliedHash: "x" },
			{ kind: "move", path: "Inbox/Book idea.md", to: "Projects/Book idea.md", reason: "move [[Garden]]", added: 0, removed: 0 },
		],
	};
	const text = renderChangesNote(m, 1000, "completed");
	const targets = [...outsideCodeSpans(text).matchAll(/\[\[([^\]|]*)/g)].map((x) => x[1]);
	assert.ok(targets.length > 0, "the staged and agent links are still there");
	for (const t of targets) {
		assert.ok(t.startsWith(`${root}/`) || t === "Agents/digest", `wikilink to a non-staged note: ${t}`);
	}
	assert.ok(text.includes("`Projects/Garden.md`") && text.includes("`Inbox/Book idea.md`"), "the user's notes appear as code spans");
	assert.ok(text.includes("[\\[Garden]]"), "a wikilink in a reason is neutralized to text");
	assert.doesNotMatch(outsideCodeSpans(text), /\[\[Garden|\[\[Inbox\/Idea/);
});

test("_changes.md: a crafted pipeline position can't inject a link; an invalid one is left out", () => {
	const base = {
		version: 1 as const,
		runId: "r",
		agent: "digest",
		agentPath: "Agents/digest.md",
		createdAt: "",
		summary: "",
		status: "pending" as const,
		changes: [{ kind: "edit" as const, path: "notes/a.md", staged: "Agents/Staged/r/notes/a.md", reason: "", added: 1, removed: 0 }],
	};
	const crafted = renderChangesNote({ ...base, pipeline: { name: "P", step: "1](javascript:x)", of: 2 } as unknown as StagingManifest["pipeline"] }, 1000, "completed");
	assert.doesNotMatch(crafted, /javascript|Part of pipeline/, "an invalid step drops the pipeline line");

	const numeric = renderChangesNote({ ...base, pipeline: { name: "Nightly", step: "2", of: "3" } as unknown as StagingManifest["pipeline"] }, 1000, "completed");
	assert.ok(numeric.includes("Part of pipeline Nightly (step 2 of 3)"), "valid numbers, given as strings, render as numbers");

	const named = renderChangesNote({ ...base, pipeline: { name: "[[Garden]] ![x](y)", step: 1, of: 1 } }, 1000, "completed");
	assert.doesNotMatch(outsideCodeSpans(named), /\[\[Garden|!\[/, "the pipeline name is made safe text");
});

test("cleanPipeline preserves additive pipeline owner approval identity", () => {
	assert.deepEqual(cleanPipeline({ name: "Inbox", step: 1, of: 2, ownerPath: "Agents/Inbox.md", ownerHash: "approval-v2" }), {
		name: "Inbox", step: 1, of: 2, ownerPath: "Agents/Inbox.md", ownerHash: "approval-v2",
	});
});

test("legacy pending runs require current human review and fail closed for pipelines and revisions", () => {
	const legacy: StagingManifest = { version: 1, runId: "legacy", agent: "Digest", agentPath: "Agents/Digest.md", model: "ollama/qwen", createdAt: OLD, summary: "", status: "pending", changes: [] };
	assert.equal(legacyApplyBlocker(legacy, "review"), null, "a standalone legacy run may continue to current-approval checks");
	assert.match(legacyApplyBlocker(legacy, "automatic") ?? "", /no run authorization/);
	assert.match(legacyApplyBlocker(legacy, "revision") ?? "", /no run authorization/);
	assert.match(legacyApplyBlocker({ ...legacy, pipeline: { name: "Weekly", step: 1, of: 2 } }, "review") ?? "", /pipeline step has no trusted owner/);
	assert.match(legacyApplyBlocker({ ...legacy, revision: { parentRunId: "parent", requestId: "request", changeKeys: [] } }, "review") ?? "", /legacy revision has no run authorization/);
	assert.equal(legacyApplyBlocker({ ...legacy, authorization: { ownerPath: "Agents/Digest.md", ownerHash: "a".repeat(64) } }, "automatic"), null, "current manifests keep using their recorded run authorization");
});

test("loadManifest never downgrades malformed ownership metadata to a legacy run", async () => {
	const v = newVault();
	const s = session(v, "legacy-bad-owner", 5);
	await s.createDraft("notes/new.md", "draft\n", "new");
	await finish(s);
	const text = await v.readHidden(`${s.root}/${MANIFEST_FILE}`);
	const manifest = JSON.parse(text!) as Record<string, unknown>;
	manifest.authorization = { ownerPath: "Agents/Digest.md", ownerHash: 17 };
	manifest.pipeline = { name: "Weekly", step: 0, of: "bad" };
	await v.writeHidden(`${s.root}/${MANIFEST_FILE}`, JSON.stringify(manifest));
	const loaded = await loadManifest(v, s.root);
	assert.equal(loaded?.authorization, undefined);
	assert.equal(loaded?.pipeline, undefined);
	assert.equal(legacyApplyBlocker(loaded!, "review"), "This run has malformed ownership metadata; run the agent again before applying its changes.");
});

test("checkChange refuses an edit whose staged source is outside its run mirror", async () => {
	const v = newVault();
	await v.write("notes/a.md", "old\n");
	const s = session(v, "run-staged-source", 6);
	await s.proposeEdit("notes/a.md", "new\n", "edit");
	await finish(s);
	const run = await runOf(v, "run-staged-source");
	const change = run.manifest.changes.find((c) => c.kind === "edit")!;
	await v.write("elsewhere/forged.md", "new\n");
	change.staged = "elsewhere/forged.md";
	assert.deepEqual(await checkChange(v, change, run), { ok: false, reason: "The staged copy of notes/a.md is missing or outside its expected run folder." });
	assert.equal((await applyChange(v, run, 0, UNDO)).ok, false);
	assert.equal(await v.read("notes/a.md"), "old\n");
});

test("checkChange refuses a create whose staged source is outside its run mirror", async () => {
	const v = newVault();
	const s = session(v, "run-create-staged-source", 7);
	await s.createDraft("notes/new.md", "draft\n", "new");
	await finish(s);
	const run = await runOf(v, "run-create-staged-source");
	const change = run.manifest.changes.find((c) => c.kind === "create")!;
	await v.write("elsewhere/forged.md", "draft\n");
	change.staged = "elsewhere/forged.md";
	assert.deepEqual(await checkChange(v, change, run), { ok: false, reason: "The staged draft of notes/new.md is missing or outside its expected run folder." });
	assert.equal((await applyChange(v, run, 0, UNDO)).ok, false);
	assert.equal(v.stat("notes/new.md"), null);
});

// ---------------------------------------------------------------- model-supplied paths

test("checkRawPath write: refuses destinations with characters invalid in Windows names or markup, and names the character", () => {
	const bad: Array<[string, string]> = [
		["Ideas/a`b.md", '"`"'],
		["Ideas/a<b.md", '"<"'],
		["Ideas/a>b.md", '">"'],
		["Ideas/a|b.md", '"|"'],
		["C:/Notes/a.md", '":"'],
		["Ideas/a:b.md", '":"'],
		["Ideas/a*.md", '"*"'],
		["Ideas/a?.md", '"?"'],
		['Ideas/a"b.md', '"""'],
		["Ideas/a\u0001.md", '"a control character"'],
		["Ideas/a\nb.md", '"a control character"'],
		["Ideas/a\tb.md", '"a control character"'],
		["Ideas/a\x7f.md", '"a control character"'],
	];
	for (const [p, ch] of bad) {
		assert.throws(() => checkRawPath(p, { write: true }), (e: Error) => e.message === `Invalid path "${p.trim()}": ${ch} isn't allowed in note names. Use "-" instead.`, JSON.stringify(p));
	}
});

test("checkRawPath read: names with those characters are accepted, so existing notes can be read", () => {
	assert.equal(checkRawPath("Inbox/Tips `code`.md"), "Inbox/Tips `code`.md");
	assert.equal(checkRawPath("Inbox/What now?.md"), "Inbox/What now?.md");
	assert.equal(checkRawPath("Inbox/a|b<c>.md"), "Inbox/a|b<c>.md");
	assert.throws(() => checkRawPath("Inbox/../x.md"), (e: Error) => e.message === 'Invalid path "Inbox/../x.md".');
});

test("checkRawPath: ordinary names, including brackets, hashes and tildes, are accepted", () => {
	assert.equal(checkRawPath("Ideas/Meeting ~2pm.md"), "Ideas/Meeting ~2pm.md");
	assert.equal(checkRawPath("Ideas/a [draft] (v2) #1 ^x.md"), "Ideas/a [draft] (v2) #1 ^x.md");
	assert.equal(checkRawPath("notes/a.md"), "notes/a.md");
});

// ---------------------------------------------------------------- diff limit

test("diff: a full rewrite of a 20,000-line note gives up with the default limit, quickly", () => {
	const text = (p: string) => Array.from({ length: 20000 }, (_, i) => `${p} ${i}`).join("\n") + "\n";
	const started = Date.now();
	assert.deepEqual(diffForDisplay(text("a"), text("b")), [{ type: "gap", text: TOO_LARGE, skipped: 0 }]);
	assert.ok(Date.now() - started < 1000, "gives up well before the one-second guard");
});
