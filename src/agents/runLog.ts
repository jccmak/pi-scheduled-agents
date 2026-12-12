// Reads the per-run JSONL logs written by runner.ts: parsing one whole log for the run viewer,
// listing run history from the head and tail of each file, and pruning old logs.
// Pure Node (no Obsidian imports) so it can be unit-tested.
import * as fs from "node:fs";
import * as path from "node:path";
import type { PipelineInfo, RunResult, RunStatus, StepSummary } from "./runner";
import { blockedWritePaths } from "./writeBlocker";

export interface LogToolCall {
	id?: string;
	name: string;
	args: unknown;
	result?: string;
	/** True when the result text was clipped to the 4000-character limit. */
	resultClipped?: boolean;
	error: boolean;
	durationMs?: number;
}

export interface RunLogEnd {
	status: string;
	summary: string;
	blockedWrites?: string[];
	error?: string;
	model?: string;
	firstTurnTokens?: number;
	ttftMs?: number;
	durationMs: number;
	toolCalls: number;
	attempts: number;
	startedAt?: string;
	finishedAt?: string;
	trigger?: string;
	pipeline?: PipelineInfo;
	staged?: { root: string; changes: number } | null;
	/** Pending (not applied, not discarded) staged changes at finish. */
	stagedCount?: number;
	/** On a pipeline's aggregate: the steps that ran. */
	steps?: StepSummary[];
}

export interface ParsedRunLog {
	runId: string;
	agent: string;
	model?: string;
	systemPrompt: string;
	task: string;
	policy: unknown;
	/** In call order, with each result joined to its call. */
	toolCalls: LogToolCall[];
	/** Text of each assistant message that has any, in order. */
	assistantTexts: string[];
	/** undefined when there is no run_end (crashed or still running). */
	end?: RunLogEnd;
	complete: boolean;
}

export interface RunHistoryEntry {
	runId: string;
	agent: string;
	/** Canonical vault path when recorded by newer runs; legacy logs may only have the name. */
	agentPath?: string;
	/** File identity snapshot captured during the metadata scan, used to reject stale delete selections. */
	logSize?: number;
	logModifiedAt?: number;
	status: string;
	summary: string;
	blockedWrites?: string[];
	error?: string;
	model?: string;
	durationMs: number;
	toolCalls: number;
	attempts: number;
	firstTurnTokens?: number;
	ttftMs?: number;
	startedAt: string;
	finishedAt?: string;
	trigger?: string;
	pipeline?: PipelineInfo;
	stagedRoot?: string;
	/** Pending staged changes at finish (from run_end's stagedCount). */
	stagedChanges?: number;
	/** On a pipeline's aggregate: the steps that ran. */
	steps?: StepSummary[];
	logPath: string;
	complete: boolean;
}

const RESULT_CLIP = 4000;
const HEAD_BYTES = 16 * 1024;
const TAIL_BYTES = 64 * 1024;
/** Upper bound when a single run_start or run_end line is longer than the first read window. */
const MAX_READ_BYTES = 8 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const RUN_END_PREFIX = '{"type":"run_end"';
const KNOWN_STATUSES: readonly string[] = ["ok", "failed", "timeout", "no-output"];
const KNOWN_TRIGGERS: readonly string[] = ["manual", "scheduled", "catch-up", "pipeline", "revision"];

type Rec = Record<string, any>;

function isRecord(v: unknown): v is Rec {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseLine(line: string): Rec | undefined {
	const t = line.trim();
	if (!t) return undefined;
	try {
		const v: unknown = JSON.parse(t);
		return isRecord(v) ? v : undefined;
	} catch {
		return undefined;
	}
}

function str(v: unknown, fallback: string): string {
	return typeof v === "string" ? v : fallback;
}

function optStr(v: unknown): string | undefined {
	return typeof v === "string" ? v : undefined;
}

function num(v: unknown, fallback: number): number {
	return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function optNum(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function toPipeline(v: unknown): PipelineInfo | undefined {
	if (!isRecord(v) || typeof v.name !== "string" || typeof v.step !== "number" || typeof v.of !== "number") return undefined;
	return { name: v.name, step: v.step, of: v.of };
}

/** Text of an assistant or user message's content (string or array of parts); other parts ignored. */
function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((p) => (isRecord(p) && p.type === "text" && typeof p.text === "string" ? p.text : "")).join("");
}

/** Text of a tool result: pi emits `{ content: [{ type: "text", text }], details }`. */
function toolResultText(result: unknown): string | undefined {
	if (result === undefined) return undefined;
	if (typeof result === "string") return result;
	if (isRecord(result) && Array.isArray(result.content)) {
		return result.content
			.filter((p: unknown) => isRecord(p) && p.type === "text" && typeof p.text === "string")
			.map((p: Rec) => p.text as string)
			.join("\n");
	}
	try {
		return JSON.stringify(result);
	} catch {
		return undefined;
	}
}

function clip(s: string): string {
	return s.length > RESULT_CLIP ? s.slice(0, RESULT_CLIP) : s;
}

/** A run log's file name is `<runId>.jsonl`; anything else (a path, "..") is refused. */
const RUN_ID_RE = /^[\w-]+$/;

/**
 * The log file for a run: `<dir>/<runId>.jsonl`. An invalid run id gets `<dir>/invalid.jsonl`, a name no run
 * writes, so it never points outside the folder.
 */
export function runLogPath(dir: string, runId: string): string {
	return path.join(dir, RUN_ID_RE.test(runId) ? `${runId}.jsonl` : "invalid.jsonl");
}

/**
 * The log of a step in an aggregate, rebuilt from its run id in the same folder. A step with no log (its stored
 * logPath is empty) or an invalid run id gets "". The logged path itself is never used: a log file can be edited.
 */
function stepLogPath(dir: string | undefined, step: Rec): string {
	const runId = str(step.runId, "");
	if (dir === undefined || !step.logPath || !RUN_ID_RE.test(runId)) return "";
	return runLogPath(dir, runId);
}

function buildToolCalls(records: Rec[]): LogToolCall[] {
	const calls: LogToolCall[] = [];
	const byId = new Map<string, LogToolCall>();
	const add = (call: LogToolCall, id: unknown) => {
		if (typeof id === "string") {
			call.id = id;
			byId.set(id, call);
		}
		calls.push(call);
	};
	for (const r of records) {
		if (r.type === "tool_execution_start") {
			add({ name: str(r.toolName, ""), args: r.args, error: false }, r.toolCallId);
		} else if (r.type === "tool_execution_end") {
			let call = typeof r.toolCallId === "string" ? byId.get(r.toolCallId) : undefined;
			if (!call) {
				call = { name: str(r.toolName, ""), args: undefined, error: false };
				add(call, r.toolCallId);
			}
			const text = toolResultText(r.result);
			if (text !== undefined) {
				call.result = clip(text);
				if (text.length > RESULT_CLIP) call.resultClipped = true;
			}
			call.error = r.isError === true;
			const d = optNum(r.durationMs);
			if (d !== undefined) call.durationMs = d;
		}
	}
	return calls;
}

/**
 * The steps of a pipeline's aggregate, as logged. Entries that aren't records are dropped. `dir` is the folder of the
 * log file; without it (parsing a log with no file) the steps have no log paths.
 */
function toSteps(v: unknown, dir?: string): StepSummary[] | undefined {
	if (!Array.isArray(v)) return undefined;
	return v.filter(isRecord).map((s): StepSummary => {
		const step: StepSummary = {
			runId: str(s.runId, ""),
			agent: str(s.agent, ""),
			status: (KNOWN_STATUSES.includes(s.status) ? s.status : "failed") as RunStatus,
			summary: str(s.summary, ""),
			logPath: stepLogPath(dir, s),
			durationMs: num(s.durationMs, 0),
		};
		const error = optStr(s.error);
		if (error !== undefined) step.error = error;
		const stagedChanges = optNum(s.stagedChanges);
		if (stagedChanges !== undefined) step.stagedChanges = stagedChanges;
		return step;
	});
}

function toEnd(r: Rec, dir?: string): RunLogEnd {
	const end: RunLogEnd = {
		status: str(r.status, "unknown"),
		summary: str(r.summary, ""),
		durationMs: num(r.durationMs, 0),
		toolCalls: num(r.toolCalls, 0),
		attempts: num(r.attempts, 0),
	};
	const error = optStr(r.error);
	const blockedWrites = blockedWritePaths(r.blockedWrites);
	if (blockedWrites.length) end.blockedWrites = blockedWrites;
	if (error !== undefined) end.error = error;
	const model = optStr(r.model);
	if (model !== undefined) end.model = model;
	const firstTurnTokens = optNum(r.firstTurnTokens);
	if (firstTurnTokens !== undefined) end.firstTurnTokens = firstTurnTokens;
	const ttftMs = optNum(r.ttftMs);
	if (ttftMs !== undefined) end.ttftMs = ttftMs;
	const startedAt = optStr(r.startedAt);
	if (startedAt !== undefined) end.startedAt = startedAt;
	const finishedAt = optStr(r.finishedAt);
	if (finishedAt !== undefined) end.finishedAt = finishedAt;
	const trigger = optStr(r.trigger);
	if (trigger !== undefined) end.trigger = trigger;
	const pipeline = toPipeline(r.pipeline);
	if (pipeline) end.pipeline = pipeline;
	if (r.staged === null) end.staged = null;
	else if (isRecord(r.staged) && typeof r.staged.root === "string") end.staged = { root: r.staged.root, changes: num(r.staged.changes, 0) };
	const stagedCount = optNum(r.stagedCount);
	if (stagedCount !== undefined) end.stagedCount = stagedCount;
	const steps = toSteps(r.steps, dir);
	if (steps !== undefined) end.steps = steps;
	return end;
}

/** Shared by parseRunLog and the history reader. Returns undefined when there is no run_start. */
function scanRecords(records: Rec[]): { start: Rec; endRec?: Rec; parsed: ParsedRunLog } | undefined {
	const start = records.find((r) => r.type === "run_start");
	if (!start) return undefined;
	let endRec: Rec | undefined;
	for (const r of records) if (r.type === "run_end") endRec = r;

	const assistantTexts: string[] = [];
	for (const r of records) {
		if (r.type === "message_end" && isRecord(r.message) && r.message.role === "assistant") {
			const text = messageText(r.message.content);
			if (text.trim() !== "") assistantTexts.push(text);
		}
	}

	const parsed: ParsedRunLog = {
		runId: str(start.runId, ""),
		agent: str(start.agent, ""),
		systemPrompt: str(start.systemPrompt, ""),
		task: str(start.task, ""),
		policy: start.policy,
		toolCalls: buildToolCalls(records),
		assistantTexts,
		complete: endRec !== undefined,
	};
	const model = optStr(start.model);
	if (model !== undefined) parsed.model = model;
	if (endRec) parsed.end = toEnd(endRec);
	return { start, endRec, parsed };
}

/** Parses a whole run log. Bad lines (including a truncated last line) are skipped. */
export function parseRunLog(text: string): ParsedRunLog | null {
	const records: Rec[] = [];
	for (const line of text.split(/\r?\n/)) {
		// Streaming updates are most of a log and nothing here reads them: skip them before parsing.
		if (line.includes('"type":"message_update"')) continue;
		const rec = parseLine(line);
		if (rec) records.push(rec);
	}
	return scanRecords(records)?.parsed ?? null;
}

/** "20261206-061628-0d631d" (local time) → ISO string. */
export function startedAtFromRunId(runId: string): string | undefined {
	const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-|$)/.exec(runId);
	if (!m) return undefined;
	const [year, month, day, hour, minute, second] = m.slice(1).map(Number);
	if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return undefined;
	const date = new Date(year, month - 1, day, hour, minute, second);
	// Reject rollovers such as Feb 30.
	if (isNaN(date.getTime()) || date.getDate() !== day) return undefined;
	return date.toISOString();
}

function readChunk(fd: number, position: number, length: number): Buffer {
	const buf = Buffer.alloc(length);
	const got = fs.readSync(fd, buf, 0, length, position);
	return buf.subarray(0, got);
}

/** First line of the file, reading more only if the first line is longer than the window. */
function readHeadLine(fd: number, size: number): string {
	let win = HEAD_BYTES;
	for (;;) {
		const want = Math.min(win, size);
		const buf = readChunk(fd, 0, want);
		const nl = buf.indexOf(0x0a);
		if (nl >= 0 || want >= size || buf.length < want || win >= MAX_READ_BYTES) {
			return buf.subarray(0, nl >= 0 ? nl : buf.length).toString("utf8");
		}
		win *= 4;
	}
}

/**
 * The run_end record, which is always the last record when present. Only the last record is examined:
 * when it starts before the window, the window grows until its start is in view.
 * Undefined when the last record isn't a run_end (still running, or crashed).
 */
function readRunEnd(fd: number, size: number): Rec | undefined {
	let win = TAIL_BYTES;
	for (;;) {
		const whole = win >= size;
		const want = Math.min(win, size);
		const lines = readChunk(fd, size - want, want).toString("utf8").split("\n");
		let last = lines.length - 1;
		while (last >= 0 && lines[last].trim() === "") last--;
		if (last < 0) return undefined;
		// Lines after the first split element start after a newline inside the window; the first one may be cut.
		const startInView = whole || last > 0;
		if (!startInView) {
			if (win >= MAX_READ_BYTES) return undefined;
			win *= 4;
			continue;
		}
		const line = lines[last].trim();
		if (!line.startsWith(RUN_END_PREFIX)) return undefined;
		const rec = parseLine(line);
		if (rec) return rec;
		// A run_end cut off mid-write, or longer than the window: read more.
		if (whole || win >= MAX_READ_BYTES) return undefined;
		win *= 4;
	}
}

function addMs(iso: string, ms: number): string | undefined {
	const t = Date.parse(iso);
	return Number.isNaN(t) ? undefined : new Date(t + ms).toISOString();
}

function readHistoryEntry(file: string): RunHistoryEntry | undefined {
	let fd: number | undefined;
	try {
		fd = fs.openSync(file, "r");
		const stat = fs.fstatSync(fd);
		const start = parseLine(readHeadLine(fd, stat.size));
		if (!start || start.type !== "run_start") return undefined;
		const endRec = readRunEnd(fd, stat.size);

		const fileId = path.basename(file, ".jsonl");
		const runId = str(start.runId, fileId);
		if (!RUN_ID_RE.test(runId) || runId !== fileId) return undefined;
		const startedAt = optStr(start.startedAt) ?? startedAtFromRunId(runId) ?? stat.mtime.toISOString();
		const end = endRec ? toEnd(endRec, path.dirname(file)) : undefined;

		const entry: RunHistoryEntry = {
			runId,
			agent: str(start.agent, ""),
			logSize: stat.size,
			logModifiedAt: stat.mtimeMs,
			status: end ? end.status : "unknown",
			summary: end ? end.summary : "",
			durationMs: end ? end.durationMs : 0,
			toolCalls: end ? end.toolCalls : 0,
			attempts: end ? end.attempts : 0,
			startedAt,
			logPath: runLogPath(path.dirname(file), runId), // rebuilt from the run id, never read from the log (see stepLogPath)
			complete: end !== undefined,
		};
		const agentPath = optStr(start.agentPath);
		if (agentPath !== undefined) entry.agentPath = agentPath;
		const model = end?.model ?? optStr(start.model);
		if (model !== undefined) entry.model = model;
		if (end?.error !== undefined) entry.error = end.error;
		if (end?.blockedWrites) entry.blockedWrites = end.blockedWrites;
		if (end?.firstTurnTokens !== undefined) entry.firstTurnTokens = end.firstTurnTokens;
		if (end?.ttftMs !== undefined) entry.ttftMs = end.ttftMs;
		// finishedAt is only known for a finished run; prefer the logged value, else startedAt + durationMs.
		if (endRec) {
			const finishedAt = end?.finishedAt ?? (optNum(endRec.durationMs) !== undefined ? addMs(startedAt, end!.durationMs) : undefined);
			if (finishedAt !== undefined) entry.finishedAt = finishedAt;
		}
		const trigger = optStr(start.trigger) ?? end?.trigger;
		if (trigger !== undefined) entry.trigger = trigger;
		const pipeline = toPipeline(start.pipeline) ?? end?.pipeline;
		if (pipeline) entry.pipeline = pipeline;
		const stagedRoot = optStr(endRec?.stagedRoot) ?? end?.staged?.root;
		if (stagedRoot !== undefined) entry.stagedRoot = stagedRoot;
		if (end?.stagedCount !== undefined) entry.stagedChanges = end.stagedCount;
		else if (end?.staged) entry.stagedChanges = end.staged.changes;
		if (end?.steps !== undefined) {
			entry.steps = end.steps;
		}
		return entry;
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// ignore
			}
		}
	}
}

/** Newest first (by file name, which sorts by start time). Reads only the head and tail of each log. */
export function readRunHistory(dir: string, limit?: number): RunHistoryEntry[] {
	const out: RunHistoryEntry[] = [];
	if (limit !== undefined && !(limit > 0)) return out;
	let names: string[];
	try {
		names = fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort().reverse();
	} catch {
		return out;
	}
	for (const name of limit === undefined ? names : names.slice(0, limit)) {
		const entry = readHistoryEntry(path.join(dir, name));
		if (entry) out.push(entry);
	}
	return out;
}

/** An agent with a reused path or name cannot inherit logs from before its note was created. */
export function runHistoryMatchesAgent(entry: RunHistoryEntry, agent: { path: string; basename: string; stat: { ctime: number } }): boolean {
	const at = Date.parse(entry.startedAt);
	if (!Number.isFinite(at) || !Number.isFinite(agent.stat.ctime) || at < agent.stat.ctime) return false;
	return entry.agentPath ? entry.agentPath === agent.path : entry.agent === agent.basename;
}

/** Unlink only the exact canonical file for a safe run ID, and only if it still matches the selected file snapshot. */
export function deleteRunLog(dir: string, entry: RunHistoryEntry): boolean {
	if (!RUN_ID_RE.test(entry.runId) || !Number.isFinite(entry.logSize) || !Number.isFinite(entry.logModifiedAt) ||
		path.resolve(entry.logPath) !== path.resolve(runLogPath(dir, entry.runId))) return false;
	try {
		const stat = fs.statSync(entry.logPath);
		if (!stat.isFile()) return false;
		const current = readHistoryEntry(entry.logPath);
		if (!current || current.runId !== entry.runId || current.agent !== entry.agent || current.startedAt !== entry.startedAt ||
			current.logSize !== entry.logSize || current.logModifiedAt !== entry.logModifiedAt) return false;
		// Recheck immediately before unlink so a newly replaced log is not removed from a stale selection.
		const again = fs.statSync(entry.logPath);
		if (stat.dev !== again.dev || stat.ino !== again.ino || stat.size !== again.size || stat.mtimeMs !== again.mtimeMs) return false;
		fs.unlinkSync(entry.logPath);
		return true;
	} catch { return false; }
}

/** List old logs that are outside both the newest protected set and the rolling age window. */
export function oldRunLogs(dir: string, keep: number, maxAgeDays: number, now = new Date()): RunHistoryEntry[] {
	if (!Number.isInteger(keep) || keep < 1 || !Number.isFinite(maxAgeDays) || maxAgeDays < 1) return [];
	try {
		const names = fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort().reverse();
		const cutoff = now.getTime() - maxAgeDays * DAY_MS;
		const out: RunHistoryEntry[] = [];
		for (const [index, name] of names.entries()) {
			if (index < keep) continue;
			const file = path.join(dir, name);
			try {
				const started = startedAtFromRunId(name.slice(0, -".jsonl".length));
				const time = started !== undefined ? Date.parse(started) : fs.statSync(file).mtimeMs;
				if (time >= cutoff) continue;
				const entry = readHistoryEntry(file);
				if (entry) out.push(entry);
			} catch { /* skip files that cannot be inspected */ }
		}
		return out;
	} catch { return []; }
}

/** Minimal RunResult for the run panel. Logs without a usable run_end show as failed. */
export function historyToResult(h: RunHistoryEntry): RunResult {
	const known = KNOWN_STATUSES.includes(h.status);
	const result: RunResult = {
		runId: h.runId,
		agent: h.agent,
		status: known ? (h.status as RunStatus) : "failed",
		summary: h.summary,
		staged: null,
		durationMs: h.durationMs,
		toolCalls: h.toolCalls,
		attempts: h.attempts,
		error: known ? h.error : "The run didn't finish.",
		logPath: h.logPath,
		startedAt: h.startedAt,
		finishedAt: h.finishedAt ?? h.startedAt,
	};
	if (h.stagedRoot !== undefined) result.stagedRoot = h.stagedRoot;
	if (h.blockedWrites) result.blockedWrites = h.blockedWrites;
	if (h.model !== undefined) result.model = h.model;
	if (h.firstTurnTokens !== undefined) result.firstTurnTokens = h.firstTurnTokens;
	if (h.ttftMs !== undefined) result.ttftMs = h.ttftMs;
	if (h.trigger !== undefined && KNOWN_TRIGGERS.includes(h.trigger)) result.trigger = h.trigger as RunResult["trigger"];
	if (h.pipeline !== undefined) result.pipeline = h.pipeline;
	if (h.stagedChanges !== undefined) result.stagedCount = h.stagedChanges;
	if (h.steps !== undefined) result.steps = h.steps;
	return result;
}

/**
 * Deletes logs beyond the `keep` newest that are also older than `maxAgeDays`.
 * Age comes from the run id (its start time), falling back to the file's mtime. Never throws.
 */
export function removeOldRunLogs(dir: string, keep = 200, maxAgeDays = 60, now = new Date()): number {
	try {
		const names = fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort().reverse();
		const cutoff = now.getTime() - maxAgeDays * DAY_MS;
		let removed = 0;
		names.forEach((name, index) => {
			if (index < keep) return;
			try {
				const file = path.join(dir, name);
				const iso = startedAtFromRunId(name.slice(0, -".jsonl".length));
				const time = iso !== undefined ? Date.parse(iso) : fs.statSync(file).mtimeMs;
				if (time >= cutoff) return;
				fs.unlinkSync(file);
				removed++;
			} catch {
				// skip files that can't be removed
			}
		});
		return removed;
	} catch {
		return 0;
	}
}

/**
 * Writes the log of a pipeline's aggregate run: a run_start and a run_end holding the aggregate's fields
 * (steps, pipeline, stagedCount), so the pipeline's row in the history survives a restart. The file is
 * `<dir>/<runId>.jsonl`. Never throws; returns false when nothing was written.
 */
export function writeAggregateLog(dir: string, result: RunResult, startInfo: { task: string; model?: string; agentPath?: string }): boolean {
	try {
		if (!RUN_ID_RE.test(result.runId)) return false;
		const file = runLogPath(dir, result.runId);
		const start = {
			type: "run_start",
			runId: result.runId,
			agent: result.agent,
			...(startInfo.agentPath ? { agentPath: startInfo.agentPath } : {}),
			model: startInfo.model ?? result.model,
			trigger: result.trigger,
			startedAt: result.startedAt,
			pipeline: result.pipeline,
			task: startInfo.task,
			systemPrompt: "",
			policy: null,
		};
		const end = { type: "run_end", ...result };
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(file, JSON.stringify(start) + "\n" + JSON.stringify(end) + "\n");
		return true;
	} catch {
		return false;
	}
}
