import * as fs from "fs";
import { App, DataAdapter, getAllTags, normalizePath, TFile, TFolder } from "obsidian";
import { sha256 } from "./staging";
import { AlreadyExistsError, ContentChangedError, NoteInfo, NoteMeta, normalizeVaultPath, VaultAccess } from "./vaultAccess";

/** The desktop adapter also has getFullPath (FileSystemAdapter); checked by shape, so tests without the Obsidian runtime still load this file. */
type AdapterWithPaths = DataAdapter & { getFullPath?: (p: string) => string };

/** Windows locks a file briefly (antivirus, indexer) and fails a rename with these codes: retry after each delay, then give up. */
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_RETRY_DELAYS_MS = [50, 100, 200];

/** VaultAccess backed by Obsidian's Vault, MetadataCache and FileManager. */
export class ObsidianVault implements VaultAccess {
	constructor(
		private app: App,
		/** Paths link resolution must skip (the agents folder, dot-folders). */
		private hidden: (p: string) => boolean = (p) => p.split("/").some((seg) => seg.startsWith(".")),
	) {}

	private file(p: string): TFile | null {
		const f = this.app.vault.getAbstractFileByPath(normalizePath(normalizeVaultPath(p)));
		return f instanceof TFile ? f : null;
	}

	notes(): NoteInfo[] {
		return this.app.vault.getMarkdownFiles().map((f) => ({ path: f.path, mtime: f.stat.mtime, ctime: f.stat.ctime, size: f.stat.size }));
	}

	folders(): string[] {
		return this.app.vault
			.getAllLoadedFiles()
			.filter((f): f is TFolder => f instanceof TFolder)
			.map((f) => (f.isRoot() ? "" : f.path));
	}

	children(folder: string): string[] {
		const p = normalizePath(normalizeVaultPath(folder));
		const f = p ? this.app.vault.getFolderByPath(p) ?? this.app.vault.getAbstractFileByPath(p) : this.app.vault.getRoot();
		return f instanceof TFolder ? f.children.filter((c): c is TFolder => c instanceof TFolder).map((c) => c.path) : [];
	}

	stat(p: string): NoteInfo | null {
		const f = this.file(p);
		return f ? { path: f.path, mtime: f.stat.mtime, ctime: f.stat.ctime, size: f.stat.size } : null;
	}

	isFolder(p: string): boolean {
		const n = normalizeVaultPath(p);
		return !n || this.app.vault.getAbstractFileByPath(normalizePath(n)) instanceof TFolder;
	}

	async read(p: string): Promise<string> {
		const f = this.file(p);
		if (!f) throw new Error(`No note "${p}".`);
		return this.app.vault.cachedRead(f);
	}

	meta(p: string): NoteMeta {
		const f = this.file(p);
		const cache = f ? this.app.metadataCache.getFileCache(f) : null;
		const fm = (cache?.frontmatter ?? {}) as Record<string, unknown>;
		const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? [v] : []);
		const resolved = f ? Object.keys(this.app.metadataCache.resolvedLinks[f.path] ?? {}) : [];
		const unresolved = f ? Object.keys(this.app.metadataCache.unresolvedLinks[f.path] ?? {}) : [];
		return {
			frontmatter: fm,
			tags: cache ? [...new Set(getAllTags(cache) ?? [])] : [],
			aliases: list(fm.aliases ?? fm.alias),
			headings: (cache?.headings ?? []).map((h) => h.heading),
			links: [...resolved, ...unresolved],
		};
	}

	backlinks(p: string): string[] {
		const target = normalizeVaultPath(p);
		return Object.entries(this.app.metadataCache.resolvedLinks)
			.filter(([src, dests]) => src !== target && dests[target])
			.map(([src]) => src);
	}

	resolveLink(link: string, from: string): string | null {
		const first = this.app.metadataCache.getFirstLinkpathDest(normalizeVaultPath(link), from);
		if (first && first.extension === "md" && !this.hidden(first.path)) return first.path;
		// The best match is hidden or not a note: fall back to a visible note with the same name.
		const base = normalizeVaultPath(link).split("/").pop()!.replace(/\.md$/i, "").toLowerCase();
		const hit = this.app.vault
			.getMarkdownFiles()
			.filter((f) => !this.hidden(f.path) && f.basename.toLowerCase() === base)
			.sort((a, b) => a.path.localeCompare(b.path))[0];
		return hit?.path ?? null;
	}

	private async ensureFolder(folder: string, beforeMutation?: () => Promise<void>): Promise<void> {
		const parts = normalizeVaultPath(folder).split("/").filter(Boolean);
		let cur = "";
		for (const part of parts) {
			cur = cur ? `${cur}/${part}` : part;
			if (this.app.vault.getAbstractFileByPath(cur)) continue;
			await beforeMutation?.();
			try {
				await this.app.vault.createFolder(cur);
			} catch (e) {
				// Another write may have created the folder first; that's fine.
				if (!this.app.vault.getAbstractFileByPath(cur)) throw e;
			}
		}
	}

	async write(p: string, content: string, expectedHash?: string, beforeMutation?: () => Promise<void>): Promise<void> {
		const path = normalizePath(normalizeVaultPath(p));
		const f = this.file(path);
		if (f) {
			await beforeMutation?.();
			// The check runs inside process(), on the content Obsidian just read from disk.
			await this.app.vault.process(f, (data) => {
				if (expectedHash !== undefined && sha256(data) !== expectedHash) throw new ContentChangedError(path);
				return content;
			});
			return;
		}
		if (expectedHash !== undefined) throw new ContentChangedError(path);
		if (path.includes("/")) await this.ensureFolder(path.slice(0, path.lastIndexOf("/")));
		await beforeMutation?.();
		await this.app.vault.create(path, content);
	}

	async create(p: string, content: string, beforeMutation?: () => Promise<void>): Promise<void> {
		const path = normalizePath(normalizeVaultPath(p));
		if (this.app.vault.getAbstractFileByPath(path)) throw new AlreadyExistsError(path);
		await beforeMutation?.();
		if (path.includes("/")) await this.ensureFolder(path.slice(0, path.lastIndexOf("/")), beforeMutation);
		await beforeMutation?.();
		try {
			await this.app.vault.create(path, content);
		} catch (e) {
			// Something may have appeared between the check and the create: Obsidian throws for an existing file.
			// On a case-insensitive file system a case variant ("notes/A.md" for "notes/a.md") is the same file, and the index check misses it.
			if (this.app.vault.getAbstractFileByPath(path) || (await this.existsAnyCase(path))) throw new AlreadyExistsError(path);
			throw e;
		}
	}

	/** True when `path` exists on disk, or a file or folder whose name differs only in letter case does. */
	private async existsAnyCase(path: string): Promise<boolean> {
		const adapter = this.app.vault.adapter;
		try {
			if (await adapter.exists(path)) return true;
			const i = path.lastIndexOf("/");
			const name = path.slice(i + 1).toLowerCase();
			const listing = await adapter.list(i < 0 ? "/" : path.slice(0, i));
			return [...listing.files, ...listing.folders].some((p) => (p.split("/").pop() ?? "").toLowerCase() === name);
		} catch {
			return false;
		}
	}

	async listFolders(folder: string): Promise<string[]> {
		// The adapter lists what's on disk, so dot-folders (which Obsidian doesn't index) show up too.
		const p = normalizePath(normalizeVaultPath(folder));
		try {
			return (await this.app.vault.adapter.list(p || "/")).folders;
		} catch {
			return [];
		}
	}

	async listFiles(folder: string): Promise<string[]> {
		const p = normalizePath(normalizeVaultPath(folder));
		try { return (await this.app.vault.adapter.list(p || "/")).files; } catch { return []; }
	}

	async listFoldersStrict(folder: string): Promise<string[]> {
		const p = normalizePath(normalizeVaultPath(folder));
		const type = await this.diskType(p);
		if (type === null) return [];
		if (type !== "folder") throw new Error(`Expected folder "${p}".`);
		return (await this.app.vault.adapter.list(p || "/")).folders;
	}

	async listFilesStrict(folder: string): Promise<string[]> {
		const p = normalizePath(normalizeVaultPath(folder));
		const type = await this.diskType(p);
		if (type === null) return [];
		if (type !== "folder") throw new Error(`Expected folder "${p}".`);
		return (await this.app.vault.adapter.list(p || "/")).files;
	}

	async diskType(p: string): Promise<"file" | "folder" | null> {
		const result = await this.app.vault.adapter.stat(normalizePath(normalizeVaultPath(p)));
		return result?.type === "folder" ? "folder" : result?.type === "file" ? "file" : null;
	}

	async move(from: string, to: string, expectedHash?: string, updateLinks = true, beforeMutation?: () => Promise<void>): Promise<void> {
		const f = this.file(from);
		if (!f) throw new Error(`No note "${from}".`);
		const dest = normalizePath(normalizeVaultPath(to));
		if (this.file(dest) || this.app.vault.getAbstractFileByPath(dest) || await this.existsAnyCase(dest)) throw new AlreadyExistsError(normalizeVaultPath(dest));
		await beforeMutation?.();
		if (dest.includes("/")) await this.ensureFolder(dest.slice(0, dest.lastIndexOf("/")));
		await beforeMutation?.();
		if (this.file(dest) || this.app.vault.getAbstractFileByPath(dest) || await this.existsAnyCase(dest)) throw new AlreadyExistsError(normalizeVaultPath(dest));
		if (f.path !== normalizePath(normalizeVaultPath(from)) || (expectedHash && sha256(await this.app.vault.read(f)) !== expectedHash)) throw new ContentChangedError(normalizeVaultPath(from));
		if (updateLinks) await this.app.fileManager.renameFile(f, dest);
		else await this.app.vault.rename(f, dest);
	}

	async moveFolder(from: string, to: string): Promise<void> {
		const src = normalizePath(normalizeVaultPath(from));
		const dest = normalizePath(normalizeVaultPath(to));
		const adapter = this.app.vault.adapter as AdapterWithPaths;
		if (!(await adapter.exists(src))) throw new Error(`No folder "${from}".`);
		if (await adapter.exists(dest)) throw new AlreadyExistsError(dest);
		let cur = "";
		for (const part of dest.split("/").slice(0, -1)) {
			cur = cur ? `${cur}/${part}` : part;
			if (await adapter.exists(cur)) continue;
			try { await adapter.mkdir(cur); } catch (e) { if (!(await adapter.exists(cur))) throw e; }
		}
		if (typeof adapter.getFullPath === "function") await fs.promises.rename(adapter.getFullPath(src), adapter.getFullPath(dest));
		else await adapter.rename(src, dest);
	}

	async createFolder(p: string, beforeMutation?: () => Promise<void>): Promise<void> {
		const path = normalizePath(normalizeVaultPath(p));
		if (await this.diskType(path) !== null) throw new AlreadyExistsError(path);
		const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
		if (parent) await this.ensureFolder(parent, beforeMutation);
		await beforeMutation?.();
		try { await this.app.vault.createFolder(path); }
		catch (e) { if (await this.diskType(path) !== null) throw new AlreadyExistsError(path); throw e; }
	}

	async removeEmptyFolder(p: string): Promise<void> {
		const path = normalizePath(normalizeVaultPath(p));
		const type = await this.diskType(path);
		if (type !== "folder") throw new ContentChangedError(path);
		const contents = await this.app.vault.adapter.list(path);
		if (contents.files.length || contents.folders.length) throw new ContentChangedError(path);
		await this.app.vault.adapter.rmdir(path, false);
	}

	async writeHidden(p: string, content: string): Promise<void> {
		const path = normalizePath(normalizeVaultPath(p));
		// Create every missing folder level, not just the last one.
		let cur = "";
		for (const part of path.split("/").slice(0, -1)) {
			cur = cur ? `${cur}/${part}` : part;
			if (await this.app.vault.adapter.exists(cur)) continue;
			try {
				await this.app.vault.adapter.mkdir(cur);
			} catch (e) {
				if (!(await this.app.vault.adapter.exists(cur))) throw e;
			}
		}
		await this.app.vault.adapter.write(path, content);
	}

	async readHidden(p: string): Promise<string | null> {
		const path = normalizePath(normalizeVaultPath(p));
		const adapter = this.app.vault.adapter;
		try {
			return await adapter.read(path);
		} catch (e) {
			// Missing is normal (the file may have been renamed between a check and the read); anything else is a real error.
			if (await adapter.exists(path)) throw e;
			return null;
		}
	}

	async renameHidden(from: string, to: string): Promise<void> {
		const src = normalizePath(normalizeVaultPath(from));
		const dest = normalizePath(normalizeVaultPath(to));
		const adapter = this.app.vault.adapter as AdapterWithPaths;
		if (typeof adapter.getFullPath === "function") {
			// Node's rename replaces an existing destination in one step (MoveFileEx on Windows, rename(2) on POSIX).
			// Windows antivirus and indexers can hold a file for a moment: retry those errors before failing.
			for (let attempt = 0; ; attempt++) {
				try {
					await fs.promises.rename(adapter.getFullPath(src), adapter.getFullPath(dest));
					return;
				} catch (e) {
					const code = (e as NodeJS.ErrnoException).code;
					if (attempt >= RENAME_RETRY_DELAYS_MS.length || !code || !RENAME_RETRY_CODES.has(code)) throw e;
					await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_DELAYS_MS[attempt]));
				}
			}
		}
		try {
			await adapter.rename(src, dest);
		} catch (e) {
			// Some adapters refuse to rename over an existing file: clear the destination and retry once.
			if (!(await adapter.exists(dest))) throw e;
			await adapter.remove(dest);
			await adapter.rename(src, dest);
		}
	}

	async remove(p: string): Promise<void> {
		const path = normalizePath(normalizeVaultPath(p));
		const f = this.app.vault.getAbstractFileByPath(path);
		if (f) {
			await this.app.fileManager.trashFile(f);
			return;
		}
		// Hidden paths (undo snapshots) aren't in Obsidian's file index: delete them through the adapter.
		const stat = await this.app.vault.adapter.stat(path);
		if (!stat) return;
		if (stat.type === "folder") await this.app.vault.adapter.rmdir(path, true);
		else await this.app.vault.adapter.remove(path);
	}
}
