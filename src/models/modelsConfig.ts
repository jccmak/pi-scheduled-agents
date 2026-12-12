import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createHash } from "crypto";

/**
 * Read/write pi's ~/.pi/agent/models.json (and the few settings.json keys we touch).
 *
 * pi owns these files and other tools (e.g. pi-setup-custom-providers) write them too,
 * so we always re-read before writing, only change the keys we mean to, keep every
 * unknown field, write atomically (temp + rename), and leave a .bak of the previous file.
 */

export interface ModelEntry {
	id: string;
	name?: string;
	contextWindow?: number;
	maxTokens?: number;
	input?: string[];
	reasoning?: boolean;
	[key: string]: unknown;
}

export interface ProviderEntry {
	name?: string;
	baseUrl?: string;
	api?: string;
	apiKey?: string;
	/** Pi-resolved custom request header values. These may contain literal secrets or $ENV refs. */
	headers?: Record<string, string>;
	authHeader?: boolean;
	compat?: Record<string, unknown>;
	models?: ModelEntry[];
	[key: string]: unknown;
}

export interface ModelsFile {
	providers: Record<string, ProviderEntry>;
	[key: string]: unknown;
}

export interface ModelDestination {
	modelId: string;
	providerId: string;
	api: string;
	baseUrl: string;
}


/** pi's config dir: PI_CODING_AGENT_DIR (from plugin env or process env), else ~/.pi/agent. */
export function agentDir(envOverride?: Record<string, string>): string {
	const fromEnv = envOverride?.PI_CODING_AGENT_DIR || process.env.PI_CODING_AGENT_DIR;
	if (fromEnv) return fromEnv.replace(/^~(?=$|[\\/])/, os.homedir());
	return path.join(os.homedir(), ".pi", "agent");
}

function readJson<T>(file: string, fallback: T): T {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (e: any) {
		if (e?.code === "ENOENT") return fallback;
		throw e;
	}
	if (!text.trim()) return fallback;
	try {
		return JSON.parse(text) as T;
	} catch (e) {
		// Never overwrite a file we can't parse — the user may be mid-edit.
		throw new Error(`${path.basename(file)} isn't valid JSON (${(e as Error).message}). Fix it before editing here.`);
	}
}

function writeJsonAtomic(file: string, data: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const text = JSON.stringify(data, null, 2) + "\n";
	if (fs.existsSync(file)) {
		const prev = fs.readFileSync(file, "utf8");
		if (prev === text) return;
		fs.writeFileSync(file + ".bak", prev);
	}
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(tmp, text);
	fs.renameSync(tmp, file);
}

export class PiConfig {
	constructor(readonly dir: string, private readonly envOverride: Record<string, string> = {}) {}

	get modelsPath(): string {
		return path.join(this.dir, "models.json");
	}
	get settingsPath(): string {
		return path.join(this.dir, "settings.json");
	}

	readModels(): ModelsFile {
		const data = readJson<ModelsFile>(this.modelsPath, { providers: {} });
		if (!data.providers || typeof data.providers !== "object") data.providers = {};
		return data;
	}

	/** Resolve an explicit provider/model from local Pi config, including per-model overrides. */
	resolveDestination(modelId: string): ModelDestination | null {
		const slash = modelId.indexOf("/");
		if (slash <= 0 || slash === modelId.length - 1) return null;
		const providerId = modelId.slice(0, slash);
		const id = modelId.slice(slash + 1);
		const provider = this.readModels().providers[providerId];
		const model = provider?.models?.find((entry) => entry.id === id);
		if (!provider || !model) return null;
		const api = typeof model.api === "string" ? model.api : provider.api;
		const baseUrl = typeof model.baseUrl === "string" ? model.baseUrl : provider.baseUrl;
		if (!api || !baseUrl) return null;
		return { modelId: `${providerId}/${id}`, providerId, api, baseUrl };
	}

	/** A nonreversible cache key that changes when effective provider/model config changes. */
	configurationFingerprint(modelId: string): string | null {
		const destination = this.resolveDestination(modelId);
		if (!destination) return null;
		const provider = this.readModels().providers[destination.providerId];
		const model = provider?.models?.find((entry) => entry.id === modelId.slice(modelId.indexOf("/") + 1));
		if (!provider || !model) return null;
		const modelKey = typeof model.apiKey === "string" ? model.apiKey : undefined;
		const key = modelKey ?? provider.apiKey;
		const resolveReference = (value: string | undefined) => {
			const envMatch = typeof value === "string" ? /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(value) : null;
			if (value?.startsWith("!")) return undefined;
			return envMatch ? this.envOverride[envMatch[1]] ?? process.env[envMatch[1]] ?? null : value;
		};
		const headers = Object.fromEntries(Object.entries({ ...(provider.headers ?? {}), ...((model.headers && typeof model.headers === "object" ? model.headers : {}) as Record<string, string>) })
			.map(([name, value]) => [name, resolveReference(value)]));
		if (key?.startsWith("!") || Object.values(headers).some((value) => value === undefined)) return null;
		const credential = resolveReference(key);
		let piAuthFingerprint: string;
		try {
			piAuthFingerprint = createHash("sha256").update(fs.readFileSync(path.join(this.dir, "auth.json"))).digest("hex");
		} catch (error: any) {
			if (error?.code !== "ENOENT") return null;
			piAuthFingerprint = "no-auth-file";
		}
		const { apiKey: _providerKey, headers: _providerHeaders, ...safeProvider } = provider;
		const { apiKey: _modelKey, headers: _modelHeaders, ...safeModel } = model;
		return createHash("sha256").update(JSON.stringify({ destination, provider: safeProvider, model: safeModel, headers, credential, piAuthFingerprint })).digest("hex");
	}

	/** Nonreversible in-memory identity for binding transient UI results, including noncacheable credentials. */
	configurationIdentity(modelId: string): string | null {
		const destination = this.resolveDestination(modelId);
		if (!destination) return null;
		const provider = this.readModels().providers[destination.providerId];
		const model = provider?.models?.find((entry) => entry.id === modelId.slice(modelId.indexOf("/") + 1));
		if (!provider || !model) return null;
		return createHash("sha256").update(JSON.stringify({ modelId, destination, provider, model })).digest("hex");
	}


	/** Read-modify-write so concurrent edits by other tools between our reads aren't lost. */
	updateModels(mutate: (data: ModelsFile) => void): ModelsFile {
		const data = this.readModels();
		mutate(data);
		writeJsonAtomic(this.modelsPath, data);
		return data;
	}

	upsertProvider(id: string, patch: ProviderEntry, options: { clearApiKey?: boolean; noAuthPlaceholder?: boolean } = {}): ModelsFile {
		return this.updateModels((d) => {
			const existing = d.providers[id] ?? {};
			const merged: ProviderEntry = { ...existing, ...patch };
			if (options.clearApiKey) {
				if (options.noAuthPlaceholder) merged.apiKey = "local";
				else delete merged.apiKey;
				merged.authHeader = false;
			}
			// Merge compat shallowly so tuned flags we don't know about survive.
			if (existing.compat || patch.compat) merged.compat = { ...(existing.compat ?? {}), ...(patch.compat ?? {}) };
			if (!patch.models) merged.models = existing.models ?? [];
			d.providers[id] = merged;
		});
	}

	removeProvider(id: string): ModelsFile {
		return this.updateModels((d) => {
			delete d.providers[id];
		});
	}

	upsertModel(providerId: string, model: ModelEntry): ModelsFile {
		return this.updateModels((d) => {
			const p = d.providers[providerId];
			if (!p) throw new Error(`Provider "${providerId}" doesn't exist in models.json`);
			const models = (p.models ??= []);
			const i = models.findIndex((m) => m.id === model.id);
			if (i >= 0) models[i] = { ...models[i], ...model };
			else models.push(model);
		});
	}

	removeModel(providerId: string, modelId: string): ModelsFile {
		return this.updateModels((d) => {
			const p = d.providers[providerId];
			if (p?.models) p.models = p.models.filter((m) => m.id !== modelId);
		});
	}

	readSettings(): Record<string, any> {
		return readJson<Record<string, any>>(this.settingsPath, {});
	}

	updateSettings(mutate: (s: Record<string, any>) => void): void {
		const s = this.readSettings();
		mutate(s);
		writeJsonAtomic(this.settingsPath, s);
	}

	/** Per-model compaction reserve (tokens kept free before pi compacts). */
	getReserveTokens(providerId: string, modelId: string): number | undefined {
		return this.readSettings().compaction?.modelOverrides?.[`${providerId}/${modelId}`]?.reserveTokens;
	}

	setReserveTokens(providerId: string, modelId: string, tokens: number | undefined): void {
		this.updateSettings((s) => {
			const key = `${providerId}/${modelId}`;
			s.compaction ??= {};
			s.compaction.modelOverrides ??= {};
			if (tokens === undefined) {
				const o = s.compaction.modelOverrides[key];
				if (o) delete o.reserveTokens;
				if (o && !Object.keys(o).length) delete s.compaction.modelOverrides[key];
			} else {
				s.compaction.modelOverrides[key] = { ...(s.compaction.modelOverrides[key] ?? {}), reserveTokens: tokens };
			}
		});
	}

	/** pi's idle timeout for streaming HTTP responses (ms). Local models can be slow to first token. */
	getIdleTimeoutMs(): number | "disabled" | undefined {
		return this.readSettings().httpIdleTimeoutMs;
	}

	setIdleTimeoutMs(value: number | "disabled" | undefined): void {
		this.updateSettings((s) => {
			if (value === undefined) delete s.httpIdleTimeoutMs;
			else s.httpIdleTimeoutMs = value;
		});
	}
}

/** Providers whose base URL points at this machine or a private LAN address. */
export function isLocalUrl(url: string | undefined): boolean {
	if (!url) return false;
	try {
		const h = new URL(url).hostname.replace(/^\[|\]$/g, "");
		return (
			h === "localhost" ||
			h.endsWith(".localhost") ||
			h.endsWith(".local") ||
			h === "::1" ||
			/^127\./.test(h) ||
			/^10\./.test(h) ||
			/^192\.168\./.test(h) ||
			/^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
			/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) // tailscale CGNAT range
		);
	} catch {
		return false;
	}
}

export function formatTokens(n: number | undefined): string {
	if (!n) return "";
	if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1000) return `${Math.round(n / 1024) === n / 1024 ? n / 1024 : Math.round(n / 1000)}K`;
	return String(n);
}
