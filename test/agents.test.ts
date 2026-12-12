// Unit tests for the scheduled-agent modules (src/agents). Bundled with esbuild and run with `node --test`.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { parse as parseYaml } from "yaml";
import { DEFAULT_BUDGET, expandTemplate, NATIVE_TOOLS, parseAgentFile, splitFrontmatter } from "../src/agents/agentFile";
import { canList, canRead, canWrite, describePolicy, isHidden, RunPolicy } from "../src/agents/policy";
import { NodeVault } from "../src/agents/nodeVault";
import { lineCounts, renderChangesNote, sha256, stagingFolderName, StagingSession } from "../src/agents/staging";
import { drainWrites, parseSince, runNativeTool, ToolContext } from "../src/agents/tools";
import { normalizeVaultPath } from "../src/agents/vaultAccess";

/** Fixed "now" for every test: Saturday 5 December 2026, 18:30 local time. */
const NOW = new Date(2026, 11, 5, 18, 30);

const tmpDirs: string[] = [];
after(() => {
	for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

const parse = (text: string, p = "Agents/summary-agent.md") => parseAgentFile(p, text, parseYaml);

const POLICY: RunPolicy = {
	reads: ["Inbox", "Projects", "Daily"],
	writes: ["Inbox", "Projects"],
	exclude: ["Journal"],
	hidden: ["Agents"],
	output: "Reports/Out.md",
};

function makeVault(): { dir: string; vault: NodeVault } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agents-"));
	tmpDirs.push(dir);
	const files: Record<string, string> = {
		"Inbox/Idea.md": "# Idea\n\nStart a seedling bed. See [[Projects/Garden]].\n",
		"Projects/Garden.md": "---\ntags: [garden]\nstatus: seedling\n---\n# Garden\n\nStatus: seedling\n\nNotes on the garden with #seedling. Link: [[Inbox/Idea]].\n",
		"Projects/Old.md": "# Old project\n\nArchived garden notes.\n",
		"Journal/Private.md": "# Private\n\nGarden secret diary. Links to [[Projects/Garden]].\n",
		"Daily/2026-12-05.md": "# Today\n\nWrote about the garden.\n",
		"Agents/digest.md": "---\ndescription: x\n---\nDo things.\n",
	};
	for (const [rel, text] of Object.entries(files)) {
		const abs = path.join(dir, ...rel.split("/"));
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, text);
	}
	// Control modification times: recent notes changed today, one old note from November.
	const recent = [...Object.keys(files).filter((f) => f !== "Projects/Old.md")];
	for (const rel of recent) {
		const abs = path.join(dir, ...rel.split("/"));
		fs.utimesSync(abs, NOW, NOW);
	}
	const oldAbs = path.join(dir, "Projects", "Old.md");
	const old = new Date(2026, 10, 20, 9);
	fs.utimesSync(oldAbs, old, old);
	return { dir, vault: new NodeVault(dir, parseYaml, (p) => isHidden(p, POLICY)) };
}

function makeCtx(vault: NodeVault, autoDrafts = false): ToolContext {
	const staging = new StagingSession(vault, "Agents/Staged", "run-1", "digest", "Agents/digest.md", NOW, autoDrafts);
	return { vault, policy: POLICY, staging, now: NOW };
}

// ---------------------------------------------------------------- agent files

const FULL_AGENT = `---
description: Summarises new inbox notes
model: ollama/qwen3:8b
schedule: daily 18:00
reads:
  - Inbox
  - Projects
writes:
  - Projects
exclude:
  - Journal
  - "*.private.md"
tools:
  - search_notes
  - read_note
  - propose_edit
budget:
  tool_calls: 60
  minutes: 5
  retries: 2
output: "Reports/{{date}} summary.md"
thinking: low
---
Summarise the new notes in Inbox.
`;

test("parseAgentFile: a full valid file parses every field with no problems", () => {
	const a = parse(FULL_AGENT);
	assert.deepEqual(a.problems, []);
	assert.equal(a.name, "summary-agent");
	assert.equal(a.path, "Agents/summary-agent.md");
	assert.equal(a.description, "Summarises new inbox notes");
	assert.equal(a.model, "ollama/qwen3:8b");
	assert.equal(a.thinking, "low");
	assert.equal(a.schedule, "daily 18:00");
	assert.deepEqual(a.reads, ["Inbox", "Projects"]);
	assert.deepEqual(a.writes, ["Projects"]);
	assert.deepEqual(a.exclude, ["Journal", "*.private.md"]);
	assert.deepEqual(a.tools, ["search_notes", "read_note", "propose_edit"]);
	assert.deepEqual(a.budget, { toolCalls: 60, minutes: 5, retries: 2 });
	assert.equal(a.output, "Reports/{{date}} summary.md");
	assert.equal(a.instructions, "Summarise the new notes in Inbox.");
	assert.equal(a.apply, "auto");
	assert.equal(a.enabled, true);
	assert.equal(a.catchUp, true);
	assert.equal(a.raw.model, "ollama/qwen3:8b");
});

test("parseAgentFile: writes present and no tools → read tools plus write tools", () => {
	const a = parse("---\ndescription: d\nschedule: manual\nwrites: [Inbox]\n---\nDo it.\n");
	assert.deepEqual(a.tools, ["search_notes", "read_note", "list_folder", "read_metadata", "propose_edit", "propose_move", "create_draft", "propose_folder", "propose_delete"]);
	assert.deepEqual(a.problems, []);
});

test("parseAgentFile: explicit empty writes allow only the declared output", () => {
	const a = parse("---\ndescription: d\nwrites: []\noutput: Reports/x.md\n---\nDo it.\n");
	assert.deepEqual(a.tools, ["search_notes", "read_note", "list_folder", "read_metadata", "create_draft"]);
	assert.deepEqual(a.problems, []);
});

test("parseAgentFile: explicit empty writes without output are read-only", () => {
	const a = parse("---\ndescription: d\nwrites: []\n---\nJust read and summarise.\n");
	assert.deepEqual(a.tools, ["search_notes", "read_note", "list_folder", "read_metadata"]);
	assert.deepEqual(a.problems, []);
});

test("parseAgentFile: defaults for budget, schedule, reads, model, apply and flags", () => {
	const a = parse("---\ndescription: d\n---\nDo it.\n");
	assert.deepEqual(a.budget, DEFAULT_BUDGET);
	assert.deepEqual(DEFAULT_BUDGET, { toolCalls: 40, minutes: 10, retries: 1 });
	assert.equal(a.schedule, "manual");
	assert.equal(a.reads, null);
	assert.deepEqual(a.writes, [""]);
	assert.equal(a.model, undefined);
	assert.equal(a.apply, "auto");
	assert.equal(a.enabled, true);
	assert.equal(a.catchUp, true);
});

test("parseAgentFile: validates per-agent operation restrictions", () => {
	const valid = parse("---\ndescription: d\nchange_permissions:\n  create: review\n  delete: blocked\n---\nDo it.\n");
	assert.deepEqual(valid.changePermissions, { create: "review", delete: "blocked" });
	assert.deepEqual(valid.problems, []);
	const invalid = parse("---\ndescription: d\nchange_permissions:\n  create: unsafe\n  unknown: blocked\n---\nDo it.\n");
	assert.ok(invalid.problems.some((problem) => problem.includes("change_permissions.create")));
	assert.ok(invalid.problems.some((problem) => problem.includes("change_permissions.unknown")));
});

test("parseAgentFile: enabled: false and catch_up: false are respected", () => {
	const a = parse("---\ndescription: d\nenabled: false\ncatch_up: false\n---\nDo it.\n");
	assert.equal(a.enabled, false);
	assert.equal(a.catchUp, false);
});

test("parseAgentFile: no frontmatter is a problem", () => {
	const a = parse("Just a note with no settings.\n");
	assert.ok(a.problems.some((p) => p.startsWith("No frontmatter")), a.problems.join(" | "));
});

test("parseAgentFile: invalid YAML is reported, not thrown", () => {
	const a = parse("---\ndescription: [oops\n---\nDo it.\n");
	assert.ok(a.problems.some((p) => p.startsWith("The frontmatter isn't valid YAML")), a.problems.join(" | "));
});

test("parseAgentFile: a frontmatter that is a list rather than settings is a problem", () => {
	const a = parse("---\n- one\n- two\n---\nDo it.\n");
	assert.ok(a.problems.some((p) => p.includes("isn't a list of settings")), a.problems.join(" | "));
});

test("parseAgentFile: unknown tool names are reported and dropped", () => {
	const a = parse("---\ntools: [read_note, delete_everything]\n---\nDo it.\n");
	assert.ok(a.problems.some((p) => p.includes("Unknown tools: delete_everything")), a.problems.join(" | "));
	assert.deepEqual(a.tools, ["read_note"]);
	assert.ok(NATIVE_TOOLS.includes("read_note"));
});

test("parseAgentFile: a model without provider/ is reported", () => {
	const a = parse("---\nmodel: qwen3\n---\nDo it.\n");
	assert.ok(a.problems.some((p) => p.includes('Model "qwen3" should be written as provider/model')), a.problems.join(" | "));
});

test("parseAgentFile: writing tools with no writes and no output are reported", () => {
	const a = parse("---\nwrites: []\ntools: [search_notes, propose_edit]\n---\nDo it.\n");
	assert.ok(a.problems.some((p) => p.includes("writing tools but no `writes`")), a.problems.join(" | "));
});

test("parseAgentFile: an empty body is reported", () => {
	const a = parse("---\ndescription: d\n---\n\n   \n");
	assert.ok(a.problems.some((p) => p.includes("The note body is empty")), a.problems.join(" | "));
	assert.equal(a.instructions, "");
});

test("parseAgentFile: a bad apply value is reported and falls back to staged", () => {
	const a = parse("---\napply: sometimes\n---\nDo it.\n");
	assert.ok(a.problems.some((p) => p.includes('apply should be "staged", "auto", or "auto-drafts"')), a.problems.join(" | "));
	assert.equal(a.apply, "staged");
	assert.equal(parse("---\napply: auto-drafts\n---\nDo it.\n").apply, "auto-drafts");
	assert.equal(parse("---\napply: auto\n---\nDo it.\n").apply, "auto");
});

test("parseAgentFile: budget values are clamped to their limits", () => {
	const a = parse("---\nbudget:\n  tool_calls: 9999\n  minutes: 0\n  retries: -3\n---\nDo it.\n");
	assert.deepEqual(a.budget, { toolCalls: 500, minutes: 1, retries: 0 });
	const b = parse("---\nbudget:\n  minutes: 9999\n  retries: 99\n---\nDo it.\n");
	assert.deepEqual(b.budget, { toolCalls: 40, minutes: 240, retries: 5 });
});

test("parseAgentFile: folder lists are normalized like the vault resolves paths", () => {
	const a = parse('---\nreads: ["./Inbox/", "Journal./Notes", "Inbox", "Inbox/"]\nwrites: ["Projects\\\\Active"]\nexclude: ["Private notes", "Inbox/*.pdf"]\n---\nDo it.\n');
	assert.deepEqual(a.problems, []);
	assert.deepEqual(a.reads, ["Inbox", "Journal/Notes"]);
	assert.deepEqual(a.writes, ["Projects/Active"]);
	assert.deepEqual(a.exclude, ["Private notes", "Inbox/*.pdf"]);
});

test("parseAgentFile: a folder entry that normalizes to nothing is a problem and is dropped", () => {
	const a = parse('---\nreads: [".", "./", "Inbox"]\n---\nDo it.\n');
	assert.deepEqual(a.reads, ["Inbox"]);
	assert.equal(a.problems.filter((p) => p.startsWith('"reads" entry')).length, 2, a.problems.join(" | "));
	assert.ok(a.problems.includes('"reads" entry "." isn\'t a folder path. Use folder names like "Inbox".'), a.problems.join(" | "));
});

test("parseAgentFile: a folder entry with .. segments is a problem, however it is written", () => {
	const a = parse('---\nwrites: ["Inbox/..", "..", "Inbox\\\\..\\\\Journal"]\nexclude: ["../Secrets"]\n---\nDo it.\n');
	assert.deepEqual(a.writes, []);
	assert.deepEqual(a.exclude, []);
	const bad = a.problems.filter((p) => p.includes("isn't a folder path"));
	assert.equal(bad.length, 4, a.problems.join(" | "));
	assert.ok(bad.some((p) => p.startsWith('"exclude" entry "../Secrets"')), a.problems.join(" | "));
});

test("parseAgentFile: a folder list written as a comma string is normalized too", () => {
	const a = parse("---\nreads: Inbox/, Projects\n---\nDo it.\n");
	assert.deepEqual(a.reads, ["Inbox", "Projects"]);
	assert.deepEqual(a.problems, []);
});

test("splitFrontmatter: separates the YAML from the body, and copes with no frontmatter", () => {
	assert.deepEqual(splitFrontmatter("---\na: 1\n---\nbody\n"), { yaml: "a: 1", body: "body\n" });
	assert.deepEqual(splitFrontmatter("no frontmatter"), { yaml: "", body: "no frontmatter" });
});

test("expandTemplate: date, time, ISO week, and agent name", () => {
	assert.equal(expandTemplate("{{date}}", NOW, "x"), "2026-12-05");
	assert.equal(expandTemplate("{{time}}", NOW, "x"), "1830");
	assert.equal(expandTemplate("{{agent}}", NOW, "digest"), "digest");
	assert.equal(expandTemplate("Reports/{{date}} {{agent}} {{week}} {{time}}.md", NOW, "digest"), "Reports/2026-12-05 digest 2026-W49 1830.md");
	assert.equal(expandTemplate("{{ date }}", NOW, "x"), "2026-12-05");
});

test("expandTemplate: ISO week handles year boundaries", () => {
	assert.equal(expandTemplate("{{week}}", new Date(2026, 11, 5, 18, 30), "x"), "2026-W49");
	assert.equal(expandTemplate("{{week}}", new Date(2027, 0, 1, 9, 0), "x"), "2026-W53");
});

// ---------------------------------------------------------------- policy

test("policy: reads null means the whole vault, minus hidden and excluded paths", () => {
	const open: RunPolicy = { reads: null, writes: [], exclude: ["Secret"], hidden: ["Agents"] };
	assert.equal(canRead("Notes/a.md", open), true);
	assert.equal(canRead("Secret/a.md", open), false);
	assert.equal(canRead("Agents/a.md", open), false);
});

test("policy: reads as a list only allows those folders", () => {
	assert.equal(canRead("Inbox/x.md", POLICY), true);
	assert.equal(canRead("Journal/Private.md", POLICY), false);
	assert.equal(canRead("Archive/x.md", POLICY), false);
});

test("policy: writes only inside writes folders, and the output note is writable outside them", () => {
	assert.equal(canWrite("Inbox/x.md", POLICY), true);
	assert.equal(canWrite("Projects/sub/x.md", POLICY), true);
	assert.equal(canWrite("Daily/x.md", POLICY), false);
	assert.equal(canWrite("Reports/Out.md", POLICY), true);
	assert.equal(canWrite("Reports/Other.md", POLICY), false);
});

test("canWrite: the declared output is writable inside an excluded folder, but nothing else there is", () => {
	const p: RunPolicy = { reads: ["Inbox"], writes: ["Inbox"], exclude: ["Journal", "Reports"], hidden: ["Agents"], output: "Reports/2026-12-05 Daily summary.md" };
	assert.equal(canWrite("Reports/2026-12-05 Daily summary.md", p), true);
	assert.equal(canWrite("reports/2026-12-05 daily SUMMARY.md", p), true, "output match is case-insensitive");
	assert.equal(canWrite("Reports/Other.md", p), false);
	assert.equal(canRead("Reports/2026-12-04 Daily summary.md", p), false, "reading excluded notes is unchanged");
});

test("canWrite: the output can't bypass the agents folder or a dot folder", () => {
	const inAgents: RunPolicy = { reads: null, writes: [], exclude: [], hidden: ["Agents"], output: "Agents/out.md" };
	assert.equal(canWrite("Agents/out.md", inAgents), false);
	const inDot: RunPolicy = { reads: null, writes: [], exclude: [], hidden: [], output: ".hidden/out.md" };
	assert.equal(canWrite(".hidden/out.md", inDot), false);
	const inObsidian: RunPolicy = { reads: null, writes: [], exclude: [], hidden: [], output: ".obsidian/out.md" };
	assert.equal(canWrite(".obsidian/out.md", inObsidian), false);
});

test("policy: exclude as a folder and as globs (name match and path match)", () => {
	const p: RunPolicy = { reads: null, writes: ["Notes"], exclude: ["*.private.md", "Secret/**"], hidden: [] };
	assert.equal(canRead("Notes/a.private.md", p), false);
	assert.equal(canRead("Notes/a.md", p), true);
	assert.equal(canRead("Secret/deep/x.md", p), false);
	assert.equal(canRead("Notes/Secret/x.md", p), true);
	assert.equal(canWrite("Notes/a.private.md", p), false);
});

test("policy: hidden agents folder and any dot-segment path are hidden", () => {
	assert.equal(isHidden("Agents/digest.md", POLICY), true);
	assert.equal(isHidden(".obsidian/x.md", POLICY), true);
	assert.equal(isHidden("Notes/.hidden/a.md", POLICY), true);
	assert.equal(isHidden("Inbox/a.md", POLICY), false);
	assert.equal(canRead(".obsidian/x.md", { ...POLICY, reads: null }), false);
	assert.equal(canRead("Notes/.hidden/a.md", { ...POLICY, reads: null }), false);
	assert.equal(canWrite("Agents/digest.md", { ...POLICY, writes: ["Agents"] }), false);
});

test("policy: folder matching is case-insensitive and does not match a name prefix", () => {
	assert.equal(canRead("inbox/x.md", POLICY), true);
	assert.equal(canWrite("INBOX/x.md", POLICY), true);
	assert.equal(canRead("Inboxes/x.md", POLICY), false);
	assert.equal(canWrite("Inboxes/x.md", POLICY), false);
});

test("policy: canList allows ancestors of a readable folder, not unrelated folders", () => {
	const p: RunPolicy = { reads: ["A/B"], writes: [], exclude: [], hidden: [] };
	assert.equal(canList("A", p), true);
	assert.equal(canList("A/B", p), true);
	assert.equal(canList("A/B/C", p), true);
	assert.equal(canList("C", p), false);
	assert.equal(canList("", p), true);
	assert.equal(canList("A/Other", p), false);
});

test("policy: describePolicy names the readable, writable and excluded folders", () => {
	const text = describePolicy(POLICY);
	assert.match(text, /Inbox\//);
	assert.match(text, /Projects\//);
	assert.match(text, /Reports\/Out\.md/);
	assert.match(text, /Journal/);
});

// ---------------------------------------------------------------- native tools

test("search_notes: finds notes by title word and by #tag, never in excluded folders", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const byTitle = await runNativeTool("search_notes", { query: "garden" }, ctx);
	assert.ok(byTitle.text, byTitle.error);
	assert.match(byTitle.text!, /Projects\/Garden\.md/);
	assert.doesNotMatch(byTitle.text!, /Journal\//);

	const byTag = await runNativeTool("search_notes", { query: "#seedling" }, ctx);
	assert.ok(byTag.text, byTag.error);
	assert.match(byTag.text!, /Projects\/Garden\.md/);
	assert.doesNotMatch(byTag.text!, /Inbox\/Idea\.md/);

	const excluded = await runNativeTool("search_notes", { query: "secret diary" }, ctx);
	assert.equal(excluded.text, "No notes match \"secret diary\".");
});

test("search_notes: changed_since today lists recently changed readable notes only", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const r = await runNativeTool("search_notes", { changed_since: "today" }, ctx);
	assert.ok(r.text, r.error);
	assert.match(r.text!, /Inbox\/Idea\.md/);
	assert.match(r.text!, /Daily\/2026-12-05\.md/);
	assert.doesNotMatch(r.text!, /Projects\/Old\.md/);
	assert.doesNotMatch(r.text!, /Journal\//);
});

test("search_notes: no query and no changed_since is an error; bad changed_since is an error", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const none = await runNativeTool("search_notes", {}, ctx);
	assert.ok(none.error?.includes("Give a query"), none.error);
	const bad = await runNativeTool("search_notes", { query: "x", changed_since: "sometime" }, ctx);
	assert.ok(bad.error?.includes("Can't read changed_since"), bad.error);
});

test("read_note: exact path, path without .md, and bare note name all resolve", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	for (const p of ["Projects/Garden.md", "Projects/Garden", "Garden"]) {
		const r = await runNativeTool("read_note", { path: p }, ctx);
		assert.ok(r.text, `${p}: ${r.error}`);
		assert.match(r.text!, /^Note "Projects\/Garden\.md" \(\d+ characters\):\n\n---\n/);
		assert.match(r.text!, /Status: seedling/);
	}
});

test("read_note: refuses an excluded note and reports unknown notes", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const refused = await runNativeTool("read_note", { path: "Journal/Private.md" }, ctx);
	assert.equal(refused.error, 'No note "Journal/Private.md" that this agent can read.');
	assert.equal(refused.text, undefined);
	const unknown = await runNativeTool("read_note", { path: "Nope" }, ctx);
	assert.ok(unknown.error?.startsWith('No note "Nope"'), unknown.error);
});

test("list_folder: root and a subfolder list only readable content", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const root = await runNativeTool("list_folder", {}, ctx);
	assert.ok(root.text, root.error);
	assert.match(root.text!, /- Inbox\/ \(folder\)/);
	assert.match(root.text!, /- Projects\/ \(folder\)/);
	assert.doesNotMatch(root.text!, /Journal/);
	assert.doesNotMatch(root.text!, /Agents/);

	const sub = await runNativeTool("list_folder", { path: "Projects" }, ctx);
	assert.ok(sub.text, sub.error);
	assert.match(sub.text!, /Projects\/Garden\.md/);
	assert.match(sub.text!, /Projects\/Old\.md/);
});

test("list_folder confirms access to an empty filing destination without disclosing denied children", async () => {
	const { vault } = makeVault();
	await vault.createFolder("Tasks");
	const ctx = makeCtx(vault);
	ctx.policy = { ...ctx.policy, reads: null, exclude: ["Tasks/Private.md"] };
	const before = await runNativeTool("list_folder", { path: "Tasks" }, ctx);
	assert.match(before.text ?? "", /Tasks is readable/);
	await vault.create("Tasks/Private.md", "private");
	assert.deepEqual(await runNativeTool("list_folder", { path: "Tasks" }, ctx), before);
	ctx.policy = { ...ctx.policy, reads: ["Inbox"] };
	assert.match((await runNativeTool("list_folder", { path: "Tasks" }, ctx)).error ?? "", /outside what this agent may read/);
});

test("list_folder: hidden and excluded folders are refused", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const excluded = await runNativeTool("list_folder", { path: "Journal" }, ctx);
	assert.ok(excluded.error?.includes("outside what this agent may read"), excluded.error);
	const hidden = await runNativeTool("list_folder", { path: "Agents" }, ctx);
	assert.ok(hidden.error, "expected an error listing the hidden Agents folder");
	assert.equal(hidden.text, undefined);
});

test("read_metadata: shows tags, outgoing links and backlinks, skipping unreadable notes", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const r = await runNativeTool("read_metadata", { path: "Projects/Garden.md" }, ctx);
	assert.ok(r.text, r.error);
	assert.match(r.text!, /Tags: .*#garden/);
	assert.match(r.text!, /Tags: .*#seedling/);
	assert.match(r.text!, /Links to: Inbox\/Idea\.md/);
	assert.match(r.text!, /Linked from: Inbox\/Idea\.md/);
	assert.doesNotMatch(r.text!, /Journal\/Private\.md/);
});

test("propose_edit with full content: stages a copy and leaves the real note unchanged", async () => {
	const { vault, dir } = makeVault();
	const ctx = makeCtx(vault);
	const realBefore = fs.readFileSync(path.join(dir, "Projects", "Garden.md"), "utf8");
	const r = await runNativeTool("propose_edit", { path: "Projects/Garden.md", content: "# Garden\n\nFresh text.\n", reason: "tidy" }, ctx);
	assert.ok(r.text, r.error);
	assert.match(r.text!, /Staged an edit to Projects\/Garden\.md/);
	assert.equal(fs.readFileSync(path.join(dir, "Projects", "Garden.md"), "utf8"), realBefore);
	assert.equal(await vault.readHidden(`${ctx.staging.root}/Projects/Garden.md`), "# Garden\n\nFresh text.\n");
	assert.equal(ctx.staging.list()[0].kind, "edit");
	assert.equal(ctx.staging.list()[0].reason, "tidy");
});

test("revision write scope refuses a follow-up proposal outside its rejected targets", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	ctx.revisionPaths = new Set(["projects/garden.md"]);
	const result = await runNativeTool("propose_edit", { path: "Projects/Old.md", content: "outside\n" }, ctx);
	assert.ok(result.error);
	assert.equal(ctx.staging.count, 0);
});

test("revision does not stage against a source changed after its prompt snapshot", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const original = await vault.read("Projects/Garden.md");
	ctx.revisionPaths = new Set(["projects/garden.md"]);
	ctx.revisionWritePaths = new Set(["projects/garden.md"]);
	ctx.revisionExpected = new Map([["projects/garden.md", sha256(original)]]);
	await vault.write("Projects/Garden.md", `${original}\nUser edit.\n`);
	const result = await runNativeTool("propose_edit", { path: "Projects/Garden.md", content: "# Revised\n" }, ctx);
	assert.match(result.error ?? "", /changed while the revision was running/);
	assert.equal(ctx.staging.count, 0);
});

test("staging rechecks revision edit, move and create snapshots before saving proposals", async () => {
	const { vault } = makeVault();
	const session = new StagingSession(vault, "Agents/Staged", "run-revision-check", "Digest", "Agents/digest.md", NOW);
	const garden = await vault.read("Projects/Garden.md");
	await vault.write("Projects/Garden.md", `${garden}\nChanged during revision.\n`);
	await assert.rejects(session.proposeEdit("Projects/Garden.md", "replacement", "revise", sha256(garden)), /changed while the revision was running/);
	const idea = await vault.read("Inbox/Idea.md");
	await vault.write("Inbox/Idea.md", `${idea}\nChanged during revision.\n`);
	await assert.rejects(session.proposeMove("Inbox/Idea.md", "Archive/Idea.md", "move", sha256(idea)), /changed while the revision was running/);
	await vault.write("Inbox/New.md", "Created during revision.\n");
	await assert.rejects(session.createDraft("Inbox/New.md", "replacement", "create", null), /changed while the revision was running/);
	assert.equal(session.count, 0);
});

test("propose_edit with edits: applies find/replace on the staged text", async () => {
	const { vault, dir } = makeVault();
	const ctx = makeCtx(vault);
	const realBefore = fs.readFileSync(path.join(dir, "Projects", "Garden.md"), "utf8");
	const r = await runNativeTool("propose_edit", { path: "Projects/Garden", edits: [{ find: "Status: seedling", replace: "Status: growing" }] }, ctx);
	assert.ok(r.text, r.error);
	const staged = await vault.readHidden(`${ctx.staging.root}/Projects/Garden.md`);
	assert.ok(staged?.includes("Status: growing"));
	assert.ok(!staged?.includes("Status: seedling\n\nNotes"));
	assert.equal(fs.readFileSync(path.join(dir, "Projects", "Garden.md"), "utf8"), realBefore);
	// The agent sees its own staged version when it reads the note again.
	const reread = await runNativeTool("read_note", { path: "Projects/Garden.md" }, ctx);
	assert.match(reread.text!, /your staged version/);
	assert.match(reread.text!, /Status: growing/);
});

test("propose_edit: find text that is not in the note is an error", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const r = await runNativeTool("propose_edit", { path: "Projects/Garden.md", edits: [{ find: "Status: blooming", replace: "x" }] }, ctx);
	assert.ok(r.error?.includes("Text not found in Projects/Garden.md"), r.error);
	assert.equal(ctx.staging.count, 0);
});

test("propose_edit: editing outside the writes folders is refused", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const r = await runNativeTool("propose_edit", { path: "Daily/2026-12-05.md", content: "changed\n" }, ctx);
	assert.ok(r.error?.includes('may not edit "Daily/2026-12-05.md"'), r.error);
	assert.equal(ctx.staging.count, 0);
});

test("create_draft: a new note inside writes is staged, with .md appended", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const r = await runNativeTool("create_draft", { path: "Inbox/New idea", content: "# New idea\n", reason: "from inbox" }, ctx);
	assert.ok(r.text, r.error);
	assert.match(r.text!, /Staged a new note Inbox\/New idea\.md/);
	assert.equal(await vault.readHidden(`${ctx.staging.root}/Inbox/New idea.md`), "# New idea\n");
	assert.equal(ctx.staging.list()[0].path, "Inbox/New idea.md");
	assert.equal(ctx.staging.list()[0].kind, "create");
});

test("create_draft: the output path is allowed even though it is outside writes", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const r = await runNativeTool("create_draft", { path: "Reports/Out.md", content: "# Report\n" }, ctx);
	assert.ok(r.text, r.error);
	assert.match(r.text!, /Staged a new note Reports\/Out\.md/);
});

test("create_draft: existing note, empty content, and folders outside writes are errors", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const existing = await runNativeTool("create_draft", { path: "Projects/Garden.md", content: "x" }, ctx);
	assert.ok(existing.error?.includes("already exists"), existing.error);
	const empty = await runNativeTool("create_draft", { path: "Inbox/Empty.md", content: "   " }, ctx);
	assert.ok(empty.error?.includes("The draft is empty"), empty.error);
	const outside = await runNativeTool("create_draft", { path: "Daily/New.md", content: "x" }, ctx);
	assert.ok(outside.error?.includes('may not create "Daily/New.md"'), outside.error);
	assert.equal(ctx.staging.count, 0);
});

test("create_draft with autoDrafts writes the note straight into the vault", async () => {
	const { vault, dir } = makeVault();
	const ctx = makeCtx(vault, true);
	const r = await runNativeTool("create_draft", { path: "Inbox/Auto.md", content: "# Auto\n" }, ctx);
	assert.equal(r.text, "Created Inbox/Auto.md.");
	assert.equal(fs.readFileSync(path.join(dir, "Inbox", "Auto.md"), "utf8"), "# Auto\n");
	assert.equal(ctx.staging.list()[0].applied, true);
});

test("propose_move: moving into a folder keeps the file name and stages the move", async () => {
	const { vault, dir } = makeVault();
	const ctx = makeCtx(vault);
	const r = await runNativeTool("propose_move", { from: "Inbox/Idea.md", to: "Projects/", reason: "belongs there" }, ctx);
	assert.ok(r.text, r.error);
	assert.match(r.text!, /Staged a move: Inbox\/Idea\.md → Projects\/Idea\.md/);
	assert.equal(ctx.staging.list()[0].kind, "move");
	assert.equal(ctx.staging.list()[0].to, "Projects/Idea.md");
	assert.ok(fs.existsSync(path.join(dir, "Inbox", "Idea.md")), "the real note must not move yet");
});

test("propose_delete is refused by default and stages only when explicitly enabled", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	ctx.tools = ["propose_delete"];
	const disabled = await runNativeTool("propose_delete", { path: "Projects/Old.md", reason: "obsolete" }, ctx);
	assert.match(disabled.error ?? "", /disabled/);
	assert.equal(ctx.staging.count, 0);

	ctx.allowDelete = true;
	const enabled = await runNativeTool("propose_delete", { path: "Projects/Old.md", reason: "obsolete" }, ctx);
	assert.match(enabled.text ?? "", /Staged deletion/);
	assert.equal(await vault.read("Projects/Old.md"), "# Old project\n\nArchived garden notes.\n");
	assert.equal(ctx.staging.list()[0]?.kind, "delete");
});

test("propose_move: an existing destination is an error", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const r = await runNativeTool("propose_move", { from: "Projects/Old.md", to: "Projects/Garden.md" }, ctx);
	assert.ok(r.error?.includes("Projects/Garden.md already exists"), r.error);
});

test("propose_move: a destination outside writes is refused", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const blocked: string[] = [];
	ctx.onWriteBlocked = (path) => blocked.push(path);
	const r = await runNativeTool("propose_move", { from: "Inbox/Idea.md", to: "Daily/Idea.md" }, ctx);
	assert.ok(r.error?.includes("may not move a note to"), r.error);
	assert.equal(ctx.staging.count, 0);
	assert.deepEqual(blocked, ["Daily/Idea.md"]);
});

test("runNativeTool: an unknown tool name returns an error object", async () => {
	const { vault } = makeVault();
	const r = await runNativeTool("delete_everything", {}, makeCtx(vault));
	assert.equal(r.error, "Unknown tool delete_everything.");
	assert.equal(r.text, undefined);
});

test("parseSince: named ranges, relative offsets and ISO dates", () => {
	const wed = new Date(2026, 11, 9, 12, 0); // Wednesday
	assert.equal(parseSince("today", NOW), new Date(2026, 11, 5).getTime());
	assert.equal(parseSince("yesterday", NOW), new Date(2026, 11, 4).getTime());
	assert.equal(parseSince("this week", wed), new Date(2026, 11, 7).getTime(), "week starts on Monday");
	assert.equal(parseSince("this week", new Date(2026, 11, 6, 12)), new Date(2026, 10, 30).getTime(), "Sunday belongs to the week that started the Monday before");
	assert.equal(parseSince("7d", NOW), NOW.getTime() - 7 * 86400000);
	assert.equal(parseSince("24h", NOW), NOW.getTime() - 24 * 3600000);
	assert.equal(parseSince("2026-12-01", NOW), new Date(2026, 11, 1).getTime(), "dates are local midnight");
	assert.equal(parseSince("blah blah", NOW), null);
});

test("parseSince: ISO date-times are accepted; bare numbers and week names are still refused", () => {
	assert.equal(parseSince("2026-12-01T09:00", NOW), new Date(2026, 11, 1, 9, 0).getTime(), "no offset means local time");
	assert.equal(parseSince("2026-12-01T09:00:00Z", NOW), Date.UTC(2026, 11, 1, 9, 0), "Z means UTC");
	assert.equal(parseSince("2026-12-01T09:00:00+02:00", NOW), Date.UTC(2026, 11, 1, 7, 0), "explicit offset");
	assert.equal(parseSince("2026-13-01T09:00", NOW), null, "invalid month");
	assert.equal(parseSince("42", NOW), null, "bare number");
	assert.equal(parseSince("week 49", NOW), null, "week number");
});

test("read_note: a leading '/' or './' is accepted, and duplicate slashes collapse", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	for (const p of ["/Inbox/Idea.md", "./Inbox/Idea.md", "Inbox//Idea.md"]) {
		const r = await runNativeTool("read_note", { path: p }, ctx);
		assert.ok(r.text, `${p}: ${r.error}`);
		assert.match(r.text!, /^Note "Inbox\/Idea\.md"/);
	}
});

test("paths: '..' inside a path and dot-or-space-only segments are refused as Invalid path", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const bad = ["Inbox/../Journal/x.md", "Inbox/.. /x.md", "Inbox/. /x.md", "Inbox/.../x.md", "Inbox/ /x.md"];
	for (const p of bad) {
		const r = await runNativeTool("read_note", { path: p }, ctx);
		assert.ok(r.error?.startsWith("Invalid path"), `${JSON.stringify(p)}: ${r.error ?? r.text}`);
		assert.equal(r.text, undefined);
	}
	const edit = await runNativeTool("propose_edit", { path: "/Inbox/../Journal/x.md", content: "x" }, ctx);
	assert.ok(edit.error?.startsWith("Invalid path"), edit.error);
});

// ---------------------------------------------------------------- staging

test("StagingSession.finalize returns null when the run changed nothing", async () => {
	const { vault, dir } = makeVault();
	const session = makeCtx(vault).staging;
	assert.equal(await session.finalize({ summary: "", durationMs: 1000, status: "done" }), null);
	assert.equal(fs.existsSync(path.join(dir, ...session.root.split("/"), ".manifest.json")), false);
});

test("StagingSession.finalize writes a pending manifest and a _changes.md note for reviewed changes", async () => {
	const { vault } = makeVault();
	const session = makeCtx(vault).staging;
	await session.proposeEdit("Projects/Garden.md", "# Garden\n\nChanged.\n", "tidy up");
	await session.createDraft("Inbox/Draft.md", "# Draft\n", "new idea");
	const manifest = await session.finalize({ summary: "Tidied the garden.", model: "ollama/qwen3:8b", durationMs: 42000, status: "completed" });
	assert.ok(manifest);
	assert.equal(manifest.status, "pending");

	const onDisk = JSON.parse((await vault.readHidden(`${session.root}/.manifest.json`)) ?? "null");
	assert.equal(onDisk.version, 1);
	assert.equal(onDisk.status, "pending");
	assert.equal(onDisk.agent, "digest");
	assert.equal(onDisk.changes.length, 2);
	assert.deepEqual(onDisk.changes.map((c: { path: string }) => c.path).sort(), ["Inbox/Draft.md", "Projects/Garden.md"]);

	const note = (await vault.readHidden(`${session.root}/_changes.md`)) ?? "";
	assert.match(note, /agent: "digest"/);
	assert.match(note, /status: pending review/);
	assert.match(note, /Tidied the garden\./);
	assert.match(note, /`Projects\/Garden\.md`/);
	assert.doesNotMatch(note, /\[\[Projects\/Garden/, "the user's note is not wikilinked");
	assert.match(note, /tidy up/);
	assert.match(note, /\*\*New note\*\* `Inbox\/Draft\.md`/);
});

test("StagingSession.finalize with auto-drafts writes the draft into the vault and marks it applied", async () => {
	const { vault, dir } = makeVault();
	const session = makeCtx(vault, true).staging;
	await session.createDraft("Inbox/Auto.md", "# Auto\nbody\n", "auto");
	const manifest = await session.finalize({ summary: "", durationMs: 1000, status: "completed" });
	assert.ok(manifest);
	assert.equal(manifest.status, "applied");
	assert.equal(manifest.changes[0].applied, true);
	assert.equal(fs.readFileSync(path.join(dir, "Inbox", "Auto.md"), "utf8"), "# Auto\nbody\n");
	const note = (await vault.readHidden(`${session.root}/_changes.md`)) ?? "";
	assert.match(note, /already created/);
	assert.match(note, /status: applied/);
});

test("renderChangesNote: lists each change with its kind and the agent name", () => {
	const text = renderChangesNote(
		{
			version: 1,
			runId: "r",
			agent: "digest",
			agentPath: "Agents/digest.md",
			createdAt: "",
			summary: "",
			status: "pending",
			changes: [
				{ kind: "move", path: "Inbox/A.md", to: "Projects/A.md", reason: "", added: 0, removed: 0 },
				{ kind: "edit", path: "Projects/B.md", staged: "Agents/Staged/x/Projects/B.md", reason: "", added: 3, removed: 1 },
			],
		},
		5000,
		"completed",
	);
	assert.match(text, /agent: "digest"/);
	assert.match(text, /\*\*Move\*\* `Inbox\/A\.md` → `Projects\/A\.md`/);
	assert.match(text, /\*\*Edit\*\* `Projects\/B\.md`: \+3 −1 lines/);
});

test("staging: a pipeline step's manifest stores its pipeline, and _changes.md names the part as plain text", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pipeline-stage-"));
	tmpDirs.push(dir);
	fs.mkdirSync(path.join(dir, "Projects"), { recursive: true });
	fs.writeFileSync(path.join(dir, "Projects", "Garden.md"), "# Garden\n");
	const vault = new NodeVault(dir, parseYaml);
	const pipeline = { name: "Weekly", step: 2, of: 3 };

	// Set at construction, as runAgent does.
	const step = new StagingSession(vault, "Agents/Staged", "run-p", "Draft", "Agents/Draft.md", NOW, false, pipeline);
	await step.proposeEdit("Projects/Garden.md", "# Garden\n\nNew.\n", "tidy");
	const m = await step.finalize({ summary: "ok", durationMs: 1000, status: "completed" });
	assert.deepEqual(m?.pipeline, pipeline);
	const saved = JSON.parse(fs.readFileSync(path.join(dir, ...step.root.split("/"), ".manifest.json"), "utf8"));
	assert.deepEqual(saved.pipeline, pipeline);
	const note = fs.readFileSync(path.join(dir, ...step.root.split("/"), "_changes.md"), "utf8");
	assert.match(note, /# Draft: 1 change to review\n\nPart of pipeline Weekly \(step 2 of 3\)\n\nRun completed in 1s/);
	assert.doesNotMatch(note, /\[\[Weekly/, "the pipeline is named as text, not a link");

	// Set at finalize instead.
	const later = new StagingSession(vault, "Agents/Staged", "run-q", "Draft", "Agents/Draft.md", NOW);
	await later.proposeEdit("Projects/Garden.md", "# Garden\n\nLater.\n", "tidy");
	const q = await later.finalize({ summary: "", durationMs: 1000, status: "completed", pipeline });
	assert.deepEqual(q?.pipeline, pipeline);

	// An ordinary run has no pipeline field and no line about one.
	const plain = new StagingSession(vault, "Agents/Staged", "run-r", "Draft", "Agents/Draft.md", NOW);
	await plain.proposeEdit("Projects/Garden.md", "# Garden\n\nPlain.\n", "tidy");
	const r = await plain.finalize({ summary: "", durationMs: 1000, status: "completed" });
	assert.equal("pipeline" in (r ?? {}), false);
	assert.doesNotMatch(fs.readFileSync(path.join(dir, ...plain.root.split("/"), "_changes.md"), "utf8"), /Part of pipeline/);
});

test("lineCounts: counts added and removed lines", () => {
	assert.deepEqual(lineCounts("a\nb\nc\n", "a\nc\nd\ne\n"), { added: 2, removed: 1 });
	assert.deepEqual(lineCounts("same\n", "same\n"), { added: 0, removed: 0 });
	assert.deepEqual(lineCounts("", "x\ny\n"), { added: 2, removed: 0 });
});

test("sha256 and stagingFolderName are stable", () => {
	assert.equal(sha256(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
	assert.notEqual(sha256("a"), sha256("b"));
	assert.equal(stagingFolderName(NOW, "digest"), "2026-12-05 1830 digest");
});

test("read_note: an agent can read back a draft it just created in this run", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const created = await runNativeTool("create_draft", { path: "Inbox/Fresh.md", content: "# Fresh\nfirst version\n" }, ctx);
	assert.ok(created.text, created.error);
	const r = await runNativeTool("read_note", { path: "Inbox/Fresh.md" }, ctx);
	assert.ok(r.text, r.error);
	assert.match(r.text!, /first version/);
});

test("read_note: a bare note name still resolves to the real note after an edit is staged", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const edited = await runNativeTool("propose_edit", { path: "Projects/Garden.md", content: "# Garden\n\nStaged text.\n" }, ctx);
	assert.ok(edited.text, edited.error);
	const r = await runNativeTool("read_note", { path: "Garden" }, ctx);
	assert.ok(r.text, r.error);
	assert.match(r.text!, /^Note "Projects\/Garden\.md" \(\d+ characters, your staged version\):/);
	assert.match(r.text!, /Staged text\./);
});

// ---------------------------------------------------------------- boundary, notes, globs, fixes

/** A vault in a fresh temp folder with the given files. */
function vaultWith(files: Record<string, string>): { dir: string; vault: NodeVault } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agents-"));
	tmpDirs.push(dir);
	for (const [rel, text] of Object.entries(files)) {
		const abs = path.join(dir, ...rel.split("/"));
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, text);
	}
	return { dir, vault: new NodeVault(dir, parseYaml, (p) => isHidden(p, POLICY)) };
}

/** Policy that can read the whole vault except the listed folders. */
const OPEN: RunPolicy = { reads: null, writes: ["Inbox"], exclude: ["Journal", "Private notes"], hidden: ["Agents"] };

test("normalizeVaultPath: no-break spaces, NFC, trailing dots and spaces, and ../ resolve like the vault", () => {
	assert.equal(normalizeVaultPath("Private notes/diary.md"), "Private notes/diary.md");
	assert.equal(normalizeVaultPath("Private notes/diary.md"), "Private notes/diary.md");
	assert.equal(normalizeVaultPath("Journal./x.md"), "Journal/x.md");
	assert.equal(normalizeVaultPath("Journal . /x.md"), "Journal/x.md");
	assert.equal(normalizeVaultPath("Café/x.md"), "Café/x.md");
	assert.equal(normalizeVaultPath("Inbox/../Journal/Private.md"), "Journal/Private.md");
	assert.equal(normalizeVaultPath("../../x.md"), "x.md");
});

test("boundary: a no-break space, a trailing dot, or ../ can't open an excluded note", async () => {
	const { vault } = vaultWith({
		"Private notes/diary.md": "# Diary\nsecret\n",
		"Journal/Private.md": "# Private\n",
		"Inbox/ok.md": "# OK\n",
	});
	const ctx = makeCtx(vault);
	ctx.policy = OPEN;
	for (const p of ["Private notes/diary.md", "Private notes/diary.md", "Journal./Private.md"]) {
		const r = await runNativeTool("read_note", { path: p }, ctx);
		assert.ok(r.error?.endsWith("that this agent can read."), `${JSON.stringify(p)}: ${r.error ?? r.text}`);
		assert.equal(r.text, undefined);
	}
	// ".." is refused outright rather than collapsed into a path that might be readable.
	const dotdot = await runNativeTool("read_note", { path: "Inbox/../Journal/Private.md" }, ctx);
	assert.equal(dotdot.error, 'Invalid path "Inbox/../Journal/Private.md".');
	const ok = await runNativeTool("read_note", { path: "Inbox/ok.md" }, ctx);
	assert.ok(ok.text, ok.error);
});

test("boundary: an edit to an excluded note via a no-break space is refused and stages nothing", async () => {
	const { vault } = vaultWith({ "Private notes/diary.md": "# Diary\n", "Inbox/a.md": "# A\n" });
	const ctx = makeCtx(vault);
	ctx.policy = { ...OPEN, writes: ["Inbox", "Private notes"] };
	const r = await runNativeTool("propose_edit", { path: "Private notes/diary.md", content: "changed\n" }, ctx);
	assert.equal(r.error, 'No note at "Private notes/diary.md". To make a new note, use create_draft.');
	assert.equal(ctx.staging.count, 0);
});

test("notes only: read, metadata, edit and move refuse non-Markdown files", async () => {
	const { vault } = vaultWith({ "Inbox/pic.png": "not really a png", "Inbox/a.md": "# A\n" });
	const ctx = makeCtx(vault);
	const read = await runNativeTool("read_note", { path: "Inbox/pic.png" }, ctx);
	assert.equal(read.error, "Only Markdown notes can be read.");
	const meta = await runNativeTool("read_metadata", { path: "Inbox/pic.png" }, ctx);
	assert.equal(meta.error, "Only Markdown notes can be read.");
	const edit = await runNativeTool("propose_edit", { path: "Inbox/pic.png", content: "x" }, ctx);
	assert.equal(edit.error, "Only Markdown notes can be changed.");
	const move = await runNativeTool("propose_move", { from: "Inbox/pic.png", to: "Projects/pic.png" }, ctx);
	assert.equal(move.error, "Only Markdown notes can be changed.");
	assert.equal(ctx.staging.count, 0);
});

test("policy: exclude globs cover folder contents, and keep the old name and folder behaviour", () => {
	const p: RunPolicy = { reads: null, writes: [], exclude: ["Journal*", "Projects/*/private", "*.private.md"], hidden: [] };
	assert.equal(canRead("Journal 2024/x.md", p), false);
	assert.equal(canRead("Projects/A/private/x.md", p), false);
	assert.equal(canRead("Projects/A/private", p), false);
	assert.equal(canRead("Projects/A/public.md", p), true);
	assert.equal(canRead("Projects/private.md", p), true);
	assert.equal(canRead("Notes/a.private.md", p), false);
	assert.equal(canRead("Notes/a.md", p), true);
	assert.equal(canList("Projects/A/private", p), false);
});

test("resolveLink and read_note: a same-named note in the hidden staging mirror is never chosen", async () => {
	const { vault } = vaultWith({ "Projects/Dup.md": "# Real\n", "Agents/Staged/run/Projects/Dup.md": "# Staged copy\n", "Agents/Staged/run/Projects/Only.md": "# Only staged\n" });
	assert.equal(vault.resolveLink("Dup", ""), "Projects/Dup.md");
	assert.equal(vault.resolveLink("Only", ""), null);
	const ctx = makeCtx(vault);
	const r = await runNativeTool("read_note", { path: "Dup" }, ctx);
	assert.match(r.text!, /^Note "Projects\/Dup\.md"/);
	assert.match(r.text!, /# Real/);
	const none = await runNativeTool("read_note", { path: "Only" }, ctx);
	assert.ok(none.error?.startsWith('No note "Only"'), none.error);
});

test("a note created this run can be read and then edited", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const created = await runNativeTool("create_draft", { path: "Inbox/Fresh.md", content: "# Fresh\nfirst\n" }, ctx);
	assert.ok(created.text, created.error);
	const edited = await runNativeTool("propose_edit", { path: "Inbox/Fresh.md", edits: [{ find: "first", replace: "second" }] }, ctx);
	assert.ok(edited.text, edited.error);
	assert.match(await vault.readHidden(`${ctx.staging.root}/Inbox/Fresh.md`) ?? "", /second/);
});

test("propose_edit on a missing note says to use create_draft", async () => {
	const { vault } = makeVault();
	const r = await runNativeTool("propose_edit", { path: "Inbox/Nope.md", content: "x" }, makeCtx(vault));
	assert.equal(r.error, 'No note at "Inbox/Nope.md". To make a new note, use create_draft.');
});

test("propose_edit with content refuses a note longer than read_note shows", async () => {
	const { vault, dir } = makeVault();
	fs.writeFileSync(path.join(dir, "Inbox", "Long.md"), "# Long\n" + "x".repeat(13000));
	const ctx = makeCtx(vault);
	const full = await runNativeTool("propose_edit", { path: "Inbox/Long.md", content: "# Short\n" }, ctx);
	assert.equal(full.error, "This note is longer than read_note shows; use `edits` (find/replace) instead of `content`.");
	const partial = await runNativeTool("propose_edit", { path: "Inbox/Long.md", edits: [{ find: "# Long", replace: "# Longer" }] }, ctx);
	assert.ok(partial.text, partial.error);
});

test("propose_edit edits: $&, $' and $$ in the replacement are literal text", async () => {
	const { vault, dir } = makeVault();
	const ctx = makeCtx(vault);
	const r = await runNativeTool("propose_edit", { path: "Projects/Garden.md", edits: [{ find: "Status: seedling", replace: "Status: $& and $$ and $'" }] }, ctx);
	assert.ok(r.text, r.error);
	const staged = await vault.readHidden(`${ctx.staging.root}/Projects/Garden.md`);
	assert.ok(staged?.includes("Status: $& and $$ and $'\n"), staged);
	assert.ok(fs.readFileSync(path.join(dir, "Projects", "Garden.md"), "utf8").includes("Status: seedling"));
});

test("search_notes: snippets keep the note's original casing", async () => {
	const { vault } = vaultWith({ "Projects/Camp.md": "# Trip\n\nWe pack the CAMPFIRE kit early.\n" });
	const r = await runNativeTool("search_notes", { query: "campfire" }, makeCtx(vault));
	assert.ok(r.text, r.error);
	assert.match(r.text!, /CAMPFIRE kit/);
	assert.doesNotMatch(r.text!, /campfire kit/);
});

test("read_note header is a sentence, and copying it back into propose_edit is stripped", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const r = await runNativeTool("read_note", { path: "Projects/Garden.md" }, ctx);
	assert.match(r.text!, /^Note "Projects\/Garden\.md" \(\d+ characters\):\n\n/);
	const copied = await runNativeTool("propose_edit", { path: "Projects/Garden.md", content: `Note "Projects/Garden.md" (12 characters):\n\n# Garden\n\nFresh\n` }, ctx);
	assert.ok(copied.text, copied.error);
	assert.equal(await vault.readHidden(`${ctx.staging.root}/Projects/Garden.md`), "# Garden\n\nFresh\n");
	const titled = await runNativeTool("propose_edit", { path: "Projects/Old.md", content: "# Projects/Old.md\n\nBody\n" }, ctx);
	assert.ok(titled.text, titled.error);
	assert.equal(await vault.readHidden(`${ctx.staging.root}/Projects/Old.md`), "Body\n");
});

test("propose_move: a destination that isn't a .md path is a folder that keeps the file name", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const r = await runNativeTool("propose_move", { from: "Inbox/Idea.md", to: "Projects/Archive" }, ctx);
	assert.equal(r.text, "Staged a move: Inbox/Idea.md → Projects/Archive/Idea.md. The plugin applies it or sends it to review according to permissions.");
	assert.equal(ctx.staging.list()[0].to, "Projects/Archive/Idea.md");
});

test("list_folder: a hidden or excluded folder gets the same refusal whether or not it exists", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	for (const [real, missing] of [
		["Agents", "Agents/Nope"],
		["Journal", "Journal/Nope"],
	]) {
		const a = await runNativeTool("list_folder", { path: real }, ctx);
		const b = await runNativeTool("list_folder", { path: missing }, ctx);
		assert.match(a.error ?? "", /is outside what this agent may read\.$/);
		assert.match(b.error ?? "", /is outside what this agent may read\.$/);
		assert.equal(b.error, `"${missing}" is outside what this agent may read.`);
	}
});

test("write tools: two edits to the same note in parallel both survive", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const [a, b] = await Promise.all([
		runNativeTool("propose_edit", { path: "Projects/Garden.md", edits: [{ find: "Status: seedling", replace: "Status: growing" }] }, ctx),
		runNativeTool("propose_edit", { path: "Projects/Garden.md", edits: [{ find: "Notes on the garden", replace: "Notes on the orchard" }] }, ctx),
	]);
	assert.ok(a.text, a.error);
	assert.ok(b.text, b.error);
	const staged = (await vault.readHidden(`${ctx.staging.root}/Projects/Garden.md`)) ?? "";
	assert.match(staged, /Status: growing/);
	assert.match(staged, /Notes on the orchard/);
});

test("tool allow-list: a tool outside ctx.tools is refused", async () => {
	const { vault } = makeVault();
	const ctx: ToolContext = { ...makeCtx(vault), tools: ["search_notes"] };
	const refused = await runNativeTool("read_note", { path: "Inbox/Idea.md" }, ctx);
	assert.equal(refused.error, "This agent doesn't have the read_note tool.");
	const allowed = await runNativeTool("search_notes", { query: "garden" }, ctx);
	assert.ok(allowed.text, allowed.error);
});

// ---------------------------------------------------------------- review fixes

test("policy: a plain exclude entry also hides the note of that name, not other folders' notes", () => {
	const p: RunPolicy = { reads: null, writes: [], exclude: ["Passwords", "Folder/Secrets"], hidden: [] };
	assert.equal(canRead("Passwords.md", p), false);
	assert.equal(canRead("Folder/Passwords.md", p), true);
	assert.equal(canRead("Folder/Secrets.md", p), false);
	assert.equal(canRead("Folder/Secrets/x.md", p), false);
	assert.equal(canRead("Other/Secrets.md", p), true);
	assert.equal(canList("Folder", p), true);
});

test("exclude by note name: read_note and search_notes never reveal Passwords.md", async () => {
	const { vault } = vaultWith({ "Inbox/Passwords.md": "# Passwords\nhunter2\n", "Inbox/a.md": "# A\n" });
	const ctx = makeCtx(vault);
	ctx.policy = { ...OPEN, reads: ["Inbox"], exclude: ["Inbox/Passwords"] };
	const r = await runNativeTool("read_note", { path: "Inbox/Passwords" }, ctx);
	assert.equal(r.error, 'No note "Inbox/Passwords" that this agent can read.');
	const s = await runNativeTool("search_notes", { query: "hunter2" }, ctx);
	assert.equal(s.text, 'No notes match "hunter2".');
});

test("unreadable notes are missing: a note outside reads gives the same message as no note", async () => {
	const { vault } = vaultWith({ "Archive/Secret Plan.md": "# Plan\n", "Inbox/a.md": "# A\n" });
	const ctx = makeCtx(vault);
	const byName = await runNativeTool("read_note", { path: "Secret Plan" }, ctx);
	const missing = await runNativeTool("read_note", { path: "Nothing Here" }, ctx);
	const exact = await runNativeTool("read_note", { path: "Archive/Secret Plan.md" }, ctx);
	assert.equal(byName.error, 'No note "Secret Plan" that this agent can read.');
	assert.equal(missing.error, 'No note "Nothing Here" that this agent can read.');
	assert.equal(exact.error, 'No note "Archive/Secret Plan.md" that this agent can read.');
	assert.equal(byName.text, undefined);
	assert.doesNotMatch(byName.error!, /Archive/);
});

test("unreadable notes are skipped when a readable note has the same name", async () => {
	const { vault } = vaultWith({ "Archive/Plan.md": "# Old\n", "Inbox/Plan.md": "# New\n" });
	const r = await runNativeTool("read_note", { path: "Plan" }, makeCtx(vault));
	assert.ok(r.text, r.error);
	assert.match(r.text!, /^Note "Inbox\/Plan\.md"/);
	assert.doesNotMatch(r.text!, /# Old/);
});

test("the run's own draft is readable and editable even when its folder is outside reads", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault); // reads Inbox, Projects, Daily; output Reports/Out.md
	const created = await runNativeTool("create_draft", { path: "Reports/Out.md", content: "# Report\nfirst\n" }, ctx);
	assert.ok(created.text, created.error);
	const read = await runNativeTool("read_note", { path: "Reports/Out.md" }, ctx);
	assert.ok(read.text, read.error);
	assert.match(read.text!, /first/);
	const edited = await runNativeTool("propose_edit", { path: "Reports/Out.md", edits: [{ find: "first", replace: "second" }] }, ctx);
	assert.ok(edited.text, edited.error);
	assert.match((await vault.readHidden(`${ctx.staging.root}/Reports/Out.md`)) ?? "", /second/);
});

test("create_draft on the declared output stages a replacement when the note already exists", async () => {
	const { vault, dir } = makeVault();
	fs.mkdirSync(path.join(dir, "Reports"), { recursive: true });
	fs.writeFileSync(path.join(dir, "Reports", "Out.md"), "# Yesterday\n");
	const ctx = makeCtx(vault);
	const r = await runNativeTool("create_draft", { path: "reports/Out", content: "# Today\n", reason: "daily" }, ctx);
	assert.ok(r.text, r.error);
	// Reports is excluded here, so the agent can't read the old note: no line counts or other content-derived info.
	assert.equal(r.text, 'Staged a replacement of "Reports/Out.md" for review.');
	assert.equal(ctx.staging.list()[0].kind, "edit");
	assert.equal(ctx.staging.list()[0].path, "Reports/Out.md");
	assert.equal(fs.readFileSync(path.join(dir, "Reports", "Out.md"), "utf8"), "# Yesterday\n", "the real note is untouched until applied");
	assert.equal(await vault.readHidden(`${ctx.staging.root}/Reports/Out.md`), "# Today\n");
	// Other existing notes still get the refusal.
	const other = await runNativeTool("create_draft", { path: "Projects/Garden.md", content: "x" }, ctx);
	assert.ok(other.error?.includes("already exists"), other.error);
});

test("tools: create_draft on the declared output inside an excluded folder succeeds; older notes there stay unreadable", async () => {
	const { vault } = vaultWith({ "Reports/2026-12-04 Daily summary.md": "# Yesterday\nold report text\n", "Inbox/a.md": "# A\n" });
	const ctx = makeCtx(vault);
	ctx.policy = { reads: ["Inbox"], writes: ["Inbox"], exclude: ["Journal", "Reports"], hidden: ["Agents"], output: "Reports/2026-12-05 Daily summary.md" };
	const created = await runNativeTool("create_draft", { path: "Reports/2026-12-05 Daily summary.md", content: "# Today\n" }, ctx);
	assert.ok(created.text, created.error);
	assert.match(created.text!, /Staged a new note Reports\/2026-12-05 Daily summary\.md/);
	assert.equal(ctx.staging.list()[0].path, "Reports/2026-12-05 Daily summary.md");

	const older = await runNativeTool("read_note", { path: "Reports/2026-12-04 Daily summary.md" }, ctx);
	assert.equal(older.error, 'No note "Reports/2026-12-04 Daily summary.md" that this agent can read.');
	assert.equal(older.text, undefined);
	const other = await runNativeTool("create_draft", { path: "Reports/Other.md", content: "x" }, ctx);
	assert.ok(other.error?.includes("may not create"), other.error);
});

test("drainWrites waits for queued writes and never rejects", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	await drainWrites(ctx); // nothing queued
	const edit = runNativeTool("propose_edit", { path: "Projects/Garden.md", edits: [{ find: "Status: seedling", replace: "Status: growing" }] }, ctx);
	const draft = runNativeTool("create_draft", { path: "Inbox/Drain.md", content: "# Drain\n" }, ctx);
	await drainWrites(ctx);
	assert.equal(ctx.staging.count, 2);
	assert.ok((await edit).text);
	assert.ok((await draft).text);
	const failed = await runNativeTool("propose_edit", { path: "Projects/Garden.md", edits: [{ find: "no such text", replace: "x" }] }, ctx);
	assert.ok(failed.error);
	await assert.doesNotReject(drainWrites(ctx));
});

test("paths with blank or dots-only segments, and '..', are refused before they are collapsed", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	for (const p of ["Inbox/.. /x.md", "Inbox/ . /x.md", "Inbox/../x.md", "Inbox/./x.md", "Inbox/   /x.md", "../Inbox/x.md"]) {
		const r = await runNativeTool("read_note", { path: p }, ctx);
		assert.equal(r.error, `Invalid path "${p}".`, p);
		const c = await runNativeTool("create_draft", { path: p, content: "x" }, ctx);
		assert.equal(c.error, `Invalid path "${p}".`, p);
	}
	const from = await runNativeTool("propose_move", { from: "Inbox/../Inbox/Idea.md", to: "Projects" }, ctx);
	assert.equal(from.error, 'Invalid path "Inbox/../Inbox/Idea.md".');
	const to = await runNativeTool("propose_move", { from: "Inbox/Idea.md", to: "Projects/ . /" }, ctx);
	assert.equal(to.error, 'Invalid path "Projects/ . /".');
	const list = await runNativeTool("list_folder", { path: "Inbox/.." }, ctx);
	assert.equal(list.error, 'Invalid path "Inbox/..".');
	assert.equal(ctx.staging.count, 0);
});

test("folder names use the vault's casing, and a refusal doesn't reveal a folder's casing", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const list = await runNativeTool("list_folder", { path: "inbox" }, ctx);
	assert.ok(list.text, list.error);
	assert.match(list.text!, /^Inbox:/);
	assert.match(list.text!, /- Inbox\/Idea\.md/);
	const draft = await runNativeTool("create_draft", { path: "inbox/New idea", content: "# New\n" }, ctx);
	assert.match(draft.text ?? "", /Staged a new note Inbox\/New idea\.md/);
	assert.equal(ctx.staging.list()[0].path, "Inbox/New idea.md");
	const move = await runNativeTool("propose_move", { from: "Inbox/Idea.md", to: "projects/" }, ctx);
	assert.equal(move.text, "Staged a move: Inbox/Idea.md → Projects/Idea.md. The plugin applies it or sends it to review according to permissions.");
	const hidden = await runNativeTool("list_folder", { path: "JOURNAL" }, ctx);
	assert.equal(hidden.error, '"JOURNAL" is outside what this agent may read.');
});

test("search_notes open_tasks lists open task lines from readable notes, with query and changed_since", async () => {
	const { vault, dir } = vaultWith({
		"Inbox/todo.md": "# Todo\n- [ ] buy seeds\n- [x] done thing\n  - [ ] water beds\n* [ ] call Ana\n",
		"Projects/plan.md": "- [ ] Seeds order for garden\n",
		"Journal/diary.md": "- [ ] secret task\n",
		"Agents/hidden.md": "- [ ] hidden task\n",
	});
	const ctx = makeCtx(vault);
	const all = await runNativeTool("search_notes", { open_tasks: true }, ctx);
	assert.equal(all.text, ["- Inbox/todo.md: buy seeds", "- Inbox/todo.md: water beds", "- Inbox/todo.md: call Ana", "- Projects/plan.md: Seeds order for garden"].join("\n"));

	const q = await runNativeTool("search_notes", { open_tasks: true, query: "SEEDS" }, ctx);
	assert.equal(q.text, "- Inbox/todo.md: buy seeds\n- Projects/plan.md: Seeds order for garden");
	const none = await runNativeTool("search_notes", { open_tasks: true, query: "zzz" }, ctx);
	assert.equal(none.text, 'No open tasks match "zzz".');

	// Only the Inbox note changed today; the older Projects note drops out.
	const old = new Date(2026, 10, 20, 9);
	fs.utimesSync(path.join(dir, "Projects", "plan.md"), old, old);
	const recent = await runNativeTool("search_notes", { open_tasks: true, changed_since: "today" }, ctx);
	assert.equal(recent.text, "- Inbox/todo.md: buy seeds\n- Inbox/todo.md: water beds\n- Inbox/todo.md: call Ana");
});

test("search_notes open_tasks caps the list at 100 lines and says how many more", async () => {
	const body = Array.from({ length: 120 }, (_, i) => `- [ ] task ${i}`).join("\n");
	const { vault } = vaultWith({ "Inbox/many.md": `${body}\n` });
	const r = await runNativeTool("search_notes", { open_tasks: true }, makeCtx(vault));
	assert.ok(r.text, r.error);
	const out = r.text!.split("\n");
	assert.equal(out.length, 101);
	assert.equal(out[0], "- Inbox/many.md: task 0");
	assert.equal(out[100], "…(20 more)");
});

test("parseSince: the accepted forms, with dates as local midnight", () => {
	const wed = new Date(2026, 11, 9, 12, 0);
	assert.equal(parseSince("last week", wed), new Date(2026, 10, 30).getTime(), "the Monday before the previous week");
	assert.equal(parseSince("24 hours", NOW), NOW.getTime() - 24 * 3600000);
	assert.equal(parseSince("3h", NOW), NOW.getTime() - 3 * 3600000);
	assert.equal(parseSince("1 hour", NOW), NOW.getTime() - 3600000);
	assert.equal(parseSince("2 days", NOW), NOW.getTime() - 2 * 86400000);
	assert.equal(parseSince("2d", NOW), NOW.getTime() - 2 * 86400000);
	assert.equal(parseSince("2 weeks", NOW), NOW.getTime() - 14 * 86400000);
	assert.equal(parseSince("2w", NOW), NOW.getTime() - 14 * 86400000);
	assert.equal(parseSince("1 week", NOW), NOW.getTime() - 7 * 86400000);
	assert.equal(parseSince("yesterday", NOW), new Date(2026, 11, 4).getTime());
	for (const bad of ["49", "week 49", "2026-13-01", "2026-02-30", "last month", "soon"]) assert.equal(parseSince(bad, NOW), null, bad);
});

test("search_notes changed_since: bare numbers and week numbers are refused, listing the accepted forms", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	for (const bad of ["49", "week 49"]) {
		const r = await runNativeTool("search_notes", { query: "garden", changed_since: bad }, ctx);
		assert.equal(r.error, `Can't read changed_since "${bad}". Use one of: today, yesterday, this week, last week, 7 days, 24 hours, 2 weeks, or a date as YYYY-MM-DD.`);
	}
});

// ---------------------------------------------------------------- review fixes

test("paths: a Windows 8.3 short name is refused, so it can't open an excluded folder", async () => {
	const { vault } = vaultWith({ "Notes/Private stuff/a.md": "# Secret\n", "Notes/Open.md": "# Open\n" });
	const ctx = makeCtx(vault);
	ctx.policy = { reads: null, writes: [], exclude: ["Notes/Private stuff"], hidden: [] };
	const r = await runNativeTool("read_note", { path: "Notes/PRIVAT~1/a.md" }, ctx);
	assert.equal(r.error, 'Invalid path "Notes/PRIVAT~1/a.md".');
	assert.equal(r.text, undefined);
});

test("describePolicy: with no writes it says existing notes can't change, and leaves out excludes that cover the output", () => {
	const noWrites: RunPolicy = { reads: ["Inbox"], writes: [], exclude: ["Journal", "Reports"], hidden: [], output: "Reports/X.md" };
	assert.equal(describePolicy(noWrites), "You can read Inbox/. You can create Reports/X.md. Never touch: Journal.");
	const readOnly: RunPolicy = { reads: ["Inbox"], writes: [], exclude: ["Journal"], hidden: [] };
	assert.equal(describePolicy(readOnly), "You can read Inbox/. You can't change existing notes. Never touch: Journal.");
	const withWrites: RunPolicy = { reads: ["Inbox"], writes: ["Inbox"], exclude: ["Journal", "Reports"], hidden: [], output: "Reports/X.md" };
	assert.equal(describePolicy(withWrites), "You can read Inbox/. You can propose changes in Inbox/ and create Reports/X.md. Never touch: Journal.");
	assert.doesNotMatch(describePolicy(noWrites), /nothing/);
});

test("create_draft: a note the agent may write but not read gets the unwritable refusal, not 'already exists'", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	ctx.policy = { ...POLICY, reads: ["Projects"] }; // Inbox is writable but not readable
	const r = await runNativeTool("create_draft", { path: "Inbox/Idea.md", content: "# Other\n" }, ctx);
	assert.equal(r.error, 'This agent may not create "Inbox/Idea.md". It may only change notes in Inbox/, Projects/ (and create Reports/Out.md).');
	assert.equal(ctx.staging.count, 0);
});

test("propose_move: a destination the agent may write but not read gets the unwritable refusal", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	ctx.policy = { ...POLICY, reads: ["Projects"] };
	const r = await runNativeTool("propose_move", { from: "Projects/Old.md", to: "Inbox/Idea.md" }, ctx);
	assert.equal(r.error, 'This agent may not move a note to "Inbox/Idea.md". It may only change notes in Inbox/, Projects/ (and create Reports/Out.md).');
	assert.equal(ctx.staging.count, 0);
});

test("create_draft on an unreadable output: the reply has no line counts; a readable output keeps them", async () => {
	const { vault, dir } = makeVault();
	fs.mkdirSync(path.join(dir, "Reports"), { recursive: true });
	fs.writeFileSync(path.join(dir, "Reports", "Out.md"), "# Yesterday\nsecret old text\n");
	const hidden = makeCtx(vault);
	const r = await runNativeTool("create_draft", { path: "Reports/Out.md", content: "# Today\n" }, hidden);
	assert.equal(r.text, 'Staged a replacement of "Reports/Out.md" for review.');
	assert.equal(await vault.readHidden(`${hidden.staging.root}/Reports/Out.md`), "# Today\n", "the replacement is still staged");

	const readable = makeCtx(vault);
	readable.policy = { ...POLICY, reads: [...POLICY.reads!, "Reports"] };
	const shown = await runNativeTool("create_draft", { path: "Reports/Out.md", content: "# Today\nmore\n" }, readable);
	assert.match(shown.text!, /^Staged a replacement for Reports\/Out\.md \(\+\d+ −\d+ lines\)/);
});

test("create_draft on the declared output uses the note's existing casing, so it replaces it", async () => {
	const { vault, dir } = makeVault();
	fs.mkdirSync(path.join(dir, "Reports"), { recursive: true });
	fs.writeFileSync(path.join(dir, "Reports", "out.md"), "# Old\n");
	const ctx = makeCtx(vault);
	const r = await runNativeTool("create_draft", { path: "Reports/OUT.md", content: "# New\n" }, ctx);
	assert.ok(r.text, r.error);
	assert.equal(ctx.staging.list().length, 1);
	assert.equal(ctx.staging.list()[0].path, "Reports/out.md");
	assert.equal(ctx.staging.list()[0].kind, "edit", "a replacement, not a second create");
});

test("create_draft after a pending edit on an auto-draft replaces the pending copy, not the vault", async () => {
	const { vault, dir } = makeVault();
	const ctx = makeCtx(vault, true); // auto-drafts: creates are written to the vault straight away
	const created = await runNativeTool("create_draft", { path: "Inbox/Auto.md", content: "# Auto\n" }, ctx);
	assert.equal(created.text, "Created Inbox/Auto.md.");
	const edited = await runNativeTool("propose_edit", { path: "Inbox/Auto.md", edits: [{ find: "Auto", replace: "Edited" }] }, ctx);
	assert.ok(edited.text, edited.error);
	const again = await runNativeTool("create_draft", { path: "Inbox/Auto.md", content: "# Replaced\n" }, ctx);
	assert.ok(again.text, again.error);
	assert.equal(fs.readFileSync(path.join(dir, "Inbox", "Auto.md"), "utf8"), "# Auto\n", "the vault note is untouched until the user applies the edit");
	assert.equal(await vault.readHidden(`${ctx.staging.root}/Inbox/Auto.md`), "# Replaced\n");
	const pendingEdits = ctx.staging.list().filter((c) => c.path === "Inbox/Auto.md" && !c.applied);
	assert.equal(pendingEdits.length, 1);
});

test("create_draft over a pending create replaces its draft", async () => {
	const { vault, dir } = makeVault();
	const ctx = makeCtx(vault);
	await runNativeTool("create_draft", { path: "Inbox/Draft.md", content: "# One\n" }, ctx);
	const r = await runNativeTool("create_draft", { path: "Inbox/Draft.md", content: "# Two\n" }, ctx);
	assert.match(r.text!, /^Staged a new note Inbox\/Draft\.md/);
	assert.equal(await vault.readHidden(`${ctx.staging.root}/Inbox/Draft.md`), "# Two\n");
	assert.equal(fs.existsSync(path.join(dir, "Inbox", "Draft.md")), false);
	assert.equal(ctx.staging.list().length, 1);
	assert.equal(ctx.staging.list()[0].kind, "create");
});

test("policy: the root note Agents.md is not hidden because the Agents folder is", () => {
	assert.equal(isHidden("Agents.md", POLICY), false);
	assert.equal(isHidden("Agents/digest.md", POLICY), true);
	assert.equal(canRead("Agents.md", { ...POLICY, reads: null }), true);
	assert.equal(canWrite("Agents.md", { ...POLICY, writes: ["Agents"] }), false, "a writes folder doesn't cover the root note of the same name");
});

test("parseSince: ISO date-times validate the calendar date like date-only values", () => {
	assert.equal(parseSince("2026-02-30T09:00", NOW), null, "no 30 February");
	assert.equal(parseSince("2026-04-31T00:00:00Z", NOW), null, "no 31 April");
	assert.equal(parseSince("2026-02-28T09:00", NOW), new Date(2026, 1, 28, 9, 0).getTime());
});

test("search_notes open_tasks: a limit caps the lines, long lines are cut to 200 characters, and open_tasks 'true' counts", async () => {
	const { vault } = vaultWith({ "Inbox/long.md": `- [ ] ${"x".repeat(300)}\n- [ ] short\n- [ ] third\n` });
	const ctx = makeCtx(vault);
	const r = await runNativeTool("search_notes", { open_tasks: "true", limit: 2 }, ctx);
	assert.ok(r.text, r.error);
	const out = r.text!.split("\n");
	assert.equal(out.length, 3);
	assert.equal(out[0].length, 200);
	assert.ok(out[0].endsWith("…"));
	assert.equal(out[1], "- Inbox/long.md: short");
	assert.equal(out[2], "…(1 more)");
});

test("create_draft over a pending edit: a note longer than read_note shows is refused, as propose_edit refuses it", async () => {
	const { vault, dir } = makeVault();
	fs.writeFileSync(path.join(dir, "Inbox", "Huge.md"), "# Huge\n" + "x".repeat(13000));
	const ctx = makeCtx(vault);
	const partial = await runNativeTool("propose_edit", { path: "Inbox/Huge.md", edits: [{ find: "# Huge", replace: "# Huger" }] }, ctx);
	assert.ok(partial.text, partial.error);
	const rewrite = await runNativeTool("create_draft", { path: "Inbox/Huge.md", content: "# Short\n" }, ctx);
	assert.equal(rewrite.error, "This note is longer than read_note shows; use `edits` (find/replace) instead of `content`.");
	assert.equal(rewrite.text, undefined);
	const kept = await vault.readHidden(`${ctx.staging.root}/Inbox/Huge.md`);
	assert.match(kept ?? "", /^# Huger\n/, "the staged edit is unchanged");
});

test("create_draft over a pending edit strips a copied read_note header", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const edited = await runNativeTool("propose_edit", { path: "Projects/Old.md", edits: [{ find: "Old project", replace: "Older project" }] }, ctx);
	assert.ok(edited.text, edited.error);
	const again = await runNativeTool("create_draft", { path: "Projects/Old.md", content: `Note "Projects/Old.md" (30 characters):\n\n# Older project\n` }, ctx);
	assert.ok(again.text, again.error);
	assert.equal(await vault.readHidden(`${ctx.staging.root}/Projects/Old.md`), "# Older project\n");
});

test("create_draft on the output: a second draft in other casing replaces the staged one, not a duplicate", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const first = await runNativeTool("create_draft", { path: "Reports/Out.md", content: "# One\n" }, ctx);
	assert.ok(first.text, first.error);
	const second = await runNativeTool("create_draft", { path: "reports/OUT.md", content: "# Two\n" }, ctx);
	assert.match(second.text ?? "", /^Staged a new note Reports\/Out\.md/);
	const changes = ctx.staging.list();
	assert.equal(changes.length, 1);
	assert.equal(changes[0].path, "Reports/Out.md");
	assert.equal(await vault.readHidden(`${ctx.staging.root}/Reports/Out.md`), "# Two\n");
});

test("read_note: a tilde in an ordinary name is fine, but an 8.3 short name segment is still refused", async () => {
	const { vault } = vaultWith({ "Inbox/Meeting ~2pm.md": "# Meeting\n\nBring slides.\n" });
	const ctx = makeCtx(vault);
	const ok = await runNativeTool("read_note", { path: "Inbox/Meeting ~2pm.md" }, ctx);
	assert.ok(ok.text, ok.error);
	assert.match(ok.text!, /# Meeting/);
	const short = await runNativeTool("read_note", { path: "Notes/PRIVAT~1/a.md" }, ctx);
	assert.equal(short.error, 'Invalid path "Notes/PRIVAT~1/a.md".');
	const longShort = await runNativeTool("read_note", { path: "Notes/LONGFI~1.MD" }, ctx);
	assert.equal(longShort.error, 'Invalid path "Notes/LONGFI~1.MD".');
	// Windows keeps a leading "~" from the long name in the short name.
	const tildeFolder = await runNativeTool("read_note", { path: "~SECRE~1/a.md" }, ctx);
	assert.equal(tildeFolder.error, 'Invalid path "~SECRE~1/a.md".');
	const tildeNote = await runNativeTool("read_note", { path: "Inbox/A~BLON~1.MD" }, ctx);
	assert.equal(tildeNote.error, 'Invalid path "Inbox/A~BLON~1.MD".');
});

// ---------------------------------------------------------------- path characters

test("paths: an existing note with a backtick in its name is listed and read; the characters are only refused for new names", async () => {
	const { dir, vault } = makeVault();
	fs.writeFileSync(path.join(dir, "Inbox", "Tips `code`.md"), "# Tips\n\nUse `npm test` first.\n");
	const ctx = makeCtx(vault);
	const list = await runNativeTool("list_folder", { path: "Inbox" }, ctx);
	assert.ok(list.text?.includes("Inbox/Tips `code`.md"), list.error ?? list.text);
	const read = await runNativeTool("read_note", { path: "Inbox/Tips `code`.md" }, ctx);
	assert.equal(read.error, undefined);
	assert.match(read.text ?? "", /Use `npm test` first\./);
});

test("paths: create_draft and propose_move refuse new names with an invalid character, and say which", async () => {
	const { vault } = makeVault();
	const ctx = makeCtx(vault);
	const colon = await runNativeTool("create_draft", { path: "Notes/Meeting: Q3.md", content: "# Q3\n" }, ctx);
	assert.equal(colon.error, 'Invalid path "Notes/Meeting: Q3.md": ":" isn\'t allowed in note names. Use "-" instead.');
	const question = await runNativeTool("create_draft", { path: "Inbox/What now?.md", content: "# Now\n" }, ctx);
	assert.equal(question.error, 'Invalid path "Inbox/What now?.md": "?" isn\'t allowed in note names. Use "-" instead.');
	const pipe = await runNativeTool("propose_move", { from: "Inbox/Idea.md", to: "Projects/a|b.md" }, ctx);
	assert.equal(pipe.error, 'Invalid path "Projects/a|b.md": "|" isn\'t allowed in note names. Use "-" instead.');
	assert.equal(ctx.staging.count, 0);
});
