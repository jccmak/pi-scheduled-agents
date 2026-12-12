// Usage: npm run ext-test -- <folder-with-hello.md>
// Real pi + the bundled extension, against a temp copy of the user's pi config:
//  1. /obsidian-refresh-models picks up a model added to models.json without restart
//  2. bridge tools reach a stub bridge server with the bearer token
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { resolveLaunch } from "../src/runtime";
import { PiRpcClient } from "../src/rpc";
import { agentDir, PiConfig } from "../src/models/modelsConfig";

const vault = process.argv[2];
const extPath = path.resolve(__dirname, "..", "pi-ext", "obsidian-bridge.ts");

function assert(cond: unknown, msg: string): void {
	if (!cond) throw new Error("ASSERT: " + msg);
	console.log("  ok -", msg);
}

async function main() {
	// Temp agent dir with copies of models.json + settings.json (no auth needed for local providers).
	const tmpAgent = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agent-test-"));
	for (const f of ["models.json", "settings.json"]) {
		const src = path.join(agentDir(), f);
		if (fs.existsSync(src)) fs.copyFileSync(src, path.join(tmpAgent, f));
	}
	const settings = JSON.parse(fs.readFileSync(path.join(tmpAgent, "settings.json"), "utf8"));
	delete settings.packages; // don't load the user's npm extensions in the test
	fs.writeFileSync(path.join(tmpAgent, "settings.json"), JSON.stringify(settings, null, 2));
	const cfg = new PiConfig(tmpAgent);

	// Stub bridge.
	const token = "test-token-123";
	const calls: Array<{ tool: string; auth?: string; body: any }> = [];
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const tool = (req.url ?? "").replace("/tool/", "");
			calls.push({ tool, auth: req.headers.authorization, body: JSON.parse(body || "{}") });
			res.setHeader("Content-Type", "application/json");
			if (req.headers.authorization !== `Bearer ${token}`) {
				res.statusCode = 401;
				res.end(JSON.stringify({ error: "bad token" }));
				return;
			}
			res.end(JSON.stringify({ text: tool === "obsidian_links" ? "Backlinks to hello.md:\n- Daily/2026-12-05.md" : "ok" }));
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as any).port;

	const spec = await resolveLaunch({ piSource: "system", piPath: "", nodePath: "", managedDir: "", env: "" });
	spec.env.OBSIDIAN_PI_BRIDGE_URL = `http://127.0.0.1:${port}`;
	spec.env.OBSIDIAN_PI_BRIDGE_TOKEN = token;
	const c = new PiRpcClient();
	const notes: string[] = [];
	c.onRecord((r) => {
		if (r.type === "extension_ui_request" && r.method === "notify") notes.push(r.message);
		if (r.type === "extension_error") console.log("  extension_error:", r.error);
	});
	c.onExit((code, tail) => console.log("EXIT", code, tail.slice(-600)));
	c.start({ ...spec, args: [...spec.args, "--mode", "rpc", "--no-session", "--agent-dir", tmpAgent, "-e", extPath] }, vault);

	const cmds = (await c.request("get_commands")).commands.map((x: any) => x.name);
	assert(cmds.includes("obsidian-refresh-models"), "extension command registered");

	const before = (await c.request("get_available_models")).models.length;
	const provider = Object.keys(cfg.readModels().providers)[0];
	cfg.upsertModel(provider, { id: "added-by-test", name: "Added By Test", contextWindow: 4096, maxTokens: 512 });
	const res = await c.request("prompt", { message: "/obsidian-refresh-models" });
	assert(res.disposition === "handled", `refresh command handled (disposition=${res.disposition})`);
	const t0 = Date.now();
	while (!notes.some((n) => n.includes("models refreshed")) && Date.now() - t0 < 10000) await new Promise((r) => setTimeout(r, 100));
	assert(notes.some((n) => n.includes("models refreshed")), `refresh notify received: ${notes.find((n) => n.includes("refreshed"))}`);
	const after = (await c.request("get_available_models")).models;
	assert(after.some((m: any) => m.id === "added-by-test"), `new model visible without restart (${before} -> ${after.length})`);

	// Tool call through the bridge, driven by the real local model.
	const settled = new Promise<void>((r) => c.onRecord((x) => x.type === "agent_settled" && r()));
	await c.request("prompt", { message: "Use the obsidian_links tool on hello.md and tell me which note links to it. Answer in one line." });
	await Promise.race([settled, new Promise((_, rej) => setTimeout(() => rej(new Error("model timeout")), 180000))]);
	const linkCall = calls.find((x) => x.tool === "obsidian_links");
	assert(linkCall, "model called obsidian_links via the bridge");
	assert(linkCall!.auth === `Bearer ${token}`, "bridge call carried the bearer token");
	const last = await c.request("get_last_assistant_text");
	console.log("  model answer:", JSON.stringify(last.text ?? last));

	await c.stop();
	server.close();
	fs.rmSync(tmpAgent, { recursive: true, force: true });
	console.log("PASS");
}
main().catch((e) => {
	console.error("FAIL", e);
	process.exit(1);
});
