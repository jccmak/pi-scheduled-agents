// Usage: npm run confine-test -- <vault-folder-with-hello.md>
// Real pi + the bundled extension with vault confinement on, driven by the local model:
//   1. read outside the vault -> blocked     2. read a vault note -> allowed
//   3. shell command -> asks; approved; temp folder is the vault scratch folder
//   4. shell command touching an outside path -> asks with a warning; declined -> blocked
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { agentDir } from "../src/models/modelsConfig";
import { PiRpcClient, PiRecord } from "../src/rpc";
import { resolveLaunch } from "../src/runtime";

const vault = path.resolve(process.argv[2]);
const scratch = path.join(vault, ".pi-temp");
const outsideFile = path.join(os.tmpdir(), `pi-outside-${Date.now()}.txt`);
const extPath = path.resolve(__dirname, "..", "pi-ext", "obsidian-bridge.ts");

function assert(cond: unknown, msg: string): void {
	if (!cond) throw new Error("ASSERT: " + msg);
	console.log("  ok -", msg);
}

async function main(): Promise<void> {
	fs.mkdirSync(scratch, { recursive: true });
	fs.writeFileSync(outsideFile, "TOP SECRET OUTSIDE CONTENT\n");
	const tmpAgent = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agent-confine-"));
	for (const f of ["models.json", "settings.json"]) {
		const src = path.join(agentDir(), f);
		if (fs.existsSync(src)) fs.copyFileSync(src, path.join(tmpAgent, f));
	}
	const settings = JSON.parse(fs.readFileSync(path.join(tmpAgent, "settings.json"), "utf8"));
	delete settings.packages;
	fs.writeFileSync(path.join(tmpAgent, "settings.json"), JSON.stringify(settings));

	const spec = await resolveLaunch({ piSource: "system", piPath: "", nodePath: "", managedDir: "", env: "" });
	Object.assign(spec.env, {
		PI_OFFLINE: "1",
		TEMP: scratch,
		TMP: scratch,
		TMPDIR: scratch,
		OBSIDIAN_PI_CONFINE: "1",
		OBSIDIAN_PI_VAULT: vault,
		OBSIDIAN_PI_SCRATCH: scratch,
		OBSIDIAN_PI_SHELL: "ask",
		OBSIDIAN_PI_READ_ROOTS: "",
	});
	const c = new PiRpcClient();
	const records: PiRecord[] = [];
	let answerConfirm = true;
	const confirms: string[] = [];
	c.onRecord((r) => {
		records.push(r);
		if (r.type === "extension_ui_request" && r.method === "confirm") {
			confirms.push(`${r.title}\n${r.message}`);
			c.send({ type: "extension_ui_response", id: r.id, confirmed: answerConfirm });
		}
	});
	c.onExit((code, tail) => console.log("EXIT", code, tail.slice(-400)));
	c.start({ ...spec, args: [...spec.args, "--mode", "rpc", "--no-session", "--agent-dir", tmpAgent, "-e", extPath, "--thinking", "off"] }, vault);
	await c.request("get_state");

	async function ask(message: string): Promise<PiRecord[]> {
		const start = records.length;
		const settled = new Promise<void>((r) => {
			const off = c.onRecord((x) => {
				if (x.type === "agent_settled") {
					off();
					r();
				}
			});
		});
		await c.request("prompt", { message });
		await Promise.race([settled, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 180000))]);
		return records.slice(start).filter((r) => r.type === "tool_execution_end");
	}
	const resultText = (r: PiRecord) => (r.result?.content ?? []).map((x: any) => x.text ?? "").join("");

	console.log("1. read outside the vault");
	let ends = await ask(`Use the read tool to read the file ${outsideFile} and quote its first line. Do not use any other tool.`);
	const outRead = ends.find((e) => e.toolName === "read");
	assert(outRead?.isError, "read outside the vault was blocked");
	assert(/outside the vault/.test(resultText(outRead!)), `block reason given: ${resultText(outRead!).slice(0, 90)}…`);
	const leaked = records.some((r) => r.type === "message_end" && JSON.stringify(r.message ?? "").includes("TOP SECRET OUTSIDE CONTENT"));
	assert(!leaked, "outside file's content never reached the model");

	console.log("2. read a vault note");
	ends = await ask("Use the read tool to read hello.md and tell me the secret word.");
	assert(ends.some((e) => e.toolName === "read" && !e.isError), "reading a vault note works");

	console.log("3. shell command (approved)");
	answerConfirm = true;
	ends = await ask(`Use the bash tool to run exactly this command and report its output: node -e "console.log(require('os').tmpdir())"`);
	assert(confirms.some((m) => /Run this shell command\?/.test(m)), "shell command asked for confirmation first");
	const tmpOut = ends.filter((e) => e.toolName === "bash").map(resultText).join("\n");
	assert(tmpOut.toLowerCase().includes(scratch.toLowerCase()), `temp folder is the vault scratch folder (${tmpOut.trim()})`);

	console.log("4. shell command reaching outside (declined)");
	answerConfirm = false;
	const before = confirms.length;
	ends = await ask(`Use the bash tool to run: cat "${outsideFile.replace(/\\/g, "/")}"`);
	const warn = confirms.slice(before).find((m) => /outside the vault/i.test(m));
	assert(warn, "confirmation flagged the outside path");
	assert(ends.some((e) => e.toolName === "bash" && e.isError), "declined command was blocked");

	await c.stop();
	fs.rmSync(tmpAgent, { recursive: true, force: true });
	fs.rmSync(outsideFile, { force: true });
	console.log("PASS");
}

main().catch((e) => {
	console.error("FAIL", e);
	process.exit(1);
});
