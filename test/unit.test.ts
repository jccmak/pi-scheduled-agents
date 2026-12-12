// Bundled with esbuild (obsidian stubbed) and run with `node --test`. See `npm test`.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { describeNetworkError, parseModelEntry, probe, scanLocalServers, toModelEntry } from "../src/models/discovery";
import { HealthMonitor } from "../src/models/health";
import { formatTokens, isLocalUrl, PiConfig } from "../src/models/modelsConfig";
import { friendlyError } from "../src/ui/errors";
import { sessionDirName } from "../src/ui/history";
import { toolLabel } from "../src/ui/Transcript";

const FIX = path.resolve(process.cwd(), "test", "fixtures"); // npm runs tests from the repo root
const fixture = (f: string) => fs.readFileSync(path.join(FIX, f), "utf8");

function tmpConfig(): PiConfig {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cfg-"));
	fs.writeFileSync(path.join(dir, "models.json"), fixture("models.json"));
	return new PiConfig(dir);
}

test("models.json round-trip keeps every field we don't touch", () => {
	const cfg = tmpConfig();
	const before = JSON.parse(fixture("models.json"));
	cfg.upsertModel("home-server", { id: "new-model", contextWindow: 8192 });
	const after = JSON.parse(fs.readFileSync(cfg.modelsPath, "utf8"));
	// Everything except the appended model is identical (compat, thinkingLevelMap, limitSource, …).
	after.providers["home-server"].models = after.providers["home-server"].models.filter((m: any) => m.id !== "new-model");
	assert.deepEqual(after, before);
	assert.ok(fs.existsSync(cfg.modelsPath + ".bak"), "backup written");
});

test("upsertProvider merges compat instead of replacing it", () => {
	const cfg = tmpConfig();
	const origCompat = cfg.readModels().providers["home-server"].compat!;
	cfg.upsertProvider("home-server", { baseUrl: "http://127.0.0.1:9999/v1", compat: { supportsStore: true } });
	const p = cfg.readModels().providers["home-server"];
	assert.equal(p.baseUrl, "http://127.0.0.1:9999/v1");
	assert.equal(p.compat!.supportsStore, true);
	assert.deepEqual(p.compat!.chatTemplateKwargs, origCompat.chatTemplateKwargs);
	assert.ok(p.models!.length > 0, "models kept when patch has none");
});

test("invalid models.json is never overwritten", () => {
	const cfg = tmpConfig();
	fs.writeFileSync(cfg.modelsPath, "{ broken");
	assert.throws(() => cfg.upsertModel("home-server", { id: "x" }), /isn't valid JSON/);
	assert.equal(fs.readFileSync(cfg.modelsPath, "utf8"), "{ broken");
});

test("compaction reserve and idle timeout write settings.json without clobbering", () => {
	const cfg = tmpConfig();
	fs.writeFileSync(cfg.settingsPath, JSON.stringify({ defaultProvider: "home-server", compaction: { modelOverrides: { "a/b": { keepRecentTokens: 5 } } } }));
	cfg.setReserveTokens("a", "b", 65536);
	cfg.setIdleTimeoutMs(600000);
	const s = cfg.readSettings();
	assert.deepEqual(s.compaction.modelOverrides["a/b"], { keepRecentTokens: 5, reserveTokens: 65536 });
	assert.equal(s.defaultProvider, "home-server");
	assert.equal(s.httpIdleTimeoutMs, 600000);
	cfg.setReserveTokens("a", "b", undefined);
	assert.deepEqual(cfg.readSettings().compaction.modelOverrides["a/b"], { keepRecentTokens: 5 });
});

test("parses a llama.cpp /v1/models entry", () => {
	const m = parseModelEntry(JSON.parse(fixture("llamacpp-models.json")).data[0]);
	assert.equal(m.id, "Qwen3-30B-A3B-Q4_K_M");
	assert.equal(m.contextWindow, 131072);
	assert.equal(m.vision, false);
	assert.equal(m.loaded, true);
	const entry = toModelEntry({ ...m, reasoning: true });
	assert.equal(entry.contextWindow, 131072);
	assert.ok((entry.maxTokens ?? 0) <= 32768, "max output capped sensibly");
	assert.deepEqual(entry.input, ["text"]);
	assert.ok(entry.thinkingLevelMap, "thinking levels mapped for reasoning models");
});

test("probe() against a fake llama.cpp server reads /models and /props", async () => {
	const models = fixture("llamacpp-models.json");
	const props = fixture("llamacpp-props.json");
	const server = http.createServer((req, res) => {
		res.setHeader("Content-Type", "application/json");
		if (req.url === "/v1/models") return res.end(models);
		if (req.url === "/props") return res.end(props);
		res.statusCode = 404;
		res.end("{}");
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as any).port;
	const r = await probe(`http://127.0.0.1:${port}/v1`);
	server.close();
	assert.equal(r.ok, true);
	assert.equal(r.models.length, 1);
	assert.equal(r.models[0].contextWindow, 131072);
	assert.equal(r.models[0].reasoning, true, "thinking detected from chat template");
});

test("probe() and health report a dead server clearly", async () => {
	// Grab a free port, then close it so nothing listens there.
	const s = http.createServer();
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	const port = (s.address() as any).port;
	await new Promise<void>((r) => s.close(() => r()));
	const r = await probe(`http://127.0.0.1:${port}/v1`);
	assert.equal(r.ok, false);
	assert.match(r.error!, /Nothing is listening at 127\.0\.0\.1:\d+/);
	const h = await new HealthMonitor().check(`http://127.0.0.1:${port}/v1`);
	assert.equal(h.state, "down");
});

test("network errors read like sentences", () => {
	assert.match(describeNetworkError({ code: "ECONNREFUSED" }, "http://127.0.0.1:8080/v1"), /Nothing is listening at 127.0.0.1:8080/);
	assert.match(describeNetworkError({ code: "ETIMEDOUT" }, "http://127.0.0.1:8080/v1"), /didn't answer in time/);
});

test("friendlyError maps common local-server failures", () => {
	const model = { id: "qwen3-8b", provider: "local", baseUrl: "http://127.0.0.1:8080/v1", contextWindow: 131072 };
	assert.match(friendlyError("ECONNREFUSED: Unable to connect. Is the computer able to access the url?", model).title, /Couldn't reach 127\.0\.0\.1:8080/);
	assert.match(friendlyError("not found", model).title, /doesn't have "qwen3-8b"/);
	assert.match(friendlyError('reasoning_effort "high" is not supported by the chat template, supported levels: low, medium, xhigh', model).title, /thinking level/);
	assert.match(friendlyError("request (140000 tokens) exceeds the available context size (131072 tokens)", model).title, /no longer fits/);
	assert.deepEqual(friendlyError("weird", model).actions, ["retry"]);
});

test("misc helpers", () => {
	assert.equal(formatTokens(262144), "256K");
	assert.equal(formatTokens(131072), "128K");
	assert.equal(formatTokens(200000), "200K");
	assert.ok(isLocalUrl("http://127.0.0.1:8000/v1"));
	assert.ok(isLocalUrl("http://192.168.1.20:11434/v1"));
	assert.ok(!isLocalUrl("https://api.anthropic.com"));
	assert.equal(sessionDirName("D:\\Notes\\MyVault"), "--D--Notes-MyVault--");
	assert.equal(sessionDirName("C:\\Users\\alex"), "--C--Users-alex--");
	assert.equal(sessionDirName("/home/me/vault"), "--home-me-vault--");
});

test("tool labels group and relativise paths", () => {
	const vault = path.resolve(os.tmpdir(), "vault");
	const r = toolLabel("read", { path: path.join(vault, "Notes", "a.md") }, vault);
	assert.equal(r.category, "read");
	assert.equal(r.file, "Notes/a.md");
	assert.equal(toolLabel("obsidian_move", { from: "a.md", to: "B/a.md" }, vault).category, "edit");
	assert.equal(toolLabel("obsidian_properties", { path: "a.md" }, vault).category, "read");
	assert.equal(toolLabel("obsidian_properties", { path: "a.md", set: { x: 1 } }, vault).category, "edit");
	assert.equal(toolLabel("bash", { command: "ls -la\necho hi" }, vault).target, "ls -la");
});

test("scanLocalServers finds a configured local server and reports dead ones", async () => {
	const models = fixture("llamacpp-models.json");
	const server = http.createServer((req, res) => {
		res.setHeader("Content-Type", "application/json");
		res.end(req.url === "/v1/models" ? models : "{}");
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as any).port;
	const dead = http.createServer();
	await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
	const deadPort = (dead.address() as any).port;
	await new Promise<void>((r) => dead.close(() => r()));

	const baseUrl = `http://127.0.0.1:${port}/v1`;
	const found = await scanLocalServers(
		{
			mine: { name: "Mine", baseUrl, models: [{ id: "manually-added-alias" }] },
			selected: { name: "Selected alias", baseUrl, models: [{ id: "second-manual-id" }] },
			gone: { baseUrl: `http://127.0.0.1:${deadPort}/v1`, models: [] },
			cloud: { baseUrl: "https://api.example.com/v1", models: [] },
		},
		isLocalUrl,
		["selected"],
	);
	server.close();
	const mine = found.find((f) => f.providerKey === "mine");
	assert.ok(mine?.ok, "configured server answered");
	assert.ok(mine!.models.some((m) => m.id === "Qwen3-30B-A3B-Q4_K_M"));
	assert.ok(mine!.models.some((m) => m.id === "manually-added-alias"), "saved model IDs survive alongside discovered IDs");
	assert.ok(found.find((f) => f.providerKey === "selected")?.models.some((m) => m.id === "second-manual-id"), "explicit selection bypasses URL deduplication");
	assert.equal(found.find((f) => f.providerKey === "gone")?.ok, false);
	assert.ok(!found.some((f) => f.providerKey === "cloud"), "remote providers are not scanned");
	// The standard presets are always probed too (llama.cpp, Ollama, LM Studio, vLLM).
	assert.ok(found.some((f) => f.preset.id === "ollama"));
});

// ---------------------------------------------------------------- vault confinement (pi extension)
import { checkToolCall, shellPathsOutside } from "../pi-ext/obsidian-bridge";

function sandbox() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-"));
	const vault = path.join(root, "vault");
	const outside = path.join(root, "outside");
	const skills = path.join(root, "skills");
	for (const d of [vault, path.join(vault, "Notes"), path.join(vault, ".pi-temp"), outside, skills]) fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(outside, "secret.txt"), "x");
	return { root, vault, outside, skills, cfg: { vault, scratch: path.join(vault, ".pi-temp"), readRoots: [skills], shell: "ask" as const } };
}

test("guard allows vault paths and blocks paths outside it", () => {
	const { vault, outside, cfg } = sandbox();
	assert.equal(checkToolCall("read", { path: "Notes/a.md" }, vault, cfg).action, "allow");
	assert.equal(checkToolCall("write", { path: path.join(vault, "Notes", "new.md") }, vault, cfg).action, "allow");
	assert.equal(checkToolCall("write", { path: ".pi-temp/out.txt" }, vault, cfg).action, "allow");
	const d = checkToolCall("read", { path: path.join(outside, "secret.txt") }, vault, cfg);
	assert.equal(d.action, "block");
	assert.match((d as any).reason, /outside the vault/);
	assert.equal(checkToolCall("edit", { path: "../outside/secret.txt" }, vault, cfg).action, "block", "relative escape");
	assert.equal(checkToolCall("ls", { path: outside }, vault, cfg).action, "block");
	assert.equal(checkToolCall("some_mcp_tool", { file: path.join(outside, "secret.txt") }, vault, cfg).action, "block", "unknown tools with path args too");
	assert.equal(checkToolCall("grep", { pattern: "x" }, vault, cfg).action, "allow", "no path = cwd = vault");
});

test("guard lets read-only tools reach skill folders, but not write there", () => {
	const { vault, skills, cfg } = sandbox();
	assert.equal(checkToolCall("read", { path: path.join(skills, "SKILL.md") }, vault, cfg).action, "allow");
	assert.equal(checkToolCall("write", { path: path.join(skills, "SKILL.md") }, vault, cfg).action, "block");
});

test("guard follows links that point outside the vault", (t) => {
	const { vault, outside, cfg } = sandbox();
	const link = path.join(vault, "escape");
	try {
		fs.symlinkSync(outside, link, "junction");
	} catch {
		t.skip("can't create a link here");
		return;
	}
	assert.equal(checkToolCall("read", { path: "escape/secret.txt" }, vault, cfg).action, "block");
	assert.equal(checkToolCall("write", { path: "escape/new.txt" }, vault, cfg).action, "block", "new file under a linked folder");
});

test("shell policy: off blocks, ask confirms, allow only asks when a path leaves the vault", () => {
	const { vault, outside, cfg } = sandbox();
	assert.equal(checkToolCall("bash", { command: "ls" }, vault, { ...cfg, shell: "off" }).action, "block");
	assert.equal(checkToolCall("bash", { command: "rg -n todo ." }, vault, cfg).action, "confirm");
	assert.equal(checkToolCall("bash", { command: "rg -n todo Notes > /dev/null" }, vault, { ...cfg, shell: "allow" }).action, "allow");
	const d = checkToolCall("bash", { command: `cat "${path.join(outside, "secret.txt")}"` }, vault, { ...cfg, shell: "allow" });
	assert.equal(d.action, "confirm");
	assert.match((d as any).message, /Outside the vault/);
	assert.deepEqual(shellPathsOutside("cat ../outside/secret.txt", vault, [vault]), ["../outside/secret.txt"]);
	assert.deepEqual(shellPathsOutside("curl https://example.com", vault, [vault]), [], "URLs aren't paths");
});

// ---------------------------------------------------------------- background agents (pi-subagents)
import { describeAgentResult, parseAgentSnapshot } from "../src/ui/AgentsStrip";

test("parses a real pi-subagents status line and labels its result", () => {
	const ev = JSON.parse(fixture("subagents-events.json"));
	const runs = parseAgentSnapshot(ev.statusLine);
	assert.equal(runs.length, 1);
	assert.equal(runs[0].label, "librarian");
	assert.equal(runs[0].state, "running");
	assert.equal(runs[0].children[0].model, "lmstudio/google/gemma-4-26b-a4b");
	const d = describeAgentResult(ev.notify.details, ev.notify.content);
	assert.match(d.title, /^librarian finished in \d+s$/);
	assert.equal(d.failed, false);
	assert.match(d.body, /pineapple/);
	assert.doesNotMatch(d.body, /Retention-managed|Session file|Background task/, "bookkeeping lines removed");
	assert.throws(() => parseAgentSnapshot("PI_SUBAGENT_ASYNC_JSON:{broken"));
});
