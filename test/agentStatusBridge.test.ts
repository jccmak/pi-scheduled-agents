import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { VaultBridge, type BridgeHost } from "../src/bridge";
import { parse as parseYaml } from "yaml";
import { agentDraftMarkdown } from "../src/agents/agentDraft";
import { parseAgentFile } from "../src/agents/agentFile";
import { applyAll, listRuns } from "../src/agents/apply";
import { NodeVault } from "../src/agents/nodeVault";
import { canWrite, effectiveRunPolicy } from "../src/agents/policy";
import { policyFor } from "../src/agents/runner";
import { StagingSession } from "../src/agents/staging";
import { runNativeTool, type ToolContext } from "../src/agents/tools";

test("agent status reads live data through the authenticated chat bridge", async (t) => {
	let issues = 1;
	const bridge = new VaultBridge({
		app: {} as BridgeHost["app"],
		confirmVaultChanges: () => true,
		confirm: async () => false,
		lastMarkdownView: () => null,
		agentStatus: async () => ({ issues }),
	});
	await bridge.start();
	t.after(() => bridge.stop());
	const url = `${bridge.url}/tool/obsidian_agent_status`;
	const call = (token: string) => fetch(url, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
	const forbidden = await call("unknown-token");
	assert.equal(forbidden.status, 401);
	const response = await call(bridge.token);
	assert.deepEqual(JSON.parse((await response.json()).text), { issues: 1 });
	issues = 0;
	const updated = await call(bridge.token);
	assert.deepEqual(JSON.parse((await updated.json()).text), { issues: 0 });
});

test("a chat model cannot set the folder permissions of an agent it drafts", async (t) => {
	const bridge = new VaultBridge({
		app: {} as BridgeHost["app"],
		confirmVaultChanges: () => false,
		confirm: async () => false,
		lastMarkdownView: () => null,
	});
	await bridge.start();
	t.after(() => bridge.stop());
	const response = await fetch(`${bridge.url}/tool/obsidian_propose_agent`, {
		method: "POST",
		headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
		body: JSON.stringify({
			name: "File from Scratch",
			instructions: "Move the request from Scratch to Inbox and create its receipt.",
			reads: ["Scratch"], writes: ["Scratch"],
			suggestedSchedule: "every 1 minute",
		}),
	});
	assert.equal(response.status, 200);
	const draft = JSON.parse((await response.json()).text);
	assert.equal(draft.suggestedSchedule, "every 1 minute");
	const config = { model: "local/selected", apply: "auto" } as const;
	const defaults = parseAgentFile("Agents/File from Scratch.md", agentDraftMarkdown(draft, config), parseYaml);
	const now = new Date();
	const policy = policyFor(defaults, "Agents", now);
	const temp = await mkdtemp(join(tmpdir(), "pi-draft-access-"));
	t.after(() => rm(temp, { recursive: true, force: true }));
	const vault = new NodeVault(temp, parseYaml);
	await vault.create("Scratch/Request.md", "File this.");
	const staging = new StagingSession(vault, "Agents/Staged", "draft-access", defaults.name, defaults.path, now);
	const ctx: ToolContext = { vault, policy, staging, now, tools: defaults.tools };
	const runToken = "test-draft-run-token";
	bridge.registerRun(runToken, ctx);
	const bridgeEnv = {
		OBSIDIAN_PI_BRIDGE_URL: bridge.url,
		OBSIDIAN_PI_RUN_TOKEN: runToken,
		OBSIDIAN_PI_NATIVE_TOOLS: defaults.tools.filter((tool) => tool !== "propose_delete").join(","),
	};
	const previousEnv = Object.fromEntries(Object.keys(bridgeEnv).map((key) => [key, process.env[key]]));
	Object.assign(process.env, bridgeEnv);
	t.after(() => {
		for (const [key, value] of Object.entries(previousEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	const { default: mountExtension } = await import("../pi-ext/obsidian-bridge");
	type PiTool = { name: string; executionMode?: string; execute(id: string, args: unknown): Promise<{ content: Array<{ text: string }> }> };
	const tools = new Map<string, PiTool>();
	mountExtension({
		registerTool: (tool: PiTool) => { tools.set(tool.name, tool); },
		registerCommand() {},
		on() {},
	} as Parameters<typeof mountExtension>[0]);
	assert.equal(tools.has("propose_delete"), false);
	async function stage(name: string, args: unknown) {
		const tool = tools.get(name);
		assert.ok(tool, `${name} is missing from the Pi extension`);
		assert.equal(tool.executionMode, "sequential");
		return (await tool.execute(name, args)).content[0].text;
	}
	assert.match(await stage("propose_folder", { path: "New folder" }), /Staged a new folder/);
	assert.match(await stage("create_draft", { path: "Receipts/Request.md", content: "Filed." }), /Staged a new note/);
	assert.match(await stage("propose_move", { from: "Scratch/Request.md", to: "Inbox" }), /Staged a move/);
	await staging.finalize({ summary: "Filed one request", status: "ok", durationMs: 1 });
	const [run] = await listRuns(vault, "Agents");
	assert.deepEqual(await applyAll(vault, run, ".pi-temp/undo", undefined, undefined, "automatic"), { applied: 3, skipped: [] });
	assert.equal(await vault.read("Inbox/Request.md"), "File this.");
	assert.equal(vault.stat("Scratch/Request.md"), null);
	assert.equal(await vault.read("Receipts/Request.md"), "Filed.");
	assert.match((await runNativeTool("list_folder", {}, ctx)).text ?? "", /New folder\/ \(folder\)/);
	const restricted = parseAgentFile("Agents/File from Scratch.md", agentDraftMarkdown({ ...draft, writes: ["Scratch"] }, config), parseYaml);
	assert.equal(canWrite("Inbox/Request.md", policyFor(restricted, "Agents", now)), false);
	const limited = effectiveRunPolicy(policy, { readFolders: ["Inbox"], writeFolders: null, blockedPaths: [] });
	assert.match((await runNativeTool("list_folder", { path: "Inbox" }, { ...ctx, policy: limited })).text ?? "", /Inbox\/Request\.md/);
	assert.match((await runNativeTool("list_folder", { path: "New folder" }, { ...ctx, policy: limited })).error ?? "", /outside what this agent may read/);
});
