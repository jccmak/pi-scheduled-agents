import { randomBytes } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { finished } from "node:stream/promises";
import { PiRecord, PiRpcClient, RpcTimeoutError } from "../rpc";
import type { LaunchSpec } from "../runtime";
import { AgentSpec, expandTemplate } from "./agentFile";
import { policyWithoutAgentFolder, canList, canRead, describePolicy, effectiveRunPolicy, isHidden, RunPolicy, VaultAgentPermissions } from "./policy";
import { RevisionRequest, StagingManifest, StagingSession } from "./staging";
import { drainWrites, ToolContext } from "./tools";
import { normalizeVaultPath, VaultAccess } from "./vaultAccess";

/**
 * Runs one scheduled agent in its own pi process: minimal tools, a short system prompt,
 * the agent's instructions (with linked notes inlined), and a per-run bridge token whose
 * policy the plugin enforces. Everything the agent changes goes to the staging mirror.
 */

export interface RunHost {
	vault: VaultAccess;
	/** Absolute vault folder (pi's working directory). */
	vaultPath: string;
	/** Agents folder (vault-relative), e.g. "Agents". */
	agentsFolder: string;
	/** Absolute scratch folder for logs and temp files. */
	scratch: string;
	/** pi command + base args (the cli path) + env, as resolved for this vault. */
	launch(): Promise<LaunchSpec>;
	/** Absolute path of the bundled pi extension. */
	extensionPath: string;
	bridgeUrl: string;
	registerRun(token: string, ctx: ToolContext): void;
	unregisterRun(token: string): void;
	/** Vault default model ("provider/id"), used when the agent file names none. */
	defaultModel?: string;
	/** Exposes propose_delete to this run; false/omitted keeps destructive proposals disabled. */
	allowDelete?: boolean;
	/** Vault-wide limits; omitted means inherit the agent's current scope. */
	agentPermissions?: VaultAgentPermissions;
	/** Destination the approval resolved; child state must match before vault content is sent. */
	expectedDestination?: { modelId: string; api: string; baseUrl: string };
	/** Recheck the owning approval after child preparation and before its first prompt. */
	checkAuthorization?(): Promise<string | null>;
	/** Extra vault-relative folders agents must never see (e.g. the scratch folder, when it's inside the vault). */
	hiddenFolders?: string[];
}

export type RunStatus = "ok" | "failed" | "timeout" | "no-output";

/** What started a run. */
export type RunTrigger = "manual" | "scheduled" | "catch-up" | "pipeline" | "revision";

/** What a pipeline step receives from the step before it (or the pipeline's goal, for step 1). */
export interface PreviousStep {
	/** The previous step's agent name, or the pipeline's name for its goal. */
	agent: string;
	summary: string;
	/** Notes the previous step drafted: not in the user's notes yet. */
	outputs: { path: string; text: string }[];
	/** True when this is the pipeline's goal (its own body), not a step's result. */
	goal?: boolean;
}

/** Where a run sits in a pipeline. `step` is 1-based. */
export interface PipelineInfo {
	name: string;
	step: number;
	of: number;
	groupId?: string;
	/** Approval identity of the pipeline which authorized this step. Additive for v1 manifests. */
	ownerPath?: string;
	ownerHash?: string;
}

/** One executed step, as listed on a pipeline's aggregate result. */
export interface StepSummary {
	runId: string;
	agent: string;
	status: RunStatus;
	summary: string;
	error?: string;
	logPath: string;
	durationMs: number;
	/** That step's pending (not applied, not discarded) staged changes at finish. */
	stagedChanges?: number;
}

export interface RunResult {
	runId: string;
	agent: string;
	status: RunStatus;
	/** The agent's final message. */
	summary: string;
	staged: StagingManifest | null;
	/** Vault-relative write paths refused by the native tools. */
	blockedWrites?: string[];
	/** Vault path of the run's staged folder (exists only when something was staged). */
	stagedRoot?: string;
	model?: string;
	/** Effective policy fixed for this run, used when safely handing off pipeline summaries. */
	policy?: RunPolicy;
	/** Prompt tokens of the first model call (system + tools + task). */
	firstTurnTokens?: number;
	ttftMs?: number;
	durationMs: number;
	toolCalls: number;
	attempts: number;
	error?: string;
	logPath: string;
	/** ISO time the run started. */
	startedAt: string;
	/** ISO time the run finished. */
	finishedAt: string;
	trigger?: RunTrigger;
	pipeline?: PipelineInfo;
	/** Only on a pipeline's aggregate result: the steps that ran. */
	steps?: StepSummary[];
	/**
	 * Pending (not applied, not discarded) staged changes at finish. On a pipeline's aggregate, the sum over its steps.
	 * Set from the staged manifest; for a result made from history, the history entry's count.
	 */
	stagedCount?: number;
}

/** The pending (not applied, not discarded) changes in a staged manifest. */
export function pendingChanges(staged: StagingManifest | null): number {
	return staged ? staged.changes.filter((c) => !c.applied && !c.discarded).length : 0;
}

/**
 * The spec a run uses, with the model its approval resolved (`resolved`, "" when there is none). Pinning it
 * means a later step, or a queued run, can't pick up a changed vault default.
 */
export function pinnedSpec(spec: AgentSpec, resolved: string): AgentSpec {
	return { ...spec, model: resolved || undefined };
}

export const AGENT_SYSTEM_PROMPT = `You maintain an Obsidian vault of personal notes, working alone on one task.
- Use only your tools. Paths are vault-relative, like "Folder/Note.md".
- Propose changes with your tools. The plugin applies permitted changes after a successful run and sends other changes to review. Say what you proposed, without claiming it was already applied.
- Read a note before changing it. Keep changes focused and keep the rest of the note exactly as it was.
- When filing, use the run's filing threshold to choose a destination. Call propose_move once for the chosen folder. The tool checks permissions and records a blocker when access is missing. If it refuses the move, report the blocked folder and leave the note in place.
- Use few tool calls. When done, reply with a short summary of what you did and anything you were unsure about.`;

const MAX_INLINE_EACH = 4000;
const MAX_INLINE_TOTAL = 10000;
const FILING_GUIDANCE: Record<AgentSpec["filingThreshold"], string> = {
	"file-first": "When asked to file unsorted notes, prioritize moving them out of the source folder. Choose the most plausible permitted destination even if the fit is imperfect or several options are close. A folder's name can be enough even when it is empty. If no topical destination fits, use the task's fallback or an existing general-purpose folder suitable for the note, distinct from the source. Leave it unsorted only when there is no suitable permitted destination or an explicit task rule requires it. Say which placements were uncertain or used a fallback in your summary.",
	"best-fit": "When filing, propose the move if there is one reasonable best fit. A folder's name can be enough even when it is empty. You do not need complete certainty. Leave a note in place if no destination reasonably fits or the evidence is split between equally plausible destinations.",
	"file-last": "When reviewing notes for misfiles, move a note only with strong evidence that its current location is wrong and the destination is clearly better. Use an explicit routing rule, the folders' purpose, or their contents as evidence. If reviewing an unsorted folder, require strong evidence for the destination. Keep uncertain notes in place and report them without moving them to a general fallback.",
};
/** How long pi may take to answer get_state, and abort. Prompts are bounded by the run deadline. */
const STATE_TIMEOUT_MS = 30000;
const ABORT_TIMEOUT_MS = 5000;

/** How one attempt ended. */
type Outcome = "settled" | "timeout" | "exited" | "cancelled";

export function newRunId(now: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${randomBytes(3).toString("hex")}`;
}

export function policyFor(spec: AgentSpec, agentsFolder: string, now: Date, extraHidden: string[] = []): RunPolicy {
	const output = spec.output ? expandTemplate(spec.output, now, spec.name) : undefined;
	return {
		reads: spec.reads,
		writes: spec.writes,
		exclude: spec.exclude,
		// An empty entry would hide the whole vault (an empty folder matches everything), so drop those.
		hidden: [agentsFolder, ".pi-temp", ".trash", ...extraHidden.map(normalizeVaultPath).filter(Boolean)],
		// create_draft adds ".md"; the policy must name the same file.
		output: output === undefined ? undefined : /\.md$/i.test(output) ? output : `${output}.md`,
	};
}

/**
 * Whether a staged change is a step's declared output note. `output` is the step's expanded output (as policyFor
 * gives it); the path matches it case-insensitively, with ".md" appended to either side when missing.
 */
export function isOutputChange(change: { path: string }, output: string | undefined): boolean {
	if (!output) return false;
	const key = (p: string) => {
		const n = normalizeVaultPath(p);
		return (/\.md$/i.test(n) ? n : `${n}.md`).toLowerCase();
	};
	return key(change.path) === key(output);
}

const MAX_PREVIOUS_EACH = 4000;
const MAX_PREVIOUS_TOTAL = 10000;
/** The previous step's summary and the pipeline's goal are clipped to this many characters. */
const MAX_PREVIOUS_SUMMARY = 4000;
const TRUNCATED = "\n…(truncated)";

/** `text` clipped to `max` characters, with the truncation marker after the kept text. */
function clipText(text: string, max: number): string {
	return text.length > max ? text.slice(0, max) + TRUNCATED : text;
}

/**
 * The previous-step section of a task message. The summary (or the goal) is clipped to MAX_PREVIOUS_SUMMARY. Each
 * drafted note is clipped to MAX_PREVIOUS_EACH, and the notes together to MAX_PREVIOUS_TOTAL; notes past that are
 * listed by path with no text.
 */
function previousSection(prev: PreviousStep): string[] {
	if (prev.goal) return [`# Goal from the pipeline (${prev.agent})`, clipText(prev.summary.trim(), MAX_PREVIOUS_SUMMARY)];
	const out = [`# Input from the previous step (${prev.agent})`, clipText(prev.summary.trim(), MAX_PREVIOUS_SUMMARY) || "(no summary)"];
	let total = 0;
	for (const o of prev.outputs) {
		const heading = `## ${o.path} (drafted by the previous step; not in your notes yet)`;
		let text = clipText(o.text.trim(), MAX_PREVIOUS_EACH);
		// The room left counts the marker too, so the notes' text, markers included, stays within the total.
		const room = MAX_PREVIOUS_TOTAL - total;
		if (room <= TRUNCATED.length) {
			out.push(heading, TRUNCATED.trim());
			continue;
		}
		if (text.length > room) text = text.slice(0, room - TRUNCATED.length) + TRUNCATED;
		total += text.length;
		out.push(heading, text);
	}
	return out;
}

/**
 * The task message: instructions, linked notes inlined (small models shouldn't spend calls on them), and context.
 * @param agentsFolder the agents folder: notes in it (e.g. "Filing rules") are inlined even though the policy hides it,
 *   except staged runs and anything the policy excludes.
 * @param linkedNotes the agents-folder notes as approved (vault path → text). Those notes are inlined with exactly this
 *   text, not re-read; an agents-folder note missing from the map is not inlined, since it was never approved.
 * @param previous a pipeline step's input: the previous step's summary and drafted notes, or the pipeline's goal.
 */
export async function buildTaskMessage(
	spec: AgentSpec,
	vault: VaultAccess,
	policy: RunPolicy,
	now: Date,
	agentsFolder?: string,
	linkedNotes?: Map<string, string>,
	previous?: PreviousStep,
	revision = false,
): Promise<string> {
	const parts: string[] = [`# Task: ${spec.name}`, spec.instructions];
	const linked = [...new Set([...spec.instructions.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g)].map((m) => m[1].trim()))];
	const agents = agentsFolder ? normalizeVaultPath(agentsFolder).toLowerCase() : "";
	// The policy without the agents folder entry only: other hidden folders (scratch, etc.) stay hidden.
	const policyWithoutAgents = policyWithoutAgentFolder(policy, agentsFolder ?? "");
	const inlinable = (p: string): boolean => {
		if (canRead(p, policy)) return true;
		const lower = p.toLowerCase();
		return !!agents && lower.startsWith(agents + "/") && !lower.startsWith(agents + "/staged/") && !isHidden(p, policyWithoutAgents);
	};
	let total = 0;
	const refs: string[] = [];
	for (const l of linked) {
		const p = vault.resolveLink(l, spec.path);
		// Only notes the agent may read: images, PDFs and hidden or excluded notes are never inlined.
		if (!p || !/\.md$/i.test(p) || vault.isFolder(p) || !inlinable(p)) continue;
		const inAgents = !!agents && p.toLowerCase().startsWith(agents + "/");
		// With the approved texts, an agents-folder note that wasn't approved is not inlined.
		// The approval snapshot is complete: never re-read any linked note after approval.
		if (linkedNotes && !linkedNotes.has(p)) continue;
		let text = linkedNotes?.get(p) ?? (await vault.read(p));
		// Agent files in the agents folder (they have a schedule or description) are not instructions for this run.
		if (inAgents && isAgentFileText(text)) continue;
		if (text.length > MAX_INLINE_EACH) text = text.slice(0, MAX_INLINE_EACH) + "\n…(truncated)";
		if (total + text.length > MAX_INLINE_TOTAL) break;
		total += text.length;
		refs.push(`## ${p}\n${text.trim()}`);
	}
	if (refs.length) parts.push("# Notes linked from the task (already included here; don't read them again)", ...refs);
	if (previous) parts.push(...previousSection(previous));
	const pad = (n: number) => String(n).padStart(2, "0");
	const day = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
	const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
	parts.push(
		"# Context",
		`Now: ${now.toLocaleDateString("en-US", { weekday: "long" })} ${day(now)} ${pad(now.getHours())}:${pad(now.getMinutes())}. This week started ${day(monday)}.`,
		describePolicy(policy),
	);
	if (!revision && spec.tools.includes("list_folder")) {
		const folders = vault.folders().filter((folder) => folder && !folder.includes("/") && canList(folder, policy)).sort();
		const shown = folders.slice(0, 24);
		if (shown.length) parts.push(`Current vault folders at the root: ${JSON.stringify(shown)}${folders.length > shown.length ? " (partial list)" : ""}. These are folder names. Use list_folder for nested folders or other available destinations. Follow the task's filing rules.`);
	}
	if (!revision && spec.tools.includes("propose_move")) {
		parts.push(`${FILING_GUIDANCE[spec.filingThreshold]} Follow explicit routing and confirmation rules in the task.`);
	}
	if (policy.output && !revision) parts.push(`Put your result in a new note at "${policy.output}" using create_draft.`);
	return parts.join("\n\n");
}

/** Whether a note's leading `---` block has a `schedule:` or `description:` key, i.e. it is an agent file. */
export function isAgentFileText(text: string): boolean {
	const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
	return !!m && /^(schedule|description)\s*:/m.test(m[1]);
}

const DRAIN_TIMEOUT_MS = 10000;

/** Wait for the run's in-flight tool writes, but no longer than DRAIN_TIMEOUT_MS. */
async function drainBounded(ctx: ToolContext): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<void>((r) => (timer = setTimeout(r, DRAIN_TIMEOUT_MS)));
	try {
		await Promise.race([drainWrites(ctx), timeout]);
	} catch {
		/* a failed write is already reported to the model by its tool result */
	} finally {
		clearTimeout(timer);
	}
}

export async function runAgent(
	spec: AgentSpec,
	host: RunHost,
	opts: {
		now?: Date;
		onRecord?: (r: PiRecord) => void;
		signal?: AbortSignal;
		linkedNotes?: Map<string, string>;
		trigger?: RunTrigger;
		/** Set when this run is a step of a pipeline. */
		pipeline?: PipelineInfo;
		/** Approval identity for this agent, or for the owning pipeline when this is a step. */
		authorization?: { ownerPath: string; ownerHash: string };
		revision?: { request: RevisionRequest; targets: Array<{ key: string; kind: string; path: string; to?: string; original: string; current: string; expectedHash: string | null }> };
		/** A pipeline step's input (the previous step's summary and drafted notes, or the goal). */
		previous?: PreviousStep;
	} = {},
): Promise<RunResult> {
	const now = opts.now ?? new Date();
	const runId = newRunId(now);
	const started = Date.now();
	const startedAt = new Date(started).toISOString();
	const model = spec.model ?? host.defaultModel;
	const policy = effectiveRunPolicy(policyFor(spec, host.agentsFolder, now, host.hiddenFolders), host.agentPermissions ?? { readFolders: null, writeFolders: null, blockedPaths: [] });
	const authorization = opts.pipeline?.ownerPath && opts.pipeline.ownerHash
		? { ownerPath: opts.pipeline.ownerPath, ownerHash: opts.pipeline.ownerHash }
		: opts.authorization;
	// Legacy auto-drafts are staged until the separate automatic-apply path has its own authorization recheck.
	const revisionMeta = opts.revision ? { parentRunId: opts.revision.request.parentRunId, requestId: opts.revision.request.requestId, changeKeys: opts.revision.request.changes.map((c) => c.changeKey), targets: opts.revision.targets.map((t) => ({ changeKey: t.key, path: t.path, to: t.to })) } : undefined;
	const staging = new StagingSession(host.vault, `${host.agentsFolder}/Staged`, runId, spec.name, spec.path, now, false, opts.pipeline, authorization, revisionMeta);
	const token = randomBytes(24).toString("hex");
	// `tools` is the agent file's allow-list; the tools writer checks it per call.
	const revisionPaths = opts.revision ? new Set(opts.revision.targets.map((t) => normalizeVaultPath(t.path).toLowerCase())) : undefined;
	const revisionWritePaths = opts.revision ? new Set(opts.revision.targets.flatMap((t) => [t.path, ...(t.to ? [t.to] : [])]).map((p) => normalizeVaultPath(p).toLowerCase())) : undefined;
	const revisionExpected = opts.revision ? new Map(opts.revision.targets.map((t) => [normalizeVaultPath(t.path).toLowerCase(), t.expectedHash])) : undefined;
	const enabledTools = spec.tools.filter((tool) => {
		if (tool === "propose_delete") return !opts.revision && host.allowDelete === true;
		return tool !== "propose_folder" || !opts.revision;
	});
	const blockedWrites = new Set<string>();
	const ctx: ToolContext = { vault: host.vault, policy, staging, now, tools: enabledTools, allowDelete: host.allowDelete === true, revisionPaths, revisionWritePaths, revisionExpected,
		onWriteBlocked: (path) => { if (path.length <= 500 && blockedWrites.size < 16) blockedWrites.add(path); },
	};
	const logPath = path.join(host.scratch, "agent-runs", `${runId}.jsonl`);
	const result: RunResult = {
		runId,
		agent: spec.name,
		status: "failed",
		summary: "",
		staged: null,
		model,
		policy,
		durationMs: 0,
		toolCalls: 0,
		attempts: 0,
		logPath,
		startedAt,
		finishedAt: startedAt,
		...(opts.trigger ? { trigger: opts.trigger } : {}),
		...(opts.pipeline ? { pipeline: opts.pipeline } : {}),
	};

	const signal = opts.signal;
	const cancelled = new Promise<"cancelled">((resolve) => {
		if (signal?.aborted) resolve("cancelled");
		else signal?.addEventListener("abort", () => resolve("cancelled"), { once: true });
	});

	let client: PiRpcClient | null = null;
	let log: fs.WriteStream | null = null;
	let logFinished: Promise<Error | null> | null = null;
	let registered = false;
	// Set when pi exits; its stderr tail says why, so it's preferred over a generic error below.
	let exited = "";
	try {
		fs.mkdirSync(path.dirname(logPath), { recursive: true });
		const out = fs.createWriteStream(logPath);
		log = out;
		// Attach the error handler immediately, including for asynchronous open errors.
		logFinished = finished(out).then(() => null, (error: unknown) => error instanceof Error ? error : new Error(String(error)));
		let task = await buildTaskMessage(spec, host.vault, policy, now, host.agentsFolder, opts.revision ? new Map() : opts.linkedNotes, opts.previous, !!opts.revision);
		if (opts.revision) {
			task += "\n\n# Requested revisions\nRevise only the selected proposals below. Use the current source text as the base, preserve unrelated content, and stage changes for review. Do not write outside these targets.\n";
			for (const target of opts.revision.targets) {
				const feedback = opts.revision.request.changes.find((c) => c.changeKey === target.key)?.comment ?? "";
				task += `\n## ${target.key} (${target.kind})\nTarget: ${target.path}${target.to ? ` → ${target.to}` : ""}\n\nUser request: ${feedback}\n\nOriginal proposal:\n${target.original}\n\nCurrent source:\n${target.current}\n`;
			}
		}
		out.write(
			JSON.stringify({
				type: "run_start",
				runId,
				agent: spec.name,
				agentPath: spec.path,
				model,
				startedAt,
				...(opts.trigger ? { trigger: opts.trigger } : {}),
				...(opts.pipeline ? { pipeline: opts.pipeline } : {}),
				systemPrompt: AGENT_SYSTEM_PROMPT,
				task,
				policy,
			}) + "\n",
		);
		host.registerRun(token, ctx);
		registered = true;

		const base = await host.launch();
		const args = [
			...base.args,
			"--mode", "rpc", "--no-session",
			"--no-builtin-tools", "--no-extensions", "--no-approve", "-e", host.extensionPath,
			"--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-mcp",
			"--system-prompt", AGENT_SYSTEM_PROMPT,
			...(model ? ["--model", model] : []),
			...(spec.thinking ? ["--thinking", spec.thinking] : []),
		];
		const env = {
			...base.env,
			PI_OFFLINE: "1",
			TEMP: host.scratch,
			TMP: host.scratch,
			TMPDIR: host.scratch,
			OBSIDIAN_PI_BRIDGE_URL: host.bridgeUrl,
			OBSIDIAN_PI_RUN_TOKEN: token,
			OBSIDIAN_PI_NATIVE_TOOLS: enabledTools.join(","),
			OBSIDIAN_PI_MAX_TOOL_CALLS: String(spec.budget.toolCalls),
			// The output note the budget must still allow (see the extension's budget hook).
			...(policy.output ? { OBSIDIAN_PI_OUTPUT: policy.output } : {}),
			// No pi file tools in runs, but keep the guard on as a second line of defence.
			OBSIDIAN_PI_CONFINE: "1",
			OBSIDIAN_PI_VAULT: host.vaultPath,
			OBSIDIAN_PI_SCRATCH: host.scratch,
			OBSIDIAN_PI_SHELL: "off",
		};
		const c = new PiRpcClient();
		client = c;
		let sentAt = 0;
		let lastText = "";
		let stopReasonError = "";
		const settledWaiters: Array<() => void> = [];
		const deadline = started + spec.budget.minutes * 60000;
		const left = () => Math.max(1000, deadline - Date.now());

		// Streaming updates are most of a log: only the first of each assistant turn is kept (its time to first token).
		let turnHasUpdate = false;
		c.onRecord((r) => {
			if (r.type === "message_start" || r.type === "message_end") turnHasUpdate = false;
			const keep = r.type !== "message_update" || !turnHasUpdate;
			if (r.type === "message_update") turnHasUpdate = true;
			if (keep) out.write(JSON.stringify(r) + "\n");
			opts.onRecord?.(r);
			// Each turn starts clean: a provider error that pi's own retry recovers from isn't a failure.
			if (r.type === "agent_start") stopReasonError = "";
			if (r.type === "message_update" && result.ttftMs === undefined && sentAt && /_delta$/.test(r.assistantMessageEvent?.type ?? "")) result.ttftMs = Date.now() - sentAt;
			if (r.type === "message_end" && r.message?.role === "assistant") {
				if (result.firstTurnTokens === undefined) result.firstTurnTokens = r.message.usage?.input;
				const text = (r.message.content ?? []).filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n").trim();
				if (text) lastText = text;
				stopReasonError = r.message.stopReason === "error" ? (r.message.errorMessage ?? "model error") : "";
			}
			if (r.type === "tool_execution_start") result.toolCalls++;
			if (r.type === "agent_settled") settledWaiters.splice(0).forEach((w) => w());
		});
		c.onExit((code, tail) => {
			exited = `pi exited${code !== null ? ` (code ${code})` : ""}: ${tail.split("\n").filter((l) => l.trim() && !/Extension package/.test(l)).slice(-3).join(" ")}`;
			settledWaiters.splice(0).forEach((w) => w());
		});
		c.start({ ...base, args, env }, host.vaultPath);

		/** Send one prompt and wait for the agent to settle, the deadline to pass, or a cancel. */
		const send = async (message: string): Promise<Outcome> => {
			const settled = new Promise<void>((r) => settledWaiters.push(r));
			sentAt = Date.now();
			try {
				const sent = await Promise.race([c.request("prompt", { message }, left()).then(() => "sent" as const), cancelled]);
				if (sent === "cancelled") return "cancelled";
			} catch (e) {
				if (e instanceof RpcTimeoutError) return "timeout";
				throw e;
			}
			let timer: ReturnType<typeof setTimeout> | undefined;
			const timeout = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), left())));
			try {
				return await Promise.race([settled.then((): Outcome => (exited ? "exited" : "settled")), timeout, cancelled]);
			} finally {
				clearTimeout(timer);
			}
		};

		const ready = await Promise.race([c.request("get_state", {}, STATE_TIMEOUT_MS).then(async (state: any) => {
			const actual = state?.model;
			if (host.expectedDestination) {
				const actualId = actual?.provider && actual?.id ? `${actual.provider}/${actual.id}` : "";
				if (actualId !== host.expectedDestination.modelId || actual?.api !== host.expectedDestination.api || actual?.baseUrl !== host.expectedDestination.baseUrl) {
					throw new Error("pi selected a different model destination than the approved one; no vault content was sent");
				}
			}
			const authorizationError = await host.checkAuthorization?.();
			if (authorizationError) throw new Error(`${authorizationError}; no vault content was sent`);
			return "ready" as const;
		}), cancelled]);
		const maxAttempts = 1 + spec.budget.retries;
		let outcome: Outcome = ready === "cancelled" ? "cancelled" : await send(task);
		result.attempts = 1;
		const outputMissing = () => !opts.revision && !!policy.output && !staging.list().some((ch) => ch.path.toLowerCase() === normalizeVaultPath(policy.output!).toLowerCase());
		while (outcome === "settled" && !stopReasonError && outputMissing() && result.attempts < maxAttempts) {
			result.attempts++;
			outcome = await send(`You haven't created "${policy.output}" yet. Create it now with create_draft, then reply with your summary.`);
		}
		result.summary = lastText;
		if (signal?.aborted) outcome = "cancelled";
		if (outcome === "cancelled") {
			await c.request("abort", {}, ABORT_TIMEOUT_MS).catch(() => {});
			result.status = "failed";
			result.error = "Cancelled.";
		} else if (outcome === "timeout") {
			await c.request("abort", {}, ABORT_TIMEOUT_MS).catch(() => {});
			result.status = "timeout";
			result.error = `Stopped after ${spec.budget.minutes} minute(s).`;
		} else if (outcome === "exited") {
			result.error = exited;
		} else if (stopReasonError) {
			result.error = stopReasonError;
		} else if (outputMissing()) {
			result.status = "no-output";
			result.error = `The agent finished without creating ${policy.output}.`;
		} else result.status = "ok";
	} catch (e) {
		result.error = exited || (e as Error).message;
	} finally {
		// Always reached: a stalled pi is stopped (killed after the grace period), and the run token is released.
		await client?.stop(2000).catch(() => {});
		if (registered) host.unregisterRun(token);
		// Writes the tools have started must land before the staging summary is written.
		await drainBounded(ctx);
		result.durationMs = Date.now() - started;
		result.finishedAt = new Date().toISOString();
		if (blockedWrites.size) result.blockedWrites = [...blockedWrites];
		try {
			result.staged = await staging.finalize({ summary: result.summary, model, durationMs: result.durationMs, status: result.status, pipeline: opts.pipeline });
			if (result.staged) result.stagedRoot = staging.root;
				result.stagedCount = pendingChanges(result.staged);
		} catch (e) {
			result.error = (result.error ? result.error + "; " : "") + `couldn't write the staging summary: ${(e as Error).message}`;
		}
		log?.write(JSON.stringify({ type: "run_end", ...result, staged: result.staged ? { root: staging.root, changes: result.staged.changes.length } : null }) + "\n");
		log?.end();
		const logError = await logFinished;
		if (logError) {
			result.status = "failed";
			result.error = (result.error ? result.error + "; " : "") + `couldn't finish the run log: ${logError.message}`;
		}
	}
	return result;
}
