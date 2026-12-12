// Bundled with esbuild (obsidian stubbed) and run with `node --test`.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { deleteRunLog, historyToResult, oldRunLogs, parseRunLog, readRunHistory, removeOldRunLogs, runHistoryMatchesAgent, runLogPath, startedAtFromRunId, writeAggregateLog } from "../src/agents/runLog";
import type { RunHistoryEntry } from "../src/agents/runLog";
import type { RunResult } from "../src/agents/runner";

const dirs: string[] = [];
after(() => {
	for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

function tmpDir(): string {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "runlog-test-"));
	dirs.push(d);
	return d;
}

/** Local-time run id, like newRunId() produces. */
function runIdAt(d: Date, suffix = "abc123"): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${suffix}`;
}

const RUN_ID = "20261206-061628-0d631d";

// Record shapes mirror the real logs in pi-agent-testvault/.pi-temp/agent-runs.
function runStart(runId: string, extra: Record<string, unknown> = {}): string {
	return JSON.stringify({
		type: "run_start",
		runId,
		agent: "Heartbeat",
		model: "local/qwen3-30b-a3b",
		systemPrompt: "You maintain an Obsidian vault.",
		task: "# Task: Heartbeat\n\nList the Projects folder.",
		policy: { reads: ["Projects"], writes: [] },
		...extra,
	});
}

function runEnd(runId: string, extra: Record<string, unknown> = {}): string {
	return JSON.stringify({
		type: "run_end",
		runId,
		agent: "Heartbeat",
		status: "ok",
		summary: "The Projects folder has 3 notes.",
		staged: null,
		model: "local/qwen3-30b-a3b",
		durationMs: 1805,
		toolCalls: 1,
		attempts: 1,
		logPath: "D:\\x\\" + runId + ".jsonl",
		ttftMs: 755,
		firstTurnTokens: 374,
		...extra,
	});
}

function delta(text: string): string {
	return JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
}

function toolStart(id: string, name: string, args: unknown): string {
	return JSON.stringify({ type: "tool_execution_start", toolCallId: id, toolName: name, args });
}

function toolEnd(id: string, name: string, text: string, isError = false, durationMs = 6): string {
	return JSON.stringify({
		type: "tool_execution_end",
		toolCallId: id,
		toolName: name,
		result: { content: [{ type: "text", text }], details: {} },
		isError,
		durationMs,
	});
}

function assistantMessage(text: string | undefined, toolCall?: { id: string; name: string; args: unknown }): string {
	const content: unknown[] = [];
	if (text !== undefined) content.push({ type: "text", text });
	if (toolCall) content.push({ type: "toolCall", id: toolCall.id, name: toolCall.name, arguments: toolCall.args });
	return JSON.stringify({
		type: "message_end",
		message: { role: "assistant", content, api: "openai-completions", provider: "local", stopReason: toolCall ? "toolUse" : "stop" },
	});
}

const userMessage = JSON.stringify({
	type: "message_end",
	message: { role: "user", content: [{ type: "text", text: "# Task: Heartbeat" }] },
});

function writeLog(dir: string, runId: string, lines: string[], trailing = "\n"): string {
	const file = path.join(dir, `${runId}.jsonl`);
	fs.writeFileSync(file, lines.join("\n") + trailing);
	return file;
}

test("parses tool calls with joined results and durations", () => {
	const lines = [
		runStart(RUN_ID),
		JSON.stringify({ type: "agent_start" }),
		userMessage,
		delta("Listing"),
		assistantMessage(undefined, { id: "call_1", name: "list_folder", args: { path: "Projects" } }),
		toolStart("call_1", "list_folder", { path: "Projects" }),
		toolEnd("call_1", "list_folder", "Projects:\n- Projects/Garden.md", false, 6),
		assistantMessage(undefined, { id: "call_2", name: "read_note", args: { path: "Projects/Garden.md" } }),
		toolStart("call_2", "read_note", { path: "Projects/Garden.md" }),
		toolEnd("call_2", "read_note", "# Garden", false, 12),
		assistantMessage("The Projects folder has **1 note**.", undefined),
		runEnd(RUN_ID),
	];
	const log = parseRunLog(lines.join("\n") + "\n");
	assert.ok(log);
	assert.equal(log.runId, RUN_ID);
	assert.equal(log.agent, "Heartbeat");
	assert.equal(log.model, "local/qwen3-30b-a3b");
	assert.equal(log.systemPrompt, "You maintain an Obsidian vault.");
	assert.match(log.task, /Heartbeat/);
	assert.deepEqual(log.policy, { reads: ["Projects"], writes: [] });

	assert.deepEqual(log.toolCalls, [
		{ id: "call_1", name: "list_folder", args: { path: "Projects" }, result: "Projects:\n- Projects/Garden.md", error: false, durationMs: 6 },
		{ id: "call_2", name: "read_note", args: { path: "Projects/Garden.md" }, result: "# Garden", error: false, durationMs: 12 },
	]);
	assert.deepEqual(log.assistantTexts, ["The Projects folder has **1 note**."]);
	assert.equal(log.complete, true);
	assert.equal(log.end?.status, "ok");
	assert.equal(log.end?.summary, "The Projects folder has 3 notes.");
	assert.equal(log.end?.durationMs, 1805);
	assert.equal(log.end?.toolCalls, 1);
	assert.equal(log.end?.ttftMs, 755);
	assert.equal(log.end?.firstTurnTokens, 374);
	assert.equal(log.end?.staged, null);
});

test("tool results that fail are marked error", () => {
	const lines = [
		runStart(RUN_ID),
		assistantMessage(undefined, { id: "c1", name: "read_note", args: { path: "Nope.md" } }),
		toolStart("c1", "read_note", { path: "Nope.md" }),
		toolEnd("c1", "read_note", "Error: not found: Nope.md", true),
		assistantMessage("I could not read that note.", undefined),
		runEnd(RUN_ID, { status: "failed", summary: "Could not read the note." }),
	];
	const log = parseRunLog(lines.join("\n"));
	assert.ok(log);
	assert.equal(log.toolCalls.length, 1);
	assert.equal(log.toolCalls[0].error, true);
	assert.equal(log.toolCalls[0].result, "Error: not found: Nope.md");
	assert.equal(log.end?.status, "failed");
});

test("assistantTexts keeps non-empty assistant text only, in order", () => {
	const lines = [
		runStart(RUN_ID),
		userMessage,
		assistantMessage("", { id: "c1", name: "list_folder", args: {} }),
		toolStart("c1", "list_folder", {}),
		toolEnd("c1", "list_folder", "ok"),
		assistantMessage("   ", undefined),
		assistantMessage("First", undefined),
		assistantMessage("Second", undefined),
		runEnd(RUN_ID),
	];
	const log = parseRunLog(lines.join("\n"));
	assert.ok(log);
	assert.deepEqual(log.assistantTexts, ["First", "Second"]);
});

test("a log with no run_end is incomplete", () => {
	const lines = [
		runStart(RUN_ID),
		assistantMessage(undefined, { id: "c1", name: "list_folder", args: { path: "" } }),
		toolStart("c1", "list_folder", { path: "" }),
		toolEnd("c1", "list_folder", "Vault:"),
		delta("Still working"),
	];
	const log = parseRunLog(lines.join("\n") + "\n");
	assert.ok(log);
	assert.equal(log.complete, false);
	assert.equal(log.end, undefined);
	assert.equal(log.toolCalls.length, 1);
});

test("bad lines and a truncated last line are skipped", () => {
	const lines = [
		runStart(RUN_ID),
		"this is not json",
		"{broken",
		"[1,2,3]",
		"",
		assistantMessage("Done", undefined),
		toolStart("c9", "list_folder", { path: "X" }),
		toolEnd("c9", "list_folder", "x"),
		'{"type":"run_end","runId":"20261206-061628-0d631d","status":"o', // cut off mid-write
	];
	const log = parseRunLog(lines.join("\n"));
	assert.ok(log);
	assert.equal(log.complete, false);
	assert.deepEqual(log.assistantTexts, ["Done"]);
	assert.equal(log.toolCalls.length, 1);
});

test("returns null without a valid run_start", () => {
	assert.equal(parseRunLog(""), null);
	assert.equal(parseRunLog("garbage\n{bad\n"), null);
	assert.equal(parseRunLog(runEnd(RUN_ID) + "\n"), null);
	assert.equal(parseRunLog('{"type":"run_start","runId":"x"'), null); // truncated start
});

test("tool results are clipped to 4000 characters", () => {
	const big = "x".repeat(10_000);
	const lines = [
		runStart(RUN_ID),
		assistantMessage(undefined, { id: "c1", name: "read_note", args: {} }),
		toolStart("c1", "read_note", {}),
		toolEnd("c1", "read_note", big),
		runEnd(RUN_ID),
	];
	const log = parseRunLog(lines.join("\n"));
	assert.ok(log);
	assert.equal(log.toolCalls[0].result?.length, 4000);
	assert.equal(log.toolCalls[0].result, big.slice(0, 4000));
});

test("startedAtFromRunId reads the id as local time", () => {
	assert.equal(startedAtFromRunId(RUN_ID), new Date(2026, 11, 6, 6, 16, 28).toISOString());
	assert.equal(startedAtFromRunId("20261205-235836-466aa8"), new Date(2026, 11, 5, 23, 58, 36).toISOString());
	assert.equal(startedAtFromRunId("not-a-run"), undefined);
	assert.equal(startedAtFromRunId("20261230-251500-abcdef"), undefined); // hour 25
	assert.equal(startedAtFromRunId("20260230-120000-abcdef"), undefined); // Feb 30
});

test("history lists newest first and honors the limit", () => {
	const dir = tmpDir();
	const ids = ["20261201-100000-aaaaaa", "20261202-100000-aaaaaa", "20261203-100000-aaaaaa", "20261204-100000-aaaaaa", "20261205-100000-aaaaaa"];
	for (const id of ids) writeLog(dir, id, [runStart(id, { startedAt: new Date(2026, 11, 1).toISOString() }), runEnd(id)]);
	fs.writeFileSync(path.join(dir, "notes.txt"), "not a log");

	const all = readRunHistory(dir);
	assert.deepEqual(all.map((h) => h.runId), [...ids].reverse());

	const limited = readRunHistory(dir, 2);
	assert.deepEqual(limited.map((h) => h.runId), [ids[4], ids[3]]);
	assert.deepEqual(readRunHistory(dir, 0), []);
});

test("default history returns all retained metadata while a supplied limit stays bounded", () => {
	const dir = tmpDir();
	for (let i = 0; i < 65; i++) {
		const id = `202611${String(i + 1).padStart(2, "0")}-100000-${String(i).padStart(6, "0")}`;
		writeLog(dir, id, [runStart(id, { agentPath: `Agents/A${i}.md` }), runEnd(id)]);
	}
	assert.equal(readRunHistory(dir).length, 65);
	assert.equal(readRunHistory(dir, 10).length, 10);
	assert.equal(readRunHistory(dir)[0].agentPath, "Agents/A64.md");
});

test("cleanup requires both age and newest-count rules and delete revalidates selected identity", () => {
	const dir = tmpDir();
	const now = new Date("2026-12-07T12:00:00.000Z");
	const ids = ["20261001-100000-aaaaaa", "20261010-100000-aaaaaa", "20261206-100000-aaaaaa"];
	const entries = ids.map((id) => {
		const file = writeLog(dir, id, [runStart(id), runEnd(id)]);
		return { ...readRunHistory(dir).find((h) => h.runId === id)!, file };
	});
	assert.deepEqual(oldRunLogs(dir, 1, 60, now).map((e) => e.runId), [ids[0]]);
	const selected = entries[0];
	writeLog(dir, selected.runId, [runStart(selected.runId), runEnd(selected.runId, { summary: "replaced" })]);
	assert.equal(deleteRunLog(dir, selected), false, "a stale selection must not remove a replaced file");
	const refreshed = readRunHistory(dir).find((entry) => entry.runId === selected.runId)!;
	assert.equal(deleteRunLog(dir, refreshed), true);
	assert.equal(fs.existsSync(selected.file), false);
	assert.equal(deleteRunLog(dir, refreshed), false);
});

test("history reads head and tail of a large log and skips unreadable files", () => {
	const dir = tmpDir();
	const id = "20261206-061628-0d631d";
	// A run_start bigger than the head window, and a large middle of streaming deltas.
	const bigPrompt = "p".repeat(40 * 1024);
	const middle: string[] = [];
	for (let i = 0; i < 4000; i++) middle.push(delta("token ".repeat(12)));
	const lines = [
		runStart(id, {
			systemPrompt: bigPrompt,
			startedAt: new Date(2026, 11, 6, 6, 16, 28).toISOString(),
			trigger: "scheduled",
			pipeline: { name: "Daily", step: 2, of: 3 },
		}),
		...middle,
		assistantMessage("Done", undefined),
		runEnd(id, { stagedRoot: "Agents/Staged/x", staged: { root: "Agents/Staged/x", changes: 2 }, finishedAt: "2026-12-06T06:17:00.000Z" }),
	];
	writeLog(dir, id, lines);
	fs.writeFileSync(path.join(dir, "20261207-000000-bbbbbb.jsonl"), "garbage that is not a run\n");
	fs.mkdirSync(path.join(dir, "20261208-000000-cccccc.jsonl")); // a directory, unreadable as a file

	const hist = readRunHistory(dir);
	assert.equal(hist.length, 1);
	const h = hist[0];
	assert.equal(h.runId, id);
	assert.equal(h.complete, true);
	assert.equal(h.status, "ok");
	assert.equal(h.summary, "The Projects folder has 3 notes.");
	assert.equal(h.startedAt, new Date(2026, 11, 6, 6, 16, 28).toISOString());
	assert.equal(h.trigger, "scheduled");
	assert.deepEqual(h.pipeline, { name: "Daily", step: 2, of: 3 });
	assert.equal(h.stagedRoot, "Agents/Staged/x");
	assert.equal(h.stagedChanges, 2);
	assert.equal(h.finishedAt, "2026-12-06T06:17:00.000Z");
	assert.equal(h.logPath, path.join(dir, `${id}.jsonl`));
	assert.equal(h.ttftMs, 755);
	assert.equal(h.firstTurnTokens, 374);
});

test("history of a log with no run_end is incomplete", () => {
	const dir = tmpDir();
	const id = "20261206-061628-0d631d";
	writeLog(dir, id, [runStart(id), delta("working"), toolStart("c1", "list_folder", {})], "");
	const [h] = readRunHistory(dir);
	assert.ok(h);
	assert.equal(h.complete, false);
	assert.equal(h.status, "unknown");
	assert.equal(h.summary, "");
	assert.equal(h.finishedAt, undefined);
	assert.equal(h.trigger, undefined);
	assert.equal(h.startedAt, new Date(2026, 11, 6, 6, 16, 28).toISOString()); // from the run id
});

test("finishedAt falls back to startedAt plus durationMs", () => {
	const dir = tmpDir();
	const id = "20261206-061628-0d631d";
	writeLog(dir, id, [runStart(id), runEnd(id, { durationMs: 90_000 })]);
	const [h] = readRunHistory(dir);
	assert.ok(h);
	assert.equal(h.finishedAt, new Date(new Date(2026, 11, 6, 6, 16, 28).getTime() + 90_000).toISOString());
});

test("a run_end longer than the tail window is still found", () => {
	const dir = tmpDir();
	const id = "20261206-061628-0d631d";
	writeLog(dir, id, [runStart(id), runEnd(id, { summary: "s".repeat(200 * 1024) })]);
	const [h] = readRunHistory(dir);
	assert.ok(h);
	assert.equal(h.complete, true);
	assert.equal(h.summary.length, 200 * 1024);
});

test("historyToResult maps fields and statuses", () => {
	const base: RunHistoryEntry = {
		runId: RUN_ID,
		agent: "Heartbeat",
		status: "ok",
		summary: "done",
		model: "m",
		durationMs: 10,
		toolCalls: 2,
		attempts: 1,
		firstTurnTokens: 5,
		ttftMs: 3,
		startedAt: "2026-12-06T06:16:28.000Z",
		finishedAt: "2026-12-06T06:16:38.000Z",
		trigger: "manual",
		pipeline: { name: "P", step: 1, of: 2 },
		stagedRoot: "Agents/Staged/a",
		stagedChanges: 1,
		logPath: "/x/" + RUN_ID + ".jsonl",
		complete: true,
	};
	const ok = historyToResult(base);
	assert.equal(ok.status, "ok");
	assert.equal(ok.staged, null);
	assert.equal(ok.stagedRoot, "Agents/Staged/a");
	assert.equal(ok.summary, "done");
	assert.equal(ok.model, "m");
	assert.equal(ok.durationMs, 10);
	assert.equal(ok.toolCalls, 2);
	assert.equal(ok.attempts, 1);
	assert.equal(ok.firstTurnTokens, 5);
	assert.equal(ok.ttftMs, 3);
	assert.equal(ok.startedAt, base.startedAt);
	assert.equal(ok.finishedAt, base.finishedAt);
	assert.equal(ok.trigger, "manual");
	assert.deepEqual(ok.pipeline, { name: "P", step: 1, of: 2 });
	assert.equal(ok.logPath, base.logPath);
	assert.equal(ok.error, undefined);

	for (const status of ["timeout", "no-output", "failed"]) {
		assert.equal(historyToResult({ ...base, status, error: "boom" }).status, status);
		assert.equal(historyToResult({ ...base, status, error: "boom" }).error, "boom");
	}

	const unfinished = historyToResult({ ...base, status: "unknown", summary: "", complete: false, finishedAt: undefined, stagedRoot: undefined, error: undefined });
	assert.equal(unfinished.status, "failed");
	assert.equal(unfinished.error, "The run didn't finish.");
	assert.equal(unfinished.stagedRoot, undefined);
	assert.equal(unfinished.finishedAt, base.startedAt);
});

test("removeOldRunLogs keeps the newest N and recent logs, deletes old ones beyond N", () => {
	const dir = tmpDir();
	const now = new Date(2026, 11, 6, 12, 0, 0);
	const day = 24 * 60 * 60 * 1000;
	const ages = [1, 2, 70, 80, 90]; // days old, newest first
	const names = ages.map((age, i) => runIdAt(new Date(now.getTime() - age * day), `00000${i}`));
	for (const n of names) writeLog(dir, n, [runStart(n), runEnd(n)]);

	// keep=2: index 0 and 1 are always kept. Index 2-4 are old but only 70+ days: 70 and 80 and 90 are > 60, so removed.
	const removed = removeOldRunLogs(dir, 2, 60, now);
	assert.equal(removed, 3);
	assert.deepEqual(fs.readdirSync(dir).sort(), [names[0], names[1]].map((n) => `${n}.jsonl`).sort());
});

test("removeOldRunLogs keeps old logs that are within keep, and recent logs beyond keep", () => {
	const dir = tmpDir();
	const now = new Date(2026, 11, 6, 12, 0, 0);
	const day = 24 * 60 * 60 * 1000;
	const ages = [5, 10, 100];
	const names = ages.map((age, i) => runIdAt(new Date(now.getTime() - age * day), `11111${i}`));
	for (const n of names) writeLog(dir, n, [runStart(n), runEnd(n)]);

	// keep=1: the 5- and 10-day logs are beyond keep but younger than 60 days, so they stay. The 100-day log goes.
	assert.equal(removeOldRunLogs(dir, 1, 60, now), 1);
	assert.deepEqual(fs.readdirSync(dir).sort(), names.slice(0, 2).map((n) => `${n}.jsonl`).sort());

	// keep=200 default: nothing is removed.
	assert.equal(removeOldRunLogs(dir, 200, 60, now), 0);
});

test("removeOldRunLogs never throws", () => {
	assert.equal(removeOldRunLogs(path.join(os.tmpdir(), "runlog-does-not-exist-" + Date.now())), 0);
	assert.deepEqual(readRunHistory(path.join(os.tmpdir(), "runlog-does-not-exist-" + Date.now())), []);
});

// ---------------------------------------------------------------- clip flag, streaming skip, aggregates

test("tool results are marked resultClipped only when the text was clipped", () => {
	const lines = [
		runStart(RUN_ID),
		toolStart("c1", "read_note", {}),
		toolEnd("c1", "read_note", "x".repeat(10_000)),
		toolStart("c2", "read_note", {}),
		toolEnd("c2", "read_note", "y".repeat(4000)),
		toolStart("c3", "read_note", {}),
		toolEnd("c3", "read_note", "short"),
		runEnd(RUN_ID),
	];
	const log = parseRunLog(lines.join("\n"));
	assert.ok(log);
	assert.equal(log.toolCalls[0].resultClipped, true);
	assert.equal(log.toolCalls[1].resultClipped, undefined, "exactly 4000 characters is not clipped");
	assert.equal(log.toolCalls[1].result?.length, 4000);
	assert.equal(log.toolCalls[2].resultClipped, undefined);
});

test("parseRunLog skips streaming updates, so the parsed log is the same as without them", () => {
	const plain = [runStart(RUN_ID), userMessage, assistantMessage("Hello"), toolStart("c1", "read_note", {}), toolEnd("c1", "read_note", "ok"), runEnd(RUN_ID)];
	const streamed = [runStart(RUN_ID), delta("He"), delta("llo"), userMessage, delta("x"), assistantMessage("Hello"), toolStart("c1", "read_note", {}), delta("y"), toolEnd("c1", "read_note", "ok"), runEnd(RUN_ID)];
	assert.deepEqual(parseRunLog(streamed.join("\n")), parseRunLog(plain.join("\n")));
});

test("historyToResult keeps the pending count and a pipeline's steps; without them, neither is set", () => {
	const steps = [{ runId: "r1", agent: "Collect", status: "ok" as const, summary: "", logPath: "/l/r1.jsonl", durationMs: 5, stagedChanges: 2 }];
	const base: RunHistoryEntry = {
		runId: "agg",
		agent: "Weekly",
		status: "ok",
		summary: "done",
		durationMs: 9,
		toolCalls: 1,
		attempts: 1,
		startedAt: new Date(2026, 11, 6).toISOString(),
		logPath: "/l/agg.jsonl",
		complete: true,
	};
	const withSteps = historyToResult({ ...base, stagedChanges: 2, steps, pipeline: { name: "Weekly", step: 1, of: 1 } });
	assert.equal(withSteps.stagedCount, 2);
	assert.deepEqual(withSteps.steps, steps);
	const plain = historyToResult(base);
	assert.equal(plain.stagedCount, undefined);
	assert.equal(plain.steps, undefined);
});

test("writeAggregateLog: a pipeline's row survives a restart, with its steps, pipeline and pending count", () => {
	const dir = path.join(tmpDir(), "agent-runs");
	const r = aggregate(RUN_ID, {
		trigger: "scheduled",
		logPath: "/scratch/agent-runs/step2.jsonl",
		stagedCount: 5,
		pipeline: { name: "Weekly", step: 2, of: 2 },
		steps: [
			{ runId: "s1", agent: "Collect", status: "ok", summary: "c", logPath: "/scratch/agent-runs/step1.jsonl", durationMs: 1, stagedChanges: 2 },
			{ runId: "s2", agent: "Draft", status: "ok", summary: "d", logPath: "/scratch/agent-runs/step2.jsonl", durationMs: 1, stagedChanges: 3 },
		],
	});
	assert.equal(writeAggregateLog(dir, r, { task: "Make the weekly review." }), true);

	const [h] = readRunHistory(dir);
	assert.equal(h.runId, RUN_ID);
	assert.equal(h.agent, "Weekly");
	assert.equal(h.trigger, "scheduled");
	assert.equal(h.status, "ok");
	assert.equal(h.complete, true);
	assert.equal(h.stagedChanges, 5);
	assert.deepEqual(h.pipeline, { name: "Weekly", step: 2, of: 2 });
	assert.equal(h.steps?.length, 2);
	// A selected history row opens its own aggregate log; step logs remain separate entries.
	assert.equal(h.logPath, path.join(dir, `${RUN_ID}.jsonl`));
	assert.equal(historyToResult(h).stagedCount, 5);

	const parsed = parseRunLog(fs.readFileSync(path.join(dir, `${RUN_ID}.jsonl`), "utf8"));
	assert.ok(parsed);
	assert.equal(parsed.agent, "Weekly");
	assert.equal(parsed.task, "Make the weekly review.");
	assert.equal(parsed.systemPrompt, "");
	assert.equal(parsed.policy, null);
	assert.equal(parsed.end?.steps?.[1].stagedChanges, 3);
});

test("readRunHistory never trusts a logPath stored in a log: every path is rebuilt inside the log's folder", () => {
	const dir = path.join(tmpDir(), "agent-runs");
	const evil = aggregate(RUN_ID, {
		trigger: "manual",
		logPath: "C:/Windows/win.ini",
		pipeline: { name: "Weekly", step: 2, of: 2 },
		steps: [
			{ runId: "s1", agent: "Collect", status: "ok", summary: "c", logPath: "C:/Windows/win.ini", durationMs: 1 },
			{ runId: "../../escape", agent: "Draft", status: "ok", summary: "d", logPath: "/etc/passwd", durationMs: 1 },
		],
	});
	assert.equal(writeAggregateLog(dir, evil, { task: "" }), true);
	// No step has a log: the aggregate's row opens its own log.
	const bare = "20261206-061628-bbbbbb";
	assert.equal(
		writeAggregateLog(dir, aggregate(bare, { trigger: "manual", steps: [{ runId: "s9", agent: "A", status: "ok", summary: "", logPath: "", durationMs: 1 }] }), { task: "" }),
		true,
	);

	const hist = readRunHistory(dir);
	const byId = (id: string) => hist.find((h) => h.runId === id);
	const h = byId(RUN_ID);
	assert.ok(h);
	assert.equal(h.logPath, path.join(dir, `${RUN_ID}.jsonl`), "the aggregate path is rebuilt from its run id");
	assert.equal(h.steps?.[0].logPath, path.join(dir, "s1.jsonl"));
	assert.equal(h.steps?.[1].logPath, "", "an invalid run id has no log path");
	for (const p of [h.logPath, ...(h.steps ?? []).map((s) => s.logPath)]) {
		assert.ok(p === "" || path.dirname(p) === dir, `${p} is outside ${dir}`);
	}
	const b = byId(bare);
	assert.ok(b);
	assert.equal(b.logPath, path.join(dir, `${bare}.jsonl`));
	assert.equal(b.steps?.[0].logPath, "");
});

test("writeAggregateLog never throws: an unwritable folder or a bad run id gives false and writes nothing", () => {
	const root = tmpDir();
	const blocker = path.join(root, "file");
	fs.writeFileSync(blocker, "x");
	assert.equal(writeAggregateLog(path.join(blocker, "agent-runs"), aggregate(RUN_ID), { task: "" }), false);
	assert.equal(writeAggregateLog(root, aggregate("../escape"), { task: "" }), false);
	assert.deepEqual(fs.readdirSync(root), ["file"]);
});

test("an agent cannot inherit retained logs from a previous note with the same path", () => {
	const dir = tmpDir();
	const result = aggregate(RUN_ID);
	assert.equal(writeAggregateLog(dir, result, { task: "", agentPath: "Agents/Weekly.md" }), true);
	const [entry] = readRunHistory(dir);
	const agent = { path: "Agents/Weekly.md", basename: "Weekly", stat: { ctime: Date.parse(result.startedAt) - 1000 } };
	assert.equal(runHistoryMatchesAgent(entry, agent), true);
	assert.equal(runHistoryMatchesAgent({ ...entry, agentPath: undefined }, agent), true);
	assert.equal(runHistoryMatchesAgent(entry, { ...agent, path: "Agents/Renamed.md" }), false);
	const replacement = { ...agent, stat: { ctime: Date.parse(result.startedAt) + 1000 } };
	assert.equal(runHistoryMatchesAgent(entry, replacement), false);
	assert.equal(runHistoryMatchesAgent({ ...entry, agentPath: undefined }, replacement), false);
});

test("runLogPath: a valid run id names its file in the folder; anything else names a file no run writes", () => {
	const dir = path.join(os.tmpdir(), "agent-runs");
	assert.equal(runLogPath(dir, RUN_ID), path.join(dir, `${RUN_ID}.jsonl`));
	for (const bad of ["../secret", "a/b", "..", "", "x y", "C:\evil"]) {
		const p = runLogPath(dir, bad);
		assert.equal(path.dirname(p), path.join(dir), `"${bad}" stays in the folder`);
		assert.equal(path.basename(p), "invalid.jsonl");
	}
});

/** A finished pipeline aggregate, as runPipeline returns it. */
function aggregate(runId: string, over: Partial<RunResult> = {}): RunResult {
	return {
		runId,
		agent: "Weekly",
		status: "ok",
		summary: "Review done",
		staged: null,
		durationMs: 900,
		toolCalls: 3,
		attempts: 3,
		logPath: "/scratch/agent-runs/x.jsonl",
		startedAt: new Date(2026, 11, 6, 6, 16, 28).toISOString(),
		finishedAt: new Date(2026, 11, 6, 6, 16, 29).toISOString(),
		model: "ollama/m",
		...over,
	};
}
