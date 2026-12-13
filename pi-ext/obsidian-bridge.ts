/**
 * Obsidian bridge for pi — shipped with the Pi Copilot Obsidian plugin and loaded with `-e`.
 *
 * Gives pi vault-aware tools backed by Obsidian's own index (links, backlinks, tags,
 * aliases, properties) and link-safe renames, by calling a small HTTP server the plugin
 * runs on 127.0.0.1. Also adds /obsidian-refresh-models so the plugin can apply
 * models.json edits without restarting pi.
 *
 * Env (set by the plugin): OBSIDIAN_PI_BRIDGE_URL, OBSIDIAN_PI_BRIDGE_TOKEN,
 * OBSIDIAN_PI_TOOLS (comma-separated enabled tool names; unset = all).
 *
 * Vault confinement (when OBSIDIAN_PI_CONFINE=1): every tool call's path arguments must
 * resolve inside OBSIDIAN_PI_VAULT or the scratch folder OBSIDIAN_PI_SCRATCH. Read-only
 * tools may also use OBSIDIAN_PI_READ_ROOTS (skill folders, which pi reads with `read`).
 * Shell commands follow OBSIDIAN_PI_SHELL: "ask" (confirm each), "allow", or "off".
 *
 * Subagent guard registration is best effort for supported configured npm copies.
 * Other copies, slash commands, and arbitrary extensions can bypass it.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";

type RegisterChildExtensions = (input: {
	sessionId: string;
	extensions: Array<{ id: string; path: string }>;
	requireForAllRunners?: boolean;
}) => { dispose(): void };

/** Resolve existing aliases even when a descendant does not exist yet. */
function canonicalPackagePath(input: string): string {
	let candidate = path.resolve(input);
	let suffix = "";
	for (;;) {
		try { return path.join(fs.realpathSync.native(candidate), suffix); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			// A dangling symlink exists but its target does not. It is not a safe
			// missing descendant and must not be treated as a trusted directory.
			try { fs.lstatSync(candidate); throw error; }
			catch (statError) { if ((statError as NodeJS.ErrnoException).code !== "ENOENT" || statError === error) throw statError; }
			const parent = path.dirname(candidate);
			if (parent === candidate) throw error;
			suffix = path.join(path.basename(candidate), suffix);
			candidate = parent;
		}
	}
}

/** Return only configured roots whose real paths respect vault trust. */
export function subagentPackageRoots(env: NodeJS.ProcessEnv): string[] {
	const roots: string[] = [];
	const real = canonicalPackagePath;
	const outside = (base: string, candidate: string) => {
		const relative = path.relative(base, candidate);
		return relative !== "" && (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative));
	};
	const add = (base: string, forbidVault: boolean) => {
		try {
			const actualBase = real(base), npm = real(path.join(base, "npm"));
			if (outside(actualBase, npm)) return;
			if (forbidVault && env.OBSIDIAN_PI_VAULT) {
				const vault = real(env.OBSIDIAN_PI_VAULT);
				if (!outside(vault, actualBase) || !outside(vault, npm)) return;
			}
			roots.push(path.join(base, "npm"));
		} catch { /* unresolvable roots are not trusted */ }
	};
	if (env.OBSIDIAN_PI_AGENT_DIR) add(env.OBSIDIAN_PI_AGENT_DIR, env.OBSIDIAN_PI_TRUST_VAULT !== "1");
	if (env.OBSIDIAN_PI_TRUST_VAULT === "1" && env.OBSIDIAN_PI_VAULT) add(path.join(env.OBSIDIAN_PI_VAULT, ".pi"), false);
	return roots;
}

/** Only unfiltered, unversioned npm declarations are supported. */
export function subagentDeclaration(settings: unknown): "absent" | "enabled" | "restricted" {
	if (!settings || typeof settings !== "object") return "absent";
	const packages = (settings as { packages?: unknown }).packages;
	if (!Array.isArray(packages)) return "absent";
	const matches = packages.filter((entry: unknown) => {
		const source = typeof entry === "string" ? entry : entry && typeof entry === "object" ? (entry as { source?: unknown }).source : undefined;
		return typeof source === "string" && /^npm:pi-subagents(?:@[^\s]+)?$/.test(source);
	});
	if (!matches.length) return "absent";
	if (matches.length !== 1) return "restricted";
	const entry = matches[0] as unknown;
	const source = typeof entry === "string" ? entry : (entry as { source: string }).source;
	if (source !== "npm:pi-subagents") return "restricted";
	if (typeof entry === "string") return "enabled";
	const object = entry as Record<string, unknown>;
	return object.autoload === false || object.enabled === false || "extensions" in object ? "restricted" : "enabled";
}

export function resolveSubagentHook(root: string): string | null {
	const packageDir = path.join(root, "node_modules", "pi-subagents");
	if (!fs.existsSync(packageDir)) return null;
	const inside = (base: string, target: string) => {
		const relative = path.relative(base, target);
		return !!relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
	};
	const actualRoot = fs.realpathSync(root);
	const modules = fs.realpathSync(path.join(root, "node_modules"));
	const actualPackage = fs.realpathSync(packageDir);
	if (!inside(actualRoot, modules) || !inside(modules, actualPackage)) throw new Error("pi-subagents package escapes its trusted npm directory");
	const file = fs.realpathSync(createRequire(path.join(root, "package.json")).resolve("pi-subagents/required-child-extensions"));
	if (!inside(actualPackage, file)) throw new Error("pi-subagents hook escapes its trusted package");
	return file;
}

function readSubagentDeclaration(root: string): "absent" | "enabled" | "restricted" {
	try { return subagentDeclaration(JSON.parse(fs.readFileSync(path.join(root, "..", "settings.json"), "utf8"))); }
	catch { return "absent"; }
}

async function loadSubagentsHooks(): Promise<RegisterChildExtensions[]> {
	const hooks: RegisterChildExtensions[] = [];
	const roots = subagentPackageRoots(process.env);
	const local = roots.length > 1 ? readSubagentDeclaration(roots[1]) : "absent";
	for (const [index, root] of roots.entries()) {
		if (index === 0 && local !== "absent") continue;
		if (readSubagentDeclaration(root) !== "enabled") continue;
		const file = resolveSubagentHook(root);
		if (!file) continue;
		// eslint-disable-next-line no-unsanitized/method -- Load the declared local pi-subagents hook after trust and realpath checks.
		const mod = await import(pathToFileURL(file).href);
		if (typeof mod.registerRequiredChildExtensions !== "function") throw new Error("pi-subagents lacks the required child extension hook");
		hooks.push(mod.registerRequiredChildExtensions);
	}
	return hooks;
}

// ---------------------------------------------------------------- vault confinement

const caseInsensitive = process.platform === "win32" || process.platform === "darwin";

/** Absolute, symlink-resolved form of `p` (resolving the nearest existing ancestor for new files). */
export function canonical(p: string, cwd: string): string {
	let abs = path.resolve(cwd, p.replace(/^~(?=$|[\\/])/, process.env.HOME ?? process.env.USERPROFILE ?? "~"));
	let suffix = "";
	for (;;) {
		try {
			abs = path.join(fs.realpathSync.native(abs), suffix);
			break;
		} catch {
			const parent = path.dirname(abs);
			if (parent === abs) break;
			suffix = path.join(path.basename(abs), suffix);
			abs = parent;
		}
	}
	return caseInsensitive ? abs.toLowerCase() : abs;
}

export function isInside(target: string, roots: string[]): boolean {
	return roots.some((root) => target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
}

const READ_ONLY_TOOLS = new Set(["read", "ls", "find", "grep", "glob"]);
const SHELL_TOOLS = new Set(["bash", "powershell", "shell"]);
const PATH_KEYS = ["path", "paths", "file_path", "filePath", "file", "files", "dir", "directory", "cwd", "from", "to", "source", "destination", "target"];

/** Paths that look absolute or escape upward in a shell command (a heuristic: shells can't be fully policed). */
export function shellPathsOutside(command: string, cwd: string, roots: string[]): string[] {
	const found = new Set<string>();
	const re = /(?:^|[\s"'=(])((?:[A-Za-z]:[\\/]|\\\\|\/|~[\\/]?|\$HOME\b|\$\{HOME\}|%USERPROFILE%|\.\.(?=[\\/]|$))[^\s"'|;&<>)]*)/g;
	for (const m of command.matchAll(re)) {
		const raw = m[1];
		if (/^\/(dev\/null|dev\/std(in|out|err))$/.test(raw)) continue;
		const expanded = raw.replace(/^(\$HOME\b|\$\{HOME\}|%USERPROFILE%)/, process.env.HOME ?? process.env.USERPROFILE ?? "~");
		if (!isInside(canonical(expanded, cwd), roots)) found.add(raw);
	}
	return [...found];
}

export interface GuardConfig {
	vault: string;
	scratch?: string;
	readRoots: string[];
	shell: "ask" | "allow" | "off";
}

export type GuardDecision = { action: "allow" } | { action: "block"; reason: string } | { action: "confirm"; title: string; message: string };

/** Decide what to do with one tool call. Pure: no prompting, so it can be unit-tested. */
export function checkToolCall(toolName: string, input: Record<string, unknown>, cwd: string, cfg: GuardConfig): GuardDecision {
	const writeRoots = [cfg.vault, cfg.scratch].filter((r): r is string => !!r).map((r) => canonical(r, cwd));
	const readRoots = [...writeRoots, ...cfg.readRoots.map((r) => canonical(r, cwd))];

	if (SHELL_TOOLS.has(toolName)) {
		if (cfg.shell === "off") return { action: "block", reason: "Shell commands are turned off for this vault. Use the file and Obsidian tools instead." };
		const command = String(input.command ?? input.script ?? "");
		const outside = shellPathsOutside(command, cwd, writeRoots);
		if (cfg.shell === "allow" && !outside.length) return { action: "allow" };
		return {
			action: "confirm",
			title: outside.length ? "Run a shell command that reaches outside the vault?" : "Run this shell command?",
			message: command + (outside.length ? `\n\nOutside the vault: ${outside.join(", ")}` : ""),
		};
	}

	const roots = READ_ONLY_TOOLS.has(toolName) ? readRoots : writeRoots;
	for (const key of PATH_KEYS) {
		const v = input[key];
		const values = Array.isArray(v) ? v : [v];
		for (const item of values) {
			if (typeof item !== "string" || !item.trim()) continue;
			if (!isInside(canonical(item, cwd), roots)) {
				return {
					action: "block",
					reason: `"${item}" is outside the vault. This assistant only works with files inside ${cfg.vault}${cfg.scratch ? ` (scratch space: ${cfg.scratch})` : ""}.`,
				};
			}
		}
	}
	return { action: "allow" };
}

function vaultConfigFromEnv(): GuardConfig | null {
	if (!process.env.OBSIDIAN_PI_VAULT) return null;
	const shell = process.env.OBSIDIAN_PI_SHELL;
	return {
		vault: process.env.OBSIDIAN_PI_VAULT,
		scratch: process.env.OBSIDIAN_PI_SCRATCH || undefined,
		readRoots: (process.env.OBSIDIAN_PI_READ_ROOTS ?? "").split(path.delimiter).filter(Boolean),
		shell: shell === "allow" || shell === "off" ? shell : "ask",
	};
}

const BRIDGE_URL = process.env.OBSIDIAN_PI_BRIDGE_URL;
const BRIDGE_TOKEN = process.env.OBSIDIAN_PI_BRIDGE_TOKEN ?? "";
const ENABLED = process.env.OBSIDIAN_PI_TOOLS === undefined ? null : new Set(process.env.OBSIDIAN_PI_TOOLS.split(",").map((s) => s.trim()));

async function callBridge(tool: string, params: unknown, signal?: AbortSignal): Promise<string> {
	if (!BRIDGE_URL) throw new Error("Obsidian bridge isn't available (pi wasn't started by the Obsidian plugin).");
	let res: Response;
	try {
		res = await fetch(`${BRIDGE_URL}/tool/${tool}`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${BRIDGE_TOKEN}` },
			body: JSON.stringify(params ?? {}),
			signal,
		});
	} catch (e) {
		throw new Error(`Couldn't reach Obsidian (${(e as Error).message}). Is the vault still open?`);
	}
	const body = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
	if (!res.ok || body.error) throw new Error(body.error ?? `Obsidian bridge returned HTTP ${res.status}`);
	return body.text ?? "";
}

async function liveShellPolicy(): Promise<GuardConfig["shell"] | null> {
	const policy = await callBridge("obsidian_chat_shell_policy", {}, AbortSignal.timeout(3000)).catch(() => "");
	return policy === "ask" || policy === "allow" || policy === "off" ? policy : null;
}

const P = {
	path: Type.String({ description: "Vault-relative path of the note, e.g. 'Projects/Plan.md'. A bare note name also works." }),
};

interface ToolDef {
	name: string;
	label: string;
	description: string;
	snippet: string;
	parameters: any;
}

const TOOLS: ToolDef[] = [
	{
		name: "obsidian_propose_agent",
		label: "Propose agent",
		description: "Return one editable agent draft for the user to review. Never save or run it. Use only when the user explicitly asks to create an agent.",
		snippet: "obsidian_propose_agent: return a typed, editable agent proposal without saving it",
		parameters: Type.Object({
			name: Type.String(),
			instructions: Type.String(),
			output: Type.Optional(Type.String()),
			suggestedSchedule: Type.Optional(Type.String()),
		}),
	},
	{
		name: "obsidian_search",
		label: "Search vault",
		description:
			"Find notes by title, alias, heading, tag, or property using Obsidian's index. Faster and more precise than grep for locating notes; use grep/rg for full-text search inside note bodies.",
		snippet: "obsidian_search: find notes by title/alias/heading/tag/property via Obsidian's index",
		parameters: Type.Object({
			query: Type.String({ description: "Text to match against titles, aliases and headings. Use '#tag' to match a tag, 'key:value' to match a property." }),
			limit: Type.Optional(Type.Number({ description: "Max results (default 20)" })),
		}),
	},
	{
		name: "obsidian_links",
		label: "Note links",
		description:
			"Show a note's outgoing links, backlinks (notes linking to it), and unresolved links, using Obsidian's link resolution (handles aliases, relative paths and display text).",
		snippet: "obsidian_links: outgoing links, backlinks and unresolved links of a note",
		parameters: Type.Object({ path: P.path }),
	},
	{
		name: "obsidian_tags",
		label: "Tags",
		description: "List vault tags with counts, or (with `tag`) list the notes carrying that tag, including nested tags.",
		snippet: "obsidian_tags: tag counts, or notes with a given tag",
		parameters: Type.Object({
			tag: Type.Optional(Type.String({ description: "Tag to list notes for, with or without '#'. Omit to list all tags." })),
		}),
	},
	{
		name: "obsidian_properties",
		label: "Note properties",
		description:
			"Read a note's frontmatter properties, or update them safely (YAML-aware, preserves the body). To remove a property, set it to null. Prefer this over editing the YAML block by hand.",
		snippet: "obsidian_properties: read or safely update a note's frontmatter",
		parameters: Type.Object({
			path: P.path,
			set: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "Properties to set; null removes a property." })),
		}),
	},
	{
		name: "obsidian_move",
		label: "Move / rename note",
		description:
			"Rename or move a note or folder and update every link to it across the vault (honours the user's link settings). ALWAYS use this instead of mv/git mv/bash for files in the vault, or links will break. Creates missing folders.",
		snippet: "obsidian_move: rename/move notes or folders and update all links (never use mv)",
		parameters: Type.Object({
			from: Type.String({ description: "Current vault-relative path" }),
			to: Type.String({ description: "New vault-relative path; use a trailing slash for a new folder, or omit .md to rename a note" }),
		}),
	},
	{
		name: "obsidian_open",
		label: "Open note",
		description: "Open a note in Obsidian for the user, optionally at a line or heading. Use it to show the user a result.",
		snippet: "obsidian_open: open a note in Obsidian for the user",
		parameters: Type.Object({
			path: P.path,
			line: Type.Optional(Type.Number({ description: "1-based line to scroll to" })),
			heading: Type.Optional(Type.String({ description: "Heading to scroll to" })),
			newTab: Type.Optional(Type.Boolean()),
		}),
	},
	{
		name: "obsidian_create_note", label: "Create note",
		description: "Create a Markdown note at a vault-relative path. An existing note is never overwritten.",
		snippet: "obsidian_create_note: create a note without replacing an existing file",
		parameters: Type.Object({ path: P.path, content: Type.String() }),
	},
	{
		name: "obsidian_create_file", label: "Create text file",
		description: "Create a new text file in an existing vault folder without replacing an existing file. Create the folder first if needed.",
		snippet: "obsidian_create_file: create a new text file without overwriting",
		parameters: Type.Object({ path: P.path, content: Type.String() }),
	},
	{
		name: "obsidian_create_folder", label: "Create folder",
		description: "Create a folder at a vault-relative path. Use this instead of shell commands.",
		snippet: "obsidian_create_folder: create a vault folder",
		parameters: Type.Object({ path: P.path }),
	},
	{
		name: "obsidian_append", label: "Append text",
		description: "Append text to a note while preserving all existing text. Use this for append-only changes.",
		snippet: "obsidian_append: add text without replacing any existing text",
		parameters: Type.Object({ path: P.path, text: Type.String() }),
	},
	{
		name: "obsidian_add_tags", label: "Add tags",
		description: "Add tags to a note's frontmatter while keeping existing tags and properties.",
		snippet: "obsidian_add_tags: add tags without replacing existing tags",
		parameters: Type.Object({ path: P.path, tags: Type.Array(Type.String()) }),
	},
	{
		name: "obsidian_delete_note", label: "Trash note",
		description: "Move one note to Obsidian trash. This can be blocked or require permission in plugin settings.",
		snippet: "obsidian_delete_note: move a note to trash when permitted",
		parameters: Type.Object({ path: P.path }),
	},
	{
		name: "obsidian_context",
		label: "Obsidian context",
		description: "What the user is looking at: active note, selected text, open tabs, and recently opened notes.",
		snippet: "obsidian_context: active note, selection, open tabs, recent notes",
		parameters: Type.Object({}),
	},
	{
		name: "obsidian_agent_status",
		label: "Agent status",
		description:
			"Read the current Pi Scheduled Agents state, including pending changes, blocked agents, approval requests, and recoverable trash. Use these observations to explain what needs attention and point the user to /check-agents for actions. This tool is read-only.",
		snippet: "obsidian_agent_status: inspect pending changes, agent blockers, approvals, and recoverable trash",
		parameters: Type.Object({}),
	},
];

export default function (pi: ExtensionAPI) {
	pi.registerCommand("obsidian-refresh-models", {
		description: "Reload models.json (used by the Obsidian plugin after you edit models)",
		handler: async (_args, ctx) => {
			await ctx.modelRegistry.refresh();
			const n = ctx.modelRegistry.getAvailable().length;
			const err = ctx.modelRegistry.getError();
			ctx.ui.notify(`[obsidian-pi] models refreshed: ${n}${err ? ` (warning: ${err})` : ""}`, err ? "warning" : "info");
		},
	});

	const config = vaultConfigFromEnv();
	const guard = process.env.OBSIDIAN_PI_CONFINE === "1" ? config : null;
	const shellGuard = process.env.OBSIDIAN_PI_SHELL ? config : guard;
	const liveShell = !!BRIDGE_URL && process.env.OBSIDIAN_PI_LIVE_SHELL === "1"
		&& !process.env.OBSIDIAN_PI_RUN_TOKEN && process.env.OBSIDIAN_PI_AUTHORING !== "1";
	const writePolicy = process.env.OBSIDIAN_PI_WRITE_POLICY;
	if (writePolicy && !process.env.OBSIDIAN_PI_RUN_TOKEN && process.env.OBSIDIAN_PI_AUTHORING !== "1") {
		const fallback = JSON.parse(writePolicy) as Record<string, string>;
		pi.on("tool_call", async (event, ctx) => {
			if (event.toolName !== "write" && event.toolName !== "edit") return;
			const input = (event.input ?? {}) as { path?: string };
			if (!input.path) return;
			const target = canonical(input.path, ctx.cwd ?? process.cwd());
			if (guard && !isInside(target, [guard.vault, ...(guard.scratch ? [guard.scratch] : [])].map((folder) => canonical(folder, ctx.cwd ?? process.cwd())))) return;
			const create = event.toolName === "write" && !fs.existsSync(target);
			const vault = process.env.OBSIDIAN_PI_VAULT;
			if (create) {
				// Pi's native write is not create-only. A file can appear after this
				// check, so it must not run under create-only authorization.
				const note = BRIDGE_URL && (!ENABLED || ENABLED.has("obsidian_create_note")) && vault && /\.md$/i.test(target)
					&& isInside(target, [canonical(vault, ctx.cwd ?? process.cwd())]) && !(guard?.scratch && isInside(target, [canonical(guard.scratch, ctx.cwd ?? process.cwd())]));
				return { block: true, reason: note
					? "Use obsidian_create_note to create a vault note without overwriting an existing file."
					: "Native write cannot safely create a file without risking an overwrite. Use obsidian_create_file for a new vault text file, creating its folder first if needed." };
			}
			const operations = ["overwrite"];
			const readPermissions = () => Promise.all(operations.map(async (operation) => {
				const permission = BRIDGE_URL ? await callBridge("obsidian_chat_write_permission", { operation }).catch(() => "blocked") : fallback[operation];
				return permission === "auto" || permission === "review" ? permission : "blocked";
			}));
			const permissions = await readPermissions();
			if (permissions.includes("blocked")) return { block: true, reason: "This operation is blocked in the plugin’s change permissions." };
			if (permissions.every((permission) => permission === "auto")) return;
			const ok = ctx.hasUI && await ctx.ui.confirm("Change existing text?", input.path);
			if (!ok) return { block: true, reason: "This change needs your approval." };
			if ((await readPermissions()).includes("blocked")) return { block: true, reason: "Change permissions changed or could not be checked. The write was stopped." };
		});
	}
	if (guard || shellGuard) {
		pi.on("tool_call", async (event, ctx) => {
			// Scheduled-run tools take vault-relative paths ("/Inbox/a.md" included); the plugin
			// checks them against the run's policy, so the working-folder guard doesn't apply.
			if (isRunToolCall(event.toolName)) return undefined;
			const shellTool = SHELL_TOOLS.has(event.toolName);
			const limits = shellTool ? shellGuard : guard;
			if (!limits) return undefined;
			const useLivePolicy = shellTool && liveShell;
			const shell = useLivePolicy ? await liveShellPolicy() : limits.shell;
			if (!shell) return { block: true, reason: "Couldn't check the current shell permissions in Obsidian. Try again or restart Pi." };
			const decision = checkToolCall(event.toolName, (event.input ?? {}) as Record<string, unknown>, ctx.cwd ?? process.cwd(), { ...limits, shell });
			if (decision.action === "allow") return undefined;
			if (decision.action === "block") return { block: true, reason: decision.reason };
			// Ask the person; without a UI, fail closed.
			const ok = ctx.hasUI ? await ctx.ui.confirm(decision.title, decision.message) : false;
			if (!ok) return { block: true, reason: "The user declined this shell command. Ask how they'd like to proceed, or use the file and Obsidian tools." };
			if (useLivePolicy) {
				const current = await liveShellPolicy();
				if (!current || current === "off") return { block: true, reason: "Shell permissions changed or couldn't be checked. The command was stopped." };
			}
			return undefined;
		});
	}

	if (guard) {
		const selfPath = process.env.OBSIDIAN_PI_EXTENSION_PATH;
		let registrations: Array<{ dispose(): void }> = [];
		let protectedTools = false;
		pi.on("tool_call", (event) => {
			if (["subagent", "subagent_workflow", "subagent_resume"].includes(event.toolName) && !protectedTools)
				return { block: true, reason: "Subagent tool blocked: child boundary registration was not established." };
			return undefined;
		});
		pi.on("session_start", async (_event, ctx) => {
			protectedTools = false;
			for (const registration of registrations) registration.dispose();
			registrations = [];
			try {
				if (!selfPath) throw new Error("vault boundary extension path is missing");
				for (const register of await loadSubagentsHooks()) registrations.push(register({
					sessionId: ctx.sessionManager.getSessionId(),
					extensions: [{ id: "pi-copilot-vault-boundary", path: selfPath }], requireForAllRunners: true,
				}));
				protectedTools = registrations.length > 0;
			} catch (error) {
				for (const registration of registrations) registration.dispose();
				registrations = [];
				ctx.ui.notify(`Known subagent tools will be blocked: ${(error as Error).message}`, "warning");
			}
		});
		pi.on("session_shutdown", async () => {
			protectedTools = false;
			for (const registration of registrations) registration.dispose();
			registrations = [];
		});
	}

	if (!BRIDGE_URL) return;

	// Scheduled agent runs: only the native tools the agent file allows, served per run.
	const runToken = process.env.OBSIDIAN_PI_RUN_TOKEN;
	if (runToken) {
		registerRunTools(pi, runToken);
		return;
	}
	if (process.env.OBSIDIAN_PI_AUTHORING === "1") {
		const proposal = TOOLS.find((tool) => tool.name === "obsidian_propose_agent")!;
		pi.registerTool({
			name: proposal.name,
			label: proposal.label,
			description: proposal.description,
			promptSnippet: proposal.snippet,
			parameters: proposal.parameters,
			async execute(_id: string, params: unknown, signal?: AbortSignal) {
				const text = await callBridge(proposal.name, params, signal);
				return { content: [{ type: "text", text }], details: {} };
			},
		});
		return;
	}

	for (const t of TOOLS) {
		if (t.name === "obsidian_propose_agent") continue;
		if (ENABLED && !ENABLED.has(t.name)) continue;
		pi.registerTool({
			name: t.name,
			label: t.label,
			description: t.description,
			promptSnippet: t.snippet,
			parameters: t.parameters,
			async execute(_id: string, params: unknown, signal?: AbortSignal) {
				const text = await callBridge(t.name, params, signal);
				return { content: [{ type: "text", text }], details: {} };
			},
		});
	}
}

// ---------------------------------------------------------------- scheduled agent runs

/** Native tools for scheduled agents: few, short, and checked by the plugin per run. */
const RUN_TOOLS: Record<string, { description: string; parameters: any }> = {
	search_notes: {
		description:
			"Find notes. `query` matches titles, aliases, headings, tags (#tag) and text. `changed_since` (\"today\", \"this week\", \"7d\" or a date) lists recently changed notes, with or without a query. Optional `folder`.",
		parameters: Type.Object({
			query: Type.Optional(Type.String()),
			changed_since: Type.Optional(Type.String()),
			folder: Type.Optional(Type.String()),
			limit: Type.Optional(Type.Number()),
			open_tasks: Type.Optional(
				Type.Boolean({ description: "Return open tasks (- [ ] lines) instead of notes; combine with changed_since and/or query." }),
			),
		}),
	},
	read_note: { description: "Read a note by path (\"Folder/Note.md\") or name.", parameters: Type.Object({ path: Type.String() }) },
	list_folder: { description: "List the notes and subfolders in a folder (empty path = vault root).", parameters: Type.Object({ path: Type.Optional(Type.String()) }) },
	read_metadata: {
		description: "A note's properties, tags, links, backlinks and dates.",
		parameters: Type.Object({ path: Type.String() }),
	},
	propose_edit: {
		description:
			"Propose a change to an existing note: either the full new `content`, or `edits` as [{find, replace}] with exact text. Changes are staged for the user to review. Say why in `reason`.",
		parameters: Type.Object({
			path: Type.String(),
			content: Type.Optional(Type.String()),
			edits: Type.Optional(Type.Array(Type.Object({ find: Type.String(), replace: Type.String() }))),
			reason: Type.Optional(Type.String()),
		}),
	},
	create_draft: {
		description: "Propose creating a new note. Say why in `reason`.",
		parameters: Type.Object({ path: Type.String(), content: Type.String(), reason: Type.Optional(Type.String()) }),
	},
	propose_move: {
		description: "Propose moving or renaming a note. Say why in `reason`.",
		parameters: Type.Object({
			from: Type.String(),
			to: Type.String({ description: 'Destination folder (e.g. "Projects/Garden"), or a full new path ending in .md to rename.' }),
			reason: Type.Optional(Type.String()),
		}),
	},
	propose_folder: {
		description: "Propose creating a folder at a vault-relative path. Say why in `reason`.",
		parameters: Type.Object({ path: Type.String(), reason: Type.Optional(Type.String()) }),
	},
	propose_delete: {
		description: "Propose deleting a note. Applied deletions can be undone. Say why in `reason`.",
		parameters: Type.Object({ path: Type.String(), reason: Type.Optional(Type.String()) }),
	},
};

/** Tools that change the vault (staged); pi runs these one at a time, so the plugin sees them in order. */
const RUN_WRITE_TOOLS = new Set(["propose_edit", "propose_move", "create_draft", "propose_folder", "propose_delete"]);

function isRunToolCall(toolName: string): boolean {
	return !!process.env.OBSIDIAN_PI_RUN_TOKEN && Object.prototype.hasOwnProperty.call(RUN_TOOLS, toolName);
}

/**
 * A note path as the plugin's normalizeVaultPath (src/agents/vaultAccess.ts) reads it, plus ".md" and
 * case folding, for comparing a create_draft path to OBSIDIAN_PI_OUTPUT. Keep the two in step: this file
 * is loaded standalone, so it can't import from src/.
 */
export function normalizeOutputPath(p: string): string {
	const s = String(p ?? "")
		.replace(/[  ]/g, " ")
		.normalize("NFC")
		.replace(/\\/g, "/")
		.replace(/^\[\[|\]\]$/g, "")
		.trim();
	const out: string[] = [];
	for (const raw of s.split("/")) {
		if (raw === "" || raw === ".") continue;
		if (raw === "..") {
			out.pop();
			continue;
		}
		out.push(raw.replace(/[. ]+$/, "") || raw);
	}
	let joined = out.join("/");
	if (!/\.md$/i.test(joined)) joined += ".md";
	return joined.toLowerCase();
}

function registerRunTools(pi: ExtensionAPI, token: string): void {
	const allowed = (process.env.OBSIDIAN_PI_NATIVE_TOOLS ?? Object.keys(RUN_TOOLS).join(",")).split(",").map((s) => s.trim());
	for (const name of allowed) {
		const def = RUN_TOOLS[name];
		if (!def) continue;
		pi.registerTool({
			name,
			label: name,
			description: def.description,
			parameters: def.parameters,
			...(RUN_WRITE_TOOLS.has(name) ? { executionMode: "sequential" as const } : {}),
			async execute(_id: string, params: unknown, signal?: AbortSignal) {
				let res: Response;
				try {
					res = await fetch(`${BRIDGE_URL}/run/${name}`, {
						method: "POST",
						headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
						body: JSON.stringify(params ?? {}),
						signal,
					});
				} catch (e) {
					throw new Error(`Couldn't reach Obsidian (${(e as Error).message}).`);
				}
				const body = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
				if (!res.ok || body.error) throw new Error(body.error ?? `HTTP ${res.status}`);
				return { content: [{ type: "text", text: body.text ?? "" }], details: {} };
			},
		});
	}

	// Budget: past the limit, tool calls are refused with a nudge to finish; past max + 2 the run is ended
	// (pi stops after the blocked batch), and the runner's retry turn asks for the declared output. The
	// declared output note stays creatable past the limit, so that retry can succeed.
	const max = Number(process.env.OBSIDIAN_PI_MAX_TOOL_CALLS);
	const outputName = process.env.OBSIDIAN_PI_OUTPUT ?? "";
	const output = outputName ? normalizeOutputPath(outputName) : "";
	if (Number.isFinite(max) && max > 0) {
		/** Every output create_draft counts toward this cap, within the budget or past it. Once it is reached, further output drafts are blocked (they would otherwise loop until the deadline). */
		const OUTPUT_DRAFT_CAP = 3;
		let calls = 0;
		let outputDrafts = 0;
		let outputCreateSeen = false;
		const isOutputCreate = (toolName: string, input: unknown) =>
			!!output && toolName === "create_draft" && normalizeOutputPath(String(((input ?? {}) as Record<string, unknown>).path ?? "")) === output;

		// The runner's retry is a new prompt in this process. Start it at the limit, not past it, so the retry
		// turn gets the blocked-with-explanation calls before any termination.
		pi.on("agent_start", () => {
			calls = Math.min(calls, max);
		});
		// Only a create that actually succeeded counts: a refused or failed attempt doesn't end the output nudge.
		pi.on("tool_result", (event) => {
			if (!event.isError && isOutputCreate(event.toolName, event.input)) outputCreateSeen = true;
		});
		pi.on("tool_call", async (event) => {
			calls++;
			const isOutputDraft = isOutputCreate(event.toolName, event.input);
			if (isOutputDraft) outputDrafts++;
			const outputAllowed = isOutputDraft && outputDrafts <= OUTPUT_DRAFT_CAP;
			if (calls <= max || outputAllowed) return undefined;
			// Still nudge toward the output only while the draft cap allows another attempt.
			const outputPending = !!output && !outputCreateSeen && outputDrafts <= OUTPUT_DRAFT_CAP;
			return {
				block: true,
				reason: outputPending
					? `Tool budget used up. Only create_draft for "${outputName}" is still allowed: create it now, then reply with your summary.`
					: "Tool budget used up. Don't call more tools: write your final summary now.",
				terminate: calls > max + 2,
			};
		});
	}
}
