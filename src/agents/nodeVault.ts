import * as fs from "fs";
import * as path from "path";
import { splitFrontmatter } from "./agentFile";
import { AlreadyExistsError, ContentChangedError, NoteInfo, NoteMeta, normalizeVaultPath, VaultAccess } from "./vaultAccess";
import { sha256 } from "./staging";

/**
 * Plain-files VaultAccess for tests and headless runs (no Obsidian). Mirrors what
 * Obsidian's index provides closely enough: frontmatter, tags, aliases, headings,
 * [[links]] resolved by path or note name, and backlinks.
 */
export class NodeVault implements VaultAccess {
	constructor(
		readonly root: string,
		private parseYaml: (y: string) => unknown,
		/** Paths link resolution must skip (the agents folder, dot-folders). */
		private hidden: (p: string) => boolean = (p) => p.split("/").some((seg) => seg.startsWith(".")),
	) {}

	private abs(p: string): string {
		return path.join(this.root, ...normalizeVaultPath(p).split("/"));
	}

	private walk(dir = "", out: { files: string[]; dirs: string[] } = { files: [], dirs: [""] }) {
		for (const e of fs.readdirSync(this.abs(dir), { withFileTypes: true })) {
			const rel = dir ? `${dir}/${e.name}` : e.name;
			if (e.isDirectory()) {
				out.dirs.push(rel);
				this.walk(rel, out);
			} else out.files.push(rel);
		}
		return out;
	}

	notes(): NoteInfo[] {
		return this.walk()
			.files.filter((f) => f.toLowerCase().endsWith(".md"))
			.map((f) => this.stat(f)!)
			.filter(Boolean);
	}

	folders(): string[] {
		return this.walk().dirs;
	}

	children(folder: string): string[] {
		const base = normalizeVaultPath(folder);
		try {
			return fs
				.readdirSync(this.abs(base), { withFileTypes: true })
				.filter((e) => e.isDirectory())
				.map((e) => (base ? `${base}/${e.name}` : e.name));
		} catch {
			return [];
		}
	}

	async listFolders(folder: string): Promise<string[]> {
		return this.children(folder);
	}

	async listFiles(folder: string): Promise<string[]> {
		const base = normalizeVaultPath(folder);
		try { return fs.readdirSync(this.abs(base), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => base ? `${base}/${e.name}` : e.name); }
		catch { return []; }
	}

	async listFoldersStrict(folder: string): Promise<string[]> {
		const base = normalizeVaultPath(folder);
		try { return fs.readdirSync(this.abs(base), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => base ? `${base}/${e.name}` : e.name); }
		catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
	}

	async listFilesStrict(folder: string): Promise<string[]> {
		const base = normalizeVaultPath(folder);
		try { return fs.readdirSync(this.abs(base), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => base ? `${base}/${e.name}` : e.name); }
		catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
	}

	async diskType(p: string): Promise<"file" | "folder" | null> {
		try { const s = fs.statSync(this.abs(p)); return s.isDirectory() ? "folder" : s.isFile() ? "file" : null; }
		catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
	}

	stat(p: string): NoteInfo | null {
		try {
			const s = fs.statSync(this.abs(p));
			return s.isFile() ? { path: normalizeVaultPath(p), mtime: s.mtimeMs, ctime: s.birthtimeMs || s.ctimeMs, size: s.size } : null;
		} catch {
			return null;
		}
	}

	isFolder(p: string): boolean {
		try {
			return fs.statSync(this.abs(p)).isDirectory();
		} catch {
			return false;
		}
	}

	async read(p: string): Promise<string> {
		return fs.readFileSync(this.abs(p), "utf8");
	}

	meta(p: string): NoteMeta {
		let text = "";
		try {
			text = fs.readFileSync(this.abs(p), "utf8");
		} catch {
			/* missing */
		}
		const { yaml, body } = splitFrontmatter(text);
		let fm: Record<string, unknown> = {};
		try {
			const parsed = yaml ? this.parseYaml(yaml) : {};
			if (parsed && typeof parsed === "object") fm = parsed as Record<string, unknown>;
		} catch {
			/* bad yaml */
		}
		const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? [v] : []);
		const tags = new Set<string>(list(fm.tags).map((t) => `#${t.replace(/^#/, "")}`));
		for (const m of body.matchAll(/(?:^|\s)#([A-Za-z][\w/-]*)/g)) tags.add(`#${m[1]}`);
		const headings = [...body.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => m[1].trim());
		const links = [...text.matchAll(/!?\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g)].map((m) => this.resolveLink(m[1].trim(), p) ?? m[1].trim());
		return { frontmatter: fm, tags: [...tags], aliases: list(fm.aliases ?? fm.alias), headings, links: [...new Set(links)] };
	}

	backlinks(p: string): string[] {
		const target = normalizeVaultPath(p);
		return this.notes()
			.map((n) => n.path)
			.filter((n) => n !== target && this.meta(n).links.includes(target));
	}

	resolveLink(link: string, _from: string): string | null {
		const l = normalizeVaultPath(link).replace(/\.md$/i, "");
		const notes = this.notes()
			.map((n) => n.path)
			.filter((n) => !this.hidden(n));
		return notes.find((n) => n.replace(/\.md$/i, "").toLowerCase() === l.toLowerCase()) ?? notes.find((n) => n.split("/").pop()!.replace(/\.md$/i, "").toLowerCase() === l.split("/").pop()!.toLowerCase()) ?? null;
	}

	async write(p: string, content: string, expectedHash?: string, beforeMutation?: () => Promise<void>): Promise<void> {
		if (expectedHash !== undefined) {
			// Checked before writing; a missing note never matches a hash.
			const current = await this.readHidden(p);
			if (current === null || sha256(current) !== expectedHash) throw new ContentChangedError(normalizeVaultPath(p));
		}
		fs.mkdirSync(path.dirname(this.abs(p)), { recursive: true });
		await beforeMutation?.();
		if (expectedHash !== undefined) {
			const current = await this.readHidden(p);
			if (current === null || sha256(current) !== expectedHash) throw new ContentChangedError(normalizeVaultPath(p));
		}
		fs.writeFileSync(this.abs(p), content);
	}

	async create(p: string, content: string, beforeMutation?: () => Promise<void>): Promise<void> {
		await beforeMutation?.();
		fs.mkdirSync(path.dirname(this.abs(p)), { recursive: true });
		try {
			// "wx": fails with EEXIST when anything (note or folder) is already at the path.
			fs.writeFileSync(this.abs(p), content, { flag: "wx" });
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new AlreadyExistsError(normalizeVaultPath(p));
			throw e;
		}
	}

	async move(from: string, to: string, expectedHash?: string, _updateLinks = true, beforeMutation?: () => Promise<void>): Promise<void> {
		if (this.stat(to) || this.isFolder(to)) throw new AlreadyExistsError(normalizeVaultPath(to));
		await beforeMutation?.();
		if (this.stat(to) || this.isFolder(to)) throw new AlreadyExistsError(normalizeVaultPath(to));
		if (expectedHash && sha256(await this.read(from)) !== expectedHash) throw new ContentChangedError(normalizeVaultPath(from));
		fs.mkdirSync(path.dirname(this.abs(to)), { recursive: true });
		fs.renameSync(this.abs(from), this.abs(to));
	}

	async moveFolder(from: string, to: string): Promise<void> {
		if (!this.isFolder(from)) throw new Error(`No folder "${from}".`);
		if (this.isFolder(to) || this.stat(to)) throw new AlreadyExistsError(normalizeVaultPath(to));
		fs.mkdirSync(path.dirname(this.abs(to)), { recursive: true });
		fs.renameSync(this.abs(from), this.abs(to));
	}

	async createFolder(p: string): Promise<void> {
		if (await this.diskType(p) !== null) throw new AlreadyExistsError(normalizeVaultPath(p));
		fs.mkdirSync(path.dirname(this.abs(p)), { recursive: true });
		try { fs.mkdirSync(this.abs(p)); }
		catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new AlreadyExistsError(normalizeVaultPath(p)); throw e; }
	}

	async removeEmptyFolder(p: string): Promise<void> {
		try { fs.rmdirSync(this.abs(p)); }
		catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new ContentChangedError(normalizeVaultPath(p));
			if ((e as NodeJS.ErrnoException).code === "ENOTEMPTY" || (e as NodeJS.ErrnoException).code === "EEXIST") throw new ContentChangedError(normalizeVaultPath(p));
			throw e;
		}
	}

	async writeHidden(p: string, content: string): Promise<void> {
		await this.write(p, content);
	}

	async readHidden(p: string): Promise<string | null> {
		try {
			return fs.readFileSync(this.abs(p), "utf8");
		} catch (e) {
			// Missing is a normal answer (a run whose file was just renamed away); anything else is a real error.
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw e;
		}
	}

	async renameHidden(from: string, to: string): Promise<void> {
		// fs.renameSync replaces an existing destination on every platform Node supports.
		fs.renameSync(this.abs(from), this.abs(to));
	}

	async remove(p: string): Promise<void> {
		fs.rmSync(this.abs(p), { recursive: true, force: true });
	}
}
