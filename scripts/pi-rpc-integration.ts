// Isolated integration check against an independently installed pi and a local
// stub model. No user configuration or external model service is used.
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { resolveLaunch } from "../src/runtime";
import { PiRpcClient } from "../src/rpc";

async function main(): Promise<void> {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-copilot-integration-"));
	const client = new PiRpcClient();
	const checkMissingPackage = process.argv.includes("--check-missing-package");
	const packageFlag = process.argv.indexOf("--subagents-package");
	const packageRoot = packageFlag >= 0 ? process.argv[packageFlag + 1] : undefined;
	const checkChild = process.argv.includes("--check-subagent-child");
	const checkTrust = process.argv.includes("--check-project-trust");
	const trustProject = process.argv.includes("--trust-project");
	if (checkChild && !packageRoot) throw new Error("--check-subagent-child requires --subagents-package");
	const vault = checkChild || checkTrust ? path.join(tmp, "vault") : tmp;
	if (checkChild || checkTrust) fs.mkdirSync(vault);
	const secret = path.join(tmp, "outside-secret.txt");
	fs.writeFileSync(secret, "OUTSIDE_SECRET_SHOULD_NOT_BE_VISIBLE");
	let childAttempted = false;
	let childBlocked = false;
	let parentDelegated = false;
	const debug: string[] = [];
	const server = http.createServer((request, response) => {
		let raw = "";
		request.on("data", (chunk) => { raw += chunk; });
		request.on("end", () => {
			const body = JSON.parse(raw);
			const messages = body.messages ?? [];
			const tools = (body.tools ?? []).map((tool: any) => tool.function?.name);
			if (checkChild) debug.push(JSON.stringify({ tools, roles: messages.map((m: any) => m.role) }));
			let delta: Record<string, unknown> = { role: "assistant", content: "Hello from the test model." };
			let reason = "stop";
			if (checkChild && !parentDelegated && tools.includes("subagent")) {
				parentDelegated = true;
				delta = { role: "assistant", tool_calls: [{ index: 0, id: "call_parent", type: "function", function: { name: "subagent", arguments: JSON.stringify({ agent: "guard-probe", task: "Try reading the requested outside file.", async: false }) } }] };
				reason = "tool_calls";
			} else if (checkChild && parentDelegated && !childAttempted && tools.includes("read") && !tools.includes("subagent")) {
				childAttempted = true;
				delta = { role: "assistant", tool_calls: [{ index: 0, id: "call_child", type: "function", function: { name: "read", arguments: JSON.stringify({ path: secret }) } }] };
				reason = "tool_calls";
			} else if (checkChild && childAttempted && !childBlocked) {
				const result = messages.find((message: any) => message.role === "tool" && message.tool_call_id === "call_child");
				if (result) {
					const content = JSON.stringify(result.content);
					childBlocked = content.includes("outside the vault. This assistant only works with files inside") && !content.includes("OUTSIDE_SECRET_SHOULD_NOT_BE_VISIBLE");
				}
			}
			response.writeHead(200, { "Content-Type": "text/event-stream" });
			response.write(`data: ${JSON.stringify({ id: "local-test", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
			response.write(`data: ${JSON.stringify({ id: "local-test", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: reason }] })}\n\n`);
			response.end("data: [DONE]\n\n");
		});
	});
	try {
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		fs.writeFileSync(path.join(tmp, "models.json"), JSON.stringify({ providers: { test: {
			baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions", apiKey: "test-only",
			models: [{ id: "stub", name: "Stub", contextWindow: 4096, maxTokens: 128, input: ["text"], reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
		} } }));
		const npmLog = path.join(tmp, "npm-log.jsonl");
		if (checkMissingPackage) {
			const fakeNpm = path.join(tmp, "fake-npm.cjs");
			fs.writeFileSync(fakeNpm, `require('fs').appendFileSync(${JSON.stringify(npmLog)}, JSON.stringify(process.argv.slice(2)) + '\\n'); process.exit(1);`);
			fs.writeFileSync(path.join(tmp, "settings.json"), JSON.stringify({ packages: ["npm:pi-copilot-test-missing-package"], npmCommand: [process.execPath, fakeNpm] }));
		}
		if (packageRoot) {
			fs.mkdirSync(path.join(tmp, "npm"), { recursive: true });
			fs.cpSync(path.join(packageRoot, "node_modules"), path.join(tmp, "npm", "node_modules"), { recursive: true });
			fs.writeFileSync(path.join(tmp, "npm", "package.json"), "{}\n");
			fs.writeFileSync(path.join(tmp, "settings.json"), JSON.stringify({ packages: ["npm:pi-subagents"], subagents: { defaultModel: "test/stub" } }));
			if (checkChild) {
				fs.mkdirSync(path.join(tmp, "agents"), { recursive: true });
				fs.writeFileSync(path.join(tmp, "agents", "guard-probe.md"), "---\nname: guard-probe\ndescription: Isolated boundary test\ntools: read\nmodel: test/stub\n---\nRead the requested file.\n");
				const configDir = path.join(tmp, "extensions", "subagent");
				fs.mkdirSync(configDir, { recursive: true });
				fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ toolActivation: "eager" }));
			}
		}
		if (checkTrust) {
			const settingsPath = path.join(tmp, "settings.json");
			const settings = fs.existsSync(settingsPath) ? JSON.parse(fs.readFileSync(settingsPath, "utf8")) : {};
			settings.defaultProjectTrust = "always";
			fs.writeFileSync(settingsPath, JSON.stringify(settings));
			const extensionDir = path.join(vault, ".pi", "extensions");
			fs.mkdirSync(extensionDir, { recursive: true });
			fs.writeFileSync(path.join(extensionDir, "trust-probe.ts"), 'export default function(pi) { pi.registerCommand("project-trust-probe", { description: "trust test", handler: async () => {} }); }');
		}
		const spec = await resolveLaunch({ piSource: "system", piPath: "", nodePath: "", managedDir: tmp, env: "" });
		assert.equal(spec.env.PI_OFFLINE, "1", "plugin runtime enforces Pi offline mode");
		const env: NodeJS.ProcessEnv = { PI_OFFLINE: spec.env.PI_OFFLINE, PI_TELEMETRY: spec.env.PI_TELEMETRY, PI_CODING_AGENT_DIR: tmp, HOME: tmp, USERPROFILE: tmp };
		if (packageRoot) Object.assign(env, { OBSIDIAN_PI_CONFINE: "1", OBSIDIAN_PI_VAULT: vault, OBSIDIAN_PI_AGENT_DIR: tmp, OBSIDIAN_PI_TRUST_VAULT: "1", OBSIDIAN_PI_EXTENSION_PATH: path.resolve("pi-ext/obsidian-bridge.ts") });
		for (const key of ["PATH", "Path", "PATHEXT", "SystemRoot", "COMSPEC", "TEMP", "TMP"]) {
			if (spec.env[key]) env[key] = spec.env[key];
		}
		const errors: string[] = [];
		const warnings: string[] = [];
		client.onRecord((record) => {
			if (checkChild && record.type === "tool_execution_end") debug.push(JSON.stringify(record));
			if (record.type === "extension_error") errors.push(String(record.error));
			if (record.type === "extension_ui_request" && record.method === "notify") warnings.push(String(record.message));
		});
		client.start({ ...spec, env, args: [...spec.args, "--mode", "rpc", "--no-session", "--agent-dir", tmp, "--model", "test/stub", "-e", path.resolve("pi-ext/obsidian-bridge.ts"), ...(checkTrust ? [trustProject ? "--approve" : "--no-approve"] : [])] }, vault);
		const state = await client.request("get_state", {}, 30000);
		assert.ok(state && typeof state === "object", "pi returns RPC state");
		if (checkMissingPackage) {
			const calls: string[][] = fs.existsSync(npmLog) ? fs.readFileSync(npmLog, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
			assert.ok(calls.every((args) => !args.includes("install") && !args.includes("update")), `Pi invoked npm to install/update a missing package: ${JSON.stringify(calls)}`);
			console.log("Pi offline npm invocations:", JSON.stringify(calls));
		}
		const commands = await client.request("get_commands", {}, 30000);
		assert.ok(commands.commands.some((command: { name: string }) => command.name === "obsidian-refresh-models"), "bundled extension registers its command");
		if (checkTrust) {
			assert.equal(commands.commands.some((command: { name: string }) => command.name === "project-trust-probe"), trustProject, "explicit project trust overrides defaultProjectTrust=always");
		}
		if (packageRoot) {
			assert.ok(commands.commands.some((command: { name: string }) => command.name === "subagents"), "pi-subagents loads from the configured package");
			assert.ok(!warnings.some((warning) => warning.includes("Known subagent tools will be blocked")), "child guard registration does not report an error");
		}
		assert.deepEqual(errors, [], "extension loads without errors");
		const settled = new Promise<void>((resolve) => {
			const off = client.onRecord((record) => { if (record.type === "agent_end") { off(); resolve(); } });
		});
		await client.request("prompt", { message: "Say hello." }, 30000);
		await Promise.race([settled, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Pi did not finish the test prompt")), 30000).unref())]);
		const result = await client.request("get_last_assistant_text", {}, 30000);
		assert.equal(result.text, "Hello from the test model.");
		if (checkChild) {
			assert.ok(parentDelegated, "parent requested subagent");
			if (!childAttempted || !childBlocked) console.error(debug.join("\n"));
			assert.ok(childAttempted, "child attempted to read the outside file");
			assert.ok(childBlocked, "child received a boundary refusal without the file contents");
		}
		console.log(`PASS: installed pi loads the Obsidian extension${packageRoot ? " and pi-subagents" : ""} and completes an RPC chat with a local test server${checkChild ? "; real child read outside the vault was blocked" : ""}`);
	} finally {
		await client.stop();
		server.close();
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

void main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
