import { canWrite, isAlwaysHidden, type RunPolicy } from "./policy";
import { normalizeVaultPath } from "./vaultAccess";
import { folderList } from "./agentFile";

/** Bound persisted diagnostics and ignore paths that cannot be vault paths. */
export function blockedWritePaths(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return [...new Set(value.filter((path): path is string => typeof path === "string" && path.length > 0 && path.length <= 500
		&& !/[:\\\r\n]/.test(path) && normalizeVaultPath(path) === path))].slice(0, 16);
}

/** Older runs can describe a denial without calling a tool. Use only explicitly named read folders as candidates. */
export function legacyWriteBlockers(summary: string, readFolders: readonly string[]): string[] {
	const known = new Map(readFolders.map((folder) => [folder.toLowerCase(), folder]));
	const reported = summary.replace(/[*`]/g, "").matchAll(/(?:\bcannot|\bcan['’]t|\black permission to|\bnot allowed to)\s+(?:propose\s+)?(?:write|writing)\s+(?:to|in)\s+([^\r\n.;]{1,150}?)\/(?=[\s.,;:!?)]|$)/gi);
	return blockedWritePaths([...reported].map((match) => known.get(match[1].trim().toLowerCase())));
}

export function findWriteBlocker(paths: string[], policy: RunPolicy, withWriteFolder: (folder: string) => RunPolicy): { path: string; suggestedFolder?: string } | undefined {
	const path = paths.find((candidate) => !isAlwaysHidden(candidate, policy) && !canWrite(candidate, policy));
	if (!path) return;
	const folder = /\.md$/i.test(path) ? path.slice(0, Math.max(0, path.lastIndexOf("/"))) : path;
	const errors: string[] = [];
	const parsed = folderList("writes", [folder], errors);
	return { path, ...(folder && !errors.length && parsed?.[0] === folder && canWrite(path, withWriteFolder(folder)) ? { suggestedFolder: folder } : {}) };
}
