import { setIcon } from "obsidian";

/**
 * Live view of background agents above the composer.
 *
 * pi-subagents publishes a machine-readable status snapshot about once a second as an
 * extension widget (`setWidget` key "subagent-async", first line
 * `PI_SUBAGENT_ASYNC_JSON:{kind:"pi-subagents.async-status-snapshot", runs:[…]}`).
 * Other extensions' widgets are plain text lines; those are shown as-is.
 */

const SNAPSHOT_PREFIX = "PI_SUBAGENT_ASYNC_JSON:";
const DONE_STATES = new Set(["complete", "completed", "failed", "error", "stopped", "cancelled", "canceled", "aborted"]);
/** Keep finished runs visible briefly so a fast agent doesn't just flicker. */
const LINGER_MS = 4000;

export interface RunChild {
	id: string;
	label: string;
	state: string;
	agent?: string;
	model?: string;
	startedAt?: number;
}

export interface Run {
	id: string;
	label: string;
	state: string;
	startedAt?: number;
	children: RunChild[];
}

export interface ModelLookup {
	name: string;
	local: boolean;
	health: "up" | "down" | "checking" | "unknown";
}

export interface AgentsStripHost {
	/** Resolve "provider/model" to a display name and local-server health. */
	model(id: string | undefined): ModelLookup | null;
	/** Stop one background run (pi-subagents: /subagents-stop <id>). */
	stop(runId: string): void;
}

export class AgentsStrip {
	readonly el: HTMLElement;
	private runs: Run[] = [];
	private finished = new Map<string, number>();
	private generic = new Map<string, string[]>();
	/** Last model seen per run/agent, kept after the run disappears, for attributing results. */
	private modelByRun = new Map<string, string>();
	private modelByAgent = new Map<string, string>();

	constructor(
		parent: HTMLElement,
		private host: AgentsStripHost,
	) {
		this.el = parent.createDiv({ cls: "pi-agents" });
		this.el.hide();
	}

	get active(): boolean {
		return this.runs.some((r) => !DONE_STATES.has(r.state));
	}

	/** Feed every setWidget request here. Returns true if it was handled. */
	update(key: string, lines: string[] | undefined): boolean {
		const first = lines?.[0];
		if (first?.startsWith(SNAPSHOT_PREFIX)) {
			try {
				this.applySnapshot(parseAgentSnapshot(first));
			} catch {
				/* malformed snapshot: keep the previous view */
			}
		} else if (key === "subagent-async" || key === "subagent-fleet-status") {
			// Cleared (or the TUI-only fleet widget): nothing to show from these keys.
			if (key === "subagent-async" && !lines?.length) this.applySnapshot([]);
		} else if (lines?.length) {
			this.generic.set(key, lines.map(String));
		} else {
			this.generic.delete(key);
		}
		this.render();
		return true;
	}

	/** Model last seen for a finished run or agent (used to label its result). */
	modelFor(runId?: string, agent?: string): string | undefined {
		return (runId && this.modelByRun.get(runId)) || (agent && this.modelByAgent.get(agent)) || undefined;
	}

	/** Re-render elapsed times; the view calls this every second while agents run. */
	tick(): void {
		if (this.runs.length) this.render();
	}

	private applySnapshot(next: Run[]): void {
		const now = Date.now();
		for (const r of next) {
			const model = r.children.find((c) => c.model)?.model;
			if (model) this.modelByRun.set(r.id, model);
			for (const c of r.children) if (c.agent && c.model) this.modelByAgent.set(c.agent, c.model);
			if (DONE_STATES.has(r.state) && !this.finished.has(r.id)) this.finished.set(r.id, now);
		}
		// Runs that vanished from the snapshot count as finished now.
		for (const old of this.runs) {
			if (!next.some((r) => r.id === old.id) && !this.finished.has(old.id)) {
				this.finished.set(old.id, now);
				next.push({ ...old, state: DONE_STATES.has(old.state) ? old.state : "complete" });
			}
		}
		this.runs = next.filter((r) => {
			const doneAt = this.finished.get(r.id);
			return doneAt === undefined || now - doneAt < LINGER_MS;
		});
	}

	private render(): void {
		const el = this.el;
		el.empty();
		const now = Date.now();
		this.runs = this.runs.filter((r) => {
			const doneAt = this.finished.get(r.id);
			return doneAt === undefined || now - doneAt < LINGER_MS;
		});
		if (!this.runs.length && !this.generic.size) {
			el.hide();
			return;
		}
		el.show();
		if (this.runs.length) {
			const running = this.runs.filter((r) => !DONE_STATES.has(r.state)).length;
			el.createDiv({ cls: "pi-agents-head", text: running ? `${running} agent${running === 1 ? "" : "s"} working in the background` : "Background agents" });
		}
		for (const r of this.runs) {
			const kids = r.children.length ? r.children : [{ id: r.id, label: r.label, state: r.state, startedAt: r.startedAt } as RunChild];
			// One row per child agent; a single-agent run shows as one row.
			kids.slice(0, 6).forEach((c, i) => this.row(r, c, i > 0));
			if (kids.length > 6) el.createDiv({ cls: "pi-agents-more", text: `+${kids.length - 6} more` });
		}
		for (const [key, lines] of this.generic) {
			const box = el.createDiv({ cls: "pi-agents-widget", attr: { title: key } });
			box.setText(lines.slice(0, 8).join("\n"));
		}
	}

	private row(run: Run, c: RunChild, nested: boolean): void {
		const done = DONE_STATES.has(c.state) || DONE_STATES.has(run.state);
		const failed = /fail|error/.test(c.state) || /fail|error/.test(run.state);
		const row = this.el.createDiv({ cls: "pi-agent-row" + (nested ? " is-nested" : "") + (done ? " is-done" : "") + (failed ? " is-failed" : "") });
		const icon = row.createSpan({ cls: "pi-agent-icon" + (!done && c.state !== "queued" ? " is-spinning" : "") });
		setIcon(icon, failed ? "x-circle" : done ? "check" : c.state === "queued" ? "clock" : "loader");
		row.createSpan({ cls: "pi-agent-name", text: c.agent ?? c.label ?? run.label });
		const model = this.host.model(c.model);
		if (c.model) {
			const m = row.createSpan({ cls: "pi-agent-model", attr: { title: c.model } });
			if (model?.local) m.createSpan({ cls: `pi-dot pi-dot-${model.health}` });
			m.createSpan({ text: model?.name ?? c.model });
		}
		const started = c.startedAt ?? run.startedAt;
		row.createSpan({ cls: "pi-agent-time", text: done ? (failed ? c.state : "done") : c.state === "queued" ? "queued" : started ? elapsed(Date.now() - started) : c.state });
		if (!done && !nested && run.id) {
			const stop = row.createSpan({ cls: "clickable-icon pi-agent-stop", attr: { "aria-label": "Stop this agent" } });
			setIcon(stop, "square");
			stop.onclick = () => this.host.stop(run.id);
		}
	}
}

/** Parse one pi-subagents status line (`PI_SUBAGENT_ASYNC_JSON:{…}`) into runs. Throws if malformed. */
export function parseAgentSnapshot(line: string): Run[] {
	const snap = JSON.parse(line.slice(SNAPSHOT_PREFIX.length));
	const raw: any[] = Array.isArray(snap?.runs) ? snap.runs : [];
	return raw.map((r) => ({
		id: String(r.id ?? ""),
		label: String(r.label ?? r.id ?? "agent"),
		state: String(r.state ?? "running"),
		startedAt: typeof r.startedAt === "number" ? r.startedAt : undefined,
		children: (Array.isArray(r.children) ? r.children : []).map((c: any) => ({
			id: String(c.id ?? ""),
			label: String(c.label ?? c.agent ?? ""),
			state: String(c.state ?? r.state ?? "running"),
			agent: c.agent ? String(c.agent) : undefined,
			model: c.model ? String(c.model) : undefined,
			startedAt: typeof c.startedAt === "number" ? c.startedAt : undefined,
		})),
	}));
}

function elapsed(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	return s < 60 ? `${s}s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Summarise pi-subagents' completion message (customType "subagent-notify") for the transcript. */
export function describeAgentResult(details: any, content: string): { title: string; body: string; failed: boolean } {
	const runs: any[] = Array.isArray(details?.runs) ? details.runs : [];
	const names = runs.map((r) => r.agent).filter(Boolean);
	const failed = runs.some((r) => /fail|error/i.test(String(r.status ?? "")));
	const secs = runs.map((r) => r.durationMs).filter((d) => typeof d === "number");
	const dur = secs.length ? ` in ${Math.round(Math.max(...secs) / 1000)}s` : "";
	const who = names.length ? names.join(", ") : "Background agent";
	// Drop pi-subagents' bookkeeping lines (async directory, session file) from the shown text.
	const body = content
		.split("\n")
		.filter((l) => !/^(Retention-managed async directory|Session file|Session):/i.test(l.trim()))
		.join("\n")
		.replace(/^Background task (completed|failed):[^\n]*\n+/i, "")
		.trim();
	return { title: `${who} ${failed ? "failed" : "finished"}${dur}`, body, failed };
}
