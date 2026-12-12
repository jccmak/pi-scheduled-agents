// Usage: npm run smoke -- <system|managed|auto> <vault-folder> [managed-install-dir]
// Drives the real runtime + RPC client against pi, outside Obsidian (obsidian is stubbed).
import { resolveLaunch } from "../src/runtime";
import { PiRpcClient } from "../src/rpc";

const mode = process.argv[2] ?? "system";
const vault = process.argv[3];
const managedDir = process.argv[4] ?? "";

async function main() {
  const settings: any = { piSource: mode, piPath: "", nodePath: "", managedDir, env: "" };
  const spec = await resolveLaunch(settings);
  console.log("launch:", spec.describe, "\n  cmd:", spec.command, spec.args.join(" "));
  const c = new PiRpcClient();
  c.onExit((code, tail) => console.log("EXIT", code, tail.split("\n").filter(l=>!l.includes("Warning: Extension")).slice(-5).join("\n")));
  const seen: string[] = [];
  let text = "";
  const settled = new Promise<void>((res) => c.onRecord((r) => {
    seen.push(r.type === "message_update" ? "mu:" + r.assistantMessageEvent.type : r.type);
    if (r.type === "message_update" && r.assistantMessageEvent.type === "text_delta") text += r.assistantMessageEvent.delta;
    if (r.type === "tool_execution_end") console.log("  tool:", r.toolName, r.isError ? "ERR" : "ok");
    if (r.type === "agent_settled") res();
  }));
  c.start({ ...spec, args: [...spec.args, "--mode", "rpc", "--no-session"] }, vault);
  const state = await c.request("get_state");
  console.log("model:", state.model?.provider + "/" + state.model?.id, "thinking:", state.thinkingLevel);
  const models = await c.request("get_available_models");
  console.log("models:", models.models.length);
  const lv = await c.request("get_available_thinking_levels");
  console.log("levels:", lv.levels.join(","));
  // Error path: unknown model must reject cleanly, not hang.
  await c.request("set_model", { provider: "nope", modelId: "nope" }).then(() => console.log("set_model bogus: unexpectedly ok"), (e) => console.log("set_model bogus rejected:", e.message));
  const r = await c.request("prompt", { message: "<obsidian-context>\nThe user is viewing the note: hello.md\n</obsidian-context>\n\nRead the active note with your read tool and reply with only its exact contents." });
  console.log("prompt disposition:", r.disposition);
  await Promise.race([settled, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 120000))]);
  console.log("assistant text:", JSON.stringify(text.trim()));
  console.log("event types:", [...new Set(seen)].join(" "));
  const msgs = await c.request("get_messages");
  console.log("history roles:", msgs.messages.map((m: any) => m.role).join(","));
  const t0 = Date.now();
  await c.stop();
  console.log(`stopped in ${Date.now() - t0}ms, running=${c.running}`);
}
main().catch((e) => { console.error("FAIL", e); process.exit(1); });
