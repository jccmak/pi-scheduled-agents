import { execFile, spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const PI_CLI_REL = path.join("node_modules", ...PI_PACKAGE.split("/"), "dist", "bundle", "cli.js");
const MIN_NODE: [number, number, number] = [22, 19, 0];

export type PiSource = "auto" | "system" | "managed";
export const SHELL_POLICY_LABELS = {
	ask: "Ask each time",
	allow: "Allow, ask for outside paths",
	off: "Block commands",
} as const;
export type ShellPolicy = keyof typeof SHELL_POLICY_LABELS;

export interface RuntimeSettings {
	piSource: PiSource;
	/** Explicit path to a pi executable, shim, or cli.js. Empty = search PATH. */
	piPath: string;
	/** Explicit node binary for running a cli.js. Empty = search PATH. */
	nodePath: string;
	/** Where the self-contained install lives (outside the vault). */
	managedDir: string;
	/** Extra environment variables, one KEY=VALUE per line. */
	env: string;
}

export interface LaunchSpec {
	command: string;
	args: string[];
	env: NodeJS.ProcessEnv;
	shell?: boolean;
	/** Human-readable description for settings/status. */
	describe: string;
}

export const DEFAULT_MANAGED_DIR = path.join(os.homedir(), ".obsidian-pi");

const isWin = process.platform === "win32";

// ---------------------------------------------------------------- environment

let cachedShellPath: string | null = null;

/**
 * GUI apps on macOS/Linux often don't inherit the login shell's PATH, so `pi`
 * and `node` installed via nvm/homebrew aren't visible. Ask the login shell once.
 */
async function loginShellPath(): Promise<string> {
	if (isWin) return process.env.PATH ?? "";
	if (cachedShellPath !== null) return cachedShellPath;
	const shell = process.env.SHELL || "/bin/sh";
	cachedShellPath = await new Promise<string>((resolve) => {
		execFile(shell, ["-ilc", 'printf "__PATH__%s__PATH__" "$PATH"'], { timeout: 5000 }, (err, stdout) => {
			const m = /__PATH__(.*)__PATH__/.exec(stdout ?? "");
			resolve(!err && m ? m[1] : process.env.PATH ?? "");
		});
	});
	return cachedShellPath;
}

export function parseEnv(text: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq <= 0) continue;
		out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
	}
	return out;
}

async function baseEnv(settings: RuntimeSettings, extraPathDirs: string[] = []): Promise<NodeJS.ProcessEnv> {
	const env: NodeJS.ProcessEnv = { ...process.env };
	// Obsidian runs under Electron; make sure nothing leaks that changes node's behaviour.
	delete env.ELECTRON_RUN_AS_NODE;
	const pathKey = isWin ? Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "Path" : "PATH";
	const shellPath = await loginShellPath();
	env[pathKey] = [...extraPathDirs, shellPath].filter(Boolean).join(path.delimiter);
	Object.assign(env, parseEnv(settings.env));
	// Enforce Pi 1.8's offline mode and disable legacy Pi reporting even when
	// user settings or inherited Windows environment variables try to override them.
	for (const key of Object.keys(env)) if (["PI_OFFLINE", "PI_TELEMETRY"].includes(key.toUpperCase())) delete env[key];
	env.PI_OFFLINE = "1";
	env.PI_TELEMETRY = "0";
	return env;
}

function searchPath(name: string, pathValue: string): string | null {
	// On Windows, extensionless files (e.g. npm's sh shim for Git Bash) aren't runnable; honour PATHEXT.
	const exts = isWin ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean).map((e) => e.toLowerCase()) : [""];
	for (const dir of pathValue.split(path.delimiter)) {
		if (!dir) continue;
		for (const ext of exts) {
			const candidate = path.join(dir, name + ext);
			try {
				if (fs.statSync(candidate).isFile()) return candidate;
			} catch {
				/* not here */
			}
		}
	}
	return null;
}

// ---------------------------------------------------------------- node

function versionAtLeast(v: string, min: [number, number, number]): boolean {
	const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(v);
	if (!match) return false;
	const parts = match.slice(1).map(Number);
	for (let i = 0; i < 3; i++) {
		if (parts[i] > min[i]) return true;
		if (parts[i] < min[i]) return false;
	}
	return true;
}

function nodeVersion(nodeBin: string): Promise<string | null> {
	return new Promise((resolve) => {
		try {
			execFile(nodeBin, ["--version"], { timeout: 5000, windowsHide: true }, (err, stdout) => resolve(err ? null : stdout.trim()));
		} catch { resolve(null); }
	});
}

async function findSystemNode(settings: RuntimeSettings, extraCandidates: string[] = []): Promise<string | null> {
	const candidates = [settings.nodePath, ...extraCandidates, searchPath("node", await loginShellPath())].filter((value): value is string => !!value);
	for (const candidate of candidates) {
		const version = await nodeVersion(candidate);
		if (version && versionAtLeast(version, MIN_NODE)) return candidate;
	}
	return null;
}

// ---------------------------------------------------------------- system pi

/**
 * Turn a `pi` found on PATH into something we can spawn without a shell.
 * npm installs a JS entry point behind a symlink (unix) or a .cmd shim (Windows);
 * running that entry with node directly avoids cmd.exe quoting problems.
 */
function resolvePiEntry(piPath: string): { script?: string; binary?: string; shim?: string } {
	if (/\.(m?js|cjs)$/i.test(piPath)) return { script: piPath };

	let real = piPath;
	try {
		real = fs.realpathSync(piPath);
	} catch {
		/* keep as-is */
	}
	if (/\.(m?js|cjs)$/i.test(real)) return { script: real };

	if (isWin) {
		const dir = path.dirname(piPath);
		// Standard npm global layout next to the shim.
		const sibling = path.join(dir, PI_CLI_REL);
		if (fs.existsSync(sibling)) return { script: sibling };
		// Otherwise try to read the shim for a .js target.
		if (/\.(cmd|bat|ps1)$/i.test(piPath)) {
			try {
				const text = fs.readFileSync(piPath, "utf8");
				const m = /"%(?:~)?dp0%?\\?([^"]+?\.m?js)"/i.exec(text) ?? /\$basedir[\\/]([^"]+?\.m?js)/i.exec(text);
				if (m) {
					const target = path.join(dir, m[1]);
					if (fs.existsSync(target)) return { script: target };
				}
			} catch {
				/* fall through */
			}
			return { shim: piPath };
		}
	} else {
		// Unix: a shell-script wrapper; peek for an embedded js path.
		try {
			const head = fs.readFileSync(real, { encoding: "utf8" }).slice(0, 4000);
			if (head.startsWith("#!") && /node/.test(head.split("\n")[0])) return { script: real };
		} catch {
			/* binary */
		}
	}
	return { binary: real };
}

async function systemLaunch(settings: RuntimeSettings): Promise<LaunchSpec | null> {
	const pathValue = await loginShellPath();
	const piPath = settings.piPath || searchPath("pi", pathValue);
	if (!piPath) return null;
	if (!fs.existsSync(piPath)) throw new Error(`pi not found at ${piPath}`);

	const entry = resolvePiEntry(piPath);
	const env = await baseEnv(settings);

	if (entry.script) {
		// Prefer an explicit Node path, then a validated adjacent or system Node.
		const localNode = path.join(path.dirname(piPath), isWin ? "node.exe" : "node");
		const node = await findSystemNode(settings, [localNode]);
		if (!node) {
			throw new Error(
				`Found pi at ${piPath} but no Node.js ${MIN_NODE.join(".")}+ to run it. Install a recent Node.js and set its path in settings.`,
			);
		}
		return { command: node, args: [entry.script], env, describe: `system pi (${entry.script})` };
	}
	if (entry.binary) return { command: entry.binary, args: [], env, describe: `system pi (${entry.binary})` };
	return { command: `"${entry.shim}"`, args: [], env, shell: true, describe: `system pi (${entry.shim})` };
}

// ---------------------------------------------------------------- previous managed installations

interface InstallRecord {
	piVersion: string;
	piDir: string;
	node: string;
	nodeSource: "system" | "downloaded";
	nodeVersion: string;
	installedAt: string;
}

function downloadedNodePath(dir: string): string {
	return isWin ? path.join(dir, "node", "node.exe") : path.join(dir, "node", "bin", "node");
}

function readInstall(dir: string): InstallRecord | null {
	try {
		const rec = JSON.parse(fs.readFileSync(path.join(dir, "install.json"), "utf8")) as InstallRecord;
		if (fs.existsSync(path.join(rec.piDir, "dist", "bundle", "cli.js"))) return rec;
	} catch {
		/* fall through to the legacy layout */
	}
	// Installs made by plugin 0.1.0: full Node dist + `npm install` into dir/pi.
	const legacyCli = path.join(dir, "pi", PI_CLI_REL);
	if (fs.existsSync(legacyCli) && fs.existsSync(downloadedNodePath(dir))) {
		let version = "unknown";
		try {
			version = JSON.parse(fs.readFileSync(path.join(path.dirname(legacyCli), "..", "..", "package.json"), "utf8")).version;
		} catch {
			/* keep unknown */
		}
		return {
			piVersion: version,
			piDir: path.resolve(path.dirname(legacyCli), "..", ".."),
			node: downloadedNodePath(dir),
			nodeSource: "downloaded",
			nodeVersion: "",
			installedAt: "",
		};
	}
	return null;
}

export function managedInstalled(dir: string): boolean {
	return readInstall(dir) !== null;
}

export function managedPiVersion(dir: string): string | null {
	return readInstall(dir)?.piVersion ?? null;
}

async function managedLaunch(settings: RuntimeSettings): Promise<LaunchSpec | null> {
	const dir = settings.managedDir || DEFAULT_MANAGED_DIR;
	const rec = readInstall(dir);
	if (!rec) return null;
	let node = rec.node;
	const v = fs.existsSync(node) ? await nodeVersion(node) : null;
	if (!v || !versionAtLeast(v, MIN_NODE)) {
		// The Node we set up with was removed or downgraded; look for another usable one.
		const fallback = await findSystemNode(settings, [downloadedNodePath(dir)]);
		if (!fallback) throw new Error(`The Node.js that pi was installed with (${node}) is missing or too old. Install Node.js separately and set its path in settings.`);
		node = fallback;
	}
	const env = await baseEnv(settings, [path.dirname(node)]);
	return {
		command: node,
		args: [path.join(rec.piDir, "dist", "bundle", "cli.js")],
		env,
		describe: `self-contained pi ${rec.piVersion} (${dir})`,
	};
}

/** Resolve how to start pi according to settings. Throws with a user-facing message when impossible. */
export async function resolveLaunch(settings: RuntimeSettings): Promise<LaunchSpec> {
	if (settings.piSource === "managed") {
		const spec = await managedLaunch(settings);
		if (!spec) throw new Error("The previous self-contained pi was not found. Install pi separately and select My installed pi in settings.");
		return spec;
	}
	if (settings.piSource === "system") {
		const spec = await systemLaunch(settings);
		if (!spec) throw new Error("Couldn't find `pi` on your PATH. Install pi separately and set its path in settings.");
		return spec;
	}
	// auto: system first, then managed.
	const sys = await systemLaunch(settings).catch(() => null);
	if (sys) return sys;
	const managed = await managedLaunch(settings);
	if (managed) return managed;
	throw new Error("pi was not found. Install pi separately and set its path in settings.");
}

/** A shell command a user can paste into a terminal to run the resolved pi interactively (e.g. to log in). */
export function terminalCommand(spec: LaunchSpec, extra: string[] = []): string {
	const q = (s: string) => (/[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);
	const cmd = spec.shell ? spec.command : q(spec.command);
	const prefix = isWin && !spec.shell ? "& " : "";
	return prefix + [cmd, ...spec.args.map(q), ...extra].join(" ");
}

/** Best-effort: open a terminal window running the given pi arguments (for `pi auth login` etc.). */
export function openInTerminal(spec: LaunchSpec, extra: string[], cwd: string): boolean {
	const line = terminalCommand(spec, extra);
	try {
		if (isWin) {
			spawn("cmd.exe", ["/c", "start", "", "powershell.exe", "-NoExit", "-Command", line], {
				cwd,
				env: spec.env,
				detached: true,
				windowsHide: false,
				stdio: "ignore",
			}).unref();
			return true;
		}
		if (process.platform === "darwin") {
			const script = `tell application "Terminal" to do script ${JSON.stringify(`cd ${JSON.stringify(cwd)} && ${line}`)}`;
			spawn("osascript", ["-e", script, "-e", 'tell application "Terminal" to activate'], { detached: true, stdio: "ignore" }).unref();
			return true;
		}
		const child = spawn("x-terminal-emulator", ["-e", `sh -c '${line.replace(/'/g, "'\\''")}; exec $SHELL'`], {
			cwd,
			env: spec.env,
			detached: true,
			stdio: "ignore",
		});
		child.on("error", () => {});
		child.unref();
		return true;
	} catch {
		return false;
	}
}
