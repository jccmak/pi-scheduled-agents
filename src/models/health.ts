import { describeNetworkError, httpRequest } from "./discovery";

/**
 * Cached reachability of model endpoints, keyed by base URL.
 * Lets the picker show health dots and lets us refuse to send to a dead server
 * with a clear message instead of an opaque provider error.
 */

export type HealthState = "up" | "down" | "checking" | "unknown";

export interface Health {
	state: HealthState;
	error?: string;
	checkedAt: number;
	/** Model ids the server reported, when it answered. */
	models?: string[];
}

const TTL_MS = 10_000;

export class HealthMonitor {
	private cache = new Map<string, Health>();
	private inflight = new Map<string, Promise<Health>>();
	private listeners = new Set<(baseUrl: string, h: Health) => void>();

	get(baseUrl: string): Health {
		return this.cache.get(norm(baseUrl)) ?? { state: "unknown", checkedAt: 0 };
	}

	onChange(fn: (baseUrl: string, h: Health) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	/** Check (or return a fresh cached result). `force` bypasses the cache. */
	check(baseUrl: string, apiKey?: string, force = false): Promise<Health> {
		const key = norm(baseUrl);
		const cached = this.cache.get(key);
		if (!force && cached && cached.state !== "checking" && Date.now() - cached.checkedAt < TTL_MS) return Promise.resolve(cached);
		const running = this.inflight.get(key);
		if (running) return running;

		if (!cached || cached.state === "unknown") this.set(key, { state: "checking", checkedAt: Date.now() });
		const p = (async (): Promise<Health> => {
			const headers: Record<string, string> = apiKey && !/^\$|^!/.test(apiKey) ? { Authorization: `Bearer ${apiKey}` } : {};
			try {
				const r = await httpRequest(`${key}/models`, { headers, timeoutMs: 2500 });
				if (r.status >= 500) return { state: "down", checkedAt: Date.now(), error: `HTTP ${r.status}` };
				let models: string[] | undefined;
				try {
					models = (r.json()?.data ?? []).map((m: any) => String(m.id));
				} catch {
					/* some servers 404 /models but still serve chat */
				}
				return { state: "up", checkedAt: Date.now(), models };
			} catch (e) {
				return { state: "down", checkedAt: Date.now(), error: describeNetworkError(e, key) };
			}
		})().then((h) => {
			this.inflight.delete(key);
			this.set(key, h);
			return h;
		});
		this.inflight.set(key, p);
		return p;
	}

	private set(key: string, h: Health): void {
		this.cache.set(key, h);
		for (const l of this.listeners) l(key, h);
	}
}

function norm(u: string): string {
	return u.replace(/\/+$/, "");
}
