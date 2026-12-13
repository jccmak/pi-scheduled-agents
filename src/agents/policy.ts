import { normalizeVaultPath } from "./vaultAccess";

/**
 * Per-run permissions for a scheduled agent. Every native tool call is checked here
 * by the plugin (not by the model), so an agent can't reach outside its folders.
 */
export interface RunPolicy {
	/** Readable folders; null = whole vault. */
	reads: string[] | null;
	/** Folders where changes may be proposed. */
	writes: string[];
	/** Folder prefixes or globs never readable; not writable except the declared output. */
	exclude: string[];
	/** Always hidden: the agents folder (configs + staging), app and temp folders. */
	hidden: string[];
	/** The agent's declared output note (expanded). Always writable, even inside exclude, never inside hidden. */
	output?: string;
	/** Vault-wide denials are absolute, including for a declared output. */
	denied?: string[];
}

export interface VaultAgentPermissions {
	readFolders: string[] | null;
	writeFolders: string[] | null;
	blockedPaths: string[];
}

function intersectScopes(requested: string[] | null, allowed: string[] | null): string[] | null {
	if (requested === null) return allowed === null ? null : [...allowed];
	if (allowed === null) return [...requested];
	const out = new Set<string>();
	for (const r of requested) for (const a of allowed) {
		if (underFolder(r, a)) out.add(normalizeVaultPath(r));
		else if (underFolder(a, r)) out.add(normalizeVaultPath(a));
	}
	return [...out];
}

/** Apply vault-wide scope limits to a requested agent policy. */
export function effectiveRunPolicy(requested: RunPolicy, global: VaultAgentPermissions): RunPolicy {
	const outputAllowed = !requested.output || ((global.writeFolders === null || global.writeFolders.some((folder) => underFolder(requested.output!, folder))) && !matchesAny(normalizeVaultPath(requested.output), global.blockedPaths, true));
	return {
		...requested,
		reads: intersectScopes(requested.reads, global.readFolders),
		writes: intersectScopes(requested.writes, global.writeFolders) ?? [],
		output: outputAllowed ? requested.output : undefined,
		denied: [...(requested.denied ?? []), ...global.blockedPaths],
	};
}

/** A summary can carry any information from its source scope, so require the receiver to read every source folder. */
export function pipelineHandoffAllowed(source: RunPolicy, receiving: RunPolicy, paths: string[] = [], sourceInputs: string[] = [], receivingInputs: string[] = []): boolean {
	if (source.reads === null ? receiving.reads !== null : receiving.reads !== null && !source.reads.every((folder) => receiving.reads!.some((allowed) => underFolder(folder, allowed)))) return false;
	const sourceDenials = [...source.exclude, ...(source.denied ?? [])].map((p) => normalizeVaultPath(p).toLowerCase());
	if ([...receiving.exclude, ...(receiving.denied ?? [])].some((p) => !sourceDenials.includes(normalizeVaultPath(p).toLowerCase()))) return false;
	const linked = new Set(receivingInputs.map((p) => normalizeVaultPath(p).toLowerCase()));
	return sourceInputs.every((p) => canRead(p, receiving) || linked.has(normalizeVaultPath(p).toLowerCase())) && paths.every((p) => canWrite(p, source) && canRead(p, receiving));
}

function globToRegExp(glob: string): RegExp {
	const re = glob
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*\*/g, "\u0000")
		.replace(/\*/g, "[^/]*")
		.replace(/\?/g, "[^/]")
		.replace(/\u0000/g, ".*");
	// A pattern without "/" matches the file name anywhere.
	return glob.includes("/") ? new RegExp(`^${re}$`, "i") : new RegExp(`(^|/)${re}$`, "i");
}

function underFolder(path: string, folder: string): boolean {
	const f = normalizeVaultPath(folder);
	if (!f) return true;
	return path.toLowerCase() === f.toLowerCase() || path.toLowerCase().startsWith(f.toLowerCase() + "/");
}

/** A plain entry also names a note: "Passwords" covers "Passwords.md", "Folder/Passwords" covers "Folder/Passwords.md". Exclude only, not hidden. */
function isNoteNamed(path: string, entry: string): boolean {
	const f = normalizeVaultPath(entry);
	return !!f && path.toLowerCase() === `${f}.md`.toLowerCase();
}

export function matchesAny(path: string, patterns: string[], noteNames = false): boolean {
	const parts = path.split("/");
	return patterns.some((p) => {
		if (!/[*?]/.test(p)) return underFolder(path, p) || (noteNames && isNoteNamed(path, p));
		// A glob also covers folder contents: "Journal*" matches "Journal 2024/x.md" via its folder.
		const re = globToRegExp(normalizeVaultPath(p));
		return parts.some((_, i) => re.test(parts.slice(0, i + 1).join("/")));
	});
}

/** Dot-folders and the always-hidden folders (agents folder, app and temp folders). Not even the output may bypass these. */
export function isAlwaysHidden(path: string, policy: RunPolicy): boolean {
	const p = normalizeVaultPath(path);
	return p.split("/").some((seg) => seg.startsWith(".")) || matchesAny(p, policy.hidden);
}

export function isHidden(path: string, policy: RunPolicy): boolean {
	const p = normalizeVaultPath(path);
	return isAlwaysHidden(p, policy) || matchesAny(p, policy.exclude, true) || matchesAny(p, policy.denied ?? [], true);
}

export function canRead(path: string, policy: RunPolicy): boolean {
	const p = normalizeVaultPath(path);
	if (isHidden(p, policy)) return false;
	return policy.reads === null || policy.reads.some((f) => underFolder(p, f));
}

/** Linked instruction notes may bypass the agent-folder hide rule, but never vault-wide read limits or denials. */
export function canReadLinkedInstruction(path: string, global: VaultAgentPermissions): boolean {
	return canRead(path, { reads: global.readFolders, writes: [], exclude: [], hidden: [], denied: global.blockedPaths });
}

/** A folder is listable if it's readable or leads to a readable folder. */
export function canList(folder: string, policy: RunPolicy): boolean {
	const p = normalizeVaultPath(folder);
	if (p && isHidden(p, policy)) return false;
	if (policy.reads === null) return true;
	return policy.reads.some((f) => underFolder(p, f) || underFolder(normalizeVaultPath(f), p));
}

/**
 * Order: always-hidden refuses; the declared output is writable even inside `exclude` (exclude
 * stops the agent reading old notes, not writing its own output); other excluded paths refuse;
 * then the writes folders.
 */
export function canWrite(path: string, policy: RunPolicy): boolean {
	const p = normalizeVaultPath(path);
	if (isAlwaysHidden(p, policy)) return false;
	if (matchesAny(p, policy.denied ?? [], true)) return false;
	if (policy.output && p.toLowerCase() === normalizeVaultPath(policy.output).toLowerCase()) return true;
	if (matchesAny(p, policy.exclude, true)) return false;
	return policy.writes.some((f) => underFolder(p, f));
}

/** Remove only the agent-folder entry added by policyFor; separately protected
 * folders with the same path must stay hidden for linked instructions. */
export function policyWithoutAgentFolder(policy: RunPolicy, agentsFolder: string): RunPolicy {
	const agents = normalizeVaultPath(agentsFolder).toLowerCase();
	const hidden = [...policy.hidden];
	const index = hidden.findIndex((entry) => normalizeVaultPath(entry).toLowerCase() === agents);
	if (index >= 0) hidden.splice(index, 1);
	return { ...policy, hidden };
}

/** Stable approval identity includes hidden paths that describePolicy omits. */
export function approvalPolicyIdentity(policy: RunPolicy): string {
	const hidden = [...new Set(policy.hidden.map((entry) => normalizeVaultPath(entry).toLowerCase()))].sort();
	return JSON.stringify({ description: describePolicy(policy), hidden });
}

/** The prompt's account of the policy. Exclude entries that cover the declared output are left out (the output is writable). */
export function describePolicy(policy: RunPolicy): string {
	const reads = policy.reads === null ? "the whole vault" : policy.reads.map((f) => `${f}/`).join(", ");
	const out = policy.output;
	const excl = [...policy.exclude.filter((e) => !(out && matchesAny(normalizeVaultPath(out), [e], true))), ...(policy.denied ?? [])];
	const sentences = [`You can read ${reads}.`];
	if (policy.writes.length) {
		const writes = policy.writes.includes("") ? "the whole vault" : policy.writes.map((f) => `${f}/`).join(", ");
		sentences.push(`You can propose changes in ${writes}${out ? ` and create ${out}` : ""}.`);
	} else sentences.push(out ? `You can create ${out}.` : "You can't change existing notes.");
	if (excl.length) sentences.push(`Never touch: ${excl.join(", ")}.`);
	return sentences.join(" ");
}
