import { isDeepStrictEqual } from "node:util";
import { splitFrontmatter } from "./agentFile";

export type ChangePermission = "auto" | "review" | "blocked";
export type ChangeOperation = "create" | "folder" | "move" | "append" | "tags" | "title" | "overwrite" | "delete";
export type ChangePermissions = Partial<Record<ChangeOperation, ChangePermission>>;

export const DEFAULT_CHANGE_PERMISSIONS: Readonly<Record<ChangeOperation, ChangePermission>> = {
	create: "auto", folder: "auto", move: "auto", append: "auto", tags: "auto", title: "auto", overwrite: "review", delete: "blocked",
};

export const CHANGE_OPERATION_LABELS: Readonly<Record<ChangeOperation, string>> = {
	create: "Create notes", folder: "Create folders", move: "Move notes", append: "Append text", tags: "Add tags", title: "Sync note title", overwrite: "Overwrite text", delete: "Delete notes",
};

export function changePermission(prefs: ChangePermissions | undefined, operation: ChangeOperation): ChangePermission {
	const pref = prefs?.[operation];
	return pref === "auto" || pref === "review" || pref === "blocked" ? pref : DEFAULT_CHANGE_PERMISSIONS[operation];
}

const RESTRICTION: Record<ChangePermission, number> = { auto: 0, review: 1, blocked: 2 };

/** Agent frontmatter can tighten the vault rule, but never make it less restrictive. */
export function effectiveChangePermission(vault: ChangePermissions | undefined, agent: ChangePermissions | undefined, operation: ChangeOperation): ChangePermission {
	const vaultRule = changePermission(vault, operation);
	const agentRule = agent?.[operation];
	if (agentRule !== "auto" && agentRule !== "review" && agentRule !== "blocked") return vaultRule;
	return RESTRICTION[agentRule] > RESTRICTION[vaultRule] ? agentRule : vaultRule;
}

function tagSet(value: unknown): Set<string> | undefined {
	const tags = value === undefined ? [] : typeof value === "string" ? value.split(/[\s,]+/).filter(Boolean) : value;
	if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === "string" && !!tag.trim())) return;
	return new Set(tags.map((tag: string) => tag.trim().replace(/^#/, "")));
}

function properties(yaml: string, parseYaml: (yaml: string) => unknown): Record<string, unknown> | null {
	const parsed = yaml ? parseYaml(yaml) : {};
	return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
}

/** Judge the actual before/after texts. A description from the agent does not authorize a rewrite. */
export function classifyNoteEdit(
	before: string,
	after: string,
	parseYaml: (yaml: string) => unknown,
	rename?: { from: string; to: string },
): "append" | "tags" | "title" | "overwrite" {
	const original = splitFrontmatter(before);
	if (rename && titleOnlyRename(before, after, original.body, rename)) return "title";
	// An append must never turn an incomplete frontmatter block into configuration.
	if (after.startsWith(before) && original.body === before && /^---\r?\n/.test(before)) return "overwrite";
	if (after.startsWith(before)) return "append";
	const updated = splitFrontmatter(after);
	if (original.body !== updated.body || !updated.yaml) return "overwrite";
	try {
		const left = properties(original.yaml, parseYaml), right = properties(updated.yaml, parseYaml);
		if (!left || !right) return "overwrite";
		const { tags: oldTags, ...oldProps } = left, { tags: newTags, ...newProps } = right;
		const oldSet = tagSet(oldTags), newSet = tagSet(newTags);
		if (oldSet && newSet && newSet.size > oldSet.size && [...oldSet].every((tag) => newSet.has(tag)) && isDeepStrictEqual(oldProps, newProps)) return "tags";
	} catch { /* Invalid frontmatter goes through overwrite review. */ }
	return "overwrite";
}

function titleOnlyRename(before: string, after: string, body: string, rename: { from: string; to: string }): boolean {
	const basename = (file: string) => file.replace(/\\/g, "/").split("/").pop()?.replace(/\.md$/i, "") ?? "";
	const oldName = basename(rename.from), newName = basename(rename.to);
	if (!oldName || !newName || oldName === newName) return false;
	const frontmatter = before.slice(0, before.length - body.length);
	// An incomplete YAML block must continue through the conservative overwrite path.
	if (/^---\r?\n/.test(before) && !frontmatter.endsWith("\n")) return false;
	// Full-note proposals sometimes omit the terminal newline. Ignore one line ending only.
	const matches = (expected: string) => after.replace(/\r?\n$/, "") === expected.replace(/\r?\n$/, "");
	if (!/^ {0,3}# [^\r\n]+/m.test(body)
		&& (matches(`${frontmatter}# ${newName}\n\n${body}`) || matches(`${frontmatter}# ${newName}\r\n\r\n${body}`))) return true;
	const leadingTitle = /^# ([^\r\n]*)(\r?\n|$)/.exec(body);
	if (!leadingTitle || leadingTitle[1] !== oldName) return false;
	const updatedBody = `# ${newName}${leadingTitle[2]}${body.slice(leadingTitle[0].length)}`;
	return matches(`${frontmatter}${updatedBody}`);
}
