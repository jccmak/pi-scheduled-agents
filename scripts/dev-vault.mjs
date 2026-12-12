import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function readDevVault(root) {
	let vault;
	try {
		vault = fs.readFileSync(path.join(root, ".obsidian-dev-vault"), "utf8").trim();
	} catch (error) {
		if (error.code === "ENOENT") return undefined;
		throw error;
	}
	if (!path.isAbsolute(vault)) throw new Error(".obsidian-dev-vault must contain an absolute path to a vault.");
	return vault;
}

export function deployToVault(root, vault) {
	const manifestSource = fs.readFileSync(path.join(root, "manifest.json"));
	const manifest = JSON.parse(manifestSource.toString("utf8"));
	const bundle = fs.readFileSync(path.join(root, "main.js"));
	const styles = fs.readFileSync(path.join(root, "styles.css"));
	const hash = createHash("sha256");
	for (const source of [manifestSource, bundle, styles]) {
		hash.update(createHash("sha256").update(source).digest());
	}
	const version = `${manifest.version}-dev.h${hash.digest("hex").slice(0, 12)}`;
	const destination = path.join(vault, ".obsidian", "plugins", manifest.id);
	if (!fs.statSync(destination, { throwIfNoEntry: false })?.isDirectory()) {
		throw new Error(`Install the plugin in ${destination} before enabling development updates.`);
	}

	// Write the bundle last so Hot Reload also notices manifest-only changes.
	const files = [
		["manifest.json", Buffer.from(`${JSON.stringify({ ...manifest, version }, null, 2)}\n`)],
		["styles.css", styles],
		["main.js", Buffer.concat([Buffer.from(`// Development build ${version}\n`), bundle])],
	];
	let changed = false;
	for (const [name, content] of files) {
		if (replaceIfChanged(path.join(destination, name), content)) changed = true;
	}
	return { version, changed };
}

function replaceIfChanged(file, content) {
	try {
		if (fs.readFileSync(file).equals(content)) return false;
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	const staged = `${file}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(staged, content);
		fs.renameSync(staged, file);
	} finally {
		fs.rmSync(staged, { force: true });
	}
	return true;
}
