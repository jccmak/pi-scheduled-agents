/**
 * What scheduled agents can do to a vault, independent of Obsidian. The plugin
 * implements it with Obsidian's Vault/MetadataCache/FileManager APIs; tests use a
 * plain-files implementation (src/agents/nodeVault.ts).
 */

export interface NoteInfo {
	path: string;
	mtime: number;
	ctime: number;
	size: number;
}

export interface NoteMeta {
	frontmatter: Record<string, unknown>;
	tags: string[];
	aliases: string[];
	headings: string[];
	/** Resolved vault paths of outgoing links (unresolved links keep their link text). */
	links: string[];
}

export interface VaultAccess {
	/** All markdown notes. */
	notes(): NoteInfo[];
	/** All folder paths ("" is the root). Walks the whole vault: prefer `children` for one folder. */
	folders(): string[];
	/** Direct child folder paths of `folder` ("" is the root). Empty when it doesn't exist. */
	children(folder: string): string[];
	/** Direct child folder paths, dot-folders included (Obsidian's index leaves them out; this reads the disk). */
	listFolders(folder: string): Promise<string[]>;
	/** Direct child files, including dot-files. */
	listFiles(folder: string): Promise<string[]>;
	/** Strict variants for destructive ownership checks: only ENOENT becomes an empty list. */
	listFoldersStrict(folder: string): Promise<string[]>;
	listFilesStrict(folder: string): Promise<string[]>;
	/** Disk presence including dot-folders excluded from Obsidian's index. */
	diskType(path: string): Promise<"file" | "folder" | null>;
	stat(path: string): NoteInfo | null;
	isFolder(path: string): boolean;
	read(path: string): Promise<string>;
	meta(path: string): NoteMeta;
	backlinks(path: string): string[];
	/** Resolve link text (as in [[link]]) from a note to a vault path. */
	resolveLink(link: string, from: string): string | null;
	/**
	 * Create or overwrite a note, creating parent folders. With `expectedHash`, the write
	 * happens only if the current content has that sha256 (or, for a missing note, never):
	 * otherwise it throws a ContentChangedError and nothing is written.
	 */
	write(path: string, content: string, expectedHash?: string, beforeMutation?: () => Promise<void>): Promise<void>;
	/** Create a new note, creating parent folders. Throws AlreadyExistsError if anything is already at `path`; never overwrites. */
	create(path: string, content: string, beforeMutation?: () => Promise<void>): Promise<void>;
	/** Rename/move a file; the Obsidian implementation updates links. */
	/** Move only when the source still has expectedHash (when supplied) and destination is free. */
	move(from: string, to: string, expectedHash?: string, updateLinks?: boolean, beforeMutation?: () => Promise<void>): Promise<void>;
	/** Move a plugin-owned folder without indexing its contents as visible notes. Destination must be free. */
	moveFolder(from: string, to: string): Promise<void>;
	/** Create exactly one empty folder. Parent folders may be created as needed. */
	createFolder(path: string): Promise<void>;
	/** Remove a folder only if it is still empty. */
	removeEmptyFolder(path: string): Promise<void>;
	/** Write/read a dot-file that Obsidian doesn't index (manifests). */
	writeHidden(path: string, content: string): Promise<void>;
	readHidden(path: string): Promise<string | null>;
	/** Rename a dot-file, replacing the destination if it exists. */
	renameHidden(from: string, to: string): Promise<void>;
	/** Remove a file or folder (to trash where supported; hidden paths are deleted outright). */
	remove(path: string): Promise<void>;
}

/** Thrown by `write` with an `expectedHash` when the note no longer has that content. */
export class ContentChangedError extends Error {
	constructor(readonly path: string) {
		super(`${path} changed before it could be written.`);
		this.name = "ContentChangedError";
	}
}

/** True for a ContentChangedError, including one that came back through Obsidian's wrappers. */
export function isContentChanged(e: unknown): boolean {
	return (e as { name?: unknown } | null)?.name === "ContentChangedError";
}

/** Thrown by `create` when a note or folder is already at the path. */
export class AlreadyExistsError extends Error {
	constructor(readonly path: string) {
		super(`${path} already exists.`);
		this.name = "AlreadyExistsError";
	}
}

/** A final authorization check refused a mutation after preparation. */
export class MutationBlockedError extends Error {
	constructor(readonly reason: string) { super(reason); this.name = "MutationBlockedError"; }
}

/** True for an AlreadyExistsError, including one that came back through Obsidian's wrappers. */
export function isAlreadyExists(e: unknown): boolean {
	return (e as { name?: unknown } | null)?.name === "AlreadyExistsError";
}

/**
 * Turn a path from the model into the vault path Obsidian would open. Mirrors
 * Obsidian's normalizePath (no-break spaces become spaces, NFC) and Windows file
 * names (trailing dots and spaces are dropped), and resolves "." and "..", so the
 * policy checks the same path the vault opens.
 */
export function normalizeVaultPath(p: string): string {
	const s = String(p ?? "")
		.normalize("NFC")
		.replace(/[  ]/g, " ")
		.replace(/\\/g, "/")
		.replace(/^\[\[|\]\]$/g, "")
		.trim();
	const out: string[] = [];
	for (const raw of s.split("/")) {
		if (raw === "" || raw === ".") continue;
		// Leading ".." can't escape the vault; drop it and let the policy judge what remains.
		if (raw === "..") {
			out.pop();
			continue;
		}
		out.push(raw.replace(/[. ]+$/, "") || raw);
	}
	return out.join("/");
}
