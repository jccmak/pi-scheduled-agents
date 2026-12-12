// Unit tests for pipelines: runPipeline with fake steps, and the steps field of agent files.
// Bundled with esbuild and run with `node --test` (see `npm test`).
import assert from "node:assert/strict";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import { AgentSpec, parseAgentFile } from "../src/agents/agentFile";
import { PipelineRunCtx, runPipeline } from "../src/agents/pipeline";
import type { PreviousStep, RunResult } from "../src/agents/runner";

/** Fixed clock for every test. */
const NOW = new Date(2026, 11, 5, 18, 30);
const clock = () => NOW;

function agent(name: string, body = "Do the step."): AgentSpec {
	return parseAgentFile(`Agents/${name}.md`, `---\ndescription: ${name}\n---\n${body}\n`, parseYaml);
}

/** A pipeline whose steps are given as a quoted comma string (unquoted "[[...]]" is not valid YAML). */
function pipelineSpec(steps: string, body = ""): AgentSpec {
	return parseAgentFile("Agents/Weekly.md", `---\ndescription: weekly\nsteps: "${steps}"\n---\n${body}\n`, parseYaml);
}

/** A finished step's result, as runAgent would return it. */
function result(agentName: string, over: Partial<RunResult> = {}): RunResult {
	return {
		runId: `run-${agentName}`,
		agent: agentName,
		status: "ok",
		summary: `${agentName} done`,
		staged: null,
		durationMs: 10,
		toolCalls: 1,
		attempts: 1,
		logPath: `/scratch/agent-runs/${agentName}.jsonl`,
		startedAt: "2026-12-05T18:30:00.000Z",
		finishedAt: "2026-12-05T18:30:01.000Z",
		...over,
	};
}

const three = () => [agent("Collect"), agent("Draft"), agent("Review")];

test("runPipeline: an ok chain runs every step in order, passing summaries and drafted notes along", async () => {
	const seen: PreviousStep[] = [];
	const contexts: PipelineRunCtx[] = [];
	const ran: string[] = [];
	const r = await runPipeline({
		pipeline: pipelineSpec("[[Collect]], [[Draft]], [[Review]]"),
		steps: three(),
		runStep: async (spec, ctx) => {
			ran.push(spec.name);
			contexts.push(ctx);
			if (ctx.previous) seen.push(ctx.previous);
			return result(spec.name);
		},
		collectOutputs: async (res) => ({ outputs: [{ path: `Inbox/${res.agent}.md`, text: `draft of ${res.agent}` }] }),
		now: clock,
	});

	assert.deepEqual(ran, ["Collect", "Draft", "Review"]);
	// Step 1 has no previous: the pipeline has no body.
	assert.equal(contexts[0].previous, undefined);
	assert.deepEqual(seen, [
		{ agent: "Collect", summary: "Collect done", outputs: [{ path: "Inbox/Collect.md", text: "draft of Collect" }] },
		{ agent: "Draft", summary: "Draft done", outputs: [{ path: "Inbox/Draft.md", text: "draft of Draft" }] },
	]);
	assert.deepEqual(
		contexts.map((c) => [c.index, c.of, c.pipeline]),
		[
			[1, 3, { name: "Weekly", step: 1, of: 3, groupId: r.runId }],
			[2, 3, { name: "Weekly", step: 2, of: 3, groupId: r.runId }],
			[3, 3, { name: "Weekly", step: 3, of: 3, groupId: r.runId }],
		],
	);

	assert.equal(r.status, "ok");
	assert.equal(r.error, undefined);
	assert.equal(r.summary, "Review done");
	assert.equal(r.agent, "Weekly");
	assert.equal(r.staged, null);
	assert.deepEqual(
		r.steps?.map((s) => [s.agent, s.status, s.summary]),
		[
			["Collect", "ok", "Collect done"],
			["Draft", "ok", "Draft done"],
			["Review", "ok", "Review done"],
		],
	);
});

test("runPipeline: a step that doesn't finish ok stops the chain; later steps don't run", async () => {
	const ran: string[] = [];
	const r = await runPipeline({
		pipeline: pipelineSpec("[[Collect]], [[Draft]], [[Review]]"),
		steps: three(),
		runStep: async (spec) => {
			ran.push(spec.name);
			return spec.name === "Draft" ? result("Draft", { status: "timeout", summary: "", error: "Stopped after 10 minute(s)." }) : result(spec.name);
		},
		now: clock,
	});
	assert.deepEqual(ran, ["Collect", "Draft"]);
	assert.equal(r.status, "timeout");
	assert.equal(r.summary, "Step 2 of 3 (Draft) timed out: Stopped after 10 minute(s).");
	assert.equal(r.error, "Stopped after 10 minute(s).");
	assert.equal(r.steps?.length, 2);
	assert.equal(r.steps?.[1].status, "timeout");
	assert.equal(r.steps?.[1].error, "Stopped after 10 minute(s).");
});

test("runPipeline: a failed step reads as 'failed', and a step with no output as 'finished without its output'", async () => {
	const failed = await runPipeline({
		pipeline: pipelineSpec("[[Collect]], [[Draft]]"),
		steps: [agent("Collect"), agent("Draft")],
		runStep: async (spec) => (spec.name === "Collect" ? result("Collect", { status: "failed", summary: "", error: "pi exited" }) : result(spec.name)),
		now: clock,
	});
	assert.equal(failed.status, "failed");
	assert.equal(failed.summary, "Step 1 of 2 (Collect) failed: pi exited");

	const noOutput = await runPipeline({
		pipeline: pipelineSpec("[[Collect]], [[Draft]]"),
		steps: [agent("Collect"), agent("Draft")],
		runStep: async (spec) =>
			spec.name === "Draft" ? result("Draft", { status: "no-output", error: "The agent finished without creating Reports/x.md." }) : result(spec.name),
		now: clock,
	});
	assert.equal(noOutput.status, "no-output");
	assert.equal(noOutput.summary, "Step 2 of 2 (Draft) finished without its output: The agent finished without creating Reports/x.md.");
});

test("runPipeline: cancelling between steps stops with 'Cancelled.' and runs nothing after", async () => {
	const controller = new AbortController();
	const ran: string[] = [];
	const r = await runPipeline({
		pipeline: pipelineSpec("[[Collect]], [[Draft]], [[Review]]"),
		steps: three(),
		signal: controller.signal,
		runStep: async (spec) => {
			ran.push(spec.name);
			if (spec.name === "Collect") controller.abort();
			return result(spec.name);
		},
		now: clock,
	});
	assert.deepEqual(ran, ["Collect"]);
	assert.equal(r.status, "failed");
	assert.equal(r.error, "Cancelled.");
	assert.equal(r.summary, "Step 2 of 3 (Draft) failed: Cancelled.");
	assert.equal(r.steps?.length, 1);
	// Draft is the step that didn't start (it was cancelled before it began), so the aggregate names it.
	assert.equal(r.pipeline?.step, 2);
});

test("runPipeline: an aborted signal before the first step runs nothing", async () => {
	const controller = new AbortController();
	controller.abort();
	let calls = 0;
	const r = await runPipeline({
		pipeline: pipelineSpec("[[Collect]]"),
		steps: [agent("Collect")],
		signal: controller.signal,
		runStep: async (spec) => {
			calls++;
			return result(spec.name);
		},
		now: clock,
	});
	assert.equal(calls, 0);
	assert.equal(r.status, "failed");
	assert.equal(r.error, "Cancelled.");
	assert.deepEqual(r.steps, []);
	assert.equal(r.logPath, "");
});

test("runPipeline: a non-empty pipeline body is the goal for step 1; an empty one gives no previous", async () => {
	const firstPrevious = async (body: string): Promise<PreviousStep | undefined> => {
		let got: PreviousStep | undefined = undefined;
		await runPipeline({
			pipeline: pipelineSpec("[[Collect]]", body),
			steps: [agent("Collect")],
			runStep: async (spec, ctx) => {
				got = ctx.previous;
				return result(spec.name);
			},
			now: clock,
		});
		return got;
	};
	assert.deepEqual(await firstPrevious("Make a weekly review of the inbox."), {
		agent: "Weekly",
		summary: "Make a weekly review of the inbox.",
		outputs: [],
		goal: true,
	});
	assert.equal(await firstPrevious(""), undefined);
	assert.equal(await firstPrevious("   \n"), undefined);
});

test("runPipeline: an empty-bodied pipeline's goal is absent, and the runStep result is returned as the step", async () => {
	const pipe = pipelineSpec("[[Collect]]");
	assert.equal(pipe.instructions, "");
	const r = await runPipeline({ pipeline: pipe, steps: [agent("Collect")], runStep: async (spec) => result(spec.name, { summary: "fine" }), now: clock });
	assert.equal(r.status, "ok");
	assert.equal(r.summary, "fine");
});

test("runPipeline: tool calls and attempts are summed; first-turn tokens and ttft come from step 1; model from the last step", async () => {
	const r = await runPipeline({
		pipeline: pipelineSpec("[[Collect]], [[Draft]], [[Review]]"),
		steps: three(),
		runStep: async (spec) => {
			const i = ["Collect", "Draft", "Review"].indexOf(spec.name);
			return result(spec.name, {
				toolCalls: i + 1,
				attempts: 1 + i,
				firstTurnTokens: i === 0 ? 500 : 900 + i,
				ttftMs: i === 0 ? 80 : 300,
				model: `ollama/model-${i}`,
			});
		},
		now: clock,
	});
	assert.equal(r.toolCalls, 1 + 2 + 3);
	assert.equal(r.attempts, 1 + 2 + 3);
	assert.equal(r.firstTurnTokens, 500);
	assert.equal(r.ttftMs, 80);
	assert.equal(r.model, "ollama/model-2");
	assert.ok(Number.isFinite(r.durationMs) && r.durationMs >= 0);
});

test("runPipeline: the aggregate carries the trigger, ISO times, the last step's log, and no staged run", async () => {
	const r = await runPipeline({
		pipeline: pipelineSpec("[[Collect]], [[Draft]]"),
		steps: [agent("Collect"), agent("Draft")],
		trigger: "scheduled",
		runStep: async (spec) => result(spec.name, { logPath: `/scratch/${spec.name}-log.jsonl` }),
		now: clock,
	});
	assert.equal(r.trigger, "scheduled");
	assert.equal(r.staged, null);
	assert.equal(r.logPath, "/scratch/Draft-log.jsonl");
	assert.equal(r.startedAt, NOW.toISOString());
	assert.equal(r.finishedAt, NOW.toISOString());
	assert.match(r.runId, /^20261205-183000-[0-9a-f]{6}$/);
	assert.deepEqual(r.pipeline, { name: "Weekly", step: 2, of: 2 });
	assert.deepEqual(
		r.steps?.map((s) => s.logPath),
		["/scratch/Collect-log.jsonl", "/scratch/Draft-log.jsonl"],
	);
});

test("runPipeline: a runStep that throws is a failed step with its message; the chain stops", async () => {
	const ran: string[] = [];
	const r = await runPipeline({
		pipeline: pipelineSpec("[[Collect]], [[Draft]], [[Review]]"),
		steps: three(),
		runStep: async (spec) => {
			ran.push(spec.name);
			if (spec.name === "Draft") throw new Error("boom");
			return result(spec.name);
		},
		now: clock,
	});
	assert.deepEqual(ran, ["Collect", "Draft"]);
	assert.equal(r.status, "failed");
	assert.equal(r.error, "boom");
	assert.equal(r.summary, "Step 2 of 3 (Draft) failed: boom");
	assert.equal(r.steps?.[1].status, "failed");
	assert.equal(r.steps?.[1].error, "boom");
	// The thrown step has no log, so the aggregate points at the last log that exists.
	assert.equal(r.logPath, "/scratch/agent-runs/Collect.jsonl");
});

test("runPipeline: a collectOutputs that throws fails the step that finished, so its notes aren't lost", async () => {
	const ran: string[] = [];
	const r = await runPipeline({
		pipeline: pipelineSpec("[[Collect]], [[Draft]]"),
		steps: [agent("Collect"), agent("Draft")],
		collectOutputs: async () => {
			throw new Error("note unreadable");
		},
		runStep: async (spec) => {
			ran.push(spec.name);
			return result(spec.name);
		},
		now: clock,
	});
	assert.deepEqual(ran, ["Collect"]);
	assert.equal(r.status, "failed");
	assert.equal(r.summary, "Step 1 of 2 (Collect) failed: couldn't read its drafted notes: note unreadable");
	assert.equal(r.steps?.[0].status, "failed");
});

test("runPipeline: onProgress is called before each step with a 1-based index", async () => {
	const progress: Array<[number, number, string]> = [];
	await runPipeline({
		pipeline: pipelineSpec("[[Collect]], [[Draft]]"),
		steps: [agent("Collect"), agent("Draft")],
		onProgress: (p) => progress.push([p.index, p.of, p.step.name]),
		runStep: async (spec) => result(spec.name),
		now: clock,
	});
	assert.deepEqual(progress, [
		[1, 2, "Collect"],
		[2, 2, "Draft"],
	]);
});

test("runPipeline: a pipeline with no steps fails rather than reporting success", async () => {
	const r = await runPipeline({ pipeline: pipelineSpec(""), steps: [], runStep: async (spec) => result(spec.name), now: clock });
	assert.equal(r.status, "failed");
	assert.equal(r.error, "The pipeline has no steps.");
});

// ---------------------------------------------------------------- steps in agent files

test("agent files: steps as a YAML list, with links, aliases and headings, are stored as plain names", () => {
	const a = parseAgentFile(
		"Agents/Weekly.md",
		'---\ndescription: w\nsteps:\n  - "[[Collect]]"\n  - "[[Draft|the draft]]"\n  - Review\n  - "[[Send#Notes]]"\n---\n',
		parseYaml,
	);
	assert.deepEqual(a.steps, ["Collect", "Draft", "Review", "Send"]);
	assert.deepEqual(a.problems, []);
});

test("agent files: steps as a comma string are cleaned the same way", () => {
	const a = parseAgentFile("Agents/Weekly.md", '---\ndescription: w\nsteps: "[[Collect]], Draft , [[Review|r]]"\n---\n', parseYaml);
	assert.deepEqual(a.steps, ["Collect", "Draft", "Review"]);
	assert.deepEqual(a.problems, []);
});

test("agent files: an ordinary agent has no steps", () => {
	assert.deepEqual(agent("Collect").steps, []);
});

test("agent files: more than 8 steps is a problem", () => {
	const names = Array.from({ length: 9 }, (_, i) => `Step${i + 1}`).join(", ");
	const a = parseAgentFile("Agents/Weekly.md", `---\ndescription: w\nsteps: ${names}\n---\n`, parseYaml);
	assert.equal(a.steps.length, 9);
	assert.ok(a.problems.some((p) => p === "A pipeline can have at most 8 steps; this one lists 9."), a.problems.join(" | "));
	const eight = parseAgentFile("Agents/Weekly.md", `---\ndescription: w\nsteps: ${names.replace(/, Step9/, "")}\n---\n`, parseYaml);
	assert.equal(eight.steps.length, 8);
	assert.deepEqual(eight.problems, []);
});

test("agent files: a blank step entry is a problem and is dropped", () => {
	const a = parseAgentFile("Agents/Weekly.md", '---\ndescription: w\nsteps:\n  - "[[Collect]]"\n  - "  "\n  - "[[]]"\n---\n', parseYaml);
	assert.deepEqual(a.steps, ["Collect"]);
	assert.ok(a.problems.some((p) => p === '"steps" has 2 empty entries. Remove it or name an agent file.'), a.problems.join(" | "));
	const one = parseAgentFile("Agents/Weekly.md", "---\ndescription: w\nsteps: Collect,,Draft\n---\n", parseYaml);
	assert.deepEqual(one.steps, ["Collect", "Draft"]);
	assert.ok(one.problems.some((p) => p === '"steps" has an empty entry. Remove it or name an agent file.'), one.problems.join(" | "));
});

test("agent files: a step naming the pipeline file itself is a problem", () => {
	const a = parseAgentFile("Agents/Weekly.md", '---\ndescription: w\nsteps: "[[Collect]], [[Weekly]]"\n---\n', parseYaml);
	assert.deepEqual(a.steps, ["Collect", "Weekly"]);
	assert.ok(a.problems.some((p) => p.includes('lists the pipeline itself ("Weekly")')), a.problems.join(" | "));
});

test("agent files: a pipeline may have an empty body, and its own reads, writes, tools, output and apply add no problems", () => {
	const a = parseAgentFile(
		"Agents/Weekly.md",
		[
			"---",
			"description: w",
			'steps: "[[Collect]]"',
			"reads: [\"./\", Inbox]",
			"writes: [Journal/..]",
			"exclude: [../Secrets]",
			"tools: [search_notes, propose_edit, nope]",
			"output: Reports/x.md",
			"apply: sometimes",
			"---",
			"",
		].join("\n"),
		parseYaml,
	);
	assert.deepEqual(a.problems, []);
	// Still parsed, just ignored by the run.
	assert.deepEqual(a.reads, ["Inbox"]);
	assert.deepEqual(a.writes, []);
	assert.equal(a.output, "Reports/x.md");
	assert.equal(a.apply, "staged");
	assert.deepEqual(a.tools, ["search_notes", "propose_edit"]);
});

test("agent files: without steps, the same settings still report their problems", () => {
	const a = parseAgentFile("Agents/Plain.md", "---\ndescription: p\nreads: [./]\ntools: [nope]\n---\n", parseYaml);
	assert.ok(a.problems.some((p) => p.includes("isn't a folder path")), a.problems.join(" | "));
	assert.ok(a.problems.some((p) => p.includes("Unknown tools: nope")), a.problems.join(" | "));
	assert.ok(a.problems.some((p) => p.includes("The note body is empty")), a.problems.join(" | "));
});

// ---------------------------------------------------------------- staged counts, step checks, failure labels

test("runPipeline: staged changes are counted per step, and the aggregate sums them", async () => {
	const r = await runPipeline({
		pipeline: pipelineSpec("[[Collect]], [[Draft]], [[Review]]"),
		steps: three(),
		runStep: async (spec) => result(spec.name, { stagedCount: spec.name === "Collect" ? 2 : spec.name === "Review" ? 3 : 0 }),
		now: clock,
	});
	assert.equal(r.stagedCount, 5);
	assert.deepEqual(
		r.steps?.map((s) => s.stagedChanges),
		[2, 0, 3],
	);
});

test("runPipeline: a step with no staged count has none in its summary, and a thrown step counts as none", async () => {
	const r = await runPipeline({
		pipeline: pipelineSpec("[[Collect]], [[Draft]]"),
		steps: [agent("Collect"), agent("Draft")],
		runStep: async (spec) => {
			if (spec.name === "Draft") throw new Error("boom");
			return result(spec.name, { stagedCount: 4 });
		},
		now: clock,
	});
	assert.equal(r.stagedCount, 4);
	assert.equal(r.steps?.[0].stagedChanges, 4);
	assert.equal("stagedChanges" in (r.steps?.[1] ?? {}), false);
});

test("runPipeline: a step whose model server is down doesn't start, and the pipeline stops as failed", async () => {
	const ran: string[] = [];
	const progress: string[] = [];
	const checked: number[] = [];
	const r = await runPipeline({
		pipeline: pipelineSpec("[[Collect]], [[Draft]], [[Review]]"),
		steps: three(),
		checkStep: async (_spec, index) => {
			checked.push(index);
			return index === 2 ? "ollama" : null;
		},
		onProgress: (p) => progress.push(p.step.name),
		runStep: async (spec) => {
			ran.push(spec.name);
			return result(spec.name);
		},
		now: clock,
	});
	assert.deepEqual(checked, [1, 2]);
	assert.deepEqual(ran, ["Collect"]);
	assert.deepEqual(progress, ["Collect"]);
	assert.equal(r.status, "failed");
	assert.equal(r.error, "ollama isn't responding (step 2 of 3)");
	assert.equal(r.summary, "ollama isn't responding (step 2 of 3)");
	// The step that didn't start has no summary; the one that ran is still listed.
	assert.equal(r.steps?.length, 1);
	// Step 2 is the one that didn't start, so the aggregate names it, as its error does.
	assert.deepEqual(r.pipeline, { name: "Weekly", step: 2, of: 3 });
});

test("runPipeline: collectOutputs gets the step's spec, and its notes are added to the summary the next step receives", async () => {
	const seen: PreviousStep[] = [];
	const fromSteps: string[] = [];
	const note = "(Inbox/A.md was changed after the step wrote it, so it wasn't passed on)";
	const r = await runPipeline({
		pipeline: pipelineSpec("[[Collect]], [[Draft]]"),
		steps: [agent("Collect"), agent("Draft")],
		runStep: async (spec, ctx) => {
			if (ctx.previous) seen.push(ctx.previous);
			return result(spec.name);
		},
		collectOutputs: async (res, step) => {
			fromSteps.push(step.name);
			return { outputs: [], notes: [note] };
		},
		now: clock,
	});
	assert.equal(r.status, "ok");
	assert.deepEqual(fromSteps, ["Collect"]);
	assert.deepEqual(seen, [{ agent: "Collect", summary: `Collect done\n${note}`, outputs: [] }]);
});

test("runPipeline: every step is checked before it starts; when they all answer, the chain runs as usual", async () => {
	const checked: number[] = [];
	const r = await runPipeline({
		pipeline: pipelineSpec("[[Collect]], [[Draft]], [[Review]]"),
		steps: three(),
		checkStep: async (_spec, index) => {
			checked.push(index);
			return null;
		},
		runStep: async (spec) => result(spec.name),
		now: clock,
	});
	assert.deepEqual(checked, [1, 2, 3]);
	assert.equal(r.status, "ok");
});
