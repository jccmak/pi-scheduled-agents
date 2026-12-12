import { createHash } from "crypto";
import type { ModelDestination } from "./modelsConfig";

export type DiagnosticPhase = "connection" | "model-reply" | "tool-calls";
export interface DiagnosticDetails {
	api?: string;
	model?: string;
	endpoint?: string;
	headerNames?: string[];
	payloadSchema?: unknown[];
}
export interface DiagnosticRun {
	connection?: "ok" | "failed";
	reply?: { content?: unknown };
	toolCall?: { name?: unknown; arguments?: unknown };
	toolCallCount?: number;
	toolSucceeded?: boolean;
	details?: unknown;
	error?: string;
}
export interface ConnectionTestResult {
	ok: boolean;
	phase: DiagnosticPhase;
	status: string;
	details?: DiagnosticDetails;
	configFingerprint: string;
}
export interface ConnectionTestHost {
	resolveDestination(modelId: string): ModelDestination | null;
	configurationFingerprint?(modelId: string): string | null;
	runDiagnostic(modelId: string, destination: ModelDestination): Promise<DiagnosticRun>;
}

/** Run synthetic reply and harmless-tool checks using the host's Pi-backed diagnostic process. */
export async function testConnection(host: ConnectionTestHost, modelId: string): Promise<ConnectionTestResult> {
	const destination = host.resolveDestination(modelId);
	if (!destination) return { ok: false, phase: "connection", status: "Choose a configured provider/model.", configFingerprint: "" };
	const fingerprint = host.configurationFingerprint ? host.configurationFingerprint(modelId) ?? "" : createHash("sha256").update(JSON.stringify(destination)).digest("hex");
	let run: DiagnosticRun;
	try {
		run = await host.runDiagnostic(modelId, destination);
	} catch (error) {
		return { ok: false, phase: "connection", status: shortError(error), configFingerprint: fingerprint };
	}
	const details = sanitizeDiagnosticDetails(run.details);
	if (run.connection !== "ok") return { ok: false, phase: "connection", status: diagnosticError(run.error, "Pi could not connect to the configured model."), details, configFingerprint: fingerprint };
	if (typeof run.reply?.content !== "string" || !run.reply.content.trim()) {
		return { ok: false, phase: "model-reply", status: diagnosticError(run.error, "The model returned no usable text reply."), details, configFingerprint: fingerprint };
	}
	if (run.toolCallCount !== 1 || run.toolCall?.name !== "search_notes" || !validToolArguments(run.toolCall.arguments) || run.toolSucceeded !== true) {
		return { ok: false, phase: "tool-calls", status: diagnosticError(run.error, "The model did not complete the diagnostic tool call correctly."), details, configFingerprint: fingerprint };
	}
	return { ok: true, phase: "tool-calls", status: "Connection, model reply, and tool calls passed.", details, configFingerprint: fingerprint };
}

function diagnosticError(error: string | undefined, fallback: string): string {
	if (!error) return fallback;
	if (/timed out/i.test(error)) return "Pi diagnostic timed out.";
	const status = /HTTP (\d{3})/.exec(error)?.[1];
	if (status) return `Pi provider returned HTTP ${status}.`;
	if (/exit|spawn|launch|install/i.test(error)) return "Pi diagnostic could not start. Check Pi installation and runtime settings.";
	return fallback;
}

function validToolArguments(value: unknown): boolean {
	let args = value;
	if (typeof args === "string") {
		try { args = JSON.parse(args); } catch { return false; }
	}
	if (!args || typeof args !== "object" || Array.isArray(args)) return false;
	const object = args as Record<string, unknown>;
	return Object.keys(object).length === 2 && object.query === "diagnostic" && object.limit === 1;
}

function shortError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const safe = message
		.replace(/https?:\/\/[^\s"']+/g, (raw) => {
			try {
				const url = new URL(raw);
				url.username = "";
				url.password = "";
				if (url.search) url.search = "?…";
				return url.toString();
			} catch { return "endpoint"; }
		})
		.replace(/(Bearer\s+)[^\s,;]+/gi, "$1[redacted]")
		.replace(/\s+/g, " ");
	return safe.slice(0, 180) || "The diagnostic could not start.";
}

/** Retain only safe diagnostic fields. Never retain header values, prompt text, or URL query values. */
export function sanitizeDiagnosticDetails(input: unknown): DiagnosticDetails | undefined {
	if (!input || typeof input !== "object") return undefined;
	const value = input as Record<string, any>;
	const details: DiagnosticDetails = {};
	if (typeof value.api === "string") details.api = value.api.slice(0, 80);
	if (typeof value.model === "string") details.model = value.model.slice(0, 120);
	if (typeof value.configuredEndpoint === "string") details.endpoint = sanitizeEndpoint(value.configuredEndpoint);
	if (Array.isArray(value.headers) || (value.headers && typeof value.headers === "object")) {
		const names = Array.isArray(value.headers) ? value.headers : Object.keys(value.headers);
		details.headerNames = names.filter((name: unknown) => typeof name === "string" && !/authorization|api[-_]?key|token|secret|cookie/i.test(name)).map((name: string) => name.slice(0, 80)).sort();
	}
	const tools = value.payload?.tools;
	if (Array.isArray(tools)) {
		details.payloadSchema = tools.flatMap((tool: any) => {
			const fn = tool?.function;
			if (typeof fn?.name !== "string") return [];
			return [{ name: fn.name.slice(0, 80), parameters: sanitizeSchema(fn.parameters) }];
		});
	}
	return details;
}

function sanitizeEndpoint(raw: string): string | undefined {
	try {
		const url = new URL(raw);
		url.username = "";
		url.password = "";
		const hadQuery = !!url.search;
		url.search = "";
		url.hash = "";
		return `${url.toString().replace(/\/$/, "")}${hadQuery ? "?…" : ""}`.slice(0, 240);
	} catch { return undefined; }
}

function sanitizeSchema(value: unknown, depth = 0): unknown {
	if (depth > 6 || !value || typeof value !== "object") return undefined;
	const obj = value as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const key of ["type", "required", "properties", "items"]) {
		const item = obj[key];
		if (key === "properties" && item && typeof item === "object" && !Array.isArray(item)) {
			const props: Record<string, unknown> = {};
			for (const [name, child] of Object.entries(item as Record<string, unknown>).slice(0, 30)) props[name.slice(0, 80)] = sanitizeSchema(child, depth + 1);
			out[key] = props;
		} else if (key === "items" && item !== undefined) out[key] = sanitizeSchema(item, depth + 1);
		else if (key === "required" && Array.isArray(item)) out[key] = item.filter((x) => typeof x === "string").slice(0, 30);
		else if (typeof item === "string") out[key] = item.slice(0, 80);
	}
	return out;
}
