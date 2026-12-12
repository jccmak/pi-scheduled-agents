import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { deployToVault, readDevVault } from "../scripts/dev-vault.mjs";

test("the development vault is enabled by an absolute path in an opt-in file", (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dev-config-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	assert.equal(readDevVault(root), undefined);
	const config = path.join(root, ".obsidian-dev-vault");
	fs.writeFileSync(config, "relative-vault\n");
	assert.throws(() => readDevVault(root), /absolute path/);
	fs.writeFileSync(config, `\ufeff${root}\n`);
	assert.equal(readDevVault(root), root);
});

test("distinct builds update the vault version and preserve its settings", (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dev-deploy-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const vault = path.join(root, "UX Lab");
	const destination = path.join(vault, ".obsidian", "plugins", "pi-copilot");
	const manifest = { id: "pi-copilot", version: "0.2.1" };
	fs.mkdirSync(destination, { recursive: true });
	fs.writeFileSync(path.join(root, "manifest.json"), JSON.stringify(manifest));
	fs.writeFileSync(path.join(root, "main.js"), "new build");
	fs.writeFileSync(path.join(root, "styles.css"), "new styles");
	const settings = path.join(destination, "data.json");
	fs.writeFileSync(settings, "vault settings");

	const initial = deployToVault(root, vault);
	assert.match(initial.version, /^0\.2\.1-dev\.h[a-f0-9]{12}$/);
	assert.equal(initial.changed, true);
	assert.equal(fs.readFileSync(path.join(destination, "main.js"), "utf8"), `// Development build ${initial.version}\nnew build`);
	assert.equal(fs.readFileSync(path.join(destination, "styles.css"), "utf8"), "new styles");
	assert.deepEqual(deployToVault(root, vault), { version: initial.version, changed: false });

	fs.writeFileSync(path.join(root, "styles.css"), "next styles");
	const update = deployToVault(root, vault);
	assert.notEqual(update.version, initial.version);
	assert.equal(update.changed, true);
	assert.equal(JSON.parse(fs.readFileSync(path.join(destination, "manifest.json"), "utf8")).version, update.version);
	assert.ok(fs.readFileSync(path.join(destination, "main.js"), "utf8").includes(update.version));
	assert.equal(fs.readFileSync(settings, "utf8"), "vault settings");
	assert.equal(JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8")).version, "0.2.1");
});


test("production builds do not deploy to a configured development vault", (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-prod-build-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const vault = path.join(root, "vault");
	const destination = path.join(vault, ".obsidian", "plugins", "pi-copilot");
	fs.mkdirSync(destination, { recursive: true });
	fs.mkdirSync(path.join(root, "src"), { recursive: true });
	fs.mkdirSync(path.join(root, "node_modules", "diff"), { recursive: true });
	fs.writeFileSync(path.join(root, ".obsidian-dev-vault"), vault);
	fs.writeFileSync(path.join(root, "src", "main.ts"), "export default 42;\n");
	fs.writeFileSync(path.join(root, "node_modules", "diff", "LICENSE"), "test license");
	fs.writeFileSync(path.join(root, "manifest.json"), JSON.stringify({ id: "pi-copilot", version: "0.2.18" }));
	fs.writeFileSync(path.join(root, "styles.css"), "new styles");
	for (const name of ["main.js", "manifest.json", "styles.css"]) fs.writeFileSync(path.join(destination, name), `original ${name}`);
	execFileSync(process.execPath, [path.resolve("esbuild.config.mjs"), "production"], { cwd: root, stdio: "pipe" });
	assert.ok(fs.existsSync(path.join(root, "main.js")), "production bundle was built");
	for (const name of ["main.js", "manifest.json", "styles.css"]) assert.equal(fs.readFileSync(path.join(destination, name), "utf8"), `original ${name}`);
});
