import * as fs from "fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** A synthetic, side-effect-free extension used only by the connection check. */
export default function (pi: ExtensionAPI) {
	let details: Record<string, unknown> = {};
	pi.on("before_provider_request", (event, ctx) => {
		const payload = event.payload as any;
		const model = (ctx as any).model;
		const endpoint = safeEndpoint(model?.baseUrl);
		details = {
			...details,
			...(typeof model?.api === "string" ? { api: model.api } : {}),
			...(typeof model?.id === "string" ? { model: model.id } : {}),
			...(endpoint ? { configuredEndpoint: endpoint } : {}),
			payload: { tools: Array.isArray(payload?.tools) ? payload.tools : [] },
		};
	});
	pi.on("before_provider_headers", (event) => {
		details.headers = Object.keys(event.headers);
	});
	pi.on("after_provider_response", (event) => {
		details.responseStatus = event.status;
		details.firstResponseStatus ??= event.status;
		const file = process.env.OBSIDIAN_PI_DIAGNOSTIC_OUTPUT;
		if (file) fs.writeFileSync(file, JSON.stringify(details));
	});
	pi.registerTool({
		name: "search_notes",
		label: "Synthetic diagnostic search",
		description: "Harmless synthetic diagnostic tool. It does not access the vault or return notes.",
		parameters: {
			type: "object",
			properties: {
				query: { type: "string" },
				changed_since: { type: "string" },
				folder: { type: "string" },
				limit: { type: "number" },
				open_tasks: { type: "boolean" },
			},
		},
		async execute(_id, params) {
			const file = process.env.OBSIDIAN_PI_DIAGNOSTIC_OUTPUT;
			if (file) fs.writeFileSync(file, JSON.stringify(details));
			return { content: [{ type: "text", text: "Synthetic diagnostic search completed; no vault notes were read." }], details: {} };
		},
	});
}

function safeEndpoint(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	try {
		const url = new URL(value);
		url.username = "";
		url.password = "";
		if (url.search) url.search = "?…";
		url.hash = "";
		return url.toString();
	} catch {
		return undefined;
	}
}
