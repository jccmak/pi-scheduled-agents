import type { AgentSpec } from "./agentFile";
import { newRunId, PipelineInfo, PreviousStep, RunResult, RunStatus, RunTrigger, StepSummary } from "./runner";

/**
 * Runs a pipeline: its steps (agent files) one after another, each as its own run. The caller
 * supplies `runStep`, which runs one step (normally `runAgent` with the given `pipeline` and `previous`).
 * Pure apart from those callbacks, so it can be unit-tested with fakes.
 */

export interface PipelineRunCtx {
	/** 1-based step number (the same as `pipeline.step`). */
	index: number;
	of: number;
	/** What this step receives: the pipeline's goal for step 1, then the previous step's result. */
	previous?: PreviousStep;
	pipeline: PipelineInfo;
}

/** What a finished step passes on to the next one. */
export interface CollectedOutputs {
	/** The notes it drafted. */
	outputs: { path: string; text: string }[];
	/** Lines added to its summary as the next step receives it (e.g. that a draft wasn't passed on). */
	notes?: string[];
}

export interface PipelineArgs {
	/** The pipeline's own spec. Its body, if any, is the goal for step 1. */
	pipeline: AgentSpec;
	/** Approval identity of the pipeline owner; copied into every step manifest. */
	ownerPath?: string;
	ownerHash?: string;
	/** Resolved step specs, in order. */
	steps: AgentSpec[];
	runStep: (spec: AgentSpec, ctx: PipelineRunCtx) => Promise<RunResult>;
	/** What a finished step passes on to the next one; `step` is the spec it ran from. */
	collectOutputs?: (r: RunResult, step: AgentSpec) => Promise<CollectedOutputs>;
	/**
	 * Checked before each step starts (`index` is 1-based). Resolves to the provider's name when that step's model
	 * server isn't answering: the pipeline then stops as failed, and the step doesn't start. Null: go ahead.
	 */
	checkStep?: (step: AgentSpec, index: number) => Promise<string | null>;
	trigger?: RunTrigger;
	signal?: AbortSignal;
	/** Called before each step starts. `index` is 1-based. */
	onProgress?: (p: { index: number; of: number; step: AgentSpec }) => void;
	now?: () => Date;
}

/** How a non-ok status reads in the pipeline's failure summary. */
const PHRASE: Record<RunStatus, string> = {
	ok: "finished",
	failed: "failed",
	timeout: "timed out",
	"no-output": "finished without its output",
};

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function stepSummary(agent: string, r: RunResult): StepSummary {
	return {
		runId: r.runId,
		agent,
		status: r.status,
		summary: r.summary,
		...(r.error !== undefined ? { error: r.error } : {}),
		logPath: r.logPath,
		durationMs: r.durationMs,
		...(r.stagedCount !== undefined ? { stagedChanges: r.stagedCount } : {}),
	};
}

export async function runPipeline(args: PipelineArgs): Promise<RunResult> {
	const { pipeline, steps, runStep, collectOutputs, checkStep, trigger, signal, onProgress } = args;
	const now = args.now ?? (() => new Date());
	const started = Date.now();
	const startedAt = now().toISOString();
	const groupId = newRunId(new Date(startedAt));
	const of = steps.length;

	/** Results of the steps that ran (a step that threw is recorded as a failed result). */
	const ran: RunResult[] = [];
	const summaries: StepSummary[] = [];
	let lastOk: RunResult | undefined;
	let failure: { status: RunStatus; error: string; summary: string } | undefined;
	/** The step that was about to start when the pipeline stopped before running it (1-based), if any. */
	let notStarted: number | undefined;

	// The goal: the pipeline's body is what step 1 is asked to do, when there is one.
	let previous: PreviousStep | undefined = pipeline.instructions.trim()
		? { agent: pipeline.name, summary: pipeline.instructions, outputs: [], goal: true }
		: undefined;

	if (of === 0) {
		const error = "The pipeline has no steps.";
		failure = { status: "failed", error, summary: error };
	}

	for (let i = 0; !failure && i < of; i++) {
		const step = steps[i];
		const label = `Step ${i + 1} of ${of} (${step.name})`;
		if (signal?.aborted) {
			notStarted = i + 1;
			failure = { status: "failed", error: "Cancelled.", summary: `${label} failed: Cancelled.` };
			break;
		}
		// A step whose model server is down doesn't start; the pipeline stops here.
		let down: string | null = null;
		try {
			down = (await checkStep?.(step, i + 1)) ?? null;
		} catch (e) {
			notStarted = i + 1;
			failure = { status: "failed", error: messageOf(e), summary: `${label} failed: ${messageOf(e)}` };
			break;
		}
		if (down) {
			notStarted = i + 1;
			const error = `${down} isn't responding (step ${i + 1} of ${of})`;
			failure = { status: "failed", error, summary: error };
			break;
		}

		onProgress?.({ index: i + 1, of, step });
		const info: PipelineInfo = {
			name: pipeline.name, step: i + 1, of, groupId,
			...(args.ownerPath ? { ownerPath: args.ownerPath } : {}),
			...(args.ownerHash ? { ownerHash: args.ownerHash } : {}),
		};
		const stepStarted = Date.now();
		let r: RunResult;
		try {
			r = await runStep(step, { index: i + 1, of, previous, pipeline: info });
		} catch (e) {
			// A step that threw has no log and no staged changes; its error is its summary.
			const at = now().toISOString();
			r = {
				runId: newRunId(now()),
				agent: step.name,
				status: "failed",
				summary: "",
				staged: null,
				durationMs: Date.now() - stepStarted,
				toolCalls: 0,
				attempts: 0,
				error: messageOf(e),
				logPath: "",
				startedAt: at,
				finishedAt: at,
			};
		}
		ran.push(r);

		// The drafted notes are only needed when a next step will receive them.
		let collected: CollectedOutputs = { outputs: [] };
		if (r.status === "ok" && i + 1 < of && collectOutputs) {
			try {
				collected = await collectOutputs(r, step);
			} catch (e) {
				// The step keeps its own runId and log: the failure is about its notes, not the run.
				r = { ...r, status: "failed", error: `couldn't read its drafted notes: ${messageOf(e)}` };
				ran[ran.length - 1] = r;
			}
		}
		summaries.push(stepSummary(step.name, r));

		if (r.status !== "ok") {
			const error = r.error || PHRASE[r.status];
			failure = { status: r.status, error, summary: `${label} ${PHRASE[r.status]}${r.error ? `: ${r.error}` : ""}` };
			break;
		}
		lastOk = r;
		const notes = collected.notes ?? [];
		previous = {
			agent: step.name,
			summary: notes.length ? [r.summary, ...notes].filter((s) => s.trim() !== "").join("\n") : r.summary,
			outputs: collected.outputs,
		};
	}

	const last = ran[ran.length - 1];
	const first = ran[0];
	// The log of the last step that ran; a step that threw has none, so an earlier one's is used.
	const logPath = [...ran].reverse().find((x) => x.logPath)?.logPath ?? "";
	return {
		runId: groupId,
		agent: pipeline.name,
		status: failure ? failure.status : "ok",
		summary: failure ? failure.summary : (lastOk?.summary ?? ""),
		staged: null,
		model: last?.model,
		firstTurnTokens: first?.firstTurnTokens,
		ttftMs: first?.ttftMs,
		durationMs: Date.now() - started,
		toolCalls: ran.reduce((n, x) => n + x.toolCalls, 0),
		attempts: ran.reduce((n, x) => n + x.attempts, 0),
		error: failure ? failure.error : undefined,
		logPath,
		startedAt,
		finishedAt: now().toISOString(),
		trigger,
		// On the aggregate: the step it stopped at. A step that never started (its model server was down, or the run
		// was cancelled) is the one named; otherwise the last that ran (1 when none did).
		pipeline: { name: pipeline.name, step: notStarted ?? Math.max(1, ran.length), of },
		steps: summaries,
		// The pending staged changes of all the steps that ran.
		stagedCount: ran.reduce((n, x) => n + (x.stagedCount ?? 0), 0),
	};
}
