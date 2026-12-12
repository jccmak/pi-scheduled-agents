import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { VaultBridge, type BridgeHost } from "../src/bridge";

test("the running Chat extension checks each command against the vault's current shell setting", async (t) => {
	const vault = await mkdtemp(join(tmpdir(), "pi-chat-shell-"));
	t.after(() => rm(vault, { recursive: true, force: true }));
	let policy: "ask" | "allow" | "off" = "ask";
	const host = {
		app: {} as BridgeHost["app"],
		confirmVaultChanges: () => false,
		confirm: async () => false,
		lastMarkdownView: () => null,
		shellPolicy: () => policy,
	};
	const bridge = new VaultBridge(host);
	await bridge.start();
	t.after(() => bridge.stop());
	const env = {
		OBSIDIAN_PI_VAULT: vault,
		OBSIDIAN_PI_CONFINE: "1",
		OBSIDIAN_PI_SHELL: "ask",
		OBSIDIAN_PI_LIVE_SHELL: "1",
		OBSIDIAN_PI_BRIDGE_URL: bridge.url,
		OBSIDIAN_PI_BRIDGE_TOKEN: bridge.token,
	};
	const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
	Object.assign(process.env, env);
	t.after(() => {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
	});
	const { default: mountExtension } = await import("../pi-ext/obsidian-bridge");
	type Hook = (event: { toolName: string; input: Record<string, string> }, ctx: {
		cwd: string; hasUI: boolean; ui: { confirm: (title: string, message: string) => Promise<boolean> };
	}) => Promise<{ block: boolean } | undefined>;
	let hooks: Hook[] = [];
	const tools = new Set<string>();
	const mount = () => {
		hooks = [];
		mountExtension({
			on(name: string, fn: Hook) { if (name === "tool_call") hooks.push(fn); },
			registerCommand() {},
			registerTool(tool: { name: string }) { tools.add(tool.name); },
		} as Parameters<typeof mountExtension>[0]);
	};
	mount();
	assert.ok(hooks.length);
	let prompts = 0;
	let confirm = async () => { prompts++; return true; };
	const call = async (toolName: string, input: Record<string, string>) => {
		for (const hook of hooks) {
			const result = await hook({ toolName, input }, { cwd: vault, hasUI: true, ui: { confirm: () => confirm() } });
			if (result?.block) return result;
		}
		return undefined;
	};
	const local = { command: "Get-ChildItem ." };
	const outside = join(dirname(vault), "outside.txt");

	assert.equal(await call("powershell", local), undefined);
	assert.equal(prompts, 1);
	policy = "allow";
	assert.equal(await call("powershell", local), undefined);
	assert.equal(prompts, 1, "switching to Allow applies to the same running chat");
	assert.equal(await call("bash", { command: `cat "${outside}"` }), undefined);
	assert.equal(prompts, 2, "outside paths still prompt");
	assert.equal((await call("read", { path: outside }))?.block, true);

	policy = "off";
	assert.equal((await call("powershell", local))?.block, true);
	assert.equal(prompts, 2);
	policy = "ask";
	confirm = async () => { policy = "off"; return true; };
	assert.equal((await call("powershell", local))?.block, true, "Off also wins over an open prompt");
	assert.equal(tools.has("obsidian_chat_shell_policy"), false);

	const unauthed = await fetch(`${bridge.url}/tool/obsidian_chat_shell_policy`, { method: "POST" });
	assert.equal(unauthed.status, 401);

	process.env.OBSIDIAN_PI_CONFINE = "0";
	mount();
	assert.ok(hooks.length, "shell preferences still apply with the file boundary disabled");
	assert.equal((await call("powershell", local))?.block, true);
	assert.equal(await call("read", { path: outside }), undefined);

	policy = "allow";
	bridge.stop();
	assert.equal((await call("powershell", local))?.block, true, "a live policy that cannot be checked does not grant permission");
});
