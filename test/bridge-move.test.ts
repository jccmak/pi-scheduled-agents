import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { TFile, TFolder } from "obsidian";
import { VaultBridge, type BridgeHost } from "../src/bridge";
import type { ChangeOperation, ChangePermission } from "../src/agents/changePermissions";

function fixture() {
	const note = Object.assign(new TFile(), { path: "A.md", name: "A.md", basename: "A", extension: "md" });
	const folder = Object.assign(new TFolder(), { path: "Folder", name: "Folder" });
	const policy: Partial<Record<ChangeOperation, ChangePermission>> = { move: "auto", overwrite: "review", folder: "auto" };
	let prompts = 0;
	let renameCalls = 0;
	let renamedTo = "";
	let directRenames = 0;
	let frontmatterCalls = 0;
	let confirm: () => Promise<boolean> = async () => true;
	let text = "---\ntitle: Original\n---\nBody\n";
	const app = {
		vault: {
			getAbstractFileByPath: (p: string) => p === note.path ? note : p === "Folder" ? folder : null,
			read: async () => text,
			rename: async () => { directRenames++; },
		},
		metadataCache: { resolvedLinks: { "Link.md": { "A.md": 1 } }, getFirstLinkpathDest: () => null },
		fileManager: {
			renameFile: async (_source: unknown, to: string) => { renameCalls++; renamedTo = to; },
			processFrontMatter: async () => { frontmatterCalls++; text = "rewritten"; },
		},
	};
	const host: BridgeHost = {
		app: app as unknown as BridgeHost["app"],
		confirmVaultChanges: () => false,
		changePermission: (op) => policy[op] ?? "auto",
		confirm: async () => { prompts++; return confirm(); },
		lastMarkdownView: () => null,
	};
	return { bridge: new VaultBridge(host) as any, note, policy, setConfirm: (fn: () => Promise<boolean>) => { confirm = fn; }, get prompts() { return prompts; }, get renameCalls() { return renameCalls; }, get renamedTo() { return renamedTo; }, get directRenames() { return directRenames; }, get frontmatterCalls() { return frontmatterCalls; }, get text() { return text; } };
}

test("moving a note reviews backlink updates and uses Obsidian's link-aware rename", async () => {
	const f = fixture();
	const result = await f.bridge.move({ from: "A.md", to: "B.md" });
	assert.equal(f.prompts, 1);
	assert.equal(f.renameCalls, 1);
	assert.equal(f.directRenames, 0);
	assert.match(result, /kept those links/);
});

test("extensionless rename keeps .md and existing folders keep the filename", async () => {
	const rename = fixture();
	await rename.bridge.move({ from: "A.md", to: "Renamed" });
	assert.equal(rename.renamedTo, "Renamed.md");
	const move = fixture();
	await move.bridge.move({ from: "A.md", to: "Folder" });
	assert.equal(move.renamedTo, "Folder/A.md");
	const image = fixture();
	Object.assign(image.note, { path: "image.png", name: "image.png", basename: "image", extension: "png" });
	await image.bridge.move({ from: "image.png", to: "renamed" });
	assert.equal(image.renamedTo, "renamed.png");
});

test("blocked or declined overwrite permissions prevent note and folder moves", async () => {
	const f = fixture();
	f.policy.overwrite = "blocked";
	await assert.rejects(f.bridge.move({ from: "A.md", to: "B.md" }), /blocked/);
	await assert.rejects(f.bridge.move({ from: "Folder", to: "NewFolder" }), /blocked/);
	assert.equal(f.renameCalls, 0);
	f.policy.overwrite = "review";
	f.setConfirm(async () => false);
	await assert.rejects(f.bridge.move({ from: "A.md", to: "B.md" }), /declined/);
	assert.equal(f.renameCalls, 0);
});

test("a move is stopped if overwrite permission is revoked while reviewing", async () => {
	const f = fixture();
	f.setConfirm(async () => { f.policy.overwrite = "blocked"; return true; });
	await assert.rejects(f.bridge.move({ from: "A.md", to: "B.md" }), /blocked/);
	assert.equal(f.renameCalls, 0);
});

test("a move does not create a folder if permission is revoked during the disk check", async () => {
	const note = Object.assign(new TFile(), { path: "A.md", name: "A.md", basename: "A", extension: "md" });
	let folderPolicy: ChangePermission = "auto";
	let created = 0;
	let renamed = 0;
	const app = {
		vault: {
			getAbstractFileByPath: (p: string) => p === "A.md" ? note : null,
			adapter: { stat: async () => { folderPolicy = "blocked"; return null; } },
			createFolder: async () => { created++; },
		},
		metadataCache: { resolvedLinks: {} },
		fileManager: { renameFile: async () => { renamed++; } },
	};
	const bridge = new VaultBridge({ app: app as unknown as BridgeHost["app"], confirmVaultChanges: () => false,
		changePermission: (op) => op === "folder" ? folderPolicy : "auto", confirm: async () => true, lastMarkdownView: () => null }) as any;
	await assert.rejects(bridge.move({ from: "A.md", to: "New/A.md" }), /blocked/);
	assert.equal(created, 0);
	assert.equal(renamed, 0);
});

test("a multi-folder move asks again if a later folder starts requiring review", async () => {
	const note = Object.assign(new TFile(), { path: "A.md", name: "A.md", basename: "A", extension: "md" });
	let folderPolicy: ChangePermission = "auto";
	const created: string[] = [];
	let renamed = 0;
	let prompts = 0;
	const app = {
		vault: {
			getAbstractFileByPath: (p: string) => p === "A.md" ? note : created.includes(p) ? Object.assign(new TFolder(), { path: p }) : null,
			adapter: { stat: async () => null },
			createFolder: async (p: string) => { created.push(p); folderPolicy = "review"; },
		},
		metadataCache: { resolvedLinks: {} },
		fileManager: { renameFile: async () => { renamed++; } },
	};
	const bridge = new VaultBridge({ app: app as unknown as BridgeHost["app"], confirmVaultChanges: () => false,
		changePermission: (op) => op === "folder" ? folderPolicy : "auto", confirm: async () => { prompts++; return false; }, lastMarkdownView: () => null }) as any;
	await assert.rejects(bridge.move({ from: "A.md", to: "New/Child/A.md" }), /declined/);
	assert.deepEqual(created, ["New"]);
	assert.equal(prompts, 1);
	assert.equal(renamed, 0);
});

test("reading properties never calls the mutating frontmatter API", async () => {
	const f = fixture();
	const result = await f.bridge.properties({ path: "A.md" });
	assert.match(result, /Original/);
	assert.equal(f.frontmatterCalls, 0);
	assert.equal(f.text, "---\ntitle: Original\n---\nBody\n");
});


test("atomic text file creation refuses a file created during approval", async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-atomic-create-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const target = path.join(root, "report.txt");
	const app = { vault: { adapter: { getFullPath: (p: string) => path.join(root, p) }, getAbstractFileByPath: () => null } };
	const host: BridgeHost = {
		app: app as unknown as BridgeHost["app"], confirmVaultChanges: () => false,
		changePermission: () => "review", lastMarkdownView: () => null,
		confirm: async () => { fs.writeFileSync(target, "other writer"); return true; },
	};
	const bridge = new VaultBridge(host) as any;
	await assert.rejects(bridge.createFile({ path: "report.txt", content: "replacement" }), /already exists/);
	assert.equal(fs.readFileSync(target, "utf8"), "other writer");
	fs.unlinkSync(target);
	host.confirm = async () => true;
	assert.match(await bridge.createFile({ path: "report.txt", content: "new file" }), /Created/);
	assert.equal(fs.readFileSync(target, "utf8"), "new file");
});

test("note creation does not recreate an existing folder removed during approval", async () => {
	const folder = Object.assign(new TFolder(), { path: "Folder", name: "Folder" });
	let exists = true;
	let creates = 0;
	const app = { vault: { getAbstractFileByPath: (p: string) => p === "Folder" && exists ? folder : null, create: async () => { creates++; }, createFolder: async () => { creates++; } } };
	const host: BridgeHost = {
		app: app as unknown as BridgeHost["app"], confirmVaultChanges: () => false,
		changePermission: (op) => op === "folder" ? "blocked" : "review",
		confirm: async () => { exists = false; return true; }, lastMarkdownView: () => null,
	};
	const bridge = new VaultBridge(host) as any;
	await assert.rejects(bridge.createNote({ path: "Folder/New.md", content: "test" }), /destination folder changed/);
	assert.equal(creates, 0);
});
