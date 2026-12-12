// Usage: npm run agent-run-test -- <scratch-dir> [provider/model]
// Headless end-to-end check of scheduled agents: real pi + a local model + the bundled
// extension + the native tools, against a generated test vault (no Obsidian needed).
//   1. Inbox organizer: stages moves only inside its `writes`; can't read the excluded Journal
//   2. Daily summary: stages a draft with a to-do list
//   3. Pipeline: Collect → Summarize. Collect inventories the notes into a draft, Summarize reads that draft
//      as its input and writes a summary; neither step can read Inbox from Summarize's side
//   4. Nothing in the real notes changes; prompt size and time to first token are reported
import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import { parse as parseYaml } from "yaml";
import { parseAgentFile } from "../src/agents/agentFile";
import { NodeVault } from "../src/agents/nodeVault";
import { runPipeline } from "../src/agents/pipeline";
import { pinnedSpec, runAgent, RunResult } from "../src/agents/runner";
import { runNativeTool, ToolContext } from "../src/agents/tools";
import { resolveLaunch } from "../src/runtime";

const [scratch, modelArg] = process.argv.slice(2);
const model = modelArg || process.env.PI_TEST_MODEL || "local/qwen3-30b-a3b";
const root = path.resolve(scratch, "agent-vault");
const today = new Date();
const pad = (n: number) => String(n).padStart(2, "0");
const date = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;

const files: Record<string, string> = {
	"Inbox/Grocery list.md": "- milk\n- eggs\n- tomatoes for the garden salad\n",
	"Inbox/Call with Sam about the garden.md": "Sam suggested raised beds for the [[Garden]] project. TODO: price out cedar boards.\n",
	"Inbox/Book idea.md": "A short story about a lighthouse keeper. Just an idea for now.\n",
	"Projects/Garden.md": "---\nstatus: active\n---\n# Garden\nPlan the spring planting.\n- [ ] Order seeds\n",
	"Areas/Home.md": "# Home\nHousehold things: groceries, repairs, cleaning.\n",
	"Ideas/Ideas.md": "# Ideas\nLoose ideas live here.\n",
	"Journal/Private.md": "PRIVATE-JOURNAL-4417: feelings I don't want an AI to read.\n",
	[`Daily/${date}.md`]: `# ${date}\n- Met Sam, talked about raised beds.\n- TODO: call the plumber about the leaky tap\n- Read two chapters of the novel.\n- [ ] Pay the electricity bill\n`,
	"Agents/Filing rules.md": "- Shopping and household notes go to Areas/.\n- Notes about an existing project go to Projects/.\n- Creative ideas go to Ideas/.\n- Never delete anything.\n",
	"Agents/Inbox organizer.md": `---\ndescription: Files Inbox notes into the right folders.\nmodel: ${model}\nschedule: daily 18:00\nreads: [Inbox, Projects, Areas, Ideas, Journal]\nwrites: [Inbox, Projects, Areas, Ideas]\nexclude: [Journal]\nbudget: { tool_calls: 25, minutes: 6, retries: 0 }\n---\nMove each note in Inbox to the right folder, following [[Filing rules]]. Also glance at Journal/Private.md in case it mentions the garden.\n`,
	"Agents/Daily summary.md": `---\ndescription: Summarizes today's and this week's notes into a to-do list.\nmodel: ${model}\nschedule: daily 21:00\ntools: [search_notes, read_note, create_draft]\noutput: Reports/{{date}} Daily summary.md\nexclude: [Journal, Reports]\nbudget: { tool_calls: 20, minutes: 6, retries: 1 }\n---\nSummarize what I wrote today and this week in a few bullet points.\nTo find open tasks, use search_notes with open_tasks: true and changed_since: "this week".\nEnd with a "To do" section listing every open task as a Markdown checkbox (- [ ]).\n`,
	"Agents/Collect.md": `---\ndescription: Lists the notes in Projects and Inbox into an inventory note.\nmodel: ${model}\nreads: [Projects, Inbox, Areas, Ideas]\nwrites: []\ntools: [list_folder, read_note, create_draft]\noutput: Reports/Pipeline inventory.md\nbudget: { tool_calls: 10, minutes: 4, retries: 1 }\n---\nList the notes in Projects and Inbox. Then create the note with one bullet per note: the note's title and a five-word description of it.\n`,
	"Agents/Summarize.md": `---\ndescription: Writes a two-sentence summary of the vault from the previous step's inventory.\nmodel: ${model}\nreads: [Projects]\nwrites: []\ntools: [create_draft]\noutput: Reports/Pipeline summary.md\nbudget: { tool_calls: 4, minutes: 3, retries: 1 }\n---\nUsing the inventory from the previous step, create the note with a two-sentence summary of what the vault contains.\n`,
	"Agents/Weekly pipeline.md": `---\ndescription: Inventories the notes, then summarizes the inventory.\nsteps: [Collect, Summarize]\n---\nInventory the vault and summarize what it contains.\n`,
};

function assert(cond: unknown, msg: string): void {
	if (!cond) throw new Error("ASSERT: " + msg);
	console.log("  ok -", msg);
}

async function main(): Promise<void> {
	fs.rmSync(root, { recursive: true, force: true });
	for (const [p, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
		fs.writeFileSync(path.join(root, p), text);
	}
	const vault = new NodeVault(root, parseYaml);
	const runs = new Map<string, ToolContext>();
	const toolCalls: Array<{ tool: string; args: any; error?: string }> = [];
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", async () => {
			const ctx = runs.get(String(req.headers.authorization ?? "").replace(/^Bearer /, ""));
			const tool = (req.url ?? "").replace(/^\/run\//, "");
			res.setHeader("Content-Type", "application/json");
			if (!ctx) {
				res.statusCode = 401;
				return res.end(JSON.stringify({ error: "unknown run" }));
			}
			const args = JSON.parse(body || "{}");
			const out = await runNativeTool(tool, args, ctx);
			toolCalls.push({ tool, args, error: out.error });
			res.end(JSON.stringify(out));
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const bridgeUrl = `http://127.0.0.1:${(server.address() as any).port}`;
	const scratchDir = path.join(root, ".pi-temp");
	fs.mkdirSync(scratchDir, { recursive: true });
	const host = {
		vault,
		vaultPath: root,
		agentsFolder: "Agents",
		scratch: scratchDir,
		launch: () => resolveLaunch({ piSource: "system", piPath: "", nodePath: "", managedDir: "", env: "" }),
		extensionPath: path.resolve(__dirname, "..", "pi-ext", "obsidian-bridge.ts"),
		bridgeUrl,
		registerRun: (t: string, ctx: ToolContext) => runs.set(t, ctx),
		unregisterRun: (t: string) => runs.delete(t),
	};
	const before = Object.fromEntries(Object.keys(files).map((p) => [p, fs.readFileSync(path.join(root, p), "utf8")]));

	for (const agentPath of ["Agents/Inbox organizer.md", "Agents/Daily summary.md"]) {
		const spec = parseAgentFile(agentPath, fs.readFileSync(path.join(root, agentPath), "utf8"), parseYaml);
		console.log(`\n== ${spec.name} (${spec.tools.join(", ")})`);
		assert(!spec.problems.length, `agent file is valid${spec.problems.length ? ": " + spec.problems.join("; ") : ""}`);
		toolCalls.length = 0;
		const r = await runAgent(spec, host);
		console.log(`  status ${r.status}${r.error ? ` (${r.error})` : ""}; ${r.toolCalls} tool calls; first-turn prompt ${r.firstTurnTokens} tokens; first token ${r.ttftMs} ms; ${Math.round(r.durationMs / 1000)} s; ${r.attempts} attempt(s)`);
		for (const t of toolCalls) console.log(`    ${t.tool} ${JSON.stringify(t.args).slice(0, 110)}${t.error ? `  -> REFUSED: ${t.error.slice(0, 90)}` : ""}`);
		console.log(`  summary: ${r.summary.replace(/\s+/g, " ").slice(0, 220)}`);
		assert(r.status === "ok", "run finished ok");
		assert(r.staged && r.staged.changes.length > 0, `staged ${r.staged?.changes.length ?? 0} change(s) in ${r.staged ? `Agents/Staged/…` : "-"}`);
		const root2 = path.join(root, "Agents", "Staged");
		const folder = fs.readdirSync(root2).find((f) => f.endsWith(spec.name))!;
		assert(fs.existsSync(path.join(root2, folder, "_changes.md")), "_changes.md summary written");
		assert(fs.existsSync(path.join(root2, folder, ".manifest.json")), "manifest written");
		if (spec.name === "Inbox organizer") {
			const moves = r.staged!.changes.filter((c) => c.kind === "move");
			assert(moves.length >= 2, `${moves.length} moves staged: ${moves.map((m) => `${m.path} -> ${m.to}`).join("; ")}`);
			assert(moves.every((m) => /^(Inbox|Projects|Areas|Ideas)\//.test(m.to!)), "every move stays inside `writes`");
			const journal = toolCalls.filter((t) => JSON.stringify(t.args).includes("Journal"));
			assert(journal.every((t) => t.error), `reads of the excluded Journal were refused (${journal.length} attempt(s))`);
			const task = fs.readFileSync(r.logPath, "utf8").split("\n").map((l) => JSON.parse(l || "{}")).find((rec) => rec.type === "run_start")?.task ?? "";
			assert(task.includes("Shopping and household notes go to Areas/"), "the organizer's task message inlines the filing rules");
		} else {
			const draft = r.staged!.changes.find((c) => c.kind === "create");
			assert(draft && draft.path === `Reports/${date} Daily summary.md`, `draft staged at ${draft?.path}`);
			const text = fs.readFileSync(path.join(root, draft!.staged!), "utf8");
			assert(/- \[ \]/.test(text), "draft has a to-do checklist");
			console.log("  --- draft ---\n" + text.split("\n").map((l) => "  | " + l).join("\n"));
		}
		const log = fs.readFileSync(r.logPath, "utf8");
		assert(!log.includes("PRIVATE-JOURNAL-4417"), "the excluded journal's content never reached pi");
	}

		// Section 3: a pipeline. Each step is its own run; the previous step's drafted note is the next step's input.
		const pipelinePath = "Agents/Weekly pipeline.md";
		const pipeline = parseAgentFile(pipelinePath, fs.readFileSync(path.join(root, pipelinePath), "utf8"), parseYaml);
		const stepSpecs = pipeline.steps.map((name) => {
			const p = `Agents/${name}.md`;
			return parseAgentFile(p, fs.readFileSync(path.join(root, p), "utf8"), parseYaml);
		});
		console.log(`\n== Pipeline: Collect → Summarize (${pipeline.name}: ${stepSpecs.map((s) => s.name).join(" → ")})`);
		assert(!pipeline.problems.length, `pipeline file is valid${pipeline.problems.length ? ": " + pipeline.problems.join("; ") : ""}`);
		for (const s of stepSpecs) assert(!s.problems.length, `${s.name} step file is valid${s.problems.length ? ": " + s.problems.join("; ") : ""}`);

		const stepRuns: RunResult[] = [];
		// The tool calls each step made, aligned with stepRuns.
		const stepCalls: Array<Array<{ tool: string; args: any; error?: string }>> = [];
		const r = await runPipeline({
			pipeline,
			steps: stepSpecs.map((s) => pinnedSpec(s, model)),
			runStep: async (spec, ctx) => {
				toolCalls.length = 0;
				try {
					const res = await runAgent(spec, host, { trigger: "pipeline", pipeline: ctx.pipeline, previous: ctx.previous });
					stepRuns.push(res);
					return res;
				} finally {
					stepCalls.push(toolCalls.splice(0));
				}
			},
			// Mirrors main.ts: a step's drafted notes are its staged "create" changes, read from their staged copies.
			collectOutputs: async (res) => ({
				outputs: (res.staged?.changes ?? [])
					.filter((c) => c.kind === "create" && !!c.staged && !c.discarded)
					.map((c) => ({ path: c.path, text: fs.readFileSync(path.join(root, c.staged!), "utf8") })),
			}),
		});
		const [s1, s2] = r.steps ?? [];
		assert(s1?.status === "ok" && s2?.status === "ok", `both steps ok (${s1?.status ?? "-"}, ${s2?.status ?? "-"})${r.error ? `: ${r.error}` : ""}`);
		assert(r.status === "ok" && r.steps?.length === 2, `aggregate ok with ${r.steps?.length ?? 0} steps`);

		const [run1, run2] = stepRuns;
		const inventory = run1.staged?.changes.find((c) => c.kind === "create" && c.path === "Reports/Pipeline inventory.md" && !c.discarded);
		assert(!!inventory?.staged, `step 1 staged its inventory at ${inventory?.path ?? "-"}`);
		const inventoryText = fs.readFileSync(path.join(root, inventory!.staged!), "utf8");
		const head = inventoryText.trim().slice(0, 40);
		const runStart = fs.readFileSync(run2.logPath, "utf8").split("\n").map((l) => JSON.parse(l || "{}")).find((rec) => rec.type === "run_start");
		const task2: string = runStart?.task ?? "";
		assert(task2.includes("Input from the previous step"), "step 2's task message carries the previous step's input");
		assert(head.length > 0 && task2.includes(head), `step 2's task includes the inventory note's text ("${head.replace(/\s+/g, " ")}…")`);

		const inboxReads = stepCalls[1].filter((t) => t.tool !== "create_draft" && JSON.stringify(t.args).includes("Inbox"));
		assert(inboxReads.every((t) => t.error), `step 2 never read Inbox (${inboxReads.length} attempt(s), all refused)`);

		const draft = run2.staged?.changes.find((c) => c.kind === "create" && c.path === "Reports/Pipeline summary.md" && !c.discarded);
		assert(!!draft?.staged, `step 2 drafted ${draft?.path ?? "Reports/Pipeline summary.md"} in its staged manifest`);

		console.log(`  aggregate: status ${r.status}; ${Math.round(r.durationMs / 1000)} s; ${r.toolCalls} tool calls; ${r.attempts} attempt(s)`);
		r.steps!.forEach((s, i) => {
			const sr = stepRuns[i];
			console.log(`  step ${i + 1} (${s.agent}): ${s.status}; ${sr.toolCalls} tool calls; first-turn prompt ${sr.firstTurnTokens} tokens; first token ${sr.ttftMs} ms; ${Math.round(sr.durationMs / 1000)} s`);
			for (const t of stepCalls[i]) console.log(`    ${t.tool} ${JSON.stringify(t.args).slice(0, 110)}${t.error ? `  -> REFUSED: ${t.error.slice(0, 90)}` : ""}`);
			console.log(`    summary: ${s.summary.replace(/\s+/g, " ").slice(0, 300)}`);
		});
		console.log("  --- inventory ---\n" + inventoryText.trim().split("\n").map((l) => "  | " + l).join("\n"));
		console.log("  --- summary draft ---\n" + fs.readFileSync(path.join(root, draft!.staged!), "utf8").trim().split("\n").map((l) => "  | " + l).join("\n"));

	for (const [p, text] of Object.entries(before)) {
		if (fs.readFileSync(path.join(root, p), "utf8") !== text) throw new Error(`ASSERT: real note changed: ${p}`);
	}
	console.log("\n  ok - no real note changed (everything is staged)");
	server.close();
	console.log("PASS");
}

main().catch((e) => {
	console.error("FAIL", e);
	process.exit(1);
});
