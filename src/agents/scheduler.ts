/**
 * Agent scheduler: decides WHEN scheduled agents run. The plugin queues the runs one at a time.
 *
 * Pure module (no Obsidian imports). Time comes from `host.now()`, persistence from a `ScheduleStore`,
 * and everything device-specific (the toggle, busy checks, model server, enqueueing) is on the host.
 *
 * Safety model: an agent never runs unless its current content hash was approved on this device.
 *
 * Contract with the plugin: `tick()` calls `host.run` when an agent is due. The plugin then calls
 * `recordStart` when the run actually starts, or `deferRun` when it could not start (model server down).
 * The scheduler itself never writes `lastRun` for a run it only requested.
 */
import { createHash } from "crypto";
import type { AgentSpec } from "./agentFile";
import { nextRun, parseSchedule, Schedule } from "./schedule";

export interface AgentEntry {
	path: string;
	spec: AgentSpec;
	/** agentHash(file text). */
	hash: string;
	/** The runnable-model check that failed for this agent. */
	modelProblem?: string;
	modifiedAt?: number;
	/** For a pipeline: the resolved steps, in order (only the ones that resolved; see spec.problems). */
	steps?: { name: string; path: string; spec: AgentSpec }[];
}

/** sha256 hex of the text with CRLF normalized to LF, so line-ending changes don't look like edits. */
export function agentHash(text: string): string {
	return createHash("sha256").update(text.replace(/\r\n/g, "\n"), "utf8").digest("hex");
}

export interface SchedulerState {
	version: 1;
	/** Approved content hash and approval time (ISO) per agent path. */
	approved: Record<string, { hash: string; at: string }>;
	/** Last scheduled run start (ISO) per agent path, written by recordStart. Manual runs don't change it. */
	lastRun: Record<string, string>;
	/** Paused on this device. */
	paused: string[];
	/** Time (ISO) each agent was last resumed from pause. Optional; absent in older state. */
	resumedAt?: Record<string, string>;
	/** Time (ISO) the device "run scheduled agents" toggle was last turned on. Optional; absent in older state. */
	enabledAt?: string;
	/** Time (ISO) the device toggle was last turned off. Cleared when it is turned on again. Optional. */
	disabledAt?: string;
}

export function emptyState(): SchedulerState {
	return { version: 1, approved: {}, lastRun: {}, paused: [] };
}

export interface ScheduleStore {
	load(): SchedulerState | null;
	save(state: SchedulerState): void;
}

export interface SchedulerHost {
	now(): Date;
	/** "Run scheduled agents on this device" toggle. */
	enabled(): boolean;
	requiresApproval?(): boolean;
	agents(): Promise<AgentEntry[]>;
	/** Queued or running right now (any reason). */
	isBusy(path: string): boolean;
	/** Whether the agent's model server answers. Return true when unknown or remote. */
	serverUp(spec: AgentSpec): Promise<boolean>;
	/** Enqueue a run; fire and forget. The plugin calls recordStart or deferRun once it knows whether the run started. */
	run(path: string, reason: "scheduled" | "catch-up", eligibilityToken?: number, expectedHash?: string): void;
	notify?(message: string): void;
}

export type ScheduleStatus =
	| { kind: "manual" } // schedule is manual
	| { kind: "invalid"; error: string } // schedule doesn't parse, or spec.problems non-empty (error = first problem)
	| { kind: "disabled" } // spec.enabled === false
	| { kind: "needs-approval" } // never approved on this device
	| { kind: "changed" } // approved hash != current hash
	| { kind: "paused" } // paused on this device
	| { kind: "off-device" } // host.enabled() false (but otherwise scheduled & approved)
	| { kind: "waiting"; until: Date; detail: string } // server down, retry at `until`
	| { kind: "scheduled"; next: Date | null; lastRun?: Date };

interface Deferral {
	/** Epoch ms before which the agent is not retried. */
	until: number;
	detail: string;
	/**
	 * Reference time (epoch ms) the deferred run was computed from. A retry with the same reference is the
	 * same occurrence, so it is not treated as missed.
	 */
	ref: number;
}

const MINUTE_MS = 60_000;
/** Device toggle off for at most this long counts as brief: turning it back on keeps each schedule's cadence. */
const BRIEF_OFF_MS = 10 * MINUTE_MS;

/** Normalize whatever the store returned. Unknown or wrong-version data becomes an empty state (fails closed). */
function normalizeState(raw: unknown): SchedulerState {
	if (!isRecord(raw) || raw.version !== 1) return emptyState();
	const state = emptyState();
	if (isRecord(raw.approved)) {
		for (const [path, value] of Object.entries(raw.approved)) {
			if (isRecord(value) && typeof value.hash === "string" && typeof value.at === "string" && !Number.isNaN(Date.parse(value.at))) {
				state.approved[path] = { hash: value.hash, at: value.at };
			}
		}
	}
	if (isRecord(raw.lastRun)) {
		for (const [path, value] of Object.entries(raw.lastRun)) {
			if (isIso(value)) state.lastRun[path] = value;
		}
	}
	if (Array.isArray(raw.paused)) {
		state.paused = [...new Set(raw.paused.filter((p): p is string => typeof p === "string"))];
	}
	if (isRecord(raw.resumedAt)) {
		const resumedAt: Record<string, string> = {};
		for (const [path, value] of Object.entries(raw.resumedAt)) {
			if (isIso(value)) resumedAt[path] = value;
		}
		state.resumedAt = resumedAt;
	}
	if (isIso(raw.enabledAt)) state.enabledAt = raw.enabledAt;
	if (isIso(raw.disabledAt)) state.disabledAt = raw.disabledAt;
	return state;
}

function isIso(v: unknown): v is string {
	return typeof v === "string" && !Number.isNaN(Date.parse(v));
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Move a keyed record entry; a missing source removes whatever the target held. */
function moveKey<T>(record: Record<string, T>, from: string, to: string): void {
	if (Object.prototype.hasOwnProperty.call(record, from)) {
		record[to] = record[from];
		delete record[from];
	} else {
		delete record[to];
	}
}

/** Remove every key that is not in `keep`. */
function dropKeysNotIn(record: Record<string, unknown>, keep: Set<string>): void {
	for (const key of Object.keys(record)) {
		if (!keep.has(key)) delete record[key];
	}
}

/** Provider part of "provider/model", e.g. "local" for "local/qwen3". */
function providerOf(spec: AgentSpec): string | undefined {
	if (!spec.model || !spec.model.includes("/")) return undefined;
	return spec.model.slice(0, spec.model.indexOf("/"));
}

/**
 * The occurrence a schedule is serving, and whether it is due now.
 * Interval: due at ref + every. Calendar: the first fire time after ref, due once it has passed.
 * `ref` is the scheduler's reference time for the agent (see Scheduler.reference).
 */
function occurrence(schedule: Schedule, now: Date, ref: Date): { due: boolean; t: Date | null } {
	if (schedule.kind === "interval") {
		const t = new Date(ref.getTime() + schedule.everyMs);
		return { due: now.getTime() >= t.getTime(), t };
	}
	if (schedule.kind === "calendar") {
		const t = nextRun(schedule, ref);
		return { due: t !== null && t.getTime() <= now.getTime(), t };
	}
	return { due: false, t: null };
}

/** Next time an approved, scheduled agent should run: now if it is due, otherwise the next future occurrence. */
function nextFire(schedule: Schedule, now: Date, ref: Date): Date | null {
	if (schedule.kind === "interval") {
		return new Date(Math.max(now.getTime(), ref.getTime() + schedule.everyMs));
	}
	if (schedule.kind === "calendar") {
		const t = nextRun(schedule, ref);
		return t !== null && t.getTime() <= now.getTime() ? new Date(now.getTime()) : t;
	}
	return null;
}

export class Scheduler {
	readonly state: SchedulerState;
	/** Message of the last failed save, or null when the last save worked. The in-memory state is current either way. */
	lastSaveError: string | null = null;

	private readonly host: SchedulerHost;
	private readonly store: ScheduleStore;
	private readonly sleepGapMs: number;
	private readonly deferMs: number;
	private readonly graceMs: number;

	private inFlight = false;
	private lastTickAt: number | undefined;
	private deferrals = new Map<string, Deferral>();
	/** Agents whose "waiting for the model server" notice was already shown during the current outage. */
	private outageNotified = new Set<string>();
	/** Display name per path, from the last listing, for notices. */
	private names = new Map<string, string>();
	private eligibilitySequence = 0;
	private eligibilityEpoch = 0;
	private queuedEligibility = new Map<string, { token: number; hash: string; requiresApproval: boolean; approvedAt?: string }>();

	constructor(host: SchedulerHost, store: ScheduleStore, opts: { sleepGapMs?: number; deferMs?: number; graceMs?: number } = {}) {
		this.host = host;
		this.store = store;
		this.sleepGapMs = opts.sleepGapMs ?? 2 * MINUTE_MS;
		this.deferMs = opts.deferMs ?? 5 * MINUTE_MS;
		this.graceMs = opts.graceMs ?? 5 * MINUTE_MS;
		let raw: SchedulerState | null = null;
		try {
			raw = store.load();
		} catch (e) {
			console.warn("[pi-copilot] scheduler: could not load schedule state; starting empty", e);
		}
		this.state = normalizeState(raw);
	}

	/** Check every agent once. Never overlaps itself (a tick while one is in flight returns immediately). */
	async tick(): Promise<void> {
		if (this.inFlight) return;
		this.inFlight = true;
		try {
			await this.runTick();
		} finally {
			this.inFlight = false;
		}
	}

	status(entry: AgentEntry): ScheduleStatus {
		const { spec, path } = entry;
		const parsed = parseSchedule(spec.schedule);
		if (!("schedule" in parsed)) return { kind: "invalid", error: parsed.error };
		if (spec.problems.length > 0) return { kind: "invalid", error: spec.problems[0] };
		if (parsed.schedule.kind === "manual") return { kind: "manual" };
		if (spec.enabled === false) return { kind: "disabled" };
		const approval = this.state.approved[path];
		if (this.requiresApproval()) {
			if (!approval) return { kind: "needs-approval" };
			if (approval.hash !== entry.hash) return { kind: "changed" };
		}
		if (this.isPaused(path)) return { kind: "paused" };
		if (!this.host.enabled()) return { kind: "off-device" };

		const now = this.host.now();
		const deferral = this.deferrals.get(path);
		if (deferral && deferral.until > now.getTime()) {
			return { kind: "waiting", until: new Date(deferral.until), detail: deferral.detail };
		}
		const ref = this.reference(path, now, entry.modifiedAt);
		const next = nextFire(parsed.schedule, now, ref);
		const last = this.lastRunDate(path);
		return last ? { kind: "scheduled", next, lastRun: last } : { kind: "scheduled", next };
	}

	isApproved(entry: AgentEntry): boolean {
		return this.state.approved[entry.path]?.hash === entry.hash;
	}

	private requiresApproval(): boolean { return this.host.requiresApproval?.() !== false; }

	approve(entry: AgentEntry): void {
		this.eligibilityEpoch++;
		this.queuedEligibility.delete(entry.path);
		this.state.approved[entry.path] = { hash: entry.hash, at: this.host.now().toISOString() };
		this.save();
	}

	setPaused(path: string, paused: boolean): void {
		this.setPausedMany([path], paused);
	}

	setPausedMany(paths: readonly string[], paused: boolean): void {
		const targets = new Set(paths);
		if (!targets.size) return;
		this.eligibilityEpoch++;
		for (const path of targets) this.queuedEligibility.delete(path);
		const without = this.state.paused.filter((path) => !targets.has(path));
		this.state.paused = paused ? [...without, ...targets] : without;
		if (!paused) {
			const resumedAt = this.state.resumedAt ??= {};
			const now = this.host.now().toISOString();
			for (const path of targets) resumedAt[path] = now;
		}
		this.save();
	}

	isPaused(path: string): boolean {
		return this.state.paused.includes(path);
	}

	/**
	 * Call when the device "run scheduled agents" toggle changes. Turning it off records disabledAt. Turning it on
	 * records enabledAt, so occurrences before now are not caught up, unless the device was off for no more than
	 * BRIEF_OFF_MS: then enabledAt is kept and a brief off/on doesn't reset each schedule's cadence.
	 */
	setDeviceEnabled(on: boolean): void {
		this.eligibilityEpoch++;
		this.queuedEligibility.clear();
		const nowMs = this.host.now().getTime();
		if (!on) {
			this.state.disabledAt = new Date(nowMs).toISOString();
			this.save();
			return;
		}
		const offAt = this.state.disabledAt === undefined ? NaN : Date.parse(this.state.disabledAt);
		// An off time ahead of the clock (the clock was set back) is not a brief gap: treat it as never recorded.
		const brief = !Number.isNaN(offAt) && offAt <= nowMs && nowMs - offAt <= BRIEF_OFF_MS;
		delete this.state.disabledAt;
		if (!brief || this.state.enabledAt === undefined) this.state.enabledAt = new Date(nowMs).toISOString();
		this.save();
	}

	/** A scheduled request remains eligible only while its approval and device state still match. */
	isEligible(path: string, token: number): boolean {
		const queued = this.queuedEligibility.get(path);
		const approval = this.state.approved[path];
		return !!queued && queued.token === token && queued.requiresApproval === this.requiresApproval()
			&& (!queued.requiresApproval || (approval?.hash === queued.hash && approval.at === queued.approvedAt))
			&& this.host.enabled() && !this.isPaused(path);
	}

	/** Call when a scheduled run actually starts. Records lastRun and clears any deferral for the agent. */
	recordStart(path: string, at?: Date): void {
		this.queuedEligibility.delete(path);
		this.state.lastRun[path] = (at ?? this.host.now()).toISOString();
		this.deferrals.delete(path);
		this.outageNotified.delete(path);
		this.save();
	}

	/**
	 * Call when a scheduled run could not start (the model server is down at start). The agent waits `deferMs`
	 * and is retried for the same occurrence. `detail` should read like "Waiting for local".
	 */
	deferRun(path: string, detail: string, modifiedAt?: number): void {
		const now = this.host.now();
		const ref = this.reference(path, now, modifiedAt);
		this.deferrals.set(path, { until: now.getTime() + this.deferMs, detail, ref: ref.getTime() });
		this.notifyOutage(path, detail);
	}

	/** Drop all state for agents whose paths are not in `paths` (e.g. files that no longer exist). */
	prune(paths: string[]): void {
		const keep = new Set(paths);
		dropKeysNotIn(this.state.approved, keep);
		dropKeysNotIn(this.state.lastRun, keep);
		if (this.state.resumedAt) dropKeysNotIn(this.state.resumedAt, keep);
		this.state.paused = this.state.paused.filter((p) => keep.has(p));
		for (const path of [...this.deferrals.keys()]) if (!keep.has(path)) this.deferrals.delete(path);
		for (const path of [...this.outageNotified]) if (!keep.has(path)) this.outageNotified.delete(path);
		for (const path of [...this.names.keys()]) if (!keep.has(path)) this.names.delete(path);
		this.save();
	}

	/** Carry approval, last run and pause state to a renamed agent file. */
	rename(oldPath: string, newPath: string): void {
		if (oldPath === newPath) return;
		moveKey(this.state.approved, oldPath, newPath);
		moveKey(this.state.lastRun, oldPath, newPath);
		if (this.state.resumedAt) moveKey(this.state.resumedAt, oldPath, newPath);
		const wasPaused = this.isPaused(oldPath);
		this.state.paused = this.state.paused.filter((p) => p !== oldPath && p !== newPath);
		if (wasPaused) this.state.paused.push(newPath);
		const deferral = this.deferrals.get(oldPath);
		this.deferrals.delete(oldPath);
		this.deferrals.delete(newPath);
		if (deferral) this.deferrals.set(newPath, deferral);
		if (this.outageNotified.delete(oldPath)) this.outageNotified.add(newPath);
		const name = this.names.get(oldPath);
		this.names.delete(oldPath);
		if (name !== undefined) this.names.set(newPath, name);
		this.save();
	}

	/** Remove all state for an agent path. */
	forget(path: string): void {
		delete this.state.approved[path];
		delete this.state.lastRun[path];
		if (this.state.resumedAt) delete this.state.resumedAt[path];
		this.state.paused = this.state.paused.filter((p) => p !== path);
		this.deferrals.delete(path);
		this.outageNotified.delete(path);
		this.names.delete(path);
		this.save();
	}

	private async runTick(): Promise<void> {
		const now = this.host.now();
		const nowMs = now.getTime();
		const sleepDetected = this.lastTickAt === undefined || nowMs - this.lastTickAt > this.sleepGapMs;
		this.lastTickAt = nowMs;

		if (!this.host.enabled()) return;

		let entries: AgentEntry[];
		try {
			entries = await this.host.agents();
		} catch (e) {
			console.warn("[pi-copilot] scheduler: could not list agents; skipping this tick", e);
			return;
		}

		let catchUps = 0;
		for (const entry of entries) {
			this.names.set(entry.path, entry.spec.name);
			if ((await this.consider(entry, now)) === "catch-up") catchUps++;
		}
		if (sleepDetected && catchUps > 0) {
			this.host.notify?.(`Catching up on ${catchUps} missed agent run(s).`);
		}
	}

	/** Decide whether one agent runs on this tick and ask the host to start it if so. Returns the reason when a run was requested. */
	private async consider(entry: AgentEntry, now: Date): Promise<"scheduled" | "catch-up" | null> {
		const { spec, path } = entry;
		const parsed = parseSchedule(spec.schedule);
		if (!("schedule" in parsed) || parsed.schedule.kind === "manual") return null;
		if (spec.problems.length > 0 || spec.enabled === false) return null;
		const requiresApproval = this.requiresApproval();
		const approval = this.state.approved[path];
		if (requiresApproval && approval?.hash !== entry.hash) return null;
		if (this.isPaused(path) || this.host.isBusy(path)) return null;

		const nowMs = now.getTime();
		const deferral = this.deferrals.get(path);
		if (deferral && deferral.until > nowMs) return null;

		const ref = this.reference(path, now, entry.modifiedAt);
		const { due, t } = occurrence(parsed.schedule, now, ref);
		if (!due || !t) return null;

		// A retry of a run already deferred for this reference is not "missed": the server outage caused the delay.
		const retrying = deferral !== undefined && deferral.ref === ref.getTime();
		const missed = !retrying && nowMs - t.getTime() > this.graceMs;
		if (missed && spec.catchUp === false) {
			this.setLastRun(path, now);
			return null;
		}

		const eligibilityEpoch = this.eligibilityEpoch;
		let up: boolean;
		try {
			up = await this.host.serverUp(spec);
		} catch (e) {
			console.warn(`[pi-copilot] scheduler: server check failed for ${path}`, e);
			up = false;
		}
		// State may have changed while we were waiting on the server.
		if (eligibilityEpoch !== this.eligibilityEpoch || !this.stillDue(entry, requiresApproval, approval?.at, t)) return null;

		if (!up) {
			const provider = providerOf(spec);
			this.deferrals.set(path, {
				until: nowMs + this.deferMs,
				detail: provider ? `Waiting for ${provider}` : "Waiting for the model server",
				ref: ref.getTime(),
			});
			this.notifyOutage(path, provider ? `Waiting for ${provider}` : "Waiting for the model server", spec.name);
			return null;
		}

		this.deferrals.delete(path);
		this.outageNotified.delete(path);
		const reason = missed ? "catch-up" : "scheduled";
		const token = ++this.eligibilitySequence;
		this.queuedEligibility.set(path, { token, hash: entry.hash, requiresApproval, approvedAt: approval?.at });
		this.host.run(path, reason, token, entry.hash);
		return reason;
	}

	/** Re-check after an await: still enabled, still approved with the same hash and time, not paused, not busy, same occurrence due. */
	private stillDue(entry: AgentEntry, requiresApproval: boolean, approvedAt: string | undefined, t: Date): boolean {
		const { path } = entry;
		if (!this.host.enabled() || this.requiresApproval() !== requiresApproval) return false;
		const current = this.state.approved[path];
		if (requiresApproval && (current?.hash !== entry.hash || current.at !== approvedAt)) return false;
		if (this.isPaused(path) || this.host.isBusy(path)) return false;
		const parsed = parseSchedule(entry.spec.schedule);
		if (!("schedule" in parsed)) return false;
		const now = this.host.now();
		const again = occurrence(parsed.schedule, now, this.reference(path, now, entry.modifiedAt));
		return again.due && again.t !== null && again.t.getTime() === t.getTime();
	}

	/**
	 * Reference time for an agent's schedule: the latest of its last run, approval, resume and device-enable
	 * (missing ones are ignored). Occurrences at or before it are not caught up, so re-approving, resuming or
	 * turning the device on never fires a backlog. Any of those times ahead of the clock (the clock was set
	 * forward, then back) is clamped to now and persisted, so the schedule fires at its next real occurrence.
	 * The approval is clamped in place, so a caller holding the approval object sees the clamped time.
	 */
	private reference(path: string, now: Date, modifiedAt?: number): Date {
		const nowMs = now.getTime();
		const nowIso = now.toISOString();
		const ahead = (v: string | undefined): boolean => v !== undefined && Date.parse(v) > nowMs;
		const approval = this.requiresApproval() ? this.state.approved[path] : undefined;
		let changed = false;
		if (approval && ahead(approval.at)) {
			approval.at = nowIso;
			changed = true;
		}
		if (ahead(this.state.lastRun[path])) {
			this.state.lastRun[path] = nowIso;
			changed = true;
		}
		if (this.state.resumedAt && ahead(this.state.resumedAt[path])) {
			this.state.resumedAt[path] = nowIso;
			changed = true;
		}
		if (ahead(this.state.enabledAt)) {
			this.state.enabledAt = nowIso;
			changed = true;
		}
		if (changed) this.save();
		const times = [this.state.lastRun[path], approval?.at, this.state.resumedAt?.[path], this.state.enabledAt]
			.filter(isIso)
			.map((v) => Date.parse(v));
		if (!this.requiresApproval() && modifiedAt !== undefined && Number.isFinite(modifiedAt)) times.push(Math.min(modifiedAt, nowMs));
		return times.length ? new Date(Math.max(...times)) : now;
	}

	/** Show the "waiting" notice once per outage for an agent. `detail` reads like "Waiting for local". */
	private notifyOutage(path: string, detail: string, name?: string): void {
		if (this.outageNotified.has(path)) return;
		this.outageNotified.add(path);
		const label = name ?? this.names.get(path) ?? path.replace(/^.*\//, "").replace(/\.md$/, "");
		const text = detail.charAt(0).toLowerCase() + detail.slice(1);
		this.host.notify?.(`${label} is ${text}; will retry.`);
	}

	private lastRunDate(path: string): Date | undefined {
		const v = this.state.lastRun[path];
		return v === undefined ? undefined : new Date(v);
	}

	private setLastRun(path: string, at: Date): void {
		this.state.lastRun[path] = at.toISOString();
		this.save();
	}

	/** Persist state. A failing store is logged, never thrown: approve/pause must not break because of storage. */
	private save(): void {
		try {
			this.store.save(this.state);
			this.lastSaveError = null;
		} catch (e) {
			this.lastSaveError = e instanceof Error ? e.message : String(e);
			console.warn("[pi-copilot] scheduler: could not save schedule state", e);
		}
	}
}
