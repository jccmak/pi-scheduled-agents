import * as fs from "fs";
import * as path from "path";

/** pi session files for this vault, read straight from disk (RPC has no "list sessions"). */

export interface SessionSummary {
	file: string;
	title: string;
	named: boolean;
	mtime: number;
	messages: number;
}

/** pi's default per-cwd folder name: path separators and ':' become '-', wrapped in '--'. */
export function sessionDirName(cwd: string): string {
	return "--" + cwd.replace(/^[\\/]+/, "").replace(/[\\/:]/g, "-") + "--";
}

export function findSessionDir(agentDir: string, cwd: string, currentSessionFile?: string): string | null {
	if (currentSessionFile) return path.dirname(currentSessionFile);
	const root = path.join(agentDir, "sessions");
	const guess = path.join(root, sessionDirName(cwd));
	if (fs.existsSync(guess)) return guess;
	// Fall back to matching the cwd recorded in each folder's newest session header.
	let dirs: string[] = [];
	try {
		dirs = fs.readdirSync(root);
	} catch {
		return null;
	}
	const want = path.resolve(cwd).toLowerCase();
	for (const d of dirs) {
		const full = path.join(root, d);
		const file = fs.readdirSync(full).find((f) => f.endsWith(".jsonl"));
		if (!file) continue;
		const header = readHead(path.join(full, file), 4096).split("\n")[0];
		try {
			if (path.resolve(JSON.parse(header).cwd).toLowerCase() === want) return full;
		} catch {
			/* skip */
		}
	}
	return null;
}

function readHead(file: string, bytes: number): string {
	const fd = fs.openSync(file, "r");
	try {
		const buf = Buffer.alloc(bytes);
		const n = fs.readSync(fd, buf, 0, bytes, 0);
		return buf.subarray(0, n).toString("utf8");
	} finally {
		fs.closeSync(fd);
	}
}

const CONTEXT_PREFIX = /^<obsidian-context>[\s\S]*?<\/obsidian-context>\s*/;

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.filter((c: any) => c?.type === "text").map((c: any) => c.text).join(" ");
	return "";
}

export function listSessions(dir: string, limit = 200): SessionSummary[] {
	let files: string[];
	try {
		files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
	} catch {
		return [];
	}
	const out: SessionSummary[] = [];
	for (const f of files) {
		const file = path.join(dir, f);
		let stat: fs.Stats;
		try {
			stat = fs.statSync(file);
		} catch {
			continue;
		}
		// Titles: last session_info name wins; else first user message.
		let name: string | undefined;
		let firstUser: string | undefined;
		let messages = 0;
		const text = stat.size > 2_000_000 ? readHead(file, 2_000_000) : fs.readFileSync(file, "utf8");
		for (const line of text.split("\n")) {
			if (!line) continue;
			if (line.includes('"session_info"')) {
				try {
					const e = JSON.parse(line);
					if (e.type === "session_info") name = e.name || undefined;
				} catch {
					/* partial */
				}
			} else if (line.includes('"message"') && line.includes('"role":"user"')) {
				messages++;
				if (!firstUser) {
					try {
						const e = JSON.parse(line);
						firstUser = textOf(e.message?.content).replace(CONTEXT_PREFIX, "").trim();
					} catch {
						/* partial */
					}
				}
			}
		}
		if (!messages && !name) continue; // empty sessions aren't worth listing
		const title = name ?? (firstUser ? firstUser.split("\n")[0].slice(0, 80) : "Untitled chat");
		out.push({ file, title, named: !!name, mtime: stat.mtimeMs, messages });
	}
	return out.sort((a, b) => b.mtime - a.mtime).slice(0, limit);
}

export function relativeTime(ms: number): string {
	const s = Math.round((Date.now() - ms) / 1000);
	if (s < 60) return "just now";
	if (s < 3600) return `${Math.floor(s / 60)}m ago`;
	if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
	if (s < 86400 * 7) return `${Math.floor(s / 86400)}d ago`;
	return new Date(ms).toLocaleDateString();
}
