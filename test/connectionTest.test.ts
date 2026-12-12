import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { after, test } from "node:test";
import { PiConfig } from "../src/models/modelsConfig";
import { sanitizeDiagnosticDetails, testConnection } from "../src/models/connectionTest";
import { diagnosticMatchesConfiguration } from "../src/ui/Setup";

const dirs: string[] = [];
after(() => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
function config(): PiConfig {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-connection-"));
	dirs.push(dir);
	const cfg = new PiConfig(dir);
	cfg.upsertProvider("shared", {
		api: "openai-completions",
		baseUrl: "https://user:password@model.example/v1?token=private",
		apiKey: "$MODEL_API_KEY",
		models: [{ id: "assistant", api: "openai-responses", baseUrl: "https://override.example/v2" }],
	});
	return cfg;
}

test("resolves explicit provider/model destinations with model overrides", () => {
	assert.deepEqual(config().resolveDestination("shared/assistant"), {
		modelId: "shared/assistant",
		providerId: "shared",
		api: "openai-responses",
		baseUrl: "https://override.example/v2",
	});
});

test("returns null when the destination or model is not configured locally", () => {
	const cfg = config();
	assert.equal(cfg.resolveDestination("assistant"), null);
	assert.equal(cfg.resolveDestination("shared/missing"), null);
});

test("resolves a saved custom hostname without rewriting it to a preset address", () => {
	const cfg = config();
	cfg.upsertProvider("shared", { baseUrl: "https://models.home.local:9443/custom/v1" });
	cfg.upsertModel("shared", { id: "assistant", baseUrl: undefined });
	assert.equal(cfg.resolveDestination("shared/assistant")?.baseUrl, "https://models.home.local:9443/custom/v1");
});

test("custom headers survive provider updates and env-backed credential changes invalidate the fingerprint", () => {
	const cfg = config();
	cfg.upsertProvider("shared", { compat: { headers: { "X-Workspace": "studio" }, includeUsage: false } });
	const prior = process.env.MODEL_API_KEY;
	try {
		process.env.MODEL_API_KEY = "first-secret";
		const before = cfg.configurationFingerprint("shared/assistant");
		process.env.MODEL_API_KEY = "rotated-secret";
		const after = cfg.configurationFingerprint("shared/assistant");
		assert.notEqual(before, after);
		assert.deepEqual(cfg.readModels().providers.shared.compat, { headers: { "X-Workspace": "studio" }, includeUsage: false });
		assert.ok(before && !before.includes("first-secret"));
	} finally {
		if (prior === undefined) delete process.env.MODEL_API_KEY;
		else process.env.MODEL_API_KEY = prior;
	}
});

test("model header references and Pi-managed credentials invalidate fingerprints without storing values", () => {
	const cfg = config();
	cfg.upsertModel("shared", { id: "assistant", headers: { "X-Model": "$MODEL_HEADER" } });
	const authPath = path.join(cfg.dir, "auth.json");
	const priorHeader = process.env.MODEL_HEADER;
	try {
		process.env.MODEL_HEADER = "header-one";
		fs.writeFileSync(authPath, JSON.stringify({ provider: { token: "secret-one" } }));
		const first = cfg.configurationFingerprint("shared/assistant");
		process.env.MODEL_HEADER = "header-two";
		const second = cfg.configurationFingerprint("shared/assistant");
		assert.notEqual(first, second);
		fs.writeFileSync(authPath, JSON.stringify({ provider: { token: "secret-two" } }));
		const third = cfg.configurationFingerprint("shared/assistant");
		assert.notEqual(second, third);
		assert.ok(!first?.includes("secret-one"));
	} finally {
		if (priorHeader === undefined) delete process.env.MODEL_HEADER;
		else process.env.MODEL_HEADER = priorHeader;
	}
});

test("command-backed credential references disable reusable diagnostic fingerprints", () => {
	const cfg = config();
	cfg.upsertProvider("shared", { apiKey: "!get-token" });
	assert.equal(cfg.configurationFingerprint("shared/assistant"), null);
	const testedIdentity = cfg.configurationIdentity("shared/assistant");
	assert.ok(testedIdentity);
	assert.equal(diagnosticMatchesConfiguration("shared/assistant", testedIdentity, "shared/assistant", cfg.configurationIdentity("shared/assistant")), true);
	assert.equal(diagnosticMatchesConfiguration("shared/assistant", testedIdentity, "shared/other", testedIdentity), false);
	cfg.upsertModel("shared", { id: "assistant", baseUrl: "https://changed.example/v1" });
	assert.equal(diagnosticMatchesConfiguration("shared/assistant", testedIdentity, "shared/assistant", cfg.configurationIdentity("shared/assistant")), false);
});

test("setup diagnostics invalidate when the saved effective configuration fingerprint rotates", () => {
	assert.equal(diagnosticMatchesConfiguration("shared/assistant", "identity", "shared/assistant", "identity", "fingerprint-before", "fingerprint-after"), false);
	assert.equal(diagnosticMatchesConfiguration("shared/assistant", "identity", "shared/assistant", "identity", "fingerprint", "fingerprint"), true);
});

test("key clearing is atomic and ordinary patches preserve unknown fields", () => {
	const cfg = config();
	cfg.upsertProvider("shared", { name: "edited" });
	assert.equal(cfg.readModels().providers.shared.apiKey, "$MODEL_API_KEY");
	cfg.upsertProvider("shared", { authHeader: true }, { clearApiKey: true, noAuthPlaceholder: false });
	assert.equal("apiKey" in cfg.readModels().providers.shared, false);
	assert.equal(cfg.readModels().providers.shared.authHeader, false);
});

test("clearing a key can keep Pi's placeholder for custom hosts and disables bearer auth", () => {
	const cfg = config();
	cfg.upsertProvider("shared", { baseUrl: "https://models.example/v1", apiKey: "actual-secret", authHeader: true });
	cfg.upsertProvider("shared", { authHeader: true }, { clearApiKey: true, noAuthPlaceholder: true });
	assert.equal(cfg.readModels().providers.shared.apiKey, "local");
	assert.equal(cfg.readModels().providers.shared.authHeader, false);
});

test("an HTTP success with invalid completion content does not pass the model reply phase", async () => {
	const result = await testConnection(
		{
			resolveDestination: () => ({ modelId: "shared/assistant", api: "openai-completions", baseUrl: "http://localhost/v1" }),
			runDiagnostic: async () => ({ connection: "ok", reply: { content: "" }, toolCall: { name: "search_notes", arguments: { query: "diagnostic" } } }),
		},
		"shared/assistant",
	);
	assert.equal(result.ok, false);
	assert.equal(result.phase, "model-reply");
});

test("passes only after usable reply content and the validated synthetic tool call", async () => {
	const result = await testConnection(
		{
			resolveDestination: () => ({ modelId: "shared/assistant", api: "openai-completions", baseUrl: "http://localhost/v1" }),
			runDiagnostic: async () => ({ connection: "ok", reply: { content: "Synthetic check passed." }, toolCall: { name: "search_notes", arguments: { query: "diagnostic", limit: 1 } }, toolCallCount: 1, toolSucceeded: true }),
		},
		"shared/assistant",
	);
	assert.equal(result.ok, true);
	assert.equal(result.phase, "tool-calls");
});

test("rejects multiple otherwise successful diagnostic tool calls", async () => {
	const result = await testConnection(
		{
			resolveDestination: () => ({ modelId: "shared/assistant", api: "openai-completions", baseUrl: "http://localhost/v1" }),
			runDiagnostic: async () => ({ connection: "ok", reply: { content: "Hello." }, toolCall: { name: "search_notes", arguments: { query: "diagnostic", limit: 1 } }, toolCallCount: 2, toolSucceeded: true }),
		},
		"shared/assistant",
	);
	assert.equal(result.ok, false);
	assert.equal(result.phase, "tool-calls");
});

test("a successful model reply does not pass if the tool call is missing or invalid", async () => {
	const result = await testConnection(
		{
			resolveDestination: () => ({ modelId: "shared/assistant", api: "openai-completions", baseUrl: "http://localhost/v1" }),
			runDiagnostic: async () => ({ connection: "ok", reply: { content: "Hello." }, toolCall: { name: "search_notes", arguments: { query: "diagnostic", limit: 1, note: "private note" } }, toolSucceeded: true, error: "HTTP 400: secret-from-server" }),
		},
		"shared/assistant",
	);
	assert.equal(result.ok, false);
	assert.equal(result.phase, "tool-calls");
	assert.equal(result.status, "Pi provider returned HTTP 400.");
});

test("diagnostic details redact URL credentials and query values and only retain allowlisted metadata", () => {
	assert.deepEqual(
		sanitizeDiagnosticDetails({
			api: "openai-completions",
			model: "assistant",
			configuredEndpoint: "https://user:pass@host.example/v1?api_key=secret",
			headers: { Authorization: "Bearer secret", "X-Org": "org", "Content-Type": "application/json" },
			payload: {
				model: "assistant",
				messages: [{ role: "user", content: "private note" }],
				tools: [{ type: "function", function: { name: "search_notes", parameters: { type: "object", description: "private schema text", properties: { query: { type: "string", description: "also private" } } } } }],
			},
		}),
		{
			api: "openai-completions",
			model: "assistant",
			endpoint: "https://host.example/v1?…",
			headerNames: ["Content-Type", "X-Org"],
			payloadSchema: [{ name: "search_notes", parameters: { type: "object", properties: { query: { type: "string" } } } }],
		},
	);
});
