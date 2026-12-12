import { parseSchedule } from "./schedule";
import { normalizeVaultPath } from "./vaultAccess";
import { matchesAny } from "./policy";

export const AGENT_AUTHORING_INSTRUCTIONS = `Draft one Obsidian scheduled agent from the user's request. The plugin creates the agent from your tool result. Call obsidian_propose_agent once you have a clear task. Ask one short question if an essential task detail is missing. If the tool rejects the proposal, correct the fields it names.

- name: a short note title. instructions: the task the agent should carry out on each run, with the vault-relative paths and constraints the user gave. Write instructions for the run itself, not setup commands or YAML.
- The agent inherits vault access. Put the task's source and destination folders in instructions. If the user explicitly requests access limits, tell them where to set folder limits on the proposal card. The tool does not set permissions.
- For open-ended filing, tell the agent to check current folders and choose the best reasonable fit on each run. Keep explicit routing rules from the user.
- output: optional vault-relative Markdown path for a report or draft the run must produce, such as Reports/Daily digest.md. Leave it out for an edit or move to an existing note, for a read-only task, or if the user did not request a separate output.
- suggestedSchedule: include it only when the user asks for a schedule. Use exact supported text, such as "every 3 minutes", "every 2 hours", "daily 18:00", "weekdays 09:00", or "mondays 09:00". The shortest interval is one minute. A request to run only on demand uses "manual". Ask for a time if the user requests daily or weekly runs without one.

The plugin supplies the selected model and shows the apply mode for approval. Do not include model, apply, credentials, or permission fields in the tool call. You have the proposal tool and the conversation. After it succeeds, tell the user to review and save the card without repeating the fields.`;

/** Editable, typed proposal returned by the chat-only authoring tool. */
export interface AgentDraft {
	name: string;
	instructions: string;
	reads?: string[];
	writes?: string[];
	output?: string;
	suggestedSchedule?: string;
}

export type DraftValidation = { ok: true; draft: AgentDraft } | { ok: false; errors: string[] };

export interface AgentDraftScope {
	reads: string[] | null;
	writes: string[] | null;
	blockedPaths: string[];
	hiddenPaths?: string[];
}

function folderList(value: unknown, field: string, errors: string[]): string[] {
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
		errors.push(`${field} must be a list of folder paths.`);
		return [];
	}
	const rawFolders = value.map((item) => (item as string).trim().replace(/\\/g, "/"));
	if (rawFolders.some((folder) => folder.startsWith("/") || /^[A-Za-z]:/.test(folder))) errors.push(`"${field}" must use vault-relative folder paths.`);
	const folders = rawFolders.map((folder) => folder.replace(/\/+$/g, ""));
	for (const folder of folders) {
		if (!folder || folder.split("/").some((part) => part === "." || part === "..") || /[\u0000-\u001f]/.test(folder)) {
			errors.push(`"${field}" contains an unsafe folder path.`);
			break;
		}
	}
	return [...new Set(folders)];
}

/** Validate untrusted model output before it is shown or saved. */
export function validateAgentDraft(input: unknown): DraftValidation {
	const errors: string[] = [];
	if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, errors: ["The proposal must be an object."] };
	const value = input as Record<string, unknown>;
	const name = typeof value.name === "string" ? value.name.trim() : "";
	const instructions = typeof value.instructions === "string" ? value.instructions.trim() : "";
	if (!name) errors.push("Add an agent name.");
	else if (name.length > 100 || /[\\/:*?"<>|\u0000-\u001f]/.test(name) || name === "." || name === ".." || name.endsWith(".") || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) errors.push("Use a safe file name without path separators or reserved characters.");
	if (!instructions) errors.push("Add instructions for the agent.");
	const reads = value.reads === undefined ? undefined : folderList(value.reads, "reads", errors);
	const writes = value.writes === undefined ? undefined : folderList(value.writes, "writes", errors);
	let output: string | undefined;
	if (value.output !== undefined && value.output !== null && value.output !== "") {
		const outputPath = typeof value.output === "string" ? value.output.replace(/\\/g, "/") : "";
		if (typeof value.output !== "string" || /(^|\/)(?:\.\.|\.)(?:\/|$)/.test(outputPath) || outputPath.startsWith("/") || /^[A-Za-z]:/.test(outputPath)) errors.push("Output must be a vault-relative note path without '.' or '..' segments.");
		else if (value.output.trim()) output = value.output.trim();
	}
	let suggestedSchedule: string | undefined;
	if (value.suggestedSchedule !== undefined && value.suggestedSchedule !== null && value.suggestedSchedule !== "") {
		if (typeof value.suggestedSchedule !== "string") errors.push("Suggested schedule must be text.");
		else {
			const schedule = parseSchedule(value.suggestedSchedule);
			if ("error" in schedule) errors.push(`Suggested schedule: ${schedule.error}`);
			else suggestedSchedule = value.suggestedSchedule.trim();
		}
	}
	if (errors.length) return { ok: false, errors };
	return { ok: true, draft: { name, instructions, ...(reads ? { reads } : {}), ...(writes ? { writes } : {}), ...(output ? { output } : {}), ...(suggestedSchedule ? { suggestedSchedule } : {}) } };
}

/** Serialize the proposal with the model and apply mode supplied by the plugin. */
export function agentDraftMarkdown(input: unknown, config: { model: string; apply: "auto" | "staged" }): string {
	const checked = validateAgentDraft(input);
	if (!checked.ok) throw new Error(checked.errors.join(" "));
	const draft = checked.draft;
	const yaml = [
		`description: ${JSON.stringify(draft.instructions.split(/\r?\n/)[0].slice(0, 240))}`,
		`model: ${JSON.stringify(config.model)}`,
		`schedule: ${draft.suggestedSchedule ? JSON.stringify(draft.suggestedSchedule) : "manual"}`,
		...(draft.reads ? [`reads: ${JSON.stringify(draft.reads)}`] : []),
		...(draft.writes ? [`writes: ${JSON.stringify(draft.writes)}`] : []),
		...(draft.output ? [`output: ${JSON.stringify(draft.output)}`] : []),
		`apply: ${config.apply}`,
	].join("\n");
	return `---\n${yaml}\n---\n\n${draft.instructions.trim()}\n`;
}

/** Only the explicit Save action persists a draft; Cancel closes the card without a write. */
export function agentDraftActionSaves(action: "save" | "cancel"): boolean {
	return action === "save";
}

/** Keep model-proposed scope inside the vault-wide agent permissions. */
export function validateAgentDraftScope(draft: AgentDraft, scope: AgentDraftScope): string[] {
	const errors: string[] = [];
	const within = (path: string, folder: string) => {
		const p = normalizeVaultPath(path).toLowerCase();
		const f = normalizeVaultPath(folder).toLowerCase();
		return p === f || p.startsWith(f + "/");
	};
	const allowed = (path: string, roots: string[] | null) => roots === null || roots.some((root) => within(path, root));
	const blocked = (path: string) => path.split(/[\\/]/).some((segment) => segment.startsWith("."))
		|| matchesAny(normalizeVaultPath(path), [...scope.blockedPaths, ...(scope.hiddenPaths ?? [])], true);
	for (const folder of draft.reads ?? []) {
		if (!allowed(folder, scope.reads) || blocked(folder)) errors.push(`Reading ${folder}/ isn't allowed by this vault's agent permissions.`);
	}
	for (const folder of draft.writes ?? []) {
		if (!allowed(folder, scope.writes) || blocked(folder)) errors.push(`Writing to ${folder}/ isn't allowed by this vault's agent permissions.`);
	}
	if (draft.output) {
		if (!allowed(draft.output, scope.writes) || blocked(draft.output)) errors.push(`Writing ${draft.output} isn't allowed by this vault's agent permissions.`);
	}
	return errors;
}

/** Return a direct child path for a new draft, with case-insensitive collision feedback. */
export function agentDraftPath(folder: string, draftName: string, existingPaths: Iterable<string>): string {
	const cleanFolder = normalizeVaultPath(folder);
	if (!cleanFolder || cleanFolder.split("/").some((segment) => segment.startsWith("."))) throw new Error("The configured agents folder isn't a safe vault path.");
	if (!draftName.trim() || /[\\/:*?"<>|\u0000-\u001f]/.test(draftName) || draftName === "." || draftName === "..") throw new Error("Use a safe file name.");
	const target = `${cleanFolder}/${draftName.replace(/\.md$/i, "")}.md`;
	if ([...existingPaths].some((path) => normalizeVaultPath(path).toLowerCase() === target.toLowerCase())) throw new Error(`An agent note already exists at ${target}. Choose another name.`);
	return target;
}
