import { canList, canRead, canWrite, RunPolicy } from "./policy";
import { sha256, StagingSession } from "./staging";
import { NoteInfo, normalizeVaultPath, VaultAccess } from "./vaultAccess";

/**
 * The native tools scheduled agents use. Deliberately few and forgiving, because
 * small models are the target: loose path matching, compact output, and errors
 * that say what to do next. Every call is checked against the run's policy.
 */

export interface ToolContext {
	vault: VaultAccess;
	policy: RunPolicy;
	staging: StagingSession;
	now: Date;
	/** The tools this agent may use. When present, any other tool is refused. */
	tools?: string[];
	/** Destructive proposals are unavailable unless the host explicitly opts in. */
	allowDelete?: boolean;
	onWriteBlocked?(path: string): void;
	/** Revision runs can read and write only these explicitly selected note paths. */
	revisionPaths?: Set<string>;
	revisionWritePaths?: Set<string>;
	/** Hash (or null for absence) captured when the revision prompt was prepared. */
	revisionExpected?: Map<string, string | null>;
}

const MAX_READ_CHARS = 12000;
const MAX_TASK_LINES = 100;
const MAX_TASK_CHARS = 200;
const SINCE_FORMS = "today, yesterday, this week, last week, 7 days, 24 hours, 2 weeks, or a date as YYYY-MM-DD";
const HOUR = 3600000;
const DAY = 86400000;
const WEEK = 604800000;
// Windows 8.3 short names ("PRIVAT~1", "~SECRE~1", "A~BLON~1.MD") open the long-named file on disk.
const SHORT_NAME = /^[^.\s]{1,6}~\d+(\.[^.\s]{0,3})?$/i;
/** Characters a new note's name may not carry: invalid on Windows, or markup in the staged notes. Checked on write destinations only; existing notes may be read whatever their names. */
const BAD_NAME_CHAR = /[`<>|:*?"\x00-\x1f\x7f]/;

class ToolError extends Error {}

type ToolResult = { text?: string; error?: string };

function fmtTime(ms: number): string {
	const d = new Date(ms);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * "today" | "yesterday" | "this week" | "last week" | "7 days" | "24 hours" | "2 weeks" | "2026-12-01" → epoch ms.
 * ISO date-times ("2026-12-01T09:00", "2026-12-01T09:00:00Z") are accepted too. Calendar dates are
 * local midnight; a date-time without an offset is local time. Anything else (including bare numbers) is null.
 */
export function parseSince(since: string, now: Date): number | null {
	const raw = since.trim();
	const dateTime = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/i.exec(raw);
	if (dateTime) {
		// Check the calendar date like a date-only value: Date.parse would roll "2026-02-30" over to March.
		const [y, m, d] = [Number(dateTime[1]), Number(dateTime[2]), Number(dateTime[3])];
		const day = new Date(y, m - 1, d);
		if (day.getFullYear() !== y || day.getMonth() !== m - 1 || day.getDate() !== d) return null;
		const t = Date.parse(raw);
		return Number.isNaN(t) ? null : t;
	}
	const s = raw.toLowerCase().replace(/\s+/g, " ");
	const dayOffset = (n: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + n).getTime();
	const mondayOffset = (now.getDay() + 6) % 7; // Monday = 0
	if (s === "today") return dayOffset(0);
	if (s === "yesterday") return dayOffset(-1);
	if (s === "this week" || s === "week") return dayOffset(-mondayOffset);
	if (s === "last week") return dayOffset(-mondayOffset - 7);
	if (s === "this month" || s === "month") return new Date(now.getFullYear(), now.getMonth(), 1).getTime();
	const rel = /^(\d+)\s*(hours?|h|days?|d|weeks?|w)$/.exec(s);
	if (rel) {
		const unit = rel[2][0] === "h" ? HOUR : rel[2][0] === "d" ? DAY : WEEK;
		return now.getTime() - Number(rel[1]) * unit;
	}
	const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
	if (iso) {
		const y = Number(iso[1]);
		const m = Number(iso[2]);
		const d = Number(iso[3]);
		const t = new Date(y, m - 1, d);
		if (t.getFullYear() !== y || t.getMonth() !== m - 1 || t.getDate() !== d) return null;
		return t.getTime();
	}
	return null;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A note this run created that isn't in the vault yet (staged). */
function createdThisRun(ctx: ToolContext, path: string): boolean {
	return ctx.staging.list().some((c) => c.kind === "create" && c.path === path);
}

/** The run's own draft (which it may also change) is readable even outside `reads`. */
function mayRead(ctx: ToolContext, path: string): boolean {
	if (ctx.revisionPaths && !ctx.revisionPaths.has(normalizeVaultPath(path).toLowerCase())) return false;
	const ok = (p: string) => canRead(p, ctx.policy) || (createdThisRun(ctx, p) && canWrite(p, ctx.policy));
	const actual = ctx.vault.stat(path)?.path ?? path;
	return ok(path) && ok(actual);
}

async function ensureRevisionFresh(ctx: ToolContext, path: string): Promise<void> {
	if (!ctx.revisionExpected) return;
	const p = normalizeVaultPath(path).toLowerCase();
	if (!ctx.revisionExpected.has(p)) throw new ToolError(`This revision may only change the selected notes. ${path} is outside its target list.`);
	const expected = ctx.revisionExpected.get(p)!;
	const actual = ctx.vault.stat(path) ? await ctx.vault.read(path) : null;
	if (actual === null ? expected !== null : sha256(actual) !== expected) throw new ToolError(`${path} changed while the revision was running. The proposal was not staged; review the current note and request another revision.`);
}

function revisionExpectedHash(ctx: ToolContext, path: string): string | null | undefined {
	const key = normalizeVaultPath(path).toLowerCase();
	return ctx.revisionExpected?.has(key) ? ctx.revisionExpected.get(key)! : undefined;
}

/** The declared output note, compared case-insensitively. */
function isOutput(ctx: ToolContext, path: string): boolean {
	return !!ctx.policy.output && path.toLowerCase() === normalizeVaultPath(ctx.policy.output).toLowerCase();
}

/**
 * Refuse a model-supplied path with a blank, dots-only, ".." or Windows 8.3 short-name segment.
 * It runs on the raw input, before normalization would collapse "..". With `write`, the
 * destination must also avoid BAD_NAME_CHAR, and the error names the character. A leading
 * "/" or "./" is accepted (small models send "/Inbox/a.md"), duplicate slashes are collapsed,
 * and a folder may end with "/". Returns the path as given (slashes normalized).
 */
export function checkRawPath(raw: unknown, opts: { folder?: boolean; write?: boolean } = {}): string {
	const s = String(raw ?? "").replace(/\\/g, "/").trim().replace(/^(?:\.?\/)+/, "");
	const body = opts.folder ? s.replace(/\/+$/, "") : s;
	if (!body) return s;
	const shown = String(raw ?? "").trim();
	for (const seg of body.split("/")) {
		if (seg === "") continue; // duplicate or trailing slash
		// A Windows 8.3 short name ("PRIVAT~1", "LONGFI~1.MD") would open a folder the policy names in full. Other names with a tilde ("Meeting ~2pm.md") are fine.
		if (!seg.trim() || /^[. ]+$/.test(seg) || SHORT_NAME.test(seg)) throw new ToolError(`Invalid path "${shown}".`);
		const bad = opts.write ? BAD_NAME_CHAR.exec(seg) : null;
		if (bad) {
			const ch = /[\x00-\x1f\x7f]/.test(bad[0]) ? "a control character" : bad[0];
			throw new ToolError(`Invalid path "${shown}": "${ch}" isn't allowed in note names. Use "-" instead.`);
		}
	}
	return s;
}

/** The vault's own casing for each folder segment that exists ("inbox/x" → "Inbox/x"), so new paths don't fork a folder. */
function realFolder(ctx: ToolContext, folder: string): string {
	if (!folder) return folder;
	const known = ctx.vault.folders();
	let cur = "";
	for (const seg of folder.split("/")) {
		const cand = cur ? `${cur}/${seg}` : seg;
		const hit = known.find((f) => f.toLowerCase() === cand.toLowerCase());
		cur = hit ?? cand;
	}
	return cur;
}

/** realFolder for the folder part of a note path. */
function withRealFolders(ctx: ToolContext, p: string): string {
	const i = p.lastIndexOf("/");
	return i < 0 ? p : realFolder(ctx, p.slice(0, i)) + p.slice(i);
}

/** Find the note a loose path refers to: exact, without ".md", or by name. Notes the run can't read are never chosen. */
function findNote(ctx: ToolContext, p: string): string | null {
	const candidates = /\.md$/i.test(p) ? [p] : [`${p}.md`, p];
	for (const c of candidates) if ((createdThisRun(ctx, c) || ctx.vault.stat(c)) && mayRead(ctx, c)) return c;
	const stem = p.replace(/\.md$/i, "");
	const linked = ctx.vault.resolveLink(stem, "");
	if (linked && /\.md$/i.test(linked) && mayRead(ctx, linked)) return linked;
	const base = stem.split("/").pop()!.toLowerCase();
	const hits = ctx.vault
		.notes()
		.map((n) => n.path)
		.filter((n) => n.split("/").pop()!.replace(/\.md$/i, "").toLowerCase() === base && mayRead(ctx, n))
		.sort();
	return hits[0] ?? null;
}

interface NoteOpts {
	/** Wording for refusing a non-note file. */
	verb?: "read" | "change" | "delete";
	/** Message when no note exists at the path. */
	missing?: string;
}

/** Resolve a path from the model to a readable Markdown note. Unreadable notes count as missing. */
function resolveNote(ctx: ToolContext, raw: unknown, opts: NoteOpts = {}): string {
	const p = normalizeVaultPath(checkRawPath(raw));
	if (!p) throw new ToolError("Give a note path, like 'Folder/Note.md'.");
	const found = findNote(ctx, p);
	if (!found) throw new ToolError(opts.missing ?? `No note "${p}" that this agent can read.`);
	if (!/\.md$/i.test(found)) throw new ToolError(opts.verb === "change" ? "Only Markdown notes can be changed." : "Only Markdown notes can be read.");
	return found;
}

function notesFor(ctx: ToolContext, folder: string | undefined, since: number | null): NoteInfo[] {
	const f = folder ? normalizeVaultPath(folder) : "";
	return ctx.vault
		.notes()
		.filter((n) => mayRead(ctx, n.path))
		.filter((n) => !f || n.path.toLowerCase().startsWith(f.toLowerCase() + "/"))
		.filter((n) => since === null || n.mtime >= since);
}

/** Open Markdown tasks ("- [ ] …") in the notes of `pool`, filtered by `query` when given. At most `cap` lines, each cut to 200 characters. */
async function openTasks(ctx: ToolContext, pool: NoteInfo[], query: string, cap: number): Promise<string> {
	const q = query.toLowerCase();
	const lines: string[] = [];
	let total = 0;
	for (const n of [...pool].sort((x, y) => x.path.localeCompare(y.path))) {
		let raw: string;
		try {
			raw = await ctx.vault.read(n.path);
		} catch {
			continue;
		}
		for (const line of raw.split(/\r?\n/)) {
			if (!/^\s*[-*+] \[ \] /.test(line)) continue;
			if (q && !line.toLowerCase().includes(q)) continue;
			total++;
			if (lines.length < cap) {
				const full = `- ${n.path}: ${line.replace(/^\s*[-*+] \[ \] /, "").trim()}`;
				lines.push(full.length > MAX_TASK_CHARS ? `${full.slice(0, MAX_TASK_CHARS - 1)}…` : full);
			}
		}
	}
	if (!total) return query ? `No open tasks match "${query}".` : "No open tasks.";
	if (total > lines.length) lines.push(`…(${total - lines.length} more)`);
	return lines.join("\n");
}

async function searchNotes(ctx: ToolContext, a: any): Promise<string> {
	const query = String(a.query ?? "").trim();
	const limit = Math.min(Math.max(Number(a.limit) || 20, 1), 50);
	if (a.folder) checkRawPath(a.folder, { folder: true });
	let since: number | null = null;
	if (a.changed_since) {
		since = parseSince(String(a.changed_since), ctx.now);
		if (since === null) throw new ToolError(`Can't read changed_since "${a.changed_since}". Use one of: ${SINCE_FORMS}.`);
	}
	const pool = notesFor(ctx, a.folder, since);
	if (a.open_tasks === true || a.open_tasks === "true") {
		// An explicit limit caps the task lines; otherwise the default cap applies.
		const hasLimit = a.limit !== undefined && a.limit !== null && a.limit !== "";
		return openTasks(ctx, pool, query, hasLimit ? limit : MAX_TASK_LINES);
	}
	if (!query) {
		if (since === null) throw new ToolError("Give a query, or changed_since to list recently changed notes.");
		const hits = pool.sort((x, y) => y.mtime - x.mtime).slice(0, limit);
		if (!hits.length) return `No notes changed since ${fmtTime(since)}.`;
		return [`${pool.length} note(s) changed since ${fmtTime(since)}${pool.length > limit ? ` (newest ${limit})` : ""}:`, ...hits.map((n) => `- ${n.path} (modified ${fmtTime(n.mtime)})`)].join("\n");
	}
	const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
	const tagTerms = terms.filter((t) => t.startsWith("#")).map((t) => t.slice(1));
	const words = terms.filter((t) => !t.startsWith("#"));
	const scored: Array<{ n: NoteInfo; score: number; snippet: string }> = [];
	for (const n of pool) {
		const meta = ctx.vault.meta(n.path);
		const title = n.path.split("/").pop()!.replace(/\.md$/i, "").toLowerCase();
		const tags = meta.tags.map((t) => t.replace(/^#/, "").toLowerCase());
		if (tagTerms.length && !tagTerms.every((t) => tags.some((x) => x === t || x.startsWith(t + "/")))) continue;
		let score = tagTerms.length ? 5 : 0;
		let snippet = "";
		if (words.length) {
			const head = [title, ...meta.aliases.map((x) => x.toLowerCase()), ...meta.headings.map((x) => x.toLowerCase())].join(" \n ");
			const props = JSON.stringify(meta.frontmatter).toLowerCase();
			let raw = "";
			try {
				raw = await ctx.vault.read(n.path);
			} catch {
				/* unreadable */
			}
			const body = raw.toLowerCase();
			let all = true;
			for (const w of words) {
				const inHead = head.includes(w);
				const inBody = body.includes(w) || props.includes(w);
				if (!inHead && !inBody) all = false;
				score += (inHead ? 5 : 0) + (inBody ? 1 : 0);
			}
			if (!all && score < 5) continue;
			// Match case-insensitively, but cut the snippet from the original text so its casing is kept.
			const at = raw.search(new RegExp(escapeRegExp(words[0]), "i"));
			if (at >= 0) snippet = raw.slice(Math.max(0, at - 50), at + 90).replace(/\s+/g, " ").trim();
		}
		if (score > 0) scored.push({ n, score: score + n.mtime / 1e13, snippet });
	}
	scored.sort((x, y) => y.score - x.score);
	if (!scored.length) return `No notes match "${query}"${since !== null ? " in that time range" : ""}.`;
	return [
		`${scored.length} match(es)${scored.length > limit ? `, top ${limit}` : ""}:`,
		...scored.slice(0, limit).map((s) => `- ${s.n.path} (modified ${fmtTime(s.n.mtime)})${s.snippet ? `: …${s.snippet}…` : ""}`),
	].join("\n");
}

async function readNote(ctx: ToolContext, a: any): Promise<string> {
	const path = resolveNote(ctx, a.path);
	const text = (await ctx.staging.current(path)) ?? "";
	const pending = ctx.staging.list().some((c) => c.path === path && c.staged) ? ", your staged version" : "";
	const head = `Note "${path}" (${text.length} characters${pending}`;
	if (text.length <= MAX_READ_CHARS) return `${head}):\n\n${text}`;
	return `${head}, first ${MAX_READ_CHARS} shown):\n\n${text.slice(0, MAX_READ_CHARS)}\n… (truncated, ${text.length - MAX_READ_CHARS} more characters)`;
}

async function listFolder(ctx: ToolContext, a: any): Promise<string> {
	const requested = normalizeVaultPath(checkRawPath(a.path ?? "", { folder: true }));
	if (ctx.revisionPaths) {
		const targets = [...ctx.revisionPaths].filter((p) => p.startsWith(requested ? `${requested.toLowerCase()}/` : "") && mayRead(ctx, p)).sort();
		return targets.length ? [`${requested || "Selected notes"}:`, ...targets.map((p) => `- ${p}`)].join("\n") : `${requested || "Selected notes"} has nothing this agent may read.`;
	}
	// Permission first, and on the requested name, so a hidden folder's existence isn't revealed by its casing.
	if (!canList(requested, ctx.policy)) throw new ToolError(`"${requested}" is outside what this agent may read.`);
	const folder = realFolder(ctx, requested);
	if (folder && !ctx.vault.isFolder(folder)) throw new ToolError(`No folder "${requested}".`);
	const prefix = folder ? folder + "/" : "";
	const subfolders = ctx.vault
		.folders()
		.filter((f) => f && f.startsWith(prefix) && !f.slice(prefix.length).includes("/") && canList(f, ctx.policy));
	const notes = ctx.vault
		.notes()
		.filter((n) => n.path.startsWith(prefix) && !n.path.slice(prefix.length).includes("/") && mayRead(ctx, n.path))
		.sort((x, y) => x.path.localeCompare(y.path));
	if (!subfolders.length && !notes.length) {
		const label = folder || "The vault root";
		return canRead(folder, ctx.policy)
			? `${label} is readable. No visible notes or subfolders.`
			: `${label} is visible as a parent of allowed paths. No visible notes or subfolders.`;
	}
	return [
		`${folder || "Vault root"}:`,
		...subfolders.sort().map((f) => `- ${f}/ (folder)`),
		...notes.map((n) => `- ${n.path} (modified ${fmtTime(n.mtime)})`),
	].join("\n");
}

async function readMetadata(ctx: ToolContext, a: any): Promise<string> {
	const path = resolveNote(ctx, a.path);
	const info = ctx.vault.stat(path);
	if (!info) return `Note: ${path}\nNew in this run; not in the vault yet.`;
	const meta = ctx.vault.meta(path);
	const back = ctx.vault.backlinks(path).filter((p) => mayRead(ctx, p));
	const fm = Object.keys(meta.frontmatter).length ? JSON.stringify(meta.frontmatter) : "(none)";
	return [
		`Note: ${path}`,
		`Modified: ${fmtTime(info.mtime)}; created: ${fmtTime(info.ctime)}`,
		`Properties: ${fm}`,
		`Tags: ${meta.tags.join(", ") || "(none)"}`,
		`Links to: ${meta.links.filter((p) => mayRead(ctx, p)).join(", ") || "(none)"}`,
		`Linked from: ${back.join(", ") || "(none)"}`,
	].join("\n");
}

/** The refusal for a write the policy doesn't allow. Also used for a note the agent may write but not read, so the reply doesn't reveal it exists. */
function refuseWrite(ctx: ToolContext, path: string, what: string): ToolError {
	const where = ctx.policy.writes.length ? ctx.policy.writes.map((f) => `${f}/`).join(", ") : "no folders";
	return new ToolError(`This agent may not ${what} "${path}". It may only change notes in ${where}${ctx.policy.output ? ` (and create ${ctx.policy.output})` : ""}.`);
}

/** Throws unless the destination (and the path the vault resolves it to) is writable. */
function requireWritable(ctx: ToolContext, path: string, what: string): void {
	const actual = ctx.vault.stat(path)?.path ?? path;
	if (ctx.revisionWritePaths && (!ctx.revisionWritePaths.has(normalizeVaultPath(path).toLowerCase()) || !ctx.revisionWritePaths.has(normalizeVaultPath(actual).toLowerCase()))) throw new ToolError(`This revision may only change the selected notes. ${path} is outside its target list.`);
	if (!canWrite(path, ctx.policy) || !canWrite(actual, ctx.policy)) {
		ctx.onWriteBlocked?.(canWrite(path, ctx.policy) ? actual : path);
		throw refuseWrite(ctx, path, what);
	}
}

/** The declared output as the vault already spells it ("reports/out.md" → "Reports/Out.md"), so a re-run replaces it. */
function outputAsInVault(ctx: ToolContext, path: string): string {
	if (!isOutput(ctx, path)) return path;
	const lower = path.toLowerCase();
	const inVault = ctx.vault.notes().map((n) => n.path);
	// A change this run already staged (or created) for the output, which may be in another casing.
	const staged = ctx.staging.list().filter((c) => c.kind !== "move").map((c) => c.path);
	return (
		inVault.find((p) => p === path) ??
		staged.find((p) => p === path) ??
		staged.find((p) => p.toLowerCase() === lower) ??
		inVault.find((p) => p.toLowerCase() === lower) ??
		path
	);
}

/** Drop a header that read_note put above the content, if the model copied it back. */
function stripReadHeader(content: string, path: string): string {
	const lines = content.split("\n");
	const first = lines[0].replace(/\r$/, "");
	const isHeader = first === `# ${path}` || /^Note ".*" \(\d+ characters.*\):$/.test(first);
	if (!isHeader) return content;
	lines.shift();
	if (lines[0] !== undefined && lines[0].replace(/\r$/, "") === "") lines.shift();
	return lines.join("\n");
}

async function proposeEdit(ctx: ToolContext, a: any): Promise<string> {
	const p = normalizeVaultPath(checkRawPath(a.path));
	const path = resolveNote(ctx, a.path, { verb: "change", missing: `No note at "${p}". To make a new note, use create_draft.` });
	await ensureRevisionFresh(ctx, path);
	requireWritable(ctx, path, "edit");
	const before = (await ctx.staging.current(path)) ?? "";
	let after: string;
	if (typeof a.content === "string") {
		// A full rewrite of a note the agent couldn't see whole would drop the rest of it.
		if (before.length > MAX_READ_CHARS) throw new ToolError("This note is longer than read_note shows; use `edits` (find/replace) instead of `content`.");
		after = stripReadHeader(a.content, path);
	} else if (Array.isArray(a.edits) && a.edits.length) {
		after = before;
		for (const e of a.edits) {
			const find = String(e?.find ?? "");
			if (!find || !after.includes(find)) throw new ToolError(`Text not found in ${path}: "${find.slice(0, 80)}". Read the note again and copy the exact text, or send the full new content instead.`);
			// A replacer function, so "$&", "$'" and "$$" in the text are literal.
			after = after.replace(find, () => String(e?.replace ?? ""));
		}
	} else throw new ToolError("Send either `content` (the full new note) or `edits` ([{find, replace}]).");
	if (after === before) return `No change to ${path}.`;
	const c = await ctx.staging.proposeEdit(path, after, String(a.reason ?? ""), revisionExpectedHash(ctx, path));
	return `Staged an edit to ${path} (+${c.added} −${c.removed} lines). The plugin applies it or sends it to review according to permissions.`;
}

async function createDraft(ctx: ToolContext, a: any): Promise<string> {
	let path = normalizeVaultPath(checkRawPath(a.path, { write: true }));
	if (!path) throw new ToolError("Give a path for the new note.");
	if (!/\.md$/i.test(path)) path += ".md";
	// Check permission on the requested path, then use the vault's folder casing.
	requireWritable(ctx, path, "create");
	path = outputAsInVault(ctx, withRealFolders(ctx, path));
	await ensureRevisionFresh(ctx, path);
	const content = String(a.content ?? "");
	const reason = String(a.reason ?? "");
	// A draft or edit already pending for this path is replaced in place, never written to the vault around it.
	const pending = ctx.staging.list().find((c) => c.path === path && !c.applied && !!c.staged);
	if (pending) {
		if (pending.kind === "edit" && !isOutput(ctx, path)) {
			// The same guard as propose_edit's full rewrite, measured on what the agent would be replacing.
			const before = (await ctx.staging.current(path)) ?? "";
			if (before.length > MAX_READ_CHARS) throw new ToolError("This note is longer than read_note shows; use `edits` (find/replace) instead of `content`.");
		}
		const body = stripReadHeader(content, path);
		if (!body.trim()) throw new ToolError("The draft is empty. Send the note's content.");
		const r = await ctx.staging.proposeEdit(path, body, reason, revisionExpectedHash(ctx, path));
		if (pending.kind === "create") return `Staged a new note ${path} (${r.added} lines). The plugin applies it or sends it to review according to permissions.`;
		return mayRead(ctx, path)
			? `Staged an edit to ${path} (+${r.added} −${r.removed} lines). It will be applied after the user reviews it.`
			: `Staged a replacement of "${path}" for review.`;
	}
	if (ctx.vault.stat(path) && !ctx.staging.list().some((c) => c.path === path && c.applied)) {
		const readable = mayRead(ctx, path);
		if (!isOutput(ctx, path)) {
			// A note the agent can't read gets the refusal for an unwritable path, so its existence isn't revealed.
			if (!readable) throw refuseWrite(ctx, path, "create");
			throw new ToolError(`${path} already exists. Use propose_edit to change it.`);
		}
		// The declared output is re-created on every run: stage the new text as a replacement.
		if (!content.trim()) throw new ToolError("The draft is empty. Send the note's content.");
		const r = await ctx.staging.proposeEdit(path, content, reason, revisionExpectedHash(ctx, path));
		// Line counts describe the old note, so they stay out of the reply when the agent can't read it.
		if (!readable) return `Staged a replacement of "${path}" for review.`;
		return `Staged a replacement for ${path} (+${r.added} −${r.removed} lines). It will replace the existing note after the user reviews it.`;
	}
	if (!content.trim()) throw new ToolError("The draft is empty. Send the note's content.");
	const c = await ctx.staging.createDraft(path, content, reason, revisionExpectedHash(ctx, path));
	return c.applied ? `Created ${path}.` : `Staged a new note ${path} (${c.added} lines). The plugin applies it or sends it to review according to permissions.`;
}

async function proposeMove(ctx: ToolContext, a: any): Promise<string> {
	const from = resolveNote(ctx, a.from, { verb: "change" });
	await ensureRevisionFresh(ctx, from);
	requireWritable(ctx, from, "move");
	const dest = normalizeVaultPath(checkRawPath(a.to, { folder: true, write: true }));
	if (!dest) throw new ToolError("Give the destination path in `to`.");
	// A destination that isn't a .md path is a folder: the note keeps its file name.
	const wanted = /\.md$/i.test(dest) ? dest : `${dest}/${from.split("/").pop()}`;
	requireWritable(ctx, wanted, "move a note to");
	const to = withRealFolders(ctx, wanted);
	if (to.toLowerCase() === from.toLowerCase()) return `${from} is already there.`;
	if (ctx.vault.stat(to)) {
		// A note the agent may write but not read gets the unwritable-path refusal, so its existence isn't revealed. The declared output keeps its message.
		if (!isOutput(ctx, to) && !mayRead(ctx, to)) throw refuseWrite(ctx, wanted, "move a note to");
		throw new ToolError(`${to} already exists. Pick another name.`);
	}
	await ctx.staging.proposeMove(from, to, String(a.reason ?? ""), revisionExpectedHash(ctx, from));
	return `Staged a move: ${from} → ${to}. The plugin applies it or sends it to review according to permissions.`;
}

async function proposeFolder(ctx: ToolContext, a: any): Promise<string> {
	if (ctx.revisionWritePaths) throw new ToolError("Folder changes are not available during a revision.");
	const path = normalizeVaultPath(checkRawPath(a.path, { folder: true, write: true }));
	if (!path) throw new ToolError("Give a folder path.");
	requireWritable(ctx, path, "create a folder");
	if (ctx.vault.stat(path) || ctx.vault.isFolder(path)) throw new ToolError(`${path} already exists.`);
	await ctx.staging.proposeFolder(path, String(a.reason ?? ""));
	return `Staged a new folder ${path}. The plugin applies it or sends it to review according to permissions.`;
}

async function proposeDelete(ctx: ToolContext, a: any): Promise<string> {
	if (ctx.revisionWritePaths) throw new ToolError("Deletion is not available during a revision.");
	if (!ctx.allowDelete) throw new ToolError("This host has disabled delete proposals.");
	const path = resolveNote(ctx, a.path, { verb: "delete" });
	await ensureRevisionFresh(ctx, path);
	requireWritable(ctx, path, "delete");
	const expected = revisionExpectedHash(ctx, path);
	const change = await ctx.staging.proposeDelete(path, String(a.reason ?? ""), expected);
	return `Staged deletion of ${path} for review. The note will be recoverable through Undo after applying.`;
}

const HANDLERS: Record<string, (ctx: ToolContext, a: any) => Promise<string>> = {
	search_notes: searchNotes,
	read_note: readNote,
	list_folder: listFolder,
	read_metadata: readMetadata,
	propose_edit: proposeEdit,
	create_draft: createDraft,
	propose_move: proposeMove,
	propose_folder: proposeFolder,
	propose_delete: proposeDelete,
};

/** Tools that change staging. A run's writes are queued so they never interleave. */
const WRITE_TOOLS = new Set(["propose_edit", "propose_move", "create_draft", "propose_folder", "propose_delete"]);
const writeQueues = new WeakMap<ToolContext, Promise<unknown>>();

/** Run one native tool. Returns text for the model; errors come back as `{ error }`. */
export async function runNativeTool(name: string, args: unknown, ctx: ToolContext): Promise<ToolResult> {
	if (ctx.tools && !ctx.tools.includes(name)) return { error: `This agent doesn't have the ${name} tool.` };
	const handler = HANDLERS[name];
	if (!handler) return { error: `Unknown tool ${name}.` };
	const input = args && typeof args === "object" ? args : {};
	const run = async (): Promise<ToolResult> => {
		try {
			return { text: await handler(ctx, input) };
		} catch (e) {
			return { error: e instanceof ToolError ? e.message : `Tool failed: ${(e as Error).message}` };
		}
	};
	if (!WRITE_TOOLS.has(name)) return run();
	// Each write waits for the previous one, so two edits to a note can't both build on the same base.
	const prev = writeQueues.get(ctx) ?? Promise.resolve();
	const next = prev.then(run);
	writeQueues.set(ctx, next.catch(() => undefined));
	return next;
}

/** Wait for the run's queued writes to finish (e.g. before the runner finalizes). Never rejects. */
export async function drainWrites(ctx: ToolContext): Promise<void> {
	let queued = writeQueues.get(ctx);
	while (queued) {
		await queued.catch(() => undefined);
		const latest = writeQueues.get(ctx);
		if (latest === queued) return;
		queued = latest;
	}
}
