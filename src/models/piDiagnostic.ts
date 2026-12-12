import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { PiRpcClient } from "../rpc";
import type { LaunchSpec } from "../runtime";
import type { DiagnosticRun } from "./connectionTest";
import type { ModelDestination } from "./modelsConfig";

export type SettlementOutcome = "settled" | "process-exit" | "timed-out" | "cancelled";
export interface SettlementWait {
	promise: Promise<SettlementOutcome>;
	cancel(): void;
}

/** A settlement signal that always resolves, including when cancelled before it is awaited. */
export function createSettlementGate(): { promise: Promise<SettlementOutcome>; finish(outcome: SettlementOutcome): void } {
	let resolve!: (outcome: SettlementOutcome) => void;
	let finished = false;
	const promise = new Promise<SettlementOutcome>((done) => (resolve = done));
	return {
		promise,
		finish(outcome) {
			if (finished) return;
			finished = true;
			resolve(outcome);
		},
	};
}

/** Attach both the command and settlement handlers immediately; cancellation never leaves an unhandled rejection. */
export async function awaitCommandAndSettlement<T>(command: Promise<T>, wait: SettlementWait): Promise<[T, SettlementOutcome]> {
	try {
		return await Promise.all([command, wait.promise]);
	} catch (error) {
		wait.cancel();
		throw error;
	}
}

/** Run synthetic checks in an ephemeral Pi process with only the diagnostic extension enabled. */
export async function runPiDiagnostic(launch: LaunchSpec, _cwd: string, diagnosticExtension: string, destination: ModelDestination): Promise<DiagnosticRun> {
	// Windows' shell fallback joins argv into a command string; model IDs and extension paths must stay argv-safe.
	if (launch.shell) return { connection: "failed", error: "This Pi launcher requires shell interpolation. Set a direct Pi path or use the managed runtime." };
	const output = path.join(os.tmpdir(), `pi-diagnostic-${process.pid}-${Date.now()}.json`);
	const args = [
		...launch.args,
		"--mode", "rpc", "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-themes", "--no-mcp", "--no-builtin-tools",
		"--tools", "search_notes", "--model", destination.modelId, "--extension", diagnosticExtension,
	];
	const client = new PiRpcClient();
	const spec = { ...launch, args, env: { ...launch.env, OBSIDIAN_PI_DIAGNOSTIC_OUTPUT: output } };
	let reply = "";
	let toolCall: DiagnosticRun["toolCall"];
	let toolCallCount = 0;
	let toolCallId: string | undefined;
	let toolSucceeded = false;
	let phaseError = false;
	let phase: "reply" | "tool" = "reply";
	let settleCount = 0;
	const pending = new Set<{ target: number; finish(outcome: SettlementOutcome): void; timer: ReturnType<typeof setTimeout> }>();
	const readDetails = (): any => {
		try { return JSON.parse(fs.readFileSync(output, "utf8")); } catch { return undefined; }
	};
	const waitUntilSettled = (target: number): SettlementWait => {
		if (settleCount >= target) return { promise: Promise.resolve<SettlementOutcome>("settled"), cancel() {} };
		const gate = createSettlementGate();
		let entry!: { target: number; finish(outcome: SettlementOutcome): void; timer: ReturnType<typeof setTimeout> };
		entry = {
			target,
			finish: (outcome) => { clearTimeout(entry.timer); pending.delete(entry); gate.finish(outcome); },
			timer: setTimeout(() => entry.finish("timed-out"), 90_000),
		};
		pending.add(entry);
		return { promise: gate.promise, cancel: () => entry.finish("cancelled") };
	};
	const offExit = client.onExit((code) => {
		for (const entry of [...pending]) entry.finish("process-exit");
	});
	let offRecord = () => {};
	try {
		client.start(spec, os.tmpdir());
		offRecord = client.onRecord((record) => {
			if (record.type === "message_end" && record.message?.role === "assistant") {
				if (record.message.stopReason === "error") phaseError = true;
				if (phase === "reply" && record.message.stopReason !== "error") {
					const content = record.message.content;
					reply = typeof content === "string" ? content : Array.isArray(content) ? content.filter((part: any) => part?.type === "text").map((part: any) => part.text).join(" ") : "";
				}
			}
			if (phase === "tool" && record.type === "tool_execution_start" && record.toolName === "search_notes") {
				toolCallCount++;
				if (toolCallCount > 1) toolSucceeded = false;
				toolCallId = record.toolCallId;
				toolCall = { name: record.toolName, arguments: record.args };
			}
			if (phase === "tool" && record.type === "tool_execution_end" && record.toolName === "search_notes" && record.toolCallId === toolCallId) {
				toolSucceeded = toolCallCount === 1 && !record.isError;
			}
			if (record.type === "agent_settled") {
				settleCount++;
				for (const entry of [...pending]) if (entry.target <= settleCount) entry.finish("settled");
			}
		});

		const prompt = async (message: string) => {
			const settling = waitUntilSettled(settleCount + 1);
			try {
				const [, outcome] = await awaitCommandAndSettlement(client.request("prompt", { message }, 10_000), settling);
				if (outcome !== "settled") throw new Error(outcome === "timed-out" ? "Pi diagnostic timed out." : "Pi exited before the diagnostic settled.");
			} catch (error) {
				settling.cancel();
				await abortAndObserve(client, settleCount, waitUntilSettled);
				throw error;
			}
		};
		await prompt("Reply with one short sentence confirming this synthetic connection check is working.");
		const firstDetails = readDetails();
		const firstStatus = firstDetails?.firstResponseStatus;
		const connection = typeof firstStatus === "number" ? (firstStatus >= 200 && firstStatus < 300 ? "ok" : "failed") : (reply.trim() ? "ok" : "failed");
		if (connection !== "ok") return { connection, error: phaseError ? "The model request failed." : "Pi did not receive a provider response." };
		if (!reply.trim()) return { connection: "ok", reply: { content: "" }, error: "The model returned no usable text reply.", details: firstDetails };
		phase = "tool";
		phaseError = false;
		await prompt("Use search_notes exactly once with query set to 'diagnostic' and limit 1. Do not write anything else.");
		const details = readDetails() ?? firstDetails;
		return {
			connection: "ok",
			reply: { content: reply },
			toolCall,
			toolCallCount,
			toolSucceeded: toolSucceeded && !phaseError,
			details,
			...(phaseError ? { error: "The tool-call request failed." } : {}),
		};
	} catch (error) {
		const details = readDetails();
		const firstStatus = details?.firstResponseStatus;
		const connection = typeof firstStatus === "number" ? (firstStatus >= 200 && firstStatus < 300 ? "ok" : "failed") : (reply.trim() ? "ok" : "failed");
		return { connection, reply: { content: reply }, toolCall, toolCallCount, toolSucceeded: false, details, error: safeError(error) };
	} finally {
		offRecord();
		offExit();
		for (const entry of [...pending]) entry.finish("cancelled");
		await client.stop();
		try { fs.rmSync(output, { force: true }); } catch { /* No diagnostic artifact is retained. */ }
	}
}

async function abortAndObserve(
	client: PiRpcClient,
	settleCount: number,
	waitUntilSettled: (target: number) => SettlementWait,
): Promise<void> {
	if (!client.running) return;
	const settling = waitUntilSettled(settleCount + 1);
	const observed = Promise.race([settling.promise, new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 2500))]);
	try { await Promise.all([client.request("abort", {}, 2000), observed]); } catch { await observed; /* The run may already have settled. */ }
	settling.cancel();
}

function safeError(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	if (/timed out/i.test(text)) return "Pi diagnostic timed out.";
	if (/exit/i.test(text)) return "Pi exited before the diagnostic completed.";
	if (/spawn|ENOENT|EACCES/i.test(text)) return "Pi diagnostic could not start. Check Pi installation and runtime settings.";
	return "Pi diagnostic did not complete.";
}
