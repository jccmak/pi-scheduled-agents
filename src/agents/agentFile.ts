/**
 * Agent files: ordinary notes in the agents folder (default `Agents/`).
 * Frontmatter configures the agent; the note body is its instructions.
 *
 * Pure module (no Obsidian imports) so it can be unit-tested; callers pass a YAML parser
 * (Obsidian's `parseYaml` in the plugin, the `yaml` package in tests).
 */

import { normalizeVaultPath } from "./vaultAccess";
import type { ChangeOperation, ChangePermission, ChangePermissions } from "./changePermissions";

export const NATIVE_TOOLS = ["search_notes", "read_note", "list_folder", "read_metadata", "propose_edit", "propose_move", "create_draft", "propose_folder", "propose_delete"] as const;
export type NativeTool = (typeof NATIVE_TOOLS)[number];
export type FilingThreshold = "file-first" | "best-fit" | "file-last";
const READ_TOOLS: NativeTool[] = ["search_notes", "read_note", "list_folder", "read_metadata"];

export interface AgentBudget {
	/** Maximum tool calls before the agent is told to finish. */
	toolCalls: number;
	/** Wall-clock limit for one run. */
	minutes: number;
	/** Extra attempts when a run fails or misses its declared output. */
	retries: number;
}

export interface AgentSpec {
	/** File basename, used as the agent's id. */
	name: string;
	/** Vault-relative path of the agent file. */
	path: string;
	description: string;
	/** "provider/model"; empty = the vault's default model. */
	model?: string;
	thinking?: string;
	/** Raw schedule text ("daily 18:00", "every 6h", cron, "manual"). Parsed by the scheduler. */
	schedule: string;
	/** Folders it may read; null = the whole vault (minus `exclude`). */
	reads: string[] | null;
	/** Folders where it may propose changes (always staged unless `apply` says otherwise). */
	writes: string[];
	/** Folders or glob patterns it may never read or change. */
	exclude: string[];
	/** How much evidence to require before choosing a filing destination. */
	filingThreshold: FilingThreshold;
	/** Per-operation restrictions that may only tighten the vault's rules. */
	changePermissions: ChangePermissions;
	tools: NativeTool[];
	budget: AgentBudget;
	/** Optional note path template for its main output, e.g. "Reports/{{date}} Daily summary.md". */
	output?: string;
	/** "auto" applies successful runs automatically; legacy "auto-drafts" is create-only. */
	apply: "staged" | "auto" | "auto-drafts";
	enabled: boolean;
	catchUp: boolean;
	/** The note body: what the agent should do. */
	instructions: string;
	/**
	 * For a pipeline: the agent files to run one after another (cleaned names, no brackets or alias).
	 * Empty for an ordinary agent. A pipeline's own reads, writes, tools, output and apply are ignored.
	 */
	steps: string[];
	/** Raw frontmatter, unknown keys included (kept for pi-subagents compatibility). */
	raw: Record<string, unknown>;
	/** Validation problems; an agent with problems is shown but not run. */
	problems: string[];
}

export const DEFAULT_BUDGET: AgentBudget = { toolCalls: 40, minutes: 10, retries: 1 };

/** The most steps a pipeline may list. */
export const MAX_PIPELINE_STEPS = 8;

/** Split a note into frontmatter text and body. */
export function splitFrontmatter(text: string): { yaml: string; body: string } {
	const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(text);
	return m ? { yaml: m[1], body: m[2] } : { yaml: "", body: text };
}

function asList(v: unknown): string[] | undefined {
	if (v === undefined || v === null) return undefined;
	const items = Array.isArray(v) ? v : String(v).split(",");
	return items
		.map((x) => String(x).trim())
		.map((x) => x.replace(/^\[\[|\]\]$/g, "").replace(/^\/+|\/+$/g, ""))
		.filter(Boolean);
}

/**
 * A pipeline's `steps`: a YAML list or a comma string of agent names. Each entry may be a link
 * ("[[Collect]]", "[[Collect|alias]]", "[[Collect#heading]]") or a plain name; the stored name has
 * no brackets, alias, heading or ".md". Entries that are blank after cleaning are counted in `blank`.
 */
function stepList(v: unknown): { names: string[]; blank: number } {
	if (v === undefined || v === null || (typeof v === "string" && !v.trim())) return { names: [], blank: 0 };
	const items = Array.isArray(v) ? v : String(v).split(",");
	const names: string[] = [];
	let blank = 0;
	for (const x of items) {
		const name = String(x)
			.trim()
			.replace(/^\[\[|\]\]$/g, "")
			.split("|")[0]
			.split("#")[0]
			.trim()
			.replace(/\.md$/i, "")
			.trim();
		if (name) names.push(name);
		else blank++;
	}
	return { names, blank };
}

/**
 * A folder list (reads, writes, exclude), normalized the way the vault resolves paths. Entries that
 * normalize to nothing ("." or "./") or climb out with ".." are reported and dropped.
 */
export function folderList(key: string, v: unknown, problems: string[]): string[] | undefined {
	const list = asList(v);
	if (list === undefined) return undefined;
	const out: string[] = [];
	for (const raw of list) {
		const clean = normalizeVaultPath(raw);
		const climbs = raw.replace(/\\/g, "/").split("/").some((seg) => seg.trim() === "..");
		if (!clean || climbs) {
			problems.push(`"${key}" entry "${raw}" isn't a folder path. Use folder names like "Inbox".`);
			continue;
		}
		if (!out.includes(clean)) out.push(clean);
	}
	return out;
}

function num(v: unknown, fallback: number, min: number, max: number): number {
	const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
	return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

export function parseAgentFile(path: string, text: string, parseYaml: (yaml: string) => unknown): AgentSpec {
	const name = path.split("/").pop()!.replace(/\.md$/i, "");
	const problems: string[] = [];
	const { yaml, body } = splitFrontmatter(text);
	let fm: Record<string, unknown> = {};
	if (yaml.trim()) {
		try {
			const parsed = parseYaml(yaml);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) fm = parsed as Record<string, unknown>;
			else problems.push("The frontmatter isn't a list of settings.");
		} catch (e) {
			problems.push(`The frontmatter isn't valid YAML: ${(e as Error).message.split("\n")[0]}`);
		}
	} else {
		problems.push("No frontmatter. Add at least a description and a schedule.");
	}

	// Report problems with fields a pipeline ignores only for ordinary agents.
	const own: string[] = [];
	const reads = folderList("reads", fm.reads, own) ?? null;
	const writes = folderList("writes", fm.writes, own) ?? [""];
	const exclude = folderList("exclude", fm.exclude, own) ?? [];
	const filing = fm.filing_threshold;
	if (filing != null && filing !== "file-first" && filing !== "best-fit" && filing !== "file-last" && filing !== "strong-match") {
		own.push('filing_threshold should be "file-first", "best-fit", or "file-last".');
	}
	const changePermissions: ChangePermissions = {};
	if (fm.change_permissions !== undefined) {
		if (!fm.change_permissions || typeof fm.change_permissions !== "object" || Array.isArray(fm.change_permissions)) own.push("change_permissions should be a map of operation names to auto, review, or blocked.");
		else {
			const allowed = ["create", "folder", "move", "append", "tags", "title", "overwrite", "delete"] satisfies ChangeOperation[];
			for (const [key, value] of Object.entries(fm.change_permissions as Record<string, unknown>)) {
				if (!allowed.includes(key as ChangeOperation) || (value !== "auto" && value !== "review" && value !== "blocked")) own.push(`change_permissions.${key} should use a supported operation and auto, review, or blocked.`);
				else changePermissions[key as ChangeOperation] = value as ChangePermission;
			}
		}
	}
	const output = typeof fm.output === "string" && fm.output.trim() ? fm.output.trim() : undefined;

	// Tools: explicit list, or a minimal default derived from what the agent may do.
	let tools: NativeTool[];
	const listed = asList(fm.tools);
	if (listed) {
		const unknown = listed.filter((t) => !(NATIVE_TOOLS as readonly string[]).includes(t));
		if (unknown.length) own.push(`Unknown tools: ${unknown.join(", ")}. Available: ${NATIVE_TOOLS.join(", ")}.`);
		tools = listed.filter((t): t is NativeTool => (NATIVE_TOOLS as readonly string[]).includes(t));
	} else {
		tools = [...READ_TOOLS];
		if (writes.length) tools.push("propose_edit", "propose_move", "create_draft", "propose_folder", "propose_delete");
		else if (output) tools.push("create_draft");
	}
	const writing = tools.some((t) => t === "propose_edit" || t === "propose_move" || t === "create_draft" || t === "propose_folder" || t === "propose_delete");
	if (writing && !writes.length && !output) own.push("It has writing tools but no `writes` folders or `output`, so it can't change anything.");

	const b = (fm.budget && typeof fm.budget === "object" ? fm.budget : {}) as Record<string, unknown>;
	const budget: AgentBudget = {
		toolCalls: num(b.tool_calls ?? b.toolCalls, DEFAULT_BUDGET.toolCalls, 1, 500),
		minutes: num(b.minutes, DEFAULT_BUDGET.minutes, 1, 240),
		retries: num(b.retries, DEFAULT_BUDGET.retries, 0, 5),
	};

	const model = typeof fm.model === "string" && fm.model.trim() && fm.model !== "inherit" ? fm.model.trim() : undefined;
	if (model && !model.includes("/")) problems.push(`Model "${model}" should be written as provider/model, e.g. ollama/qwen3:8b.`);

	const schedule = fm.schedule === undefined || fm.schedule === null ? "manual" : String(fm.schedule).trim() || "manual";
	const apply = fm.apply === undefined || fm.apply === "auto" ? "auto" : fm.apply === "auto-drafts" ? "auto-drafts" : "staged";
	if (fm.apply !== undefined && fm.apply !== "staged" && fm.apply !== "auto" && fm.apply !== "auto-drafts") own.push(`apply should be "staged", "auto", or "auto-drafts".`);

	// Pipeline steps: agent names, run in order.
	const stepsRaw = stepList(fm.steps);
	const steps = stepsRaw.names;
	if (stepsRaw.blank) problems.push(`"steps" has ${stepsRaw.blank === 1 ? "an empty entry" : `${stepsRaw.blank} empty entries`}. Remove it or name an agent file.`);
	if (steps.length > MAX_PIPELINE_STEPS) problems.push(`A pipeline can have at most ${MAX_PIPELINE_STEPS} steps; this one lists ${steps.length}.`);
	if (steps.includes(name)) problems.push(`"steps" lists the pipeline itself ("${name}"). A pipeline can't run itself.`);

	const instructions = body.trim();
	// A pipeline may have no body: its steps do the work. A non-empty body is the goal for step 1.
	if (!instructions && !steps.length) problems.push("The note body is empty. Write what the agent should do below the frontmatter.");

	// A pipeline ignores its own folder, tool and output settings, so problems with them don't apply.
	if (!steps.length) problems.push(...own);

	return {
		name,
		path,
		description: typeof fm.description === "string" ? fm.description.trim() : "",
		model,
		thinking: typeof fm.thinking === "string" ? fm.thinking.trim() : undefined,
		schedule,
		reads,
		writes,
		exclude,
		filingThreshold: filing === "file-last" || filing === "strong-match" ? "file-last" : filing === "best-fit" ? filing : "file-first",
		changePermissions,
		tools,
		budget,
		output,
		apply,
		enabled: fm.enabled !== false,
		catchUp: fm.catch_up !== false && fm.catchUp !== false,
		instructions,
		steps,
		raw: fm,
		problems,
	};
}

/** Expand `{{date}}`, `{{time}}`, `{{week}}`, `{{agent}}` in a path template. */
export function expandTemplate(template: string, now: Date, agent: string): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
	const time = `${pad(now.getHours())}${pad(now.getMinutes())}`;
	// ISO week number.
	const d = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
	const day = d.getUTCDay() || 7;
	d.setUTCDate(d.getUTCDate() + 4 - day);
	const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
	const week = `${d.getUTCFullYear()}-W${pad(Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7))}`;
	return template.replace(/\{\{\s*(date|time|week|agent)\s*\}\}/g, (_, k: string) => ({ date, time, week, agent })[k as "date"]);
}
