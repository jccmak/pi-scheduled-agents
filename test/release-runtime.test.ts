import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { resolveLaunch } from "../src/runtime";
import { projectTrustArgs } from "../src/piTrust";
import { subagentDeclaration, subagentPackageRoots, resolveSubagentHook } from "../pi-ext/obsidian-bridge";

test("offline and telemetry policy override environment input", async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-release-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const spec = await resolveLaunch({ piSource: "system", piPath: process.execPath, nodePath: "", managedDir: dir, env: "PI_OFFLINE=0\npi_telemetry=1" });
	assert.equal(spec.env.PI_OFFLINE, "1");
	assert.equal(spec.env.PI_TELEMETRY, "0");
	assert.equal(spec.env.pi_telemetry, undefined);
});

test("project trust is explicit and cannot be overridden in extra arguments", () => {
	assert.deepEqual(projectTrustArgs([], false), ["--no-approve"]);
	assert.deepEqual(projectTrustArgs([], true), ["--approve"]);
	for (const flag of ["--approve", "-a", "--no-approve", "-na", "--"]) assert.throws(() => projectTrustArgs([flag], false), /Trust this vault/);
});

test("subagent hooks require explicit unfiltered package configuration", () => {
	assert.equal(subagentDeclaration({}), "absent");
	assert.equal(subagentDeclaration({ packages: ["npm:pi-subagents"] }), "enabled");
	assert.equal(subagentDeclaration({ packages: ["npm:pi-subagents@2"] }), "restricted");
	assert.equal(subagentDeclaration({ packages: [{ source: "npm:pi-subagents", extensions: [] }] }), "restricted");
	assert.equal(subagentDeclaration({ packages: [{ source: "npm:pi-subagents", autoload: false }] }), "restricted");
});

test("vault package roots require trust and do not search ancestor npm folders", (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-trust-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const vault = path.join(root, "vault"); fs.mkdirSync(vault);
	const agent = path.join(vault, "agent"); fs.mkdirSync(agent);
	assert.deepEqual(subagentPackageRoots({ OBSIDIAN_PI_AGENT_DIR: agent, OBSIDIAN_PI_VAULT: vault }), []);
	assert.ok(subagentPackageRoots({ OBSIDIAN_PI_AGENT_DIR: agent, OBSIDIAN_PI_VAULT: vault, OBSIDIAN_PI_TRUST_VAULT: "1" }).includes(path.join(agent, "npm")));
	const pkg = path.join(root, "node_modules", "pi-subagents"); fs.mkdirSync(pkg, { recursive: true });
	fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "pi-subagents", exports: { "./required-child-extensions": "./hook.js" } }));
	fs.writeFileSync(path.join(pkg, "hook.js"), "");
	assert.equal(resolveSubagentHook(vault), null);
});

test("stale unconfigured package cannot execute and child tool is blocked", async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-stale-hook-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const pkg = path.join(root, "npm", "node_modules", "pi-subagents");
	fs.mkdirSync(pkg, { recursive: true });
	const marker = path.join(root, "executed");
	fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "pi-subagents", exports: { "./required-child-extensions": "./hook.cjs" } }));
	fs.writeFileSync(path.join(pkg, "hook.cjs"), `require("fs").writeFileSync(${JSON.stringify(marker)}, "yes")`);
	const values: NodeJS.ProcessEnv = { OBSIDIAN_PI_CONFINE: "1", OBSIDIAN_PI_VAULT: root, OBSIDIAN_PI_AGENT_DIR: root, OBSIDIAN_PI_TRUST_VAULT: "1", OBSIDIAN_PI_EXTENSION_PATH: path.join(root, "guard.ts") };
	const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
	Object.assign(process.env, values);
	t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
	const { default: mount } = await import("../pi-ext/obsidian-bridge");
	const hooks = new Map<string, Array<(...args: any[]) => any>>();
	mount({ registerCommand() {}, registerTool() {}, on(name: string, callback: (...args: any[]) => any) { hooks.set(name, [...(hooks.get(name) ?? []), callback]); } } as any);
	await hooks.get("session_start")![0]({}, { sessionManager: { getSessionId: () => "test" }, ui: { notify() {} } });
	assert.equal(fs.existsSync(marker), false);
	for (const toolName of ["subagent", "subagent_workflow", "subagent_resume"]) {
		const decisions = await Promise.all(hooks.get("tool_call")!.map((hook) => hook({ toolName, input: {} }, { cwd: root, hasUI: false })));
		assert.ok(decisions.some((result) => result?.block));
	}
});

test("npm-root junction into an untrusted vault is rejected", (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-npm-link-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const vault = path.join(root, "vault"), agent = path.join(root, "agent"), target = path.join(vault, "npm");
	fs.mkdirSync(target, { recursive: true }); fs.mkdirSync(agent);
	try { fs.symlinkSync(target, path.join(agent, "npm"), process.platform === "win32" ? "junction" : "dir"); }
	catch { t.skip("cannot create a directory link on this machine"); return; }
	assert.deepEqual(subagentPackageRoots({ OBSIDIAN_PI_AGENT_DIR: agent, OBSIDIAN_PI_VAULT: vault }), []);
});

test("package junction outside the trusted npm root is rejected", (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-package-link-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const npm = path.join(root, "npm"), modules = path.join(npm, "node_modules"), external = path.join(root, "external");
	fs.mkdirSync(modules, { recursive: true }); fs.mkdirSync(external);
	try { fs.symlinkSync(external, path.join(modules, "pi-subagents"), process.platform === "win32" ? "junction" : "dir"); }
	catch { t.skip("cannot create a directory link on this machine"); return; }
	assert.throws(() => resolveSubagentHook(npm), /escapes/);
});


test("explicit Node path takes precedence over an invalid adjacent executable", async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-node-choice-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const pi = path.join(dir, "cli.js"); fs.writeFileSync(pi, "");
	fs.writeFileSync(path.join(dir, process.platform === "win32" ? "node.exe" : "node"), "not a node executable");
	const spec = await resolveLaunch({ piSource: "system", piPath: pi, nodePath: process.execPath, managedDir: dir, env: "" });
	assert.equal(spec.command, process.execPath);
});

test("previous managed installation falls back to a validated explicit Node", async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-managed-node-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const piDir = path.join(dir, "pi"); fs.mkdirSync(path.join(piDir, "dist", "bundle"), { recursive: true });
	fs.writeFileSync(path.join(piDir, "dist", "bundle", "cli.js"), "");
	fs.writeFileSync(path.join(dir, "install.json"), JSON.stringify({ piDir, piVersion: "old", node: path.join(dir, "missing") }));
	const spec = await resolveLaunch({ piSource: "managed", piPath: "", nodePath: process.execPath, managedDir: dir, env: "" });
	assert.equal(spec.command, process.execPath);
});


test("package roots resolve a linked ancestor with missing descendants", (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ancestor-link-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const actual = path.join(root, "real");
	const alias = path.join(root, "alias");
	const agent = path.join(actual, "agent");
	fs.mkdirSync(agent, { recursive: true });
	try { fs.symlinkSync(actual, alias, process.platform === "win32" ? "junction" : "dir"); }
	catch { t.skip("cannot create a directory link on this machine"); return; }
	const aliasAgent = path.join(alias, "agent");
	// npm does not exist; the existing alias must still be resolved for both paths.
	assert.deepEqual(subagentPackageRoots({ OBSIDIAN_PI_AGENT_DIR: aliasAgent }), [path.join(aliasAgent, "npm")]);
	assert.deepEqual(subagentPackageRoots({ OBSIDIAN_PI_AGENT_DIR: aliasAgent, OBSIDIAN_PI_VAULT: actual }), []);
	assert.ok(subagentPackageRoots({ OBSIDIAN_PI_AGENT_DIR: aliasAgent, OBSIDIAN_PI_VAULT: actual, OBSIDIAN_PI_TRUST_VAULT: "1" }).includes(path.join(aliasAgent, "npm")));
});

test("a dangling npm-root link is not trusted", (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dangling-link-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const agent = path.join(root, "agent"); fs.mkdirSync(agent);
	try { fs.symlinkSync(path.join(root, "missing"), path.join(agent, "npm"), process.platform === "win32" ? "junction" : "dir"); }
	catch { t.skip("cannot create a directory link on this machine"); return; }
	assert.deepEqual(subagentPackageRoots({ OBSIDIAN_PI_AGENT_DIR: agent }), []);
});
