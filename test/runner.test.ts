// Unit tests for the scheduled-agent runner and the RPC client's timeouts.
// Bundled with esbuild and run with `node --test` (see `npm test`).
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { parse as parseYaml } from "yaml";
import { parseAgentFile } from "../src/agents/agentFile";
import { buildTaskMessage, isOutputChange, pendingChanges, pinnedSpec, policyFor, PreviousStep, runAgent, RunHost } from "../src/agents/runner";
import { approvalPolicyIdentity, policyWithoutAgentFolder, canRead, canReadLinkedInstruction, canWrite, effectiveRunPolicy, pipelineHandoffAllowed, RunPolicy, VaultAgentPermissions } from "../src/agents/policy";
import { NodeVault } from "../src/agents/nodeVault";
import { sha256, StagingSession } from "../src/agents/staging";
import { applyAll } from "../src/agents/apply";
import { PiRpcClient, RpcTimeoutError } from "../src/rpc";
import type { ToolContext } from "../src/agents/tools";

/** Fixed "now" for every test: Saturday 5 December 2026, 18:30 local time. */
const NOW = new Date(2026, 11, 5, 18, 30);

const tmpDirs: string[] = [];
after(() => {
	for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function tmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-runner-"));
	tmpDirs.push(dir);
	return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
	for (const [rel, text] of Object.entries(files)) {
		const abs = path.join(root, ...rel.split("/"));
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, text);
	}
}

const agentText = (extra: string, body = "Summarise the inbox.") => `---
description: test agent
${extra}
---
${body}
`;

const spec = (extra = "", body?: string) => parseAgentFile("Agents/digest.md", agentText(extra, body), parseYaml);

// ---------------------------------------------------------------- policy

test("isOutputChange: the declared output matches by path, ignoring case and a missing .md", () => {
	const out = "Reports/Weekly 2026-12-06.md";
	assert.equal(isOutputChange({ path: "Reports/Weekly 2026-12-06.md" }, out), true);
	// The vault may spell the folder or file differently from the declared output.
	assert.equal(isOutputChange({ path: "reports/weekly 2026-12-06.MD" }, out), true);
	// ".md" missing on either side.
	assert.equal(isOutputChange({ path: "Reports/Weekly 2026-12-06" }, out), true);
	assert.equal(isOutputChange({ path: "Reports/Weekly 2026-12-06.md" }, "Reports/Weekly 2026-12-06"), true);
	assert.equal(isOutputChange({ path: "Reports/Weekly 2026-12-06.md" }, "Reports/Weekly 2026-12-07.md"), false);
	assert.equal(isOutputChange({ path: "Reports/Other.md" }, out), false);
	// No declared output: nothing matches.
	assert.equal(isOutputChange({ path: "Reports/Weekly 2026-12-06.md" }, undefined), false);
	assert.equal(isOutputChange({ path: "" }, undefined), false);
});

test("policyFor: extra hidden folders are added after the built-in ones", () => {
	const s = spec("reads:\n  - Inbox\nwrites:\n  - Inbox\n");
	const p = policyFor(s, "Agents", NOW, ["Scratch", " Temp/ "]);
	assert.deepEqual(p.hidden, ["Agents", ".pi-temp", ".trash", "Scratch", "Temp"]);
	// Whole-vault reads, so only the hidden list decides: the extra folders are refused, others aren't.
	const whole: RunPolicy = { ...p, reads: null };
	assert.equal(canRead("Scratch/a.md", whole), false);
	assert.equal(canRead("Temp/a.md", whole), false);
	assert.equal(canRead("Other/a.md", whole), true);
});

test("policyFor: an empty extra folder does not hide the whole vault", () => {
	const s = spec("reads:\n  - Inbox\n");
	const p = policyFor(s, "Agents", NOW, ["", "  "]);
	assert.deepEqual(p.hidden, ["Agents", ".pi-temp", ".trash"]);
	assert.equal(canRead("Inbox/a.md", p), true);
});

test("policyFor hides a nonstandard Obsidian config folder", () => {
	const policy = policyFor(spec(), "Agents", NOW, ["vault-configuration"]);
	assert.equal(canRead("vault-configuration/plugins/secrets.md", policy), false);
	assert.equal(canWrite("vault-configuration/plugins/secrets.md", policy), false);
	assert.equal(canRead(".obsidian/plugins/secrets.md", policy), false);
});

test("agent-folder exception cannot unhide a matching protected config folder", () => {
	const policy = policyFor(spec(), "vault-configuration", NOW, ["vault-configuration"]);
	const instructions = policyWithoutAgentFolder(policy, "vault-configuration");
	assert.equal(canRead("vault-configuration/secret.md", instructions), false);
});

test("approval policy identity changes when protected folders change", () => {
	const a = policyFor(spec(), "Agents", NOW, ["config-a"]);
	const b = policyFor(spec(), "Agents", NOW, ["config-b"]);
	assert.notEqual(approvalPolicyIdentity(a), approvalPolicyIdentity(b));
	assert.equal(approvalPolicyIdentity(a), approvalPolicyIdentity(policyFor(spec(), "Agents", NOW, ["CONFIG-A/"])));
});

test("policyFor: the default extra hidden list is empty", () => {
	const p = policyFor(spec(), "Agents", NOW);
	assert.deepEqual(p.hidden, ["Agents", ".pi-temp", ".trash"]);
});

test("policyFor: an output without .md gets .md appended, expanded from the template", () => {
	const p = policyFor(spec("output: Reports/{{date}} Summary"), "Agents", NOW);
	assert.equal(p.output, "Reports/2026-12-05 Summary.md");
});

test("policyFor: an output already ending in .md is kept as written", () => {
	const p = policyFor(spec("output: Reports/{{date}}.md"), "Agents", NOW);
	assert.equal(p.output, "Reports/2026-12-05.md");
	const q = policyFor(spec("output: Reports/Week.MD"), "Agents", NOW);
	assert.equal(q.output, "Reports/Week.MD");
});

test("policyFor: no output means no output", () => {
	assert.equal(policyFor(spec(), "Agents", NOW).output, undefined);
});

test("an existing agent sees new folder names in each run, within its current read permissions", async () => {
	const vault = new NodeVault(tmpDir(), parseYaml);
	const agent = spec("exclude: [Personal]\n", "File incoming notes.");
	const policy = policyFor(agent, "Agents", NOW);
	await vault.createFolder("Inbox");
	await vault.createFolder("Personal");
	await vault.createFolder("Agents");
	const before = await buildTaskMessage(agent, vault, policy, NOW);
	assert.match(before, /Current vault folders.*"Inbox"/);
	assert.doesNotMatch(before, /"Personal"|"Agents"|"New destination"/);
	await vault.createFolder("New destination");
	const after = await buildTaskMessage(agent, vault, policy, NOW);
	assert.match(after, /Current vault folders.*"New destination"/);
	const limited = effectiveRunPolicy(policy, { readFolders: ["Inbox"], writeFolders: null, blockedPaths: [] });
	assert.doesNotMatch(await buildTaskMessage(agent, vault, limited, NOW), /"New destination"/);
	assert.doesNotMatch(await buildTaskMessage(agent, vault, policy, NOW, undefined, undefined, undefined, true), /Current vault folders/);
});

test("filing favors moving unsorted notes by default and can require stronger evidence", async () => {
	const vault = new NodeVault(tmpDir(), parseYaml);
	const defaults = spec("", "File incoming notes.");
	const bestFit = spec("filing_threshold: best-fit\n", "File incoming notes.");
	const strict = spec("filing_threshold: file-last\n", "Audit folders for misfiled notes.");
	const message = await buildTaskMessage(defaults, vault, policyFor(defaults, "Agents", NOW), NOW);
	assert.match(message, /prioritize moving them out of the source folder/i);
	assert.match(message, /folder's name can be enough even when it is empty/i);
	assert.match(message, /existing general-purpose folder/i);
	assert.match(await buildTaskMessage(bestFit, vault, policyFor(bestFit, "Agents", NOW), NOW), /one reasonable best fit/i);
	const audit = await buildTaskMessage(strict, vault, policyFor(strict, "Agents", NOW), NOW);
	assert.match(audit, /strong evidence that its current location is wrong and the destination is clearly better/i);
	assert.match(audit, /keep uncertain notes in place/i);
	assert.doesNotMatch(await buildTaskMessage(defaults, vault, policyFor(defaults, "Agents", NOW), NOW, undefined, undefined, undefined, true), /prioritize moving/i);
	const readOnly = spec("tools: [list_folder]\n");
	assert.doesNotMatch(await buildTaskMessage(readOnly, vault, policyFor(readOnly, "Agents", NOW), NOW), /prioritize moving/i);
	assert.match(spec("filing_threshold: strong_match\n").problems.join(" "), /filing_threshold/);
});

test("effectiveRunPolicy intersects global scopes and denies even a declared output", () => {
	const global: VaultAgentPermissions = { readFolders: ["Projects/Alpha"], writeFolders: ["Projects"], blockedPaths: ["Projects/Alpha/Private"] };
	const p = effectiveRunPolicy({ reads: null, writes: ["Projects/Alpha", "Journal"], exclude: [], hidden: [], output: "Projects/Alpha/Private/out.md" }, global);
	assert.deepEqual(p.reads, ["Projects/Alpha"]);
	assert.deepEqual(p.writes, ["Projects/Alpha"]);
	assert.equal(canRead("Projects/Alpha/a.md", p), true);
	assert.equal(canRead("Projects/Alpha/Private/a.md", p), false);
	assert.equal(canWrite("Projects/Alpha/Private/out.md", p), false);
	assert.equal(p.output, undefined, "a globally blocked declared output is no longer presented as available");
	assert.equal(canWrite("Projects/Alpha/new.md", p), true);
	const narrowedOutput = effectiveRunPolicy({ reads: null, writes: [], exclude: [], hidden: [], output: "Journal/Weekly.md" }, global);
	assert.equal(narrowedOutput.output, undefined, "a declared output outside the global write scope is removed");
});

test("linked instruction notes in the agent folder still obey global read scope and denials", () => {
	assert.equal(canReadLinkedInstruction("Agents/Rules.md", { readFolders: ["Projects"], writeFolders: null, blockedPaths: [] }), false);
	assert.equal(canReadLinkedInstruction("Agents/Rules.md", { readFolders: null, writeFolders: null, blockedPaths: ["Agents/Rules"] }), false);
	assert.equal(canReadLinkedInstruction("Agents/Rules.md", { readFolders: null, writeFolders: null, blockedPaths: [] }), true);
});

test("pipeline handoffs require receiver access to every source folder, summary restrictions and draft paths", () => {
	const source: RunPolicy = { reads: ["Projects"], writes: ["Projects"], exclude: [], hidden: [], denied: [] };
	const receiver: RunPolicy = { reads: ["Projects/Alpha"], writes: ["Projects"], exclude: [], hidden: [], denied: [] };
	assert.equal(pipelineHandoffAllowed(source, receiver), false);
	assert.equal(pipelineHandoffAllowed({ ...source, reads: ["Projects/Alpha"] }, receiver), true, "narrow source scope is readable by the receiver");
	assert.equal(pipelineHandoffAllowed({ ...source, reads: null }, { ...receiver, reads: null }), true, "unrestricted source requires unrestricted receiver");
	assert.equal(pipelineHandoffAllowed({ ...source, reads: null }, receiver), false);
	assert.equal(pipelineHandoffAllowed({ ...source, reads: ["Projects/Alpha"] }, { ...receiver, exclude: ["Projects/Alpha/Private"] }), false);
	assert.equal(pipelineHandoffAllowed({ ...source, reads: ["Projects/Alpha"] }, receiver, ["Projects/Alpha/new.md"]), true, "receiver can read a draft under its own scope");
	assert.equal(pipelineHandoffAllowed({ ...source, reads: ["Projects/Alpha"] }, { ...receiver, exclude: ["Projects/Alpha/Private"] }, ["Projects/Alpha/Private/new.md"]), false);
});

// ---------------------------------------------------------------- task message

/** A NodeVault where a [[pic]] link resolves to an image, the way Obsidian's index can. */
class LinkingVault extends NodeVault {
	resolveLink(link: string, from: string): string | null {
		if (link === "pic") return "Inbox/pic.png";
		return super.resolveLink(link, from);
	}
}

test("buildTaskMessage: inlines readable notes, skips images, hidden and excluded notes", async () => {
	const dir = tmpDir();
	writeFiles(dir, {
		"Inbox/Idea.md": "# Idea\nSeedling bed.\n",
		"Journal/Private.md": "# Private\nSecret diary.\n",
		"Agents/digest.md": "# Agent file\n",
		"Inbox/pic.png": "not really a png",
	});
	const vault = new LinkingVault(dir, parseYaml);
	const s = spec("reads:\n  - Inbox\nexclude:\n  - Journal\n", "Read [[Inbox/Idea]], [[Journal/Private]], [[pic]] and [[Agents/digest]].");
	const policy: RunPolicy = policyFor(s, "Agents", NOW);
	const task = await buildTaskMessage(s, vault, policy, NOW);
	assert.match(task, /## Inbox\/Idea\.md\n# Idea/);
	assert.doesNotMatch(task, /Secret diary/);
	assert.doesNotMatch(task, /Inbox\/pic\.png/);
	assert.doesNotMatch(task, /Agent file/);
	assert.doesNotMatch(task, /## Journal/);
});

test("buildTaskMessage: tells the agent where to create its output, with .md", async () => {
	const dir = tmpDir();
	writeFiles(dir, { "Inbox/a.md": "a\n" });
	const vault = new NodeVault(dir, parseYaml);
	const s = spec("reads:\n  - Inbox\noutput: Reports/{{date}} Summary", "Do it.");
	const task = await buildTaskMessage(s, vault, policyFor(s, "Agents", NOW), NOW);
	assert.match(task, /Put your result in a new note at "Reports\/2026-12-05 Summary\.md" using create_draft\./);
});

test("buildTaskMessage never inlines configuration when its folder equals the agents folder", async () => {
	const dir = tmpDir();
	writeFiles(dir, { "Shared/Secret.md": "CONFIGURATION SECRET CONTENT" });
	const vault = new NodeVault(dir, parseYaml);
	const agent = spec("", "Follow [[Secret]].");
	const policy = policyFor(agent, "Shared", NOW, ["Shared"]);
	const task = await buildTaskMessage(agent, vault, policy, NOW, "Shared");
	assert.doesNotMatch(task, /CONFIGURATION SECRET CONTENT/);
});

test("buildTaskMessage: inlines instruction notes from the agents folder, but never staged ones", async () => {
	const dir = tmpDir();
	writeFiles(dir, {
		"Agents/Filing rules.md": "- Shopping goes to Areas/.\n",
		"Agents/Staged/2026-12-04 1200 digest/Inbox/Old.md": "STAGED-OLD-DRAFT\n",
		"Inbox/a.md": "a\n",
	});
	const vault = new NodeVault(dir, parseYaml);
	const s = spec("reads:\n  - Inbox\n", "Follow [[Filing rules]] and [[Agents/Staged/2026-12-04 1200 digest/Inbox/Old]].");
	const policy = policyFor(s, "Agents", NOW);
	const task = await buildTaskMessage(s, vault, policy, NOW, "Agents");
	assert.match(task, /## Agents\/Filing rules\.md\n- Shopping goes to Areas\//);
	assert.doesNotMatch(task, /STAGED-OLD-DRAFT/);
	// Without the agents folder, the rules are hidden as before.
	assert.doesNotMatch(await buildTaskMessage(s, vault, policy, NOW), /Shopping goes to Areas/);
});

test("buildTaskMessage: inlining from the agents folder keeps other hidden folders hidden", async () => {
	const dir = tmpDir();
	writeFiles(dir, {
		"Agents/Filing rules.md": "- Shopping goes to Areas/.\n",
		"Scratch/Work.md": "SCRATCH-SECRET\n",
		"Inbox/a.md": "a\n",
	});
	const vault = new NodeVault(dir, parseYaml);
	const s = spec("reads:\n  - Inbox\n", "Follow [[Filing rules]] and [[Scratch/Work]].");
	const policy = policyFor(s, "Agents", NOW, ["Scratch"]);
	const task = await buildTaskMessage(s, vault, policy, NOW, "Agents");
	assert.match(task, /Shopping goes to Areas/);
	assert.doesNotMatch(task, /SCRATCH-SECRET/);
});

test("buildTaskMessage: other agent files in the agents folder are not inlined", async () => {
	const dir = tmpDir();
	writeFiles(dir, {
		"Agents/Weekly.md": "---\nschedule: weekly\n---\nWEEKLY-AGENT-BODY\n",
		"Agents/Digest helper.md": "---\ndescription: helper agent\n---\nHELPER-AGENT-BODY\n",
		"Agents/Plain rules.md": "---\ntags: [rules]\n---\nPLAIN-RULES-BODY\n",
		"Inbox/a.md": "a\n",
	});
	const vault = new NodeVault(dir, parseYaml);
	const s = spec("reads:\n  - Inbox\n", "Follow [[Weekly]], [[Digest helper]] and [[Plain rules]].");
	const policy = policyFor(s, "Agents", NOW);
	const task = await buildTaskMessage(s, vault, policy, NOW, "Agents");
	assert.doesNotMatch(task, /WEEKLY-AGENT-BODY/);
	assert.doesNotMatch(task, /HELPER-AGENT-BODY/);
	assert.match(task, /PLAIN-RULES-BODY/);
});

// ---------------------------------------------------------------- staging folder

test("staging: the folder is the minute-stamped name when it is free", () => {
	const dir = tmpDir();
	const vault = new NodeVault(dir, parseYaml);
	const session = new StagingSession(vault, "Agents/Staged", "r1", "digest", "Agents/digest.md", NOW);
	assert.equal(session.root, "Agents/Staged/2026-12-05 1830 digest");
});

test("staging: a second run in the same minute gets ' (2)', a third ' (3)'", async () => {
	const dir = tmpDir();
	fs.mkdirSync(path.join(dir, "Agents", "Staged", "2026-12-05 1830 digest"), { recursive: true });
	const vault = new NodeVault(dir, parseYaml);
	const second = new StagingSession(vault, "Agents/Staged", "r2", "digest", "Agents/digest.md", NOW);
	assert.equal(second.root, "Agents/Staged/2026-12-05 1830 digest (2)");

	// Writes go to the final folder, not the taken one.
	await second.createDraft("Inbox/New.md", "# New\n", "reason");
	assert.equal(fs.existsSync(path.join(dir, "Agents", "Staged", "2026-12-05 1830 digest (2)", "Inbox", "New.md")), true);
	assert.equal(fs.existsSync(path.join(dir, "Agents", "Staged", "2026-12-05 1830 digest", "Inbox", "New.md")), false);

	// A third run, now that (2) exists too.
	const third = new StagingSession(vault, "Agents/Staged", "r3", "digest", "Agents/digest.md", NOW);
	assert.equal(third.root, "Agents/Staged/2026-12-05 1830 digest (3)");
});

test("staging: the name is fixed once chosen, even if another folder appears later", async () => {
	const dir = tmpDir();
	const vault = new NodeVault(dir, parseYaml);
	const session = new StagingSession(vault, "Agents/Staged", "r1", "digest", "Agents/digest.md", NOW);
	await session.createDraft("Inbox/New.md", "# New\n", "");
	const root = session.root;
	fs.mkdirSync(path.join(dir, "Agents", "Staged", "2026-12-05 1830 digest"), { recursive: true });
	assert.equal(session.root, root);
	assert.equal(root, "Agents/Staged/2026-12-05 1830 digest");
});

// ---------------------------------------------------------------- finalize

/** Records the order of writes, to check that _changes.md is written before the manifest. */
class RecordingVault extends NodeVault {
	calls: string[] = [];
	async write(p: string, content: string): Promise<void> {
		this.calls.push(`write:${p}`);
		return super.write(p, content);
	}
	async writeHidden(p: string, content: string): Promise<void> {
		this.calls.push(`hidden:${p}`);
		return super.writeHidden(p, content);
	}
}

function seedVault(): { dir: string; vault: RecordingVault } {
	const dir = tmpDir();
	writeFiles(dir, { "Projects/Garden.md": "# Garden\n\nSeedlings.\n", "Inbox/Idea.md": "# Idea\n" });
	return { dir, vault: new RecordingVault(dir, parseYaml) };
}

test("finalize: writes _changes.md before the manifest, with status pending", async () => {
	const { dir, vault } = seedVault();
	const session = new StagingSession(vault, "Agents/Staged", "r1", "digest", "Agents/digest.md", NOW);
	await session.proposeEdit("Projects/Garden.md", "# Garden\n\nChanged.\n", "tidy");
	const manifest = await session.finalize({ summary: "Done.", model: "m", durationMs: 1000, status: "completed" });
	assert.ok(manifest);
	assert.equal(manifest.status, "pending");

	const changesAt = vault.calls.indexOf(`write:${session.root}/_changes.md`);
	// The manifest is written to a temp file and renamed into place (see writeRunFiles).
	const manifestAt = vault.calls.indexOf(`hidden:${session.root}/.manifest.json.tmp`);
	assert.ok(changesAt >= 0 && manifestAt >= 0, `calls: ${vault.calls.join(", ")}`);
	assert.ok(changesAt < manifestAt, "the manifest must be written last");

	const saved = JSON.parse(fs.readFileSync(path.join(dir, ...session.root.split("/"), ".manifest.json"), "utf8"));
	assert.equal(saved.status, "pending");
	assert.ok(fs.readFileSync(path.join(dir, ...session.root.split("/"), "_changes.md"), "utf8").includes("Garden"));
});

test("finalize: every change applied is status applied", async () => {
	const { vault } = seedVault();
	const session = new StagingSession(vault, "Agents/Staged", "r1", "digest", "Agents/digest.md", NOW, true);
	await session.createDraft("Inbox/Draft.md", "# Draft\n", "auto");
	const manifest = await session.finalize({ summary: "", durationMs: 1, status: "completed" });
	assert.equal(manifest?.status, "applied");
});

test("finalize: some changes applied and some not is partly-applied", async () => {
	const { dir, vault } = seedVault();
	// With auto-drafts, a new note is written straight away; a staged edit waits for review.
	const session = new StagingSession(vault, "Agents/Staged", "r1", "digest", "Agents/digest.md", NOW, true);
	await session.createDraft("Inbox/Draft.md", "# Draft\n", "auto");
	await session.proposeEdit("Projects/Garden.md", "# Garden\n\nChanged.\n", "tidy");
	const manifest = await session.finalize({ summary: "", durationMs: 1, status: "completed" });
	assert.equal(manifest?.status, "partly-applied");
	const saved = JSON.parse(fs.readFileSync(path.join(dir, ...session.root.split("/"), ".manifest.json"), "utf8"));
	assert.equal(saved.status, "partly-applied");
	assert.match(fs.readFileSync(path.join(dir, ...session.root.split("/"), "_changes.md"), "utf8"), /status: pending review/);
});

test("auto-drafts: editing a draft the run already created is a plain edit; the create stays listed and applies", async () => {
	const { dir, vault } = seedVault();
	const session = new StagingSession(vault, "Agents/Staged", "r1", "digest", "Agents/digest.md", NOW, true);
	await session.createDraft("Inbox/Draft.md", "# Draft\n", "auto");
	const edit = await session.proposeEdit("Inbox/Draft.md", "# Draft\n\nMore detail.\n", "expand");
	assert.equal(edit.kind, "edit");
	assert.equal(edit.baseHash, sha256("# Draft\n"));
	assert.ok(edit.added > 0 && edit.removed === 0, `counts: +${edit.added} -${edit.removed}`);

	const manifest = await session.finalize({ summary: "", durationMs: 1, status: "completed" });
	assert.ok(manifest);
	assert.deepEqual(
		manifest.changes.map((c) => [c.kind, c.applied === true]),
		[
			["create", true],
			["edit", false],
		],
	);
	assert.equal(manifest.status, "partly-applied");
	assert.match(fs.readFileSync(path.join(dir, ...session.root.split("/"), "_changes.md"), "utf8"), /already created/);

	// Applying the edit writes it over the draft; the create is already applied and is skipped.
	const result = await applyAll(vault, { root: session.root, manifest }, ".pi-temp/undo");
	assert.equal(result.applied, 1);
	assert.deepEqual(result.skipped, []);
	assert.equal(fs.readFileSync(path.join(dir, "Inbox", "Draft.md"), "utf8"), "# Draft\n\nMore detail.\n");
	assert.equal(manifest.status, "applied");
});

test("finalize: a run that changed nothing writes nothing", async () => {
	const { dir, vault } = seedVault();
	const session = new StagingSession(vault, "Agents/Staged", "r1", "digest", "Agents/digest.md", NOW);
	assert.equal(await session.finalize({ summary: "", durationMs: 1, status: "completed" }), null);
	assert.equal(fs.existsSync(path.join(dir, "Agents", "Staged")), false);
});

// ---------------------------------------------------------------- RPC timeouts

/** A fake pi: answers every request with `data: {}` unless it is listed in `silent`. */
function fakePi(silent: string[]): string {
	const file = path.join(tmpDir(), "fake-pi.js");
	fs.writeFileSync(
		file,
		`const silent = ${JSON.stringify(silent)};
let buf = "";
process.stdin.on("data", (d) => {
	buf += d;
	let i;
	while ((i = buf.indexOf("\\n")) !== -1) {
		const line = buf.slice(0, i); buf = buf.slice(i + 1);
		if (!line.trim()) continue;
		const m = JSON.parse(line);
		if (silent.includes(m.type)) continue;
		process.stdout.write(JSON.stringify({ type: "response", id: m.id, command: m.type, success: true, data: { ok: true } }) + "\\n");
	}
});
process.stdin.on("end", () => process.exit(0));
`,
	);
	return file;
}

test("PiRpcClient.request: a timed-out request rejects with RpcTimeoutError and is forgotten", async () => {
	const client = new PiRpcClient();
	client.start({ command: process.execPath, args: [fakePi(["get_state"])], env: process.env as NodeJS.ProcessEnv, describe: "fake" }, tmpDir());
	try {
		await assert.rejects(client.request("get_state", {}, 150), (e: unknown) => e instanceof RpcTimeoutError && /get_state/.test((e as Error).message));
		assert.equal((client as unknown as { pending: Map<string, unknown> }).pending.size, 0);
	} finally {
		await client.stop(500);
	}
});

test("PiRpcClient.request: an answer in time resolves with its data, and no timer is left behind", async () => {
	const client = new PiRpcClient();
	client.start({ command: process.execPath, args: [fakePi([])], env: process.env as NodeJS.ProcessEnv, describe: "fake" }, tmpDir());
	try {
		const data = await client.request("get_state", {}, 5000);
		assert.deepEqual(data, { ok: true });
		assert.equal((client as unknown as { pending: Map<string, unknown> }).pending.size, 0);
	} finally {
		await client.stop(500);
	}
});

// ---------------------------------------------------------------- cancel

test("runAgent: cancelling stops the run as failed with 'Cancelled.' and releases the run token", async () => {
	const dir = tmpDir();
	writeFiles(dir, { "Inbox/Idea.md": "# Idea\n", "Agents/digest.md": "x" });
	const scratch = tmpDir();
	const vault = new NodeVault(dir, parseYaml);
	const registered: string[] = [];
	const unregistered: string[] = [];
	const fake = fakePi([]); // answers every request, but the agent never settles
	const host: RunHost = {
		vault,
		vaultPath: dir,
		agentsFolder: "Agents",
		scratch,
		extensionPath: path.join(dir, "ext.js"),
		bridgeUrl: "http://127.0.0.1:1",
		launch: async () => ({ command: process.execPath, args: [fake], env: process.env as NodeJS.ProcessEnv, describe: "fake pi" }),
		registerRun: (token: string, _ctx: ToolContext) => registered.push(token),
		unregisterRun: (token: string) => unregistered.push(token),
		defaultModel: "test/model",
	};
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 300);
	const started = Date.now();
	const result = await runAgent(spec("reads:\n  - Inbox\n"), host, { now: NOW, signal: controller.signal });
	assert.equal(result.status, "failed");
	assert.equal(result.error, "Cancelled.");
	assert.ok(Date.now() - started < 10000, "the run must not wait for pi to finish");
	assert.equal(registered.length, 1);
	assert.deepEqual(unregistered, registered);
	assert.equal(fs.existsSync(path.join(scratch, "agent-runs", `${result.runId}.jsonl`)), true);
});

test("buildTaskMessage: approved agents-folder notes are inlined with the approved text, not re-read; unapproved ones are not inlined", async () => {
	const dir = tmpDir();
	writeFiles(dir, {
		"Agents/Filing rules.md": "- Edited after approval\n",
		"Agents/Extra.md": "- Never approved\n",
		"Inbox/a.md": "a\n",
	});
	const vault = new NodeVault(dir, parseYaml);
	const s = spec("reads:\n  - Inbox\n", "Follow [[Filing rules]] and [[Extra]].");
	const policy = policyFor(s, "Agents", NOW);
	const approved = new Map([["Agents/Filing rules.md", "- Shopping goes to Areas/ (as approved)\n"]]);
	const task = await buildTaskMessage(s, vault, policy, NOW, "Agents", approved);
	assert.match(task, /## Agents\/Filing rules\.md\n- Shopping goes to Areas\/ \(as approved\)/);
	assert.doesNotMatch(task, /Edited after approval/);
	assert.doesNotMatch(task, /Never approved/);
});

test("buildTaskMessage: an ordinary linked note uses only its approved snapshot", async () => {
	const dir = tmpDir();
	writeFiles(dir, { "Inbox/Rules.md": "current vault text", "Agents/digest.md": "agent" });
	const vault = new NodeVault(dir, parseYaml);
	const s = spec("reads:\n  - Inbox\n", "Follow [[Rules]].");
	const message = await buildTaskMessage(s, vault, policyFor(s, "Agents", NOW), NOW, "Agents", new Map([["Inbox/Rules.md", "approved snapshot"]]));
	assert.match(message, /approved snapshot/);
	assert.doesNotMatch(message, /current vault text/);
});

// ---------------------------------------------------------------- pipeline input

test("buildTaskMessage: a previous step adds its summary and drafted notes after the linked notes, before the context", async () => {
	const dir = tmpDir();
	writeFiles(dir, { "Inbox/a.md": "a\n" });
	const vault = new NodeVault(dir, parseYaml);
	const s = spec("reads:\n  - Inbox\n", "Read [[Inbox/a]] and write the digest.");
	const previous: PreviousStep = {
		agent: "Collect",
		summary: "Collected two items.",
		outputs: [{ path: "Inbox/Draft.md", text: "# Draft\nFrom the previous step.\n" }],
	};
	const task = await buildTaskMessage(s, vault, policyFor(s, "Agents", NOW), NOW, "Agents", undefined, previous);
	assert.match(
		task,
		/# Input from the previous step \(Collect\)\n\nCollected two items\.\n\n## Inbox\/Draft\.md \(drafted by the previous step; not in your notes yet\)\n\n# Draft\nFrom the previous step\./,
	);
	const at = (s: string) => task.indexOf(s);
	assert.ok(at("# Notes linked from the task") < at("# Input from the previous step"));
	assert.ok(at("# Input from the previous step") < at("# Context"));
});

test("buildTaskMessage: without a previous step, nothing about input is added", async () => {
	const dir = tmpDir();
	writeFiles(dir, { "Inbox/a.md": "a\n" });
	const vault = new NodeVault(dir, parseYaml);
	const s = spec("reads:\n  - Inbox\n", "Do it.");
	const task = await buildTaskMessage(s, vault, policyFor(s, "Agents", NOW), NOW);
	assert.doesNotMatch(task, /previous step|Goal from the pipeline/);
});

test("buildTaskMessage: a goal is titled with the pipeline's name and has no outputs", async () => {
	const dir = tmpDir();
	writeFiles(dir, { "Inbox/a.md": "a\n" });
	const vault = new NodeVault(dir, parseYaml);
	const s = spec("reads:\n  - Inbox\n", "Do it.");
	const goal: PreviousStep = { agent: "Weekly", summary: "Make the weekly review.", outputs: [], goal: true };
	const task = await buildTaskMessage(s, vault, policyFor(s, "Agents", NOW), NOW, "Agents", undefined, goal);
	assert.match(task, /# Goal from the pipeline \(Weekly\)\n\nMake the weekly review\./);
	assert.doesNotMatch(task, /Input from the previous step/);
	assert.doesNotMatch(task, /drafted by the previous step/);
});

test("buildTaskMessage: each drafted note is clipped to 4000 characters and all of them to 10000", async () => {
	const dir = tmpDir();
	writeFiles(dir, { "Inbox/a.md": "a\n" });
	const vault = new NodeVault(dir, parseYaml);
	const s = spec("reads:\n  - Inbox\n", "Do it.");
	const previous: PreviousStep = {
		agent: "Collect",
		summary: "Three drafts.",
		outputs: [
			{ path: "Inbox/One.md", text: "x".repeat(5000) },
			{ path: "Inbox/Two.md", text: "b".repeat(4000) },
			{ path: "Inbox/Three.md", text: "c".repeat(4000) },
			{ path: "Inbox/Four.md", text: "d".repeat(4000) },
		],
	};
	const task = await buildTaskMessage(s, vault, policyFor(s, "Agents", NOW), NOW, "Agents", undefined, previous);

	// One: clipped to 4000 characters, then the marker.
	assert.ok(task.includes("x".repeat(4000) + "\n…(truncated)"), "the first note is clipped at 4000");
	assert.doesNotMatch(task, /x{4001}/);
	// Two: fits whole. Three: what's left of the 10000 total fits, marker included:
	// 10000 - (4000 + 13, the first note with its marker) - 4000 = 1987, less the 13-character marker = 1974.
	assert.ok(task.includes("b".repeat(4000)), "the second note fits whole");
	assert.match(task, /c{1974}\n…\(truncated\)/);
	assert.doesNotMatch(task, /c{1975}/);
	// Four: past the total. It is still listed by path, with no text.
	assert.match(task, /## Inbox\/Four\.md \(drafted by the previous step; not in your notes yet\)\n\n…\(truncated\)/);
	assert.doesNotMatch(task, /d{10}/);
});

test("runAgent: the run log records startedAt, the trigger and the pipeline, and run_end records finishedAt", async (t) => {
	// Force the final disk write to finish after the run's other cleanup work.
	const originalWrite = fs.WriteStream.prototype._write;
	const originalWritev = fs.WriteStream.prototype._writev;
	t.mock.method(fs.WriteStream.prototype, "_write", function (this: fs.WriteStream, chunk, encoding, callback) {
		if (String(chunk).includes('"type":"run_end"')) setTimeout(() => originalWrite.call(this, chunk, encoding, callback), 100);
		else originalWrite.call(this, chunk, encoding, callback);
	});
	t.mock.method(fs.WriteStream.prototype, "_writev", function (this: fs.WriteStream, chunks, callback) {
		if (chunks.some(({ chunk }) => String(chunk).includes('"type":"run_end"'))) setTimeout(() => originalWritev.call(this, chunks, callback), 100);
		else originalWritev.call(this, chunks, callback);
	});
	const dir = tmpDir();
	writeFiles(dir, { "Inbox/Idea.md": "# Idea\n", "Agents/digest.md": "x" });
	const scratch = tmpDir();
	const fake = fakePi([]); // answers every request, but the agent never settles
	const host: RunHost = {
		vault: new NodeVault(dir, parseYaml),
		vaultPath: dir,
		agentsFolder: "Agents",
		scratch,
		extensionPath: path.join(dir, "ext.js"),
		bridgeUrl: "http://127.0.0.1:1",
		launch: async () => ({ command: process.execPath, args: [fake], env: process.env as NodeJS.ProcessEnv, describe: "fake pi" }),
		registerRun: () => {},
		unregisterRun: () => {},
		defaultModel: "test/model",
	};
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 300);
	const before = Date.now();
	const result = await runAgent(spec("reads:\n  - Inbox\n"), host, {
		now: NOW,
		signal: controller.signal,
		trigger: "pipeline",
		pipeline: { name: "Weekly", step: 2, of: 3 },
		previous: { agent: "Collect", summary: "Collected.", outputs: [] },
	});
	assert.equal(result.trigger, "pipeline");
	assert.deepEqual(result.pipeline, { name: "Weekly", step: 2, of: 3 });
	assert.ok(Date.parse(result.startedAt) >= before - 1000 && Date.parse(result.startedAt) <= Date.now());
	assert.ok(Date.parse(result.finishedAt) >= Date.parse(result.startedAt));

	const records = fs
		.readFileSync(path.join(scratch, "agent-runs", `${result.runId}.jsonl`), "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l) as Record<string, unknown>);
	const start = records.find((r) => r.type === "run_start")!;
	const end = records.find((r) => r.type === "run_end")!;
	assert.equal(start.startedAt, result.startedAt);
	assert.equal(start.trigger, "pipeline");
	assert.deepEqual(start.pipeline, { name: "Weekly", step: 2, of: 3 });
	assert.match(String(start.task), /# Input from the previous step \(Collect\)/);
	assert.equal(end.finishedAt, result.finishedAt);
	assert.equal(end.startedAt, result.startedAt);
	assert.equal(end.trigger, "pipeline");
});

// ---------------------------------------------------------------- pipeline clips, pinned model, log size

test("buildTaskMessage: the previous step's summary and the pipeline's goal are clipped to 4000 characters", async () => {
	const dir = tmpDir();
	writeFiles(dir, { "Inbox/a.md": "a\n" });
	const vault = new NodeVault(dir, parseYaml);
	const s = spec("reads:\n  - Inbox\n", "Do it.");
	const policy = policyFor(s, "Agents", NOW);
	const step = await buildTaskMessage(s, vault, policy, NOW, "Agents", undefined, { agent: "Collect", summary: "s".repeat(5000), outputs: [] });
	assert.ok(step.includes("s".repeat(4000) + "\n…(truncated)"), "the summary is clipped at 4000");
	assert.doesNotMatch(step, /s{4001}/);
	const goal = await buildTaskMessage(s, vault, policy, NOW, "Agents", undefined, { agent: "Weekly", summary: "g".repeat(5000), outputs: [], goal: true });
	assert.ok(goal.includes("g".repeat(4000) + "\n…(truncated)"), "the goal is clipped at 4000");
	assert.doesNotMatch(goal, /g{4001}/);
	const short = await buildTaskMessage(s, vault, policy, NOW, "Agents", undefined, { agent: "Collect", summary: "Short summary.", outputs: [] });
	assert.match(short, /Short summary\./);
	assert.doesNotMatch(short, /truncated/);
});

test("pendingChanges counts only changes that are neither applied nor discarded", () => {
	const change = (over: Record<string, unknown> = {}) => ({ kind: "create", path: "x.md", reason: "", added: 0, removed: 0, ...over });
	assert.equal(pendingChanges(null), 0);
	assert.equal(pendingChanges({ changes: [change(), change({ applied: true }), change({ discarded: true }), change()] } as never), 2);
});

/** A fake pi that answers every request, and after each prompt writes the given records. */
function eventPi(records: unknown[]): string {
	const file = path.join(tmpDir(), "event-pi.js");
	fs.writeFileSync(
		file,
		`const records = ${JSON.stringify(records)};
let buf = "";
process.stdin.on("data", (d) => {
	buf += d;
	let i;
	while ((i = buf.indexOf("\\n")) !== -1) {
		const line = buf.slice(0, i); buf = buf.slice(i + 1);
		if (!line.trim()) continue;
		const m = JSON.parse(line);
		process.stdout.write(JSON.stringify({ type: "response", id: m.id, command: m.type, success: true, data: { ok: true } }) + "\\n");
		if (m.type === "prompt") for (const r of records) process.stdout.write(JSON.stringify(r) + "\\n");
	}
});
process.stdin.on("end", () => process.exit(0));
`,
	);
	return file;
}

function eventHost(dir: string, scratch: string, records: unknown[], defaultModel: string | undefined): RunHost {
	return {
		vault: new NodeVault(dir, parseYaml),
		vaultPath: dir,
		agentsFolder: "Agents",
		scratch,
		extensionPath: path.join(dir, "ext.js"),
		bridgeUrl: "http://127.0.0.1:1",
		launch: async () => ({ command: process.execPath, args: [eventPi(records)], env: process.env as NodeJS.ProcessEnv, describe: "fake pi" }),
		registerRun: () => {},
		unregisterRun: () => {},
		defaultModel,
	};
}

test("runAgent: a revision is successful without the agent's unrelated declared output", async () => {
	const dir = tmpDir();
	const source = "# Idea\nOriginal.\n";
	writeFiles(dir, { "Inbox/Idea.md": source, "Agents/digest.md": "x" });
	const scratch = tmpDir();
	const s = spec("reads:\n  - Inbox\nwrites:\n  - Inbox\noutput: Reports/{{date}}.md\n");
	const host = eventHost(dir, scratch, [{ type: "agent_settled" }], "test/model");
	const key = "edit:Inbox/Idea.md->";
	const result = await runAgent(s, host, {
		now: NOW,
		trigger: "revision",
		revision: {
			request: { requestId: "revision-1", parentRunId: "parent-1", changes: [{ changeKey: key, comment: "Clarify the opening." }] },
			targets: [{ key, kind: "edit", path: "Inbox/Idea.md", original: "# Idea\nOld proposal.\n", current: source, expectedHash: sha256(source) }],
		},
	});
	assert.equal(result.status, "ok");
	assert.equal(result.attempts, 1);
	assert.equal(result.stagedCount, 0);
	assert.equal(canWrite("Reports/2026-12-05.md", policyFor(s, "Agents", NOW)), true, "the declared output keeps its normal write permission");
	const start = JSON.parse(fs.readFileSync(result.logPath, "utf8").split("\n")[0]);
	assert.doesNotMatch(String(start.task), /Put your result in a new note/);
});

test("runAgent: the run uses the pinned model, not a vault default that changed after approval", async () => {
	const dir = tmpDir();
	writeFiles(dir, { "Inbox/Idea.md": "# Idea\n", "Agents/digest.md": "x" });
	const scratch = tmpDir();
	const host = eventHost(dir, scratch, [{ type: "agent_settled" }], "ollama/changed-later");
	const r = await runAgent(pinnedSpec(spec("reads:\n  - Inbox\n"), "ollama/approved"), host, { now: NOW });
	assert.equal(r.model, "ollama/approved");
	assert.equal(r.stagedCount, 0);
	const start = JSON.parse(fs.readFileSync(path.join(scratch, "agent-runs", `${r.runId}.jsonl`), "utf8").split("\n")[0]);
	assert.equal(start.model, "ollama/approved");
});

test("runAgent: a run whose approval resolved no model gets none, even when the vault default is set now", async () => {
	const dir = tmpDir();
	writeFiles(dir, { "Inbox/Idea.md": "# Idea\n", "Agents/digest.md": "x" });
	const scratch = tmpDir();
	// What main.ts passes for an approval that resolved "": no model on the spec and no default.
	const host = eventHost(dir, scratch, [{ type: "agent_settled" }], undefined);
	const r = await runAgent(pinnedSpec(spec("reads:\n  - Inbox\n"), ""), host, { now: NOW });
	assert.equal(r.model, undefined);
});

test("runAgent: a child with a different actual model destination receives no vault prompt", async () => {
	const dir = tmpDir();
	writeFiles(dir, { "Inbox/Idea.md": "private vault prompt data", "Agents/digest.md": "agent" });
	const scratch = tmpDir();
	const host = eventHost(dir, scratch, [{ type: "agent_settled" }], "ollama/approved");
	host.expectedDestination = { modelId: "ollama/approved", api: "ollama-chat", baseUrl: "http://localhost:11434" };
	const s = spec("reads:\n  - Inbox\n");
	const r = await runAgent(pinnedSpec(s, "ollama/approved"), host, { now: NOW });
	assert.match(r.error ?? "", /different model destination/);
	const log = fs.readFileSync(r.logPath, "utf8");
	assert.doesNotMatch(log, /agent_settled/, "the child never received a prompt");
});

test("runAgent: only the first streaming update of each assistant turn is logged; everything else is kept", async () => {
	const dir = tmpDir();
	writeFiles(dir, { "Inbox/Idea.md": "# Idea\n", "Agents/digest.md": "x" });
	const scratch = tmpDir();
	const turn = (text: string) => [
		{ type: "message_start", message: { role: "assistant", content: [] } },
		{ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text[0] } },
		{ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text.slice(1) } },
		{ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "" } },
		{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], usage: { input: 42 }, stopReason: "stop" } },
	];
	const host = eventHost(dir, scratch, [...turn("Hi there"), ...turn("Second"), { type: "agent_settled" }], "ollama/m");
	const r = await runAgent(spec("reads:\n  - Inbox\n"), host, { now: NOW });
	assert.equal(r.status, "ok", r.error);
	assert.ok(r.ttftMs !== undefined, "time to first token is still measured");
	const records = fs
		.readFileSync(path.join(scratch, "agent-runs", `${r.runId}.jsonl`), "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l) as { type: string });
	assert.equal(records.filter((x) => x.type === "message_update").length, 2, "one update per turn");
	assert.equal(records.filter((x) => x.type === "message_end").length, 2);
	assert.equal(records.filter((x) => x.type === "message_start").length, 2);
	assert.equal(records.at(-1)?.type, "run_end");
});
