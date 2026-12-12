import * as fs from "fs";
import * as path from "path";
import extensionSource from "../pi-ext/obsidian-bridge.ts?raw";
import diagnosticSource from "../pi-ext/diagnostic.ts?raw";
import skillMarkdown from "../skills/obsidian-markdown/SKILL.md?raw";
import skillNavigator from "../skills/vault-navigator/SKILL.md?raw";
import skillOrganizer from "../skills/vault-organizer/SKILL.md?raw";

/** Skills shipped inside main.js; written to disk so pi can load them with --skill. */
export const BUNDLED_SKILLS: Record<string, { text: string; summary: string }> = {
	"vault-navigator": { text: skillNavigator, summary: "Answer questions from your notes by following links and backlinks, citing [[sources]]." },
	"vault-organizer": { text: skillOrganizer, summary: "Triage an inbox, file and tag notes, build MOCs, find orphans and broken links." },
	"obsidian-markdown": { text: skillMarkdown, summary: "Write Obsidian-flavoured Markdown: wikilinks, embeds, callouts, properties." },
};

export interface AssetPaths {
	extension: string;
	diagnosticExtension: string;
	skills: Record<string, string>;
}

function writeIfChanged(file: string, text: string): void {
	try {
		if (fs.readFileSync(file, "utf8") === text) return;
	} catch {
		/* missing */
	}
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
}

/**
 * Materialise the bundled extension + skills under `dir` (outside the vault, so sync
 * tools don't pick them up). Cheap to call on every start: only rewrites on change.
 */
export function ensureAssets(dir: string): AssetPaths {
	const extension = path.join(dir, "extensions", "obsidian-bridge.ts");
	writeIfChanged(extension, extensionSource);
	const diagnosticExtension = path.join(dir, "extensions", "connection-diagnostic.ts");
	writeIfChanged(diagnosticExtension, diagnosticSource);
	const skills: Record<string, string> = {};
	for (const [name, { text }] of Object.entries(BUNDLED_SKILLS)) {
		const skillDir = path.join(dir, "skills", name);
		writeIfChanged(path.join(skillDir, "SKILL.md"), text);
		skills[name] = skillDir;
	}
	return { extension, diagnosticExtension, skills };
}
