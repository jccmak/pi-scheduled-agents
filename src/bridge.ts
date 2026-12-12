import { randomBytes } from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as http from "http";
import { App, getAllTags, getFrontMatterInfo, MarkdownView, normalizePath, parseYaml, TAbstractFile, TFile, TFolder } from "obsidian";
import { checkRawPath, runNativeTool, ToolContext } from "./agents/tools";
import { validateAgentDraft } from "./agents/agentDraft";
import { changePermission, classifyNoteEdit, type ChangeOperation, type ChangePermission } from "./agents/changePermissions";
import { ObsidianVault } from "./agents/obsidianVault";
import { sha256 } from "./agents/staging";
import type { ShellPolicy } from "./runtime";

/**
 * Localhost HTTP server that the bundled pi extension (pi-ext/obsidian-bridge.ts)
 * calls to use Obsidian's index and link-aware file operations.
 * Bound to 127.0.0.1 on a random port; every request needs the per-session bearer token.
 */

export type ConfirmFn = (title: string, detail: string) => Promise<boolean>;

export interface BridgeHost {
	app: App;
	confirmVaultChanges(): boolean;
	changePermission?(operation: ChangeOperation): ChangePermission;
	shellPolicy?(): ShellPolicy;
	confirm: ConfirmFn;
	lastMarkdownView(): MarkdownView | null;
	/** Read-only snapshot of local plugin state for the live chat assistant. */
	agentStatus?(): Promise<unknown>;
}

type Handler = (params: any) => Promise<string>;

export const BRIDGE_TOOLS = [
	"obsidian_search",
	"obsidian_links",
	"obsidian_tags",
	"obsidian_properties",
	"obsidian_move",
	"obsidian_create_note",
	"obsidian_create_file",
	"obsidian_create_folder",
	"obsidian_append",
	"obsidian_add_tags",
	"obsidian_delete_note",
	"obsidian_open",
	"obsidian_context",
	"obsidian_agent_status",
] as const;
export type BridgeTool = (typeof BRIDGE_TOOLS)[number];
type BridgeHandlerTool = BridgeTool | "obsidian_propose_agent" | "obsidian_chat_write_permission" | "obsidian_chat_shell_policy";

const MAX_BODY = 1_000_000;

export class VaultBridge {
	private server: http.Server | null = null;
	readonly token = randomBytes(24).toString("hex");
	/** Scheduled agent runs: per-run token → that run's tools context (policy + staging). */
	private runs = new Map<string, ToolContext>();
	url = "";
	private handlers: Record<BridgeHandlerTool, Handler>;

	constructor(private host: BridgeHost) {
		this.handlers = {
			obsidian_search: (p) => this.search(p),
			obsidian_links: (p) => this.links(p),
			obsidian_tags: (p) => this.tags(p),
			obsidian_properties: (p) => this.properties(p),
			obsidian_move: (p) => this.move(p),
			obsidian_create_note: (p) => this.createNote(p),
			obsidian_create_file: (p) => this.createFile(p),
			obsidian_create_folder: (p) => this.createFolder(p),
			obsidian_append: (p) => this.append(p),
			obsidian_add_tags: (p) => this.addTags(p),
			obsidian_delete_note: (p) => this.deleteNote(p),
			obsidian_open: (p) => this.open(p),
			obsidian_context: () => this.context(),
			obsidian_chat_shell_policy: async () => this.host.shellPolicy?.() ?? "ask",
			obsidian_chat_write_permission: async ({ operation }: { operation?: string }) => {
				if (operation !== "create" && operation !== "overwrite" && operation !== "folder") throw new Error("Unknown write operation.");
				return this.host.changePermission?.(operation) ?? changePermission(undefined, operation);
			},
			obsidian_agent_status: async () => {
				if (!this.host.agentStatus) return "Agent status is unavailable in this plugin session.";
				try { return JSON.stringify(await this.host.agentStatus()); }
				catch (error) {
					console.error("[pi-copilot] couldn't read agent status", error);
					throw new Error("Couldn't read current agent status. Try again or open Check agents in Obsidian.");
				}
			},
			obsidian_propose_agent: async (p) => {
				// Only the user's configuration may narrow the agent's folder permissions.
				const { name, instructions, output, suggestedSchedule } = p ?? {};
				const result = validateAgentDraft({ name, instructions, output, suggestedSchedule });
				if (!result.ok) throw new Error(result.errors.join(" "));
				return JSON.stringify(result.draft);
			},
		};
	}

	private get app(): App {
		return this.host.app;
	}

	async start(): Promise<void> {
		if (this.server) return;
		const server = http.createServer((req, res) => void this.handle(req, res));
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => resolve());
		});
		this.server = server;
		this.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	}

	registerRun(token: string, ctx: ToolContext): void {
		this.runs.set(token, ctx);
	}

	unregisterRun(token: string): void {
		this.runs.delete(token);
	}

	stop(): void {
		this.server?.close();
		this.server = null;
		this.url = "";
	}

	private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const send = (status: number, body: object) => {
			res.statusCode = status;
			res.setHeader("Content-Type", "application/json");
			res.end(JSON.stringify(body));
		};
		// Agent runs use their own token and only reach the native tools, checked against their policy.
		const run = /^\/run\/([a-z_]+)$/.exec(req.url ?? "");
		if (run) {
			const ctx = this.runs.get(String(req.headers.authorization ?? "").replace(/^Bearer /, ""));
			if (req.method !== "POST" || !ctx) return send(401, { error: "unauthorized" });
			let body = "";
			for await (const chunk of req) {
				body += chunk;
				if (body.length > MAX_BODY) return send(413, { error: "request too large" });
			}
			let args: unknown = {};
			try {
				args = body ? JSON.parse(body) : {};
			} catch {
				return send(400, { error: "invalid JSON" });
			}
			return send(200, await runNativeTool(run[1], args, ctx));
		}
		if (req.headers.authorization !== `Bearer ${this.token}`) return send(401, { error: "unauthorized" });
		const m = /^\/tool\/([a-z_]+)$/.exec(req.url ?? "");
		const handler = m && (this.handlers as Record<string, Handler>)[m[1]];
		if (req.method !== "POST" || !handler) return send(404, { error: "unknown tool" });

		let raw = "";
		for await (const chunk of req) {
			raw += chunk;
			if (raw.length > MAX_BODY) return send(413, { error: "request too large" });
		}
		try {
			const text = await handler(raw ? JSON.parse(raw) : {});
			send(200, { text });
		} catch (e) {
			send(200, { error: (e as Error).message });
		}
	}

	// ------------------------------------------------------------ helpers

	/** Resolve a vault path, a path without .md, or a bare note name / link text. */
	private resolveFile(p: string): TFile {
		if (!p) throw new Error("No path given.");
		const clean = normalizePath(p.replace(/^\[\[|\]\]$/g, "").replace(/^\/+/, ""));
		const direct = this.app.vault.getAbstractFileByPath(clean) ?? this.app.vault.getAbstractFileByPath(clean + ".md");
		if (direct instanceof TFile) return direct;
		const viaLink = this.app.metadataCache.getFirstLinkpathDest(clean.replace(/\.md$/, ""), "");
		if (viaLink) return viaLink;
		throw new Error(`No note found for "${p}". Use obsidian_search to find the right path.`);
	}

	private resolveAny(p: string): TAbstractFile {
		const clean = normalizePath(p.replace(/^\/+/, ""));
		const f = this.app.vault.getAbstractFileByPath(clean);
		if (f) return f;
		return this.resolveFile(p);
	}

	private aliasesOf(file: TFile): string[] {
		const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
		const a = fm?.aliases ?? fm?.alias;
		return Array.isArray(a) ? a.map(String) : typeof a === "string" ? [a] : [];
	}

	private tagsOf(file: TFile): string[] {
		const cache = this.app.metadataCache.getFileCache(file);
		return cache ? [...new Set(getAllTags(cache) ?? [])] : [];
	}

	private async confirmChange(operation: ChangeOperation | ChangeOperation[], title: string, detail: string): Promise<boolean> {
		const operations = Array.isArray(operation) ? operation : [operation];
		const read = () => operations.map((item) => this.host.changePermission?.(item) ?? changePermission(undefined, item));
		const permissions = read();
		if (permissions.includes("blocked")) throw new Error("This operation is blocked in the plugin’s change permissions.");
		if (permissions.every((permission) => permission === "auto") && !this.host.confirmVaultChanges()) return false;
		const ok = await this.host.confirm(title, detail);
		if (!ok) throw new Error("The user declined this change. Ask them how they'd like to proceed.");
		if (read().includes("blocked")) throw new Error("This operation is now blocked in change permissions.");
		return true;
	}

	private writablePath(raw: string): string {
		if (/^(?:[\\/]|[A-Za-z]:)/.test(raw.trim())) throw new Error("Use a vault-relative path.");
		const path = normalizePath(checkRawPath(raw, { write: true, folder: true }));
		if (!path || path.split("/").some((part) => part.startsWith("."))) throw new Error("Choose a visible file or folder in the vault.");
		return path;
	}

	// ------------------------------------------------------------ tools

	private async search(p: { query: string; limit?: number }): Promise<string> {
		const q = String(p.query ?? "").trim();
		if (!q) throw new Error("Empty query.");
		const limit = Math.min(Math.max(p.limit ?? 20, 1), 100);
		const results: Array<{ path: string; score: number; why: string }> = [];

		const tagQuery = q.startsWith("#") ? q.slice(1).toLowerCase() : null;
		const propMatch = !tagQuery ? /^([\w-]+):(.*)$/.exec(q) : null;
		const needle = q.toLowerCase();

		for (const file of this.app.vault.getMarkdownFiles()) {
			const cache = this.app.metadataCache.getFileCache(file);
			let score = 0;
			let why = "";
			if (tagQuery) {
				const hit = this.tagsOf(file).find((t) => {
					const tl = t.slice(1).toLowerCase();
					return tl === tagQuery || tl.startsWith(tagQuery + "/");
				});
				if (hit) [score, why] = [10, `tag ${hit}`];
			} else if (propMatch) {
				const v = cache?.frontmatter?.[propMatch[1]];
				const want = propMatch[2].trim().toLowerCase();
				if (v !== undefined && (!want || JSON.stringify(v).toLowerCase().includes(want))) [score, why] = [10, `${propMatch[1]}: ${JSON.stringify(v)}`];
			} else {
				const base = file.basename.toLowerCase();
				if (base === needle) [score, why] = [100, "title"];
				else if (base.includes(needle)) [score, why] = [60, "title"];
				const alias = this.aliasesOf(file).find((a) => a.toLowerCase().includes(needle));
				if (alias && score < 55) [score, why] = [alias.toLowerCase() === needle ? 90 : 55, `alias "${alias}"`];
				const heading = cache?.headings?.find((h) => h.heading.toLowerCase().includes(needle));
				if (heading && score < 30) [score, why] = [30, `heading "${heading.heading}"`];
				if (score < 20 && file.path.toLowerCase().includes(needle)) [score, why] = [20, "path"];
			}
			if (score) results.push({ path: file.path, score: score + Math.min(file.stat.mtime / 1e13, 1), why });
		}
		results.sort((a, b) => b.score - a.score);
		if (!results.length) return `No notes matched "${q}". Try grep/rg for full-text search.`;
		const shown = results.slice(0, limit);
		return [`${results.length} match${results.length > 1 ? "es" : ""}${results.length > limit ? ` (showing ${limit})` : ""}:`, ...shown.map((r) => `- ${r.path}  (${r.why})`)].join("\n");
	}

	private async links(p: { path: string }): Promise<string> {
		const file = this.resolveFile(p.path);
		const mc = this.app.metadataCache;
		const outgoing = Object.keys(mc.resolvedLinks[file.path] ?? {});
		const unresolved = Object.keys(mc.unresolvedLinks[file.path] ?? {});
		const backlinks: string[] = [];
		for (const [src, dests] of Object.entries(mc.resolvedLinks)) {
			if (src !== file.path && dests[file.path]) backlinks.push(src);
		}
		const list = (xs: string[]) => (xs.length ? xs.sort().map((x) => `- ${x}`).join("\n") : "(none)");
		return [
			`Note: ${file.path}`,
			`\nOutgoing links (${outgoing.length}):\n${list(outgoing)}`,
			`\nBacklinks (${backlinks.length}):\n${list(backlinks)}`,
			`\nUnresolved links (${unresolved.length}):\n${list(unresolved)}`,
		].join("\n");
	}

	private async tags(p: { tag?: string }): Promise<string> {
		const files = this.app.vault.getMarkdownFiles();
		if (!p.tag) {
			const counts = new Map<string, number>();
			for (const f of files) for (const t of this.tagsOf(f)) counts.set(t, (counts.get(t) ?? 0) + 1);
			if (!counts.size) return "No tags in this vault.";
			return [...counts.entries()]
				.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
				.map(([t, n]) => `${t} (${n})`)
				.join("\n");
		}
		const want = p.tag.replace(/^#/, "").toLowerCase();
		const hits = files.filter((f) =>
			this.tagsOf(f).some((t) => {
				const tl = t.slice(1).toLowerCase();
				return tl === want || tl.startsWith(want + "/");
			}),
		);
		return hits.length ? [`${hits.length} notes tagged #${want}:`, ...hits.map((f) => `- ${f.path}`)].join("\n") : `No notes tagged #${want}.`;
	}

	private async properties(p: { path: string; set?: Record<string, unknown> }): Promise<string> {
		const file = this.resolveFile(p.path);
		if (p.set && Object.keys(p.set).length) {
			const summary = Object.entries(p.set)
				.map(([k, v]) => (v === null ? `remove ${k}` : `${k}: ${JSON.stringify(v)}`))
				.join("\n");
			this.writablePath(file.path);
			await this.confirmChange("overwrite", `Update properties of ${file.basename}?`, summary);
			await this.app.fileManager.processFrontMatter(file, (fm) => {
				for (const [k, v] of Object.entries(p.set!)) {
					if (v === null) delete fm[k];
					else fm[k] = v;
				}
			});
		}
		// processFrontMatter is a write operation even if its callback only reads.
		// Read the note directly so inspecting properties cannot alter the file.
		const info = getFrontMatterInfo(await this.app.vault.read(file));
		const parsed = info.exists ? parseYaml(info.frontmatter) : null;
		if (parsed != null && (typeof parsed !== "object" || Array.isArray(parsed))) throw new Error("Frontmatter is not a property map.");
		const current: Record<string, unknown> = parsed ?? {};
		const body = Object.keys(current).length ? JSON.stringify(current, null, 2) : "(no properties)";
		return `${p.set ? "Updated. " : ""}Properties of ${file.path}:\n${body}`;
	}

	private async move(p: { from: string; to: string }): Promise<string> {
		const src = this.resolveAny(p.from);
		this.writablePath(src.path);
		const rawTo = String(p.to ?? "");
		const explicitFolder = /[\\/]$/.test(rawTo.trim());
		let to = this.writablePath(rawTo);
		const destination = this.app.vault.getAbstractFileByPath(to);
		if (destination instanceof TFolder || (src instanceof TFile && explicitFolder)) to = `${to}/${src.name}`;
		else if (src instanceof TFile && !/\.[^/]+$/.test(to) && src.extension) to += `.${src.extension}`;
		if (this.app.vault.getAbstractFileByPath(to)) throw new Error(`"${to}" already exists.`);
		const parent = to.includes("/") ? to.slice(0, to.lastIndexOf("/")) : "";
		const createFolder = parent && !this.app.vault.getAbstractFileByPath(parent);
		// Link-aware renames can rewrite other notes, including on folder moves.
		// Treat that as an overwrite and obtain review before any mutation.
		const backlinkCount = src instanceof TFile
			? Object.values(this.app.metadataCache.resolvedLinks).filter((d) => d[src.path]).length
			: undefined;
		const operations: ChangeOperation[] = createFolder ? ["move", "folder", "overwrite"] : ["move", "overwrite"];
		const title = `Move ${src instanceof TFolder ? "folder" : "note"}?`;
		const detail = `${src.path}\n→ ${to}\n\nObsidian may update links in other notes.${backlinkCount ? ` ${backlinkCount} note${backlinkCount > 1 ? "s link" : " links"} to this note.` : ""}`;
		let reviewed = await this.confirmChange(operations, title, detail);
		const authorizeMutation = async () => {
			const current = operations.map((op) => this.host.changePermission?.(op) ?? changePermission(undefined, op));
			if (current.includes("blocked")) throw new Error("This operation is now blocked in change permissions.");
			if (!reviewed && (current.includes("review") || this.host.confirmVaultChanges())) reviewed = await this.confirmChange(operations, title, detail);
		};

		if (this.app.vault.getAbstractFileByPath(to)) throw new Error(`"${to}" already exists.`);
		if (parent && !this.app.vault.getAbstractFileByPath(parent)) {
			if (!createFolder) throw new Error("The destination folder changed. Check the path and try again.");
			const vault = new ObsidianVault(this.app);
			if (!await vault.diskType(parent)) {
				await authorizeMutation();
				await vault.createFolder(parent, authorizeMutation);
			}
		}
		// Permissions may have changed while creating the destination folder.
		await authorizeMutation();
		await this.app.fileManager.renameFile(src, to);
		return `Moved ${p.from} → ${to}.${
			backlinkCount
				? ` ${backlinkCount} note(s) link here; Obsidian kept those links pointing at the new location (rewriting the link text only where its settings require it).`
				: ""
		}`;
	}

	private async createNote(p: { path: string; content: string }): Promise<string> {
		let path = this.writablePath(p.path);
		if (!/\.md$/i.test(path)) path += ".md";
		const vault = new ObsidianVault(this.app);
		const parent = path.slice(0, Math.max(0, path.lastIndexOf("/")));
		const needsFolder = !!parent && !vault.isFolder(parent);
		const reviewed = await this.confirmChange(needsFolder ? ["create", "folder"] : "create", "Create note?", path);
		await vault.create(path, String(p.content ?? ""), async () => {
			const create = this.host.changePermission?.("create") ?? changePermission(undefined, "create");
			if (create === "blocked" || (create === "review" && !reviewed)) throw new Error("Create permission changed; retry the operation.");
			if (parent && !vault.isFolder(parent)) {
				// If an existing folder disappeared after approval, retry rather than
				// silently creating it under a permission the user did not authorize.
				if (!needsFolder) throw new Error("The destination folder changed; retry the operation.");
				const folder = this.host.changePermission?.("folder") ?? changePermission(undefined, "folder");
				if (folder === "blocked" || (folder === "review" && !reviewed)) throw new Error("Folder permission changed; retry the operation.");
			}
		});
		return `Created ${path}.`;
	}

	/** Create a text file atomically, refusing an existing target even after approval. */
	private async createFile(p: { path: string; content: string }): Promise<string> {
		const target = this.writablePath(String(p.path ?? ""));
		const parent = target.includes("/") ? target.slice(0, target.lastIndexOf("/")) : "";
		const vault = new ObsidianVault(this.app);
		if (parent && !vault.isFolder(parent)) throw new Error("Create the destination folder first with obsidian_create_folder.");
		const reviewed = await this.confirmChange("create", "Create text file?", target);
		const adapter = this.app.vault.adapter as { getFullPath?: (p: string) => string };
		if (typeof adapter.getFullPath !== "function") throw new Error("Creating text files requires a local filesystem vault.");
		const root = fs.realpathSync(adapter.getFullPath(""));
		const dir = fs.realpathSync(adapter.getFullPath(parent));
		const relative = path.relative(root, dir);
		if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("The destination folder is outside the vault.");
		const permission = this.host.changePermission?.("create") ?? changePermission(undefined, "create");
		if (permission === "blocked" || (permission === "review" && !reviewed)) throw new Error("Create permission changed; retry the operation.");
		let handle: number;
		try { handle = fs.openSync(path.join(dir, path.basename(target)), "wx"); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`"${target}" already exists.`);
			throw error;
		}
		try { fs.writeFileSync(handle, String(p.content ?? ""), "utf8"); } finally { fs.closeSync(handle); }
		return `Created ${target}.`;
	}

	private async createFolder(p: { path: string }): Promise<string> {
		const path = this.writablePath(p.path);
		const vault = new ObsidianVault(this.app);
		if (await vault.diskType(path) === "folder") return `${path} already exists.`;
		await this.confirmChange("folder", "Create folder?", path);
		await vault.createFolder(path);
		return `Created folder ${path}.`;
	}

	private async append(p: { path: string; text: string }): Promise<string> {
		const file = this.resolveFile(p.path);
		this.writablePath(file.path);
		const text = String(p.text ?? "");
		if (!text.trim()) throw new Error("Give the text to append.");
		const vault = new ObsidianVault(this.app);
		const before = await vault.read(file.path);
		const newline = before.includes("\r\n") ? "\r\n" : "\n";
		const after = before + (before.endsWith("\n") || !before ? "" : newline) + text;
		await this.confirmChange(classifyNoteEdit(before, after, parseYaml), `Append to ${file.basename}?`, text.slice(0, 400));
		await vault.write(file.path, after, sha256(before));
		return `Appended to ${file.path}.`;
	}

	private async addTags(p: { path: string; tags: string[] }): Promise<string> {
		const file = this.resolveFile(p.path);
		this.writablePath(file.path);
		const tags = Array.isArray(p.tags) ? [...new Set(p.tags.map((tag) => String(tag).trim().replace(/^#/, "")))].filter((tag) => /^[\p{L}\p{N}_/-]+$/u.test(tag)) : [];
		if (!tags.length) throw new Error("Give at least one valid tag.");
		await this.confirmChange("tags", `Add tags to ${file.basename}?`, tags.join(", "));
		await this.app.fileManager.processFrontMatter(file, (fm) => {
			const current: unknown = fm.tags;
			const existing = current === undefined ? [] : typeof current === "string" ? current.split(/[,\s]+/).filter(Boolean) : current;
			if (!Array.isArray(existing) || !existing.every((tag) => typeof tag === "string")) throw new Error("The existing tags could not be read safely.");
			fm.tags = [...new Set([...existing, ...tags])];
		});
		return `Added tags to ${file.path}.`;
	}

	private async deleteNote(p: { path: string }): Promise<string> {
		const file = this.resolveFile(p.path);
		this.writablePath(file.path);
		await this.confirmChange("delete", `Move ${file.basename} to trash?`, file.path);
		await this.app.fileManager.trashFile(file);
		return `Moved ${file.path} to trash.`;
	}

	private async open(p: { path: string; line?: number; heading?: string; newTab?: boolean }): Promise<string> {
		const file = this.resolveFile(p.path);
		if (p.heading) {
			await this.app.workspace.openLinkText(`${file.path}#${p.heading}`, "", !!p.newTab);
		} else {
			const leaf = this.app.workspace.getLeaf(!!p.newTab);
			await leaf.openFile(file, p.line ? { eState: { line: Math.max(0, p.line - 1) } } : undefined);
		}
		return `Opened ${file.path}${p.heading ? `#${p.heading}` : p.line ? ` at line ${p.line}` : ""} for the user.`;
	}

	private async context(): Promise<string> {
		const ws = this.app.workspace;
		const view = ws.getActiveViewOfType(MarkdownView) ?? this.host.lastMarkdownView();
		const active = view?.file?.path ?? ws.getActiveFile()?.path;
		const selection = view?.editor?.getSelection() ?? "";
		const open = new Set<string>();
		ws.iterateAllLeaves((leaf) => {
			const f = (leaf.view as any)?.file as TFile | undefined;
			if (f instanceof TFile) open.add(f.path);
		});
		const recent = ws.getLastOpenFiles().slice(0, 10);
		return [
			`Active note: ${active ?? "(none)"}`,
			selection ? `Selected text:\n"""\n${selection.slice(0, 4000)}\n"""` : "Selected text: (none)",
			`Open tabs:\n${[...open].map((f) => `- ${f}`).join("\n") || "(none)"}`,
			`Recently opened:\n${recent.map((f) => `- ${f}`).join("\n") || "(none)"}`,
		].join("\n\n");
	}
}
