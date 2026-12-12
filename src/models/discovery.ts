import * as http from "http";
import * as https from "https";
import type { ModelEntry, ProviderEntry } from "./modelsConfig";

/**
 * Talk to local OpenAI-compatible servers (llama.cpp, Ollama, LM Studio, vLLM, …).
 * Uses Node's http directly: no CORS, real timeouts, works in tests outside Obsidian.
 */

export interface HttpResult {
	status: number;
	text: string;
	json<T = any>(): T;
}

export function httpRequest(
	url: string,
	opts: { method?: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<HttpResult> {
	return new Promise((resolve, reject) => {
		let u: URL;
		try {
			u = new URL(url);
		} catch {
			reject(new Error(`Invalid URL: ${url}`));
			return;
		}
		const lib = u.protocol === "https:" ? https : http;
		const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
		const req = lib.request(
			u,
			{
				method: opts.method ?? (body ? "POST" : "GET"),
				headers: {
					Accept: "application/json",
					...(body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body).toString() } : {}),
					...opts.headers,
				},
				timeout: opts.timeoutMs ?? 5000,
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c: Buffer) => chunks.push(c));
				res.on("end", () => {
					const text = Buffer.concat(chunks).toString("utf8");
					resolve({
						status: res.statusCode ?? 0,
						text,
						json: () => JSON.parse(text),
					});
				});
				res.on("error", reject);
			},
		);
		req.on("timeout", () => req.destroy(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })));
		req.on("error", reject);
		if (body) req.write(body);
		req.end();
	});
}

// ---------------------------------------------------------------- presets

export interface ProviderPreset {
	id: string;
	label: string;
	baseUrl: string;
	/** Suggested provider key in models.json. */
	providerKey: string;
	hint: string;
	compat: Record<string, unknown>;
}

/** Qwen-style chat templates (llama.cpp or vLLM serving Qwen): thinking via template kwargs. */
const CHAT_TEMPLATE_THINKING = {
	supportsDeveloperRole: false,
	supportsReasoningEffort: false,
	supportsStore: false,
	thinkingFormat: "chat-template",
	chatTemplateKwargs: {
		enable_thinking: { $var: "thinking.enabled" },
		reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
	},
};

const PLAIN_LOCAL = { supportsDeveloperRole: false, supportsReasoningEffort: false, supportsStore: false };

export const PRESETS: ProviderPreset[] = [
	{
		id: "llamacpp",
		label: "llama.cpp server",
		baseUrl: "http://127.0.0.1:8080/v1",
		providerKey: "llama-cpp",
		hint: "llama-server --jinja; thinking toggled through the chat template",
		compat: CHAT_TEMPLATE_THINKING,
	},
	{
		id: "ollama",
		label: "Ollama",
		baseUrl: "http://127.0.0.1:11434/v1",
		providerKey: "ollama",
		hint: "ollama serve",
		compat: PLAIN_LOCAL,
	},
	{
		id: "lmstudio",
		label: "LM Studio",
		baseUrl: "http://127.0.0.1:1234/v1",
		providerKey: "lmstudio",
		hint: "Start the server from LM Studio's Developer tab",
		compat: PLAIN_LOCAL,
	},
	{
		id: "vllm",
		label: "vLLM / SGLang",
		baseUrl: "http://127.0.0.1:8000/v1",
		providerKey: "vllm",
		hint: "vllm serve <model>",
		compat: PLAIN_LOCAL,
	},
	{
		id: "custom",
		label: "Other OpenAI-compatible",
		baseUrl: "http://127.0.0.1:8000/v1",
		providerKey: "local",
		hint: "Any server exposing /v1/chat/completions",
		compat: PLAIN_LOCAL,
	},
];

// ---------------------------------------------------------------- discovery

export interface DiscoveredModel {
	id: string;
	contextWindow?: number;
	maxTokens?: number;
	vision?: boolean;
	reasoning?: boolean;
	loaded?: boolean;
}

export interface ProbeResult {
	ok: boolean;
	/** What kind of server answered, if we could tell. */
	server?: "llamacpp" | "ollama" | "lmstudio" | "openai";
	models: DiscoveredModel[];
	error?: string;
	latencyMs?: number;
}

function authHeaders(apiKey?: string): Record<string, string> {
	// pi's apiKey may be "$ENV", "${ENV}" or "!command"; only send literal keys from here.
	if (!apiKey || /^\$|^!/.test(apiKey)) return {};
	return { Authorization: `Bearer ${apiKey}` };
}

function rootOf(baseUrl: string): string {
	return baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
}

function num(...vals: unknown[]): number | undefined {
	for (const v of vals) if (typeof v === "number" && v > 0) return v;
	return undefined;
}

/** Parse one entry of an OpenAI-style /models list, reading the context hints local servers add. */
export function parseModelEntry(m: any): DiscoveredModel {
	const inputs: string[] | undefined = m?.architecture?.input_modalities ?? m?.capabilities?.input;
	return {
		id: String(m.id),
		contextWindow: num(m.max_model_len, m.context_length, m.max_context_length, m.context_window, m.limit?.context, m.meta?.n_ctx, m.meta?.n_ctx_train),
		maxTokens: num(m.limit?.output, m.meta?.llamaswap?.max_output_tokens, m.max_output_tokens),
		vision: inputs ? inputs.includes("image") : undefined,
		loaded: m.status?.value ? m.status.value === "loaded" : undefined,
	};
}

/** Friendly message for a network error from a local endpoint. */
export function describeNetworkError(e: any, url: string): string {
	const host = (() => {
		try {
			return new URL(url).host || "server";
		} catch {
			return "server";
		}
	})();
	const code = e?.code ?? "";
	if (code === "ECONNREFUSED") return `Nothing is listening at ${host}. Is the server running?`;
	if (code === "ETIMEDOUT" || /timed out/i.test(e?.message ?? "")) return `${host} didn't answer in time.`;
	if (code === "ENOTFOUND") return `Can't resolve ${host}.`;
	if (code === "ECONNRESET") return `${host} closed the connection.`;
	return `Couldn't reach ${host}. Check the server address and connection.`;
}

/** Safe endpoint text for UI: strips credentials, query values, and fragments. */
export function safeEndpointForDisplay(raw: string): string {
	try {
		const url = new URL(raw);
		url.username = "";
		url.password = "";
		const hadQuery = !!url.search;
		url.search = "";
		url.hash = "";
		return `${url.toString().replace(/\/$/, "")}${hadQuery ? "?…" : ""}`;
	} catch {
		return "Invalid server address";
	}
}

export async function probe(baseUrl: string, apiKey?: string, timeoutMs = 4000): Promise<ProbeResult> {
	const base = baseUrl.replace(/\/+$/, "");
	const headers = authHeaders(apiKey);
	const t0 = Date.now();
	let res: HttpResult;
	try {
		res = await httpRequest(`${base}/models`, { headers, timeoutMs });
	} catch (e) {
		return { ok: false, models: [], error: describeNetworkError(e, base) };
	}
	const latencyMs = Date.now() - t0;
	if (res.status === 401 || res.status === 403) return { ok: false, models: [], latencyMs, error: `The server rejected the API key (HTTP ${res.status}).` };
	if (res.status === 404) return { ok: false, models: [], latencyMs, error: `No /models endpoint at ${safeEndpointForDisplay(base)}. Check that the server URL ends in /v1; you can enter a model ID manually.` };
	if (res.status >= 400) return { ok: false, models: [], latencyMs, error: `Server returned HTTP ${res.status} while listing models.` };

	let models: DiscoveredModel[] = [];
	let server: ProbeResult["server"] = "openai";
	try {
		const data = res.json();
		models = (data?.data ?? data?.models ?? []).map(parseModelEntry);
		const owner = data?.data?.[0]?.owned_by;
		if (owner === "llamacpp" || data?.data?.[0]?.meta?.n_ctx_train) server = "llamacpp";
		if (owner === "library" || base.includes(":11434")) server = "ollama";
	} catch {
		return { ok: false, models: [], latencyMs, error: "The /models response wasn't JSON. Is this an OpenAI-compatible server?" };
	}

	await enrich(base, headers, models, server).catch(() => {});
	return { ok: true, server, models, latencyMs };
}

/** Best-effort extra metadata: llama.cpp /props, Ollama /api/show. Never fails the probe. */
async function enrich(base: string, headers: Record<string, string>, models: DiscoveredModel[], server: ProbeResult["server"]): Promise<void> {
	const root = rootOf(base);
	if (server === "ollama") {
		await Promise.all(
			models.map(async (m) => {
				const r = await httpRequest(`${root}/api/show`, { body: { model: m.id }, headers, timeoutMs: 3000 }).catch(() => null);
				if (!r || r.status !== 200) return;
				const info = r.json();
				const ctxKey = Object.keys(info?.model_info ?? {}).find((k) => k.endsWith(".context_length"));
				if (ctxKey) m.contextWindow ??= info.model_info[ctxKey];
				const caps: string[] = info?.capabilities ?? [];
				if (caps.length) {
					m.vision ??= caps.includes("vision");
					m.reasoning ??= caps.includes("thinking");
				}
			}),
		);
		return;
	}
	// llama.cpp-family servers (including llama-swap) expose /props for the loaded model.
	if (models.length === 1 || server === "llamacpp") {
		const r = await httpRequest(`${root}/props`, { headers, timeoutMs: 3000 }).catch(() => null);
		if (!r || r.status !== 200) return;
		const props = r.json();
		const nCtx = props?.default_generation_settings?.n_ctx;
		const target = models.find((m) => m.id === props?.model_alias) ?? (models.length === 1 ? models[0] : undefined);
		if (!target) return;
		// Runtime n_ctx is what the server will actually accept — prefer it over training context.
		if (typeof nCtx === "number" && nCtx > 0) target.contextWindow = nCtx;
		if (props?.modalities) target.vision ??= !!props.modalities.vision;
		const tpl: string = props?.chat_template ?? "";
		if (tpl) target.reasoning ??= /enable_thinking|<think>|reasoning_content/.test(tpl);
	}
}

/** Send a 1-token chat completion to prove the model actually answers (not just lists). */
export async function testChat(baseUrl: string, modelId: string, apiKey?: string, timeoutMs = 60000): Promise<{ ok: boolean; error?: string; latencyMs?: number }> {
	const base = baseUrl.replace(/\/+$/, "");
	const t0 = Date.now();
	try {
		const r = await httpRequest(`${base}/chat/completions`, {
			headers: authHeaders(apiKey),
			timeoutMs,
			body: { model: modelId, messages: [{ role: "user", content: "Reply with OK." }], max_tokens: 1, stream: false },
		});
		if (r.status >= 400) {
			return { ok: false, latencyMs: Date.now() - t0, error: `Chat endpoint returned HTTP ${r.status}.` };
		}
		return { ok: true, latencyMs: Date.now() - t0 };
	} catch (e) {
		return { ok: false, error: describeNetworkError(e, base) };
	}
}

export interface ToolTestResult {
	ok: boolean;
	latencyMs?: number;
	error?: string;
	reason?: "http" | "network" | "no-tool-call" | "bad-arguments";
}

const TOOL_NAME = "record_number";

/** A tool call written into the reply text (`<tool_call>` tags, or the call itself) instead of being parsed. */
const EMBEDDED_CALL = new RegExp(`<tool_call>|"name":\\s*"${TOOL_NAME}"|${TOOL_NAME}\\(`);

/**
 * Ask the model to call a trivial tool. A model can answer plain chat and still fail here
 * (e.g. a chat template that breaks when `tools` is sent), and agents need tool calls.
 * Never throws.
 */
export async function testToolCall(baseUrl: string, modelId: string, apiKey?: string, timeoutMs = 60000): Promise<ToolTestResult> {
	const base = baseUrl.replace(/\/+$/, "");
	const t0 = Date.now();
	let r: HttpResult;
	try {
		r = await httpRequest(`${base}/chat/completions`, {
			headers: authHeaders(apiKey),
			timeoutMs,
			body: {
				model: modelId,
				messages: [
					{ role: "system", content: "You must use the provided tool." },
					{ role: "user", content: "Call record_number with n = 7." },
				],
				tools: [
					{
						type: "function",
						function: {
							name: TOOL_NAME,
							description: "Record a number.",
							parameters: {
								type: "object",
								properties: { n: { type: "integer", description: "The number" } },
								required: ["n"],
							},
						},
					},
				],
				// Many local servers reject "required", so ask for "auto".
				tool_choice: "auto",
				// Reasoning models spend tokens thinking before they call the tool, so leave room.
				max_tokens: 1024,
				stream: false,
				temperature: 0,
			},
		});
	} catch (e) {
		return { ok: false, reason: "network", error: describeNetworkError(e, base) };
	}
	const latencyMs = Date.now() - t0;
	if (r.status >= 400) {
		return { ok: false, reason: "http", latencyMs, error: `Chat endpoint returned HTTP ${r.status}.` };
	}

	let data: any;
	try {
		data = r.json();
	} catch {
		return { ok: false, reason: "no-tool-call", latencyMs, error: "The server's reply wasn't JSON." };
	}
	const choice = data?.choices?.[0];
	const call = choice?.message?.tool_calls?.[0];
	if (!call) {
		if (choice?.finish_reason === "length") {
			return {
				ok: false,
				reason: "no-tool-call",
				latencyMs,
				error: "The model ran out of tokens before calling the tool (a thinking model may need more room).",
			};
		}
		const content = typeof choice?.message?.content === "string" ? choice.message.content : "";
		if (EMBEDDED_CALL.test(content)) {
			return {
				ok: false,
				reason: "no-tool-call",
				latencyMs,
				error: "The server returned the tool call as plain text instead of parsing it. With llama.cpp, start the server with --jinja (and a chat template that supports tools).",
			};
		}
		return { ok: false, reason: "no-tool-call", latencyMs, error: "The model answered in text instead of calling the tool." };
	}
	const name = call?.function?.name;
	if (name !== TOOL_NAME) {
		return { ok: false, reason: "no-tool-call", latencyMs, error: `The model called ${name ? `"${name}"` : "no tool"} instead of ${TOOL_NAME}.` };
	}

	// Arguments are a JSON string in the OpenAI format; some servers send an object.
	const raw = call.function.arguments;
	let args: unknown;
	try {
		args = typeof raw === "string" ? JSON.parse(raw) : raw;
	} catch {
		return { ok: false, reason: "bad-arguments", latencyMs, error: "The model called the tool with invalid arguments." };
	}
	const n = typeof args === "object" && args !== null && !Array.isArray(args) ? (args as { n?: unknown }).n : undefined;
	const value = typeof n === "number" ? n : typeof n === "string" && n.trim() !== "" ? Number(n) : NaN;
	if (value !== 7) {
		return { ok: false, reason: "bad-arguments", latencyMs, error: "The model called the tool with invalid arguments." };
	}
	return { ok: true, latencyMs };
}

/** Build a models.json model entry from what we discovered (+ user overrides). */
export function toModelEntry(d: DiscoveredModel, overrides: Partial<ModelEntry> = {}): ModelEntry {
	const entry: ModelEntry = {
		id: d.id,
		name: d.id,
		contextWindow: d.contextWindow ?? 32768,
		maxTokens: Math.min(d.maxTokens ?? 16384, 32768, d.contextWindow ?? 32768),
		input: d.vision ? ["text", "image"] : ["text"],
		reasoning: !!d.reasoning,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		...overrides,
	};
	if (entry.reasoning && !entry.thinkingLevelMap) {
		// Local templates usually only honour on/off plus a coarse effort; hide levels they ignore.
		entry.thinkingLevelMap = { off: "off", minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null };
	}
	return entry;
}

export function newProviderEntry(preset: ProviderPreset, baseUrl: string, apiKey: string | undefined, models: ModelEntry[], name?: string): ProviderEntry {
	return {
		...(name ? { name } : {}),
		baseUrl: baseUrl.replace(/\/+$/, ""),
		api: "openai-completions",
		// pi only lists models from providers with a key; local servers ignore it.
		apiKey: apiKey || "local",
		compat: { ...preset.compat },
		models,
	};
}

// ---------------------------------------------------------------- scanning

export interface FoundServer {
	label: string;
	baseUrl: string;
	/** Preset used to configure it if it's new. */
	preset: ProviderPreset;
	/** Existing models.json provider key, if this server is already configured. */
	providerKey?: string;
	models: DiscoveredModel[];
	ok: boolean;
	error?: string;
}

/**
 * Look for local model servers: the usual default ports of llama.cpp, Ollama,
 * LM Studio and vLLM, plus any local providers already in models.json.
 * All probes run in parallel with a short timeout.
 */
export async function scanLocalServers(configured: Record<string, ProviderEntry>, isLocal: (url?: string) => boolean, explicitlySelected: string[] = []): Promise<FoundServer[]> {
	const norm = (u: string) => u.replace(/\/+$/, "").replace("localhost", "127.0.0.1");
	const targets = new Map<string, Omit<FoundServer, "models" | "ok">>();
	for (const [key, p] of Object.entries(configured)) {
		if (!p.baseUrl || (!isLocal(p.baseUrl) && !explicitlySelected.includes(key))) continue;
		const preset = PRESETS.find((x) => norm(x.baseUrl) === norm(p.baseUrl!)) ?? PRESETS.find((x) => x.id === "custom")!;
		const targetKey = explicitlySelected.includes(key) ? `${norm(p.baseUrl)}\0${key}` : norm(p.baseUrl);
		targets.set(targetKey, { label: p.name ?? key, baseUrl: p.baseUrl, preset, providerKey: key });
	}
	for (const preset of PRESETS) {
		if (preset.id === "custom" || [...targets.values()].some((target) => norm(target.baseUrl) === norm(preset.baseUrl))) continue;
		targets.set(norm(preset.baseUrl), { label: preset.label, baseUrl: preset.baseUrl, preset });
	}
	return Promise.all(
		[...targets.values()].map(async (t) => {
			const apiKey = t.providerKey ? configured[t.providerKey].apiKey : undefined;
			const r = await probe(t.baseUrl, apiKey, 1500);
			const saved = t.providerKey ? configured[t.providerKey].models ?? [] : [];
			const union = new Map<string, DiscoveredModel>(saved.map((m) => [m.id, { id: m.id, contextWindow: m.contextWindow, maxTokens: m.maxTokens, vision: m.input?.includes("image"), reasoning: m.reasoning }]));
			for (const model of r.models) union.set(model.id, { ...union.get(model.id), ...model });
			const models = [...union.values()];
			return { ...t, models, ok: r.ok, error: r.error };
		}),
	);
}
