import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { VaultBridge, type BridgeHost } from "../src/bridge";
import type { ChangePermission } from "../src/agents/changePermissions";

test("native writes recheck live permissions and never use create-only authority", async (t) => {
	const vault = fs.mkdtempSync(path.join(os.tmpdir(), "pi-write-gate-"));
	t.after(() => fs.rmSync(vault, { recursive: true, force: true }));
	let permission: ChangePermission = "review";
	const bridge = new VaultBridge({
		app: {} as BridgeHost["app"], confirmVaultChanges: () => false,
		changePermission: () => permission, confirm: async () => false, lastMarkdownView: () => null,
	});
	await bridge.start();
	t.after(() => bridge.stop());
	const env = { OBSIDIAN_PI_VAULT: vault, OBSIDIAN_PI_CONFINE: "1", OBSIDIAN_PI_WRITE_POLICY: JSON.stringify({ create: "auto", overwrite: "review", folder: "auto" }), OBSIDIAN_PI_BRIDGE_URL: bridge.url, OBSIDIAN_PI_BRIDGE_TOKEN: bridge.token };
	const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
	Object.assign(process.env, env);
	t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
	const { default: mount } = await import("../pi-ext/obsidian-bridge");
	type Hook = (event: { toolName: string; input: { path: string } }, ctx: { cwd: string; hasUI: boolean; ui: { confirm(): Promise<boolean> } }) => Promise<{ block: boolean; reason: string } | undefined>;
	const hooks: Hook[] = [];
	mount({ registerCommand() {}, registerTool() {}, on(name: string, fn: Hook) { if (name === "tool_call") hooks.push(fn); } } as any);
	const check = async (toolName: string, file: string, confirm: () => Promise<boolean>) => {
		const decisions = await Promise.all(hooks.map((hook) => hook({ toolName, input: { path: file } }, { cwd: vault, hasUI: true, ui: { confirm } })));
		return decisions.find((decision) => decision?.block);
	};
	const newNote = path.join(vault, "new.md");
	const newAsset = path.join(vault, "new.txt");
	assert.match((await check("write", newNote, async () => true))!.reason, /obsidian_create_note/);
	assert.match((await check("write", newAsset, async () => true))!.reason, /obsidian_create_file/);
	const existing = path.join(vault, "existing.md");
	fs.writeFileSync(existing, "original");
	const stopped = await check("write", existing, async () => { permission = "blocked"; return true; });
	assert.match(stopped!.reason, /permissions changed/);
	assert.equal(fs.readFileSync(existing, "utf8"), "original");
	permission = "review";
	assert.equal(await check("edit", existing, async () => true), undefined);
	permission = "blocked";
	assert.ok(await check("write", existing, async () => true));
});
