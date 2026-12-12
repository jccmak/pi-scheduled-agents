// Unit tests for the agent scheduler (src/agents/scheduler.ts). Bundled with esbuild and run with `node --test`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import { AgentSpec, parseAgentFile } from "../src/agents/agentFile";
import { AgentEntry, agentHash, emptyState, Scheduler, SchedulerHost, SchedulerState, ScheduleStore } from "../src/agents/scheduler";

const MIN = 60_000;
const HOUR = 60 * MIN;

/** Local time on 1 December 2026 (or the given day of December). */
const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute);

class FakeClock {
	private t: number;
	constructor(start: Date) {
		this.t = start.getTime();
	}
	now(): Date {
		return new Date(this.t);
	}
	set(d: Date): void {
		this.t = d.getTime();
	}
	advance(ms: number): void {
		this.t += ms;
	}
}

class FakeHost implements SchedulerHost {
	isOn = true;
	requireApproval = true;
	list: AgentEntry[] = [];
	busy = new Set<string>();
	upFn: (spec: AgentSpec) => Promise<boolean> = async () => true;
	agentsError = false;
	serverCalls = 0;
	runs: { path: string; reason: string }[] = [];
	tokens: Array<{ path: string; token: number | undefined }> = [];
	notes: string[] = [];
	onRun?: (path: string) => void;
	/** Like the plugin: when a run starts, the scheduler is told via recordStart. Off = the run never starts. */
	autoStart = true;
	scheduler?: Scheduler;

	constructor(readonly clock: FakeClock) {}

	now(): Date {
		return this.clock.now();
	}
	enabled(): boolean {
		return this.isOn;
	}
	requiresApproval(): boolean { return this.requireApproval; }
	async agents(): Promise<AgentEntry[]> {
		if (this.agentsError) throw new Error("vault unavailable");
		return this.list;
	}
	isBusy(path: string): boolean {
		return this.busy.has(path);
	}
	serverUp(spec: AgentSpec): Promise<boolean> {
		this.serverCalls++;
		return this.upFn(spec);
	}
	run(path: string, reason: "scheduled" | "catch-up", token?: number): void {
		this.runs.push({ path, reason });
		this.tokens.push({ path, token });
		if (this.autoStart) this.scheduler?.recordStart(path, this.now());
		this.onRun?.(path);
	}
	notify(message: string): void {
		this.notes.push(message);
	}
}

test("automatic schedules need no approval and a policy change invalidates queued runs", async () => {
	const { clock, host, s } = setup();
	host.requireApproval = false;
	host.autoStart = false;
	const a = entryOf("a", "schedule: every 1h");
	a.modifiedAt = clock.now().getTime();
	host.list = [a];
	s.setDeviceEnabled(true);
	assert.equal(s.status(a).kind, "scheduled");
	clock.advance(HOUR);
	await s.tick();
	assert.equal(host.tokens.length, 1);
	assert.equal(s.isEligible(a.path, host.tokens[0].token!), true);
	assert.equal(s.state.approved[a.path], undefined);
	host.requireApproval = true;
	assert.equal(s.isEligible(a.path, host.tokens[0].token!), false);
	assert.equal(s.status(a).kind, "needs-approval");
});

test("queued scheduled requests lose eligibility after a device off/on toggle", async () => {
	const { clock, host, s } = setup();
	const a = entryOf("a", "schedule: every 1h");
	const b = entryOf("b", "schedule: every 1h");
	host.list = [a, b];
	s.approve(a); s.approve(b); s.setDeviceEnabled(true);
	clock.advance(HOUR);
	host.autoStart = false;
	await s.tick();
	assert.equal(host.tokens.length, 2);
	for (const q of host.tokens) assert.equal(s.isEligible(q.path, q.token!), true);
	s.setDeviceEnabled(false);
	s.setDeviceEnabled(true);
	for (const q of host.tokens) assert.equal(s.isEligible(q.path, q.token!), false);
});

test("bulk pause invalidates queued launches and bulk resume preserves the master switch", async () => {
	const { clock, host, store, s } = setup();
	const a = entryOf("a", "schedule: every 1h");
	const b = entryOf("b", "schedule: every 1h");
	host.list = [a, b];
	s.approve(a); s.approve(b); s.setDeviceEnabled(true);
	clock.advance(HOUR);
	host.autoStart = false;
	await s.tick();
	assert.equal(host.tokens.length, 2);
	s.setPausedMany([a.path, b.path], true);
	assert.deepEqual(store.data?.paused, [a.path, b.path]);
	for (const q of host.tokens) assert.equal(s.isEligible(q.path, q.token!), false);
	host.isOn = false;
	s.setDeviceEnabled(false);
	s.setPausedMany([a.path, b.path], false);
	assert.deepEqual(store.data?.paused, []);
	assert.equal(store.data?.resumedAt?.[a.path], store.data?.resumedAt?.[b.path]);
	assert.equal(s.status(a).kind, "off-device");
});

test("off/on while a later scheduled request waits on server preparation invalidates it", async () => {
	const { clock, host, s } = setup();
	const a = entryOf("a", "schedule: every 1h");
	const b = entryOf("b", "schedule: every 1h");
	host.list = [a, b]; s.approve(a); s.approve(b); s.setDeviceEnabled(true);
	clock.advance(HOUR);
	host.autoStart = false;
	let release!: (value: boolean) => void;
	host.upFn = async (spec) => spec.name === "b" ? await new Promise<boolean>((resolve) => { release = resolve; }) : true;
	const tick = s.tick();
	while (!release) await new Promise((resolve) => setTimeout(resolve, 0));
	s.setDeviceEnabled(false); s.setDeviceEnabled(true);
	release(true);
	await tick;
	assert.deepEqual(host.runs.map((run) => run.path), [a.path]);
});

class MemStore implements ScheduleStore {
	data: SchedulerState | null = null;
	load(): SchedulerState | null {
		return this.data;
	}
	save(state: SchedulerState): void {
		// Copy, as a real store would serialize.
		this.data = JSON.parse(JSON.stringify(state)) as SchedulerState;
	}
}

/** Build an entry from frontmatter (without the --- lines) and a body, using the real parser. */
function entryOf(name: string, frontmatter: string, body = "Summarise the day.\n"): AgentEntry {
	const path = `Agents/${name}.md`;
	const text = `---\n${frontmatter}\n---\n${body}`;
	return { path, spec: parseAgentFile(path, text, parseYaml), hash: agentHash(text) };
}

function setup(opts?: { sleepGapMs?: number; deferMs?: number; graceMs?: number }) {
	const clock = new FakeClock(at(1, 10));
	const host = new FakeHost(clock);
	const store = new MemStore();
	const scheduler = new Scheduler(host, store, opts);
	host.scheduler = scheduler;
	return { clock, host, store, s: scheduler };
}

// ---------- hashing and state ----------

test("agentHash normalizes CRLF to LF and changes with content", () => {
	assert.equal(agentHash("a\r\nb\r\n"), agentHash("a\nb\n"));
	assert.notEqual(agentHash("a\nb\n"), agentHash("a\nc\n"));
	assert.match(agentHash("x"), /^[0-9a-f]{64}$/);
});

test("emptyState is version 1 with nothing in it", () => {
	assert.deepEqual(emptyState(), { version: 1, approved: {}, lastRun: {}, paused: [] });
});

test("unreadable or wrong-version stored state fails closed to empty", () => {
	const e = entryOf("a", "schedule: every 2h");
	const { host } = setup();
	for (const bad of [42, "junk", { version: 2, approved: { [e.path]: { hash: e.hash, at: at(1, 9).toISOString() } } }]) {
		const store = new MemStore();
		store.data = bad as unknown as SchedulerState;
		const s = new Scheduler(host, store);
		assert.deepEqual(s.state, emptyState());
		assert.equal(s.isApproved(e), false);
	}
});

test("stored state survives a new Scheduler instance, unknown fields are tolerated", async () => {
	const { clock, host, store, s } = setup();
	const e = entryOf("a", "schedule: every 2h");
	host.list = [e];
	s.approve(e);
	clock.set(at(1, 12));
	await s.tick();
	s.setPaused(e.path, true);
	assert.equal(host.runs.length, 1);

	// Unknown extra fields from a newer version are ignored, not fatal.
	const stored = store.data as unknown as Record<string, unknown>;
	stored.futureField = { anything: true };

	const again = new Scheduler(host, store);
	assert.equal(again.isApproved(e), true);
	assert.equal(again.isPaused(e.path), true);
	assert.equal(again.state.lastRun[e.path], at(1, 12).toISOString());
	assert.deepEqual(again.status(e), { kind: "paused" });
});

// ---------- eligibility and timing ----------

test("an agent that was never approved never runs", async () => {
	const { clock, host, s } = setup();
	const e = entryOf("a", "schedule: every 1h");
	host.list = [e];
	for (let i = 0; i < 48; i++) {
		clock.advance(HOUR);
		await s.tick();
	}
	assert.deepEqual(host.runs, []);
	assert.equal(host.serverCalls, 0);
	assert.deepEqual(s.status(e), { kind: "needs-approval" });
});

test("a newly approved interval agent first runs one interval after approval", async () => {
	const { clock, host, s } = setup();
	const e = entryOf("a", "schedule: every 2h");
	host.list = [e];
	s.approve(e);
	assert.equal(s.state.approved[e.path].at, at(1, 10).toISOString());
	assert.equal(s.isApproved(e), true);

	await s.tick(); // 10:00, approval time
	clock.set(at(1, 11, 59));
	await s.tick();
	assert.deepEqual(host.runs, []);

	clock.set(at(1, 12));
	await s.tick();
	assert.deepEqual(host.runs, [{ path: e.path, reason: "scheduled" }]);
	assert.equal(s.state.lastRun[e.path], at(1, 12).toISOString());
});

test("daily 18:00 approved at 17:00 runs at 18:00, not before, and not twice", async () => {
	const { clock, host, s } = setup();
	clock.set(at(1, 17));
	const e = entryOf("daily", "schedule: daily 18:00");
	host.list = [e];
	s.approve(e);

	clock.set(at(1, 17, 30));
	await s.tick();
	clock.set(at(1, 17, 59));
	await s.tick();
	assert.deepEqual(host.runs, []);

	clock.set(at(1, 18));
	await s.tick();
	assert.deepEqual(host.runs, [{ path: e.path, reason: "scheduled" }]);

	clock.set(at(1, 18, 1));
	await s.tick();
	assert.equal(host.runs.length, 1);
});

test("daily 18:00 approved at 19:00 first runs the next day", async () => {
	const { clock, host, s } = setup();
	clock.set(at(1, 19));
	const e = entryOf("daily", "schedule: daily 18:00");
	host.list = [e];
	s.approve(e);

	clock.set(at(1, 19, 1));
	await s.tick();
	clock.set(at(2, 17, 59));
	await s.tick();
	assert.deepEqual(host.runs, []);

	clock.set(at(2, 18));
	await s.tick();
	assert.deepEqual(host.runs, [{ path: e.path, reason: "scheduled" }]);
});

test("an edited agent is 'changed' and does not run until approved again", async () => {
	const { clock, host, s } = setup();
	const v1 = entryOf("a", "schedule: every 1h");
	const v2 = entryOf("a", "schedule: every 1h", "A different instruction.\n");
	s.approve(v1);
	host.list = [v2];
	clock.advance(3 * HOUR);
	await s.tick();

	assert.deepEqual(host.runs, []);
	assert.deepEqual(s.status(v2), { kind: "changed" });
	assert.equal(s.isApproved(v2), false);

	s.approve(v2);
	clock.advance(HOUR);
	await s.tick();
	assert.equal(host.runs.length, 1);
});

test("paused agents do not run and resume when unpaused", async () => {
	const { clock, host, s } = setup();
	const e = entryOf("a", "schedule: every 2h");
	host.list = [e];
	s.approve(e);
	s.setPaused(e.path, true);
	assert.equal(s.isPaused(e.path), true);

	clock.set(at(1, 12));
	await s.tick();
	assert.deepEqual(host.runs, []);
	assert.deepEqual(s.status(e), { kind: "paused" });

	// Resuming counts from the resume time, like a fresh approval: the next run is one interval later.
	s.setPaused(e.path, false);
	clock.set(at(1, 12, 1));
	await s.tick();
	assert.deepEqual(host.runs, []);

	clock.set(at(1, 14));
	await s.tick();
	assert.deepEqual(host.runs, [{ path: e.path, reason: "scheduled" }]);
});

test("nothing runs while the device toggle is off", async () => {
	const { clock, host, s } = setup();
	const e = entryOf("a", "schedule: every 2h");
	host.list = [e];
	s.approve(e);
	host.isOn = false;

	clock.set(at(1, 12, 2));
	await s.tick();
	assert.deepEqual(host.runs, []);
	assert.deepEqual(s.status(e), { kind: "off-device" });

	host.isOn = true;
	clock.set(at(1, 12, 3));
	await s.tick();
	assert.deepEqual(host.runs, [{ path: e.path, reason: "scheduled" }]);
});

test("a busy agent is skipped and runs on a later tick", async () => {
	const { clock, host, s } = setup();
	const e = entryOf("a", "schedule: every 2h");
	host.list = [e];
	s.approve(e);
	host.busy.add(e.path);

	clock.set(at(1, 12));
	await s.tick();
	assert.deepEqual(host.runs, []);

	host.busy.delete(e.path);
	clock.set(at(1, 12, 1));
	await s.tick();
	assert.deepEqual(host.runs, [{ path: e.path, reason: "scheduled" }]);
});

test("disabled agents never run and report disabled", async () => {
	const { clock, host, s } = setup();
	const e = entryOf("a", "schedule: every 2h\nenabled: false");
	host.list = [e];
	assert.deepEqual(s.status(e), { kind: "disabled" });
	s.approve(e);
	clock.set(at(1, 13));
	await s.tick();
	assert.deepEqual(host.runs, []);
	assert.deepEqual(s.status(e), { kind: "disabled" });
});

test("invalid schedules and validation problems never run", async () => {
	const { clock, host, s } = setup();
	const badSchedule = entryOf("bad", "schedule: every day");
	const emptyBody = entryOf("empty", "schedule: daily 18:00", "");
	host.list = [badSchedule, emptyBody];
	const a = s.status(badSchedule);
	assert.equal(a.kind, "invalid");
	assert.match((a as { error: string }).error, /needs a time/);
	const b = s.status(emptyBody);
	assert.equal(b.kind, "invalid");
	assert.match((b as { error: string }).error, /body is empty/);

	s.approve(badSchedule);
	s.approve(emptyBody);
	clock.set(at(2, 18));
	await s.tick();
	assert.deepEqual(host.runs, []);
});

test("manual agents never run", async () => {
	const { clock, host, s } = setup();
	const e = entryOf("a", "schedule: manual");
	host.list = [e];
	s.approve(e);
	clock.advance(10 * HOUR);
	await s.tick();
	assert.deepEqual(host.runs, []);
	assert.deepEqual(s.status(e), { kind: "manual" });
});

// ---------- model server, deferral and notices ----------

test("server down defers the run by deferMs, notifies once per outage, and keeps lastRun", async () => {
	const { clock, host, s } = setup();
	const e = entryOf("a", "schedule: every 2h\nmodel: local/qwen3:8b");
	host.list = [e];
	s.approve(e);
	host.upFn = async () => false;

	clock.set(at(1, 12));
	await s.tick();
	assert.equal(host.serverCalls, 1);
	assert.deepEqual(host.runs, []);
	assert.deepEqual(host.notes, ["a is waiting for local; will retry."]);
	assert.equal(s.state.lastRun[e.path], undefined);
	assert.deepEqual(s.status(e), { kind: "waiting", until: at(1, 12, 5), detail: "Waiting for local" });

	// Still inside the deferral: not even asked.
	clock.set(at(1, 12, 4));
	await s.tick();
	assert.equal(host.serverCalls, 1);

	// Deferral over, server still down: asked again, but no second notice for the same outage.
	clock.set(at(1, 12, 5));
	await s.tick();
	assert.equal(host.serverCalls, 2);
	assert.equal(host.notes.length, 1);

	// Server back: the same occurrence runs (not treated as missed) and the deferral is cleared.
	host.upFn = async () => true;
	clock.set(at(1, 12, 10));
	await s.tick();
	assert.deepEqual(host.runs, [{ path: e.path, reason: "scheduled" }]);
	assert.equal(host.notes.length, 1);
	assert.equal(s.state.lastRun[e.path], at(1, 12, 10).toISOString());
	assert.deepEqual(s.status(e), { kind: "scheduled", next: at(1, 14, 10), lastRun: at(1, 12, 10) });
});

test("a server that throws counts as down", async () => {
	const { clock, host, s } = setup();
	const e = entryOf("a", "schedule: every 2h");
	host.list = [e];
	s.approve(e);
	host.upFn = async () => {
		throw new Error("connection refused");
	};
	const warn = console.warn;
	console.warn = () => {};
	try {
		clock.set(at(1, 12));
		await s.tick();
	} finally {
		console.warn = warn;
	}
	assert.deepEqual(host.runs, []);
	assert.equal(host.notes.length, 1);
});

test("host.run does not write lastRun; recordStart does, and persists it", async () => {
	const { clock, host, store, s } = setup();
	host.autoStart = false;
	const e = entryOf("a", "schedule: every 2h");
	host.list = [e];
	s.approve(e);
	clock.set(at(1, 12));
	await s.tick();
	assert.equal(host.runs.length, 1);
	assert.equal(s.state.lastRun[e.path], undefined);
	assert.equal(store.data?.lastRun[e.path], undefined);

	s.recordStart(e.path);
	assert.equal(s.state.lastRun[e.path], at(1, 12).toISOString());
	assert.equal(store.data?.lastRun[e.path], at(1, 12).toISOString());
});

test("recordStart with a given time records that time and clears a deferral", async () => {
	const { clock, host, s } = setup();
	const e = entryOf("a", "schedule: every 2h\nmodel: local/qwen3:8b");
	host.list = [e];
	s.approve(e);
	host.upFn = async () => false;
	clock.set(at(1, 12));
	await s.tick();
	assert.equal(s.status(e).kind, "waiting");

	host.upFn = async () => true;
	s.recordStart(e.path, at(1, 12, 20));
	assert.equal(s.state.lastRun[e.path], at(1, 12, 20).toISOString());
	assert.equal(s.status(e).kind, "scheduled");
});

test("deferRun: waiting status, retried after deferMs for the same occurrence, lastRun unchanged, one notice", async () => {
	const { clock, host, s } = setup();
	const e = entryOf("a", "schedule: every 2h");
	host.list = [e];
	s.approve(e);
	host.autoStart = false;

	clock.set(at(1, 12));
	await s.tick();
	assert.equal(host.runs.length, 1);
	// The plugin could not start it: the model server is down at start.
	s.deferRun(e.path, "Waiting for local");
	assert.deepEqual(s.status(e), { kind: "waiting", until: at(1, 12, 5), detail: "Waiting for local" });
	assert.equal(s.state.lastRun[e.path], undefined);
	assert.deepEqual(host.notes, ["a is waiting for local; will retry."]);

	// Deferral over: retried, and it is the same occurrence, so it is not reported as a catch-up.
	clock.set(at(1, 12, 5));
	await s.tick();
	assert.equal(host.runs.length, 2);
	assert.deepEqual(host.runs[1], { path: e.path, reason: "scheduled" });

	// A second deferral in the same outage does not repeat the notice. (The retry above started the run, which
	// ends the outage; a deferral after that is a new outage and gets its own notice.)
	s.deferRun(e.path, "Waiting for local");
	s.deferRun(e.path, "Waiting for local");
	assert.equal(host.notes.length, 2);
});

test("re-approving after a week does not catch up on the missed runs", async () => {
	const { clock, host, s } = setup();
	const e = entryOf("a", "schedule: every 2h");
	host.list = [e];
	s.approve(e);
	clock.set(at(8, 10));
	s.approve(e);
	await s.tick();
	clock.set(at(8, 10, 30));
	await s.tick();
	assert.deepEqual(host.runs, []);
	assert.deepEqual(host.notes, []);

	clock.set(at(8, 12));
	await s.tick();
	assert.deepEqual(host.runs, [{ path: e.path, reason: "scheduled" }]);
});

test("resuming after a long pause does not catch up on the occurrences during the pause", async () => {
	const { clock, host, s } = setup();
	const e = entryOf("a", "schedule: every 2h");
	host.list = [e];
	s.approve(e);
	s.setPaused(e.path, true);
	clock.set(at(3, 12));
	s.setPaused(e.path, false);
	clock.set(at(3, 12, 1));
	await s.tick();
	assert.deepEqual(host.runs, []);
	assert.deepEqual(host.notes, []);

	clock.set(at(3, 14));
	await s.tick();
	assert.deepEqual(host.runs, [{ path: e.path, reason: "scheduled" }]);
});

test("turning the device on does not catch up on occurrences from before it was on", async () => {
	const { clock, host, s } = setup();
	const e = entryOf("a", "schedule: every 2h");
	host.list = [e];
	s.approve(e);
	host.isOn = false;
	clock.set(at(5, 10));
	host.isOn = true;
	s.setDeviceEnabled(true);
	assert.equal(s.state.enabledAt, at(5, 10).toISOString());

	clock.set(at(5, 10, 1));
	await s.tick();
	assert.deepEqual(host.runs, []);
	assert.deepEqual(host.notes, []);

	clock.set(at(5, 12));
	await s.tick();
	assert.deepEqual(host.runs, [{ path: e.path, reason: "scheduled" }]);
	s.setDeviceEnabled(false);
	assert.equal(s.state.enabledAt, at(5, 10).toISOString(), "turning off records nothing");
});

test("clock moved back: lastRun in the future is clamped, and the schedule still fires at the next real occurrence", async () => {
	const { clock, host, store, s } = setup();
	const e = entryOf("daily", "schedule: daily 18:00");
	host.list = [e];
	s.approve(e);
	clock.set(at(1, 18));
	await s.tick();
	assert.equal(host.runs.length, 1);

	// The system clock jumps back to 09:00 the same day.
	clock.set(at(1, 9));
	await s.tick();
	assert.equal(host.runs.length, 1);
	assert.equal(s.state.lastRun[e.path], at(1, 9).toISOString(), "the clamp is persisted for lastRun");
	assert.equal(store.data?.lastRun[e.path], at(1, 9).toISOString());

	clock.set(at(1, 17, 59));
	await s.tick();
	assert.equal(host.runs.length, 1);
	clock.set(at(1, 18));
	await s.tick();
	assert.deepEqual(host.runs[1], { path: e.path, reason: "scheduled" });
});

test("prune drops all state for agents not in the list and keeps the rest", () => {
	const { clock, host, store, s } = setup();
	const a = entryOf("a", "schedule: every 2h");
	const b = entryOf("b", "schedule: every 2h");
	host.list = [a, b];
	s.approve(a);
	s.approve(b);
	s.setPaused(b.path, true);
	s.setDeviceEnabled(true);
	s.deferRun(b.path, "Waiting for local");
	clock.advance(HOUR);
	s.recordStart(b.path);

	s.prune([a.path]);
	assert.equal(s.isApproved(a), true);
	assert.equal(s.isApproved(b), false);
	assert.equal(s.isPaused(b.path), false);
	assert.equal(s.state.lastRun[b.path], undefined);
	assert.deepEqual(s.status(b), { kind: "needs-approval" });
	assert.equal(store.data?.approved[b.path], undefined);
	assert.equal(store.data?.approved[a.path]?.hash, a.hash);
	assert.equal(store.data?.enabledAt, at(1, 10).toISOString(), "device-wide state is kept");
});

test("a store that throws does not break approve or setPaused", () => {
	const clock = new FakeClock(at(1, 10));
	const host = new FakeHost(clock);
	const store: ScheduleStore = {
		load: () => null,
		save: () => {
			throw new Error("disk full");
		},
	};
	const s = new Scheduler(host, store);
	const e = entryOf("a", "schedule: every 2h");
	const warn = console.warn;
	let warnings = 0;
	console.warn = () => {
		warnings++;
	};
	try {
		s.approve(e);
		s.setPaused(e.path, true);
		s.setPaused(e.path, false);
		s.setDeviceEnabled(true);
	} finally {
		console.warn = warn;
	}
	assert.equal(warnings, 4);
	assert.equal(s.isApproved(e), true);
	assert.equal(s.isPaused(e.path), false);
});

test("state from before resumedAt and enabledAt existed loads fine, and bad values are dropped", () => {
	const clock = new FakeClock(at(1, 10));
	const host = new FakeHost(clock);
	const store = new MemStore();
	store.data = {
		version: 1,
		approved: {},
		lastRun: {},
		paused: [],
		resumedAt: { "Agents/a.md": "not a date", "Agents/b.md": at(1, 9).toISOString() },
		enabledAt: 42 as unknown as string,
	} as unknown as SchedulerState;
	const s = new Scheduler(host, store);
	assert.deepEqual(s.state.resumedAt, { "Agents/b.md": at(1, 9).toISOString() });
	assert.equal(s.state.enabledAt, undefined);
});

// ---------- fall-back (DST) ----------

/**
 * A fall-back transition (clocks go back) in the machine's time zone in 2026: the first instant of the new offset,
 * and the shift in minutes (60 in most zones). The DST tests below assume a 60-minute shift and skip otherwise.
 */
function findFallBack(): { at: Date; shiftMin: number } | null {
	const from = new Date(2026, 0, 1).getTime();
	const to = new Date(2027, 0, 1).getTime();
	for (let t = from + HOUR; t < to; t += HOUR) {
		if (new Date(t).getTimezoneOffset() > new Date(t - HOUR).getTimezoneOffset()) {
			let lo = t - HOUR;
			let hi = t;
			while (hi - lo > MIN) {
				const mid = lo + Math.floor((hi - lo) / 2 / MIN) * MIN;
				if (new Date(mid).getTimezoneOffset() === new Date(lo).getTimezoneOffset()) lo = mid;
				else hi = mid;
			}
			return { at: new Date(hi), shiftMin: new Date(hi).getTimezoneOffset() - new Date(hi - MIN).getTimezoneOffset() };
		}
	}
	return null;
}

const FALL_BACK = findFallBack();
const NO_DST =
	FALL_BACK === null
		? "this machine's time zone has no fall-back in 2026"
		: FALL_BACK.shiftMin !== 60
			? `this machine's fall-back is ${FALL_BACK.shiftMin} minutes, not 60`
			: false;

/** Tick every `stepMs` from `from` to `to` (inclusive), advancing the fake clock. */
async function tickEvery(clock: FakeClock, s: Scheduler, from: number, to: number, stepMs = 30_000): Promise<void> {
	for (let t = from; t <= to; t += stepMs) {
		clock.set(new Date(t));
		await s.tick();
	}
}

test("fall-back: daily HH:30 inside the repeated hour runs once on its first pass, not on every tick", { skip: NO_DST }, async () => {
	const T = FALL_BACK!.at.getTime();
	const hour = new Date(T - MIN).getHours(); // the repeated wall-clock hour
	const { clock, host, s } = setup();
	const e = entryOf("daily", `schedule: daily ${hour}:30`);
	host.list = [e];
	const times: number[] = [];
	host.onRun = () => times.push(clock.now().getTime());
	clock.set(new Date(T - 2 * HOUR));
	s.approve(e);

	await tickEvery(clock, s, T - 2 * HOUR, T + 3 * HOUR);
	assert.deepEqual(times, [T - 30 * MIN], "one run, at the first 01:30 (before the change)");
	assert.equal(host.runs.length, 1);
});

test("fall-back: */15 ticked every 30 s across the change gives no repeats", { skip: NO_DST }, async () => {
	const T = FALL_BACK!.at.getTime();
	const { clock, host, s } = setup();
	const e = entryOf("quarter", `schedule: "*/15 * * * *"`);
	host.list = [e];
	const times: number[] = [];
	host.onRun = () => times.push(clock.now().getTime());
	clock.set(new Date(T - HOUR));
	s.approve(e);

	await tickEvery(clock, s, T - HOUR, T + 2 * HOUR);
	// Quarter-hours of the first pass through 01:45, then the wall clock jumps back and the repeated hour's second
	// pass is not run again; the next quarter-hour is 02:00 after the change.
	const expected = [-45, -30, -15, 60, 75, 90, 105, 120].map((m) => T + m * MIN);
	assert.deepEqual(times, expected);
});

test("fall-back: a schedule that last ran in the repeated hour does not re-fire on every tick", { skip: NO_DST }, async () => {
	const T = FALL_BACK!.at.getTime();
	const { clock, host, s } = setup();
	const e = entryOf("quarter", `schedule: "*/15 * * * *"`);
	host.list = [e];
	const times: number[] = [];
	host.onRun = () => times.push(clock.now().getTime());
	// Approved in the second pass of the repeated hour (ten minutes after the change).
	clock.set(new Date(T + 10 * MIN));
	s.approve(e);

	await tickEvery(clock, s, T + 10 * MIN, T + 70 * MIN);
	assert.deepEqual(times, [T + 60 * MIN], "one run at 02:00, none repeated");
});

test("ticks never overlap: a tick during a slow server check returns at once", async () => {
	const { clock, host, s } = setup();
	const e = entryOf("a", "schedule: every 2h");
	host.list = [e];
	s.approve(e);
	let release!: (up: boolean) => void;
	host.upFn = () => new Promise<boolean>((resolve) => (release = resolve));
	clock.set(at(1, 12));

	const first = s.tick();
	let secondDone = false;
	const second = s.tick().then(() => {
		secondDone = true;
	});
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(secondDone, true);
	assert.equal(host.serverCalls, 1);

	release(true);
	await first;
	await second;
	assert.equal(host.runs.length, 1);
});

test("a failing agent listing ends the tick without running anything", async () => {
	const { clock, host, s } = setup();
	const e = entryOf("a", "schedule: every 2h");
	host.list = [e];
	s.approve(e);
	host.agentsError = true;
	clock.set(at(1, 12));
	const warn = console.warn;
	let warned = false;
	console.warn = () => {
		warned = true;
	};
	try {
		await s.tick();
	} finally {
		console.warn = warn;
	}
	assert.equal(warned, true);
	assert.deepEqual(host.runs, []);

	host.agentsError = false;
	await s.tick();
	assert.equal(host.runs.length, 1);
});

// ---------- missed runs and catch-up ----------

test("a run missed over a 3-day gap runs once as catch-up and says so", async () => {
	const { clock, host, s } = setup();
	clock.set(at(1, 17));
	const e = entryOf("daily", "schedule: daily 18:00");
	host.list = [e];
	s.approve(e);
	clock.set(at(1, 17, 30));
	await s.tick();

	// The machine slept (or Obsidian was closed) from 1 to 4 December.
	clock.set(at(4, 18, 30));
	await s.tick();
	assert.deepEqual(host.runs, [{ path: e.path, reason: "catch-up" }]);
	assert.deepEqual(host.notes, ["Catching up on 1 missed agent run(s)."]);
	assert.equal(s.state.lastRun[e.path], at(4, 18, 30).toISOString());

	// The other missed occurrences were folded into that one run.
	clock.set(at(4, 18, 40));
	await s.tick();
	assert.equal(host.runs.length, 1);
	assert.equal(host.notes.length, 1);

	clock.set(at(5, 18));
	await s.tick();
	assert.deepEqual(host.runs[1], { path: e.path, reason: "scheduled" });
});

test("catch_up: false skips a missed run and advances lastRun", async () => {
	const { clock, host, s } = setup();
	clock.set(at(1, 17));
	const e = entryOf("daily", "schedule: daily 18:00\ncatch_up: false");
	host.list = [e];
	s.approve(e);
	clock.set(at(1, 17, 30));
	await s.tick();

	clock.set(at(4, 18, 30));
	await s.tick();
	assert.deepEqual(host.runs, []);
	assert.deepEqual(host.notes, []);
	assert.equal(s.state.lastRun[e.path], at(4, 18, 30).toISOString());
	assert.deepEqual(s.status(e), { kind: "scheduled", next: at(5, 18), lastRun: at(4, 18, 30) });
});

test("catch_up: false does not skip a run that was only delayed by a server outage", async () => {
	const { clock, host, s } = setup();
	clock.set(at(1, 17));
	const e = entryOf("daily", "schedule: daily 18:00\ncatch_up: false\nmodel: local/qwen3:8b");
	host.list = [e];
	s.approve(e);
	clock.set(at(1, 17, 30));
	await s.tick();

	host.upFn = async () => false;
	clock.set(at(1, 18));
	await s.tick();
	assert.deepEqual(host.runs, []);

	// Well past the grace period now, but the same occurrence is still being retried.
	host.upFn = async () => true;
	clock.set(at(1, 18, 20));
	await s.tick();
	assert.deepEqual(host.runs, [{ path: e.path, reason: "scheduled" }]);
});

// ---------- rename, forget, status ----------

test("rename carries approval, lastRun and pause state; forget removes all of it", async () => {
	const { clock, host, s } = setup();
	const e = entryOf("a", "schedule: every 2h");
	host.list = [e];
	s.approve(e);
	clock.set(at(1, 12));
	await s.tick();
	assert.equal(host.runs.length, 1);
	s.setPaused(e.path, true);

	const renamed = entryOf("b", "schedule: every 2h");
	s.rename(e.path, renamed.path);
	assert.equal(s.isApproved(renamed), true);
	assert.equal(s.isApproved(e), false);
	assert.equal(s.isPaused(renamed.path), true);
	assert.equal(s.isPaused(e.path), false);
	assert.equal(s.state.lastRun[renamed.path], at(1, 12).toISOString());
	assert.equal(s.state.lastRun[e.path], undefined);
	assert.deepEqual(s.status(renamed), { kind: "paused" });
	assert.deepEqual(s.status(e), { kind: "needs-approval" });

	s.setPaused(renamed.path, false);
	assert.deepEqual(s.status(renamed), { kind: "scheduled", next: at(1, 14), lastRun: at(1, 12) });

	s.forget(renamed.path);
	assert.deepEqual(s.status(renamed), { kind: "needs-approval" });
	assert.equal(s.isPaused(renamed.path), false);
	assert.equal(s.state.lastRun[renamed.path], undefined);
	assert.equal(s.state.approved[renamed.path], undefined);
});

test("status() reports each kind, in precedence order", async () => {
	const { clock, host, s } = setup();
	const manual = entryOf("manual", "schedule: manual");
	const invalid = entryOf("invalid", "schedule: every day");
	const disabled = entryOf("disabled", "schedule: every 2h\nenabled: false");
	const needs = entryOf("needs", "schedule: every 2h");
	const changedOld = entryOf("changed", "schedule: every 2h");
	const changedNew = entryOf("changed", "schedule: every 2h", "New instruction.\n");
	const paused = entryOf("paused", "schedule: every 2h");
	const off = entryOf("off", "schedule: every 2h");
	const waiting = entryOf("waiting", "schedule: every 2h\nmodel: local/qwen3:8b");
	const scheduled = entryOf("scheduled", "schedule: every 2h");
	host.list = [manual, invalid, disabled, needs, changedNew, paused, off, waiting, scheduled];

	for (const e of [changedOld, paused, off, waiting, scheduled]) s.approve(e);
	s.setPaused(paused.path, true);
	host.upFn = async (spec) => !spec.model;

	clock.set(at(1, 12));
	await s.tick();

	assert.deepEqual(s.status(manual), { kind: "manual" });
	assert.equal(s.status(invalid).kind, "invalid");
	assert.deepEqual(s.status(disabled), { kind: "disabled" });
	assert.deepEqual(s.status(needs), { kind: "needs-approval" });
	assert.deepEqual(s.status(changedNew), { kind: "changed" });
	assert.deepEqual(s.status(paused), { kind: "paused" });
	assert.deepEqual(s.status(waiting), { kind: "waiting", until: at(1, 12, 5), detail: "Waiting for local" });
	assert.deepEqual(s.status(scheduled), { kind: "scheduled", next: at(1, 14), lastRun: at(1, 12) });

	// Device toggle off: the approved, scheduled agent reports off-device.
	host.isOn = false;
	assert.deepEqual(s.status(off), { kind: "off-device" });
	assert.deepEqual(host.runs.map((r) => r.path), [off.path, scheduled.path]);
});

test("scheduled status shows the next future time for intervals and calendars", () => {
	const { clock, host, s } = setup();
	const interval = entryOf("interval", "schedule: every 6h");
	const daily = entryOf("daily", "schedule: daily 18:00");
	host.list = [interval, daily];
	clock.set(at(1, 17));
	s.approve(interval);
	s.approve(daily);
	assert.deepEqual(s.status(interval), { kind: "scheduled", next: at(1, 23) });
	assert.deepEqual(s.status(daily), { kind: "scheduled", next: at(1, 18) });
	// Due but not yet run: the next time is now.
	clock.set(at(1, 18, 30));
	assert.deepEqual(s.status(daily), { kind: "scheduled", next: at(1, 18, 30) });
	// After the run it moves to tomorrow.
	s.state.lastRun[daily.path] = at(1, 18).toISOString();
	assert.deepEqual(s.status(daily), { kind: "scheduled", next: at(2, 18), lastRun: at(1, 18) });
});

// ---------- clock set ahead then back; device toggle; save errors ----------

test("approving, resuming and turning the device on while the clock was ahead: once it moves back, schedules run at their next real occurrence", async () => {
	const { clock, host, store, s } = setup(); // Dec 1, 10:00
	const daily = entryOf("daily", "schedule: daily 18:00");
	const hourly = entryOf("hourly", "schedule: every 1h");
	host.list = [daily, hourly];
	const times = new Map<string, number[]>();
	host.onRun = (path) => times.set(path, [...(times.get(path) ?? []), clock.now().getTime()]);

	// Four days ahead: turn the device on, approve both, and pause and resume the hourly one.
	clock.set(at(5, 10));
	host.isOn = true;
	s.setDeviceEnabled(true);
	s.approve(daily);
	s.approve(hourly);
	s.setPaused(hourly.path, true);
	s.setPaused(hourly.path, false);

	// The clock is corrected back to Dec 1, 10:00.
	clock.set(at(1, 10));
	assert.deepEqual(s.status(daily), { kind: "scheduled", next: at(1, 18) });
	assert.deepEqual(s.status(hourly), { kind: "scheduled", next: at(1, 11) });
	// The clamped times are persisted, not just used for this reference.
	assert.equal(store.data?.approved[daily.path]?.at, at(1, 10).toISOString());
	assert.equal(store.data?.approved[hourly.path]?.at, at(1, 10).toISOString());
	assert.equal(store.data?.resumedAt?.[hourly.path], at(1, 10).toISOString());
	assert.equal(store.data?.enabledAt, at(1, 10).toISOString());

	await tickEvery(clock, s, at(1, 10).getTime(), at(1, 18, 30).getTime(), 30 * MIN);
	assert.deepEqual(times.get(daily.path), [at(1, 18).getTime()], "daily 18:00 runs once, at 18:00");
	assert.deepEqual(
		times.get(hourly.path),
		[11, 12, 13, 14, 15, 16, 17, 18].map((h) => at(1, h).getTime()),
		"every 1h runs at each real hour after the clock came back",
	);
});

test("a brief device off/on keeps each schedule's cadence", () => {
	const { clock, host, store, s } = setup(); // Dec 1, 10:00
	const e = entryOf("hourly", "schedule: every 1h");
	host.list = [e];
	host.isOn = true;
	s.setDeviceEnabled(true);
	s.approve(e);

	clock.set(at(1, 10, 30));
	host.isOn = false;
	s.setDeviceEnabled(false);
	assert.equal(store.data?.disabledAt, at(1, 10, 30).toISOString(), "turning off records disabledAt");

	clock.set(at(1, 10, 33));
	host.isOn = true;
	s.setDeviceEnabled(true);
	assert.equal(s.state.enabledAt, at(1, 10).toISOString(), "off for 3 minutes: enabledAt is kept");
	assert.equal(s.state.disabledAt, undefined, "turning on clears disabledAt");
	assert.deepEqual(s.status(e), { kind: "scheduled", next: at(1, 11) }, "still due on the hour");
});

test("a device off for more than 10 minutes starts its schedules again from the turn-on", () => {
	const { clock, host, s } = setup(); // Dec 1, 10:00
	const e = entryOf("hourly", "schedule: every 1h");
	host.list = [e];
	host.isOn = true;
	s.setDeviceEnabled(true);
	s.approve(e);

	clock.set(at(1, 10, 30));
	host.isOn = false;
	s.setDeviceEnabled(false);
	clock.set(at(1, 10, 45));
	host.isOn = true;
	s.setDeviceEnabled(true);
	assert.equal(s.state.enabledAt, at(1, 10, 45).toISOString(), "off for 15 minutes: enabledAt is the turn-on");
	assert.deepEqual(s.status(e), { kind: "scheduled", next: at(1, 11, 45) });
});

test("a disabledAt ahead of the clock counts as never recorded, so the turn-on sets enabledAt", () => {
	const { host, s } = setup(); // Dec 1, 10:00
	host.isOn = true;
	s.state.disabledAt = at(2, 10).toISOString();
	s.setDeviceEnabled(true);
	assert.equal(s.state.enabledAt, at(1, 10).toISOString());
	assert.equal(s.state.disabledAt, undefined);
});

test("lastSaveError says when the last save failed and clears after a good save; the approval still holds in memory", () => {
	const clock = new FakeClock(at(1, 10));
	const host = new FakeHost(clock);
	let failing = true;
	const store: ScheduleStore = {
		load: () => null,
		save: () => {
			if (failing) throw new Error("disk full");
		},
	};
	const s = new Scheduler(host, store);
	const e = entryOf("a", "schedule: every 2h");
	const warn = console.warn;
	console.warn = () => {};
	try {
		assert.equal(s.lastSaveError, null);
		s.approve(e);
		assert.equal(s.lastSaveError, "disk full");
		assert.equal(s.isApproved(e), true);
		failing = false;
		s.setPaused(e.path, true);
		assert.equal(s.lastSaveError, null);
	} finally {
		console.warn = warn;
	}
});
