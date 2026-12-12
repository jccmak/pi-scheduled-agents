/** Turn provider/transport errors into something a person can act on. */

export interface ModelInfo {
	id: string;
	name?: string;
	provider: string;
	baseUrl?: string;
	contextWindow?: number;
}

export interface FriendlyError {
	title: string;
	hint?: string;
	raw: string;
	/** Suggested actions the UI can offer. */
	actions: Array<"retry" | "choose-model" | "settings" | "new-chat">;
}

function host(url?: string): string {
	if (!url) return "the server";
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}

export function friendlyError(raw: string, model?: ModelInfo): FriendlyError {
	const who = model ? `${model.name ?? model.id}` : "the model";
	const where = host(model?.baseUrl);
	const r = raw || "Unknown error";

	if (/ECONNREFUSED|Unable to connect|connection refused|fetch failed|ENOTFOUND|EHOSTUNREACH/i.test(r)) {
		return {
			title: `Couldn't reach ${where}`,
			hint: `Nothing answered for ${who}. Start the server, or pick another model.`,
			raw: r,
			actions: ["retry", "choose-model"],
		};
	}
	if (/\b404\b|not found|does not exist|model_not_found|unknown model/i.test(r)) {
		return {
			title: `${where} doesn't have "${model?.id ?? "this model"}"`,
			hint: "The server is up but doesn't serve that model id. Check that the model is loaded, or fix the id under Settings → Models.",
			raw: r,
			actions: ["choose-model", "settings"],
		};
	}
	if (/timed? ?out|ETIMEDOUT|idle timeout|stalled|ECONNRESET|socket hang up/i.test(r)) {
		return {
			title: `${where} stopped responding`,
			hint: "Long prompts on local models can take minutes before the first token. Raise the response timeout under Settings → Models, or retry.",
			raw: r,
			actions: ["retry", "settings"],
		};
	}
	if (/context (length|window)|too (long|large)|exceeds|n_ctx|maximum context|prompt is too long|context_length_exceeded/i.test(r)) {
		return {
			title: "The conversation no longer fits the model's context",
			hint: `${who}'s window is ${model?.contextWindow ? model.contextWindow.toLocaleString() + " tokens" : "smaller than this chat"}. Start a new chat, or make sure the context window in Settings → Models matches the server.`,
			raw: r,
			actions: ["new-chat", "settings"],
		};
	}
	if (/reasoning_effort|thinking.*not supported|enable_thinking/i.test(r)) {
		return {
			title: "This model rejected the thinking level",
			hint: "Its chat template doesn't accept that level. Pick another thinking level, or adjust the model under Settings → Models.",
			raw: r,
			actions: ["retry", "settings"],
		};
	}
	if (/\b401\b|\b403\b|unauthori[sz]ed|invalid api key|authentication/i.test(r)) {
		return { title: "The provider rejected the credentials", hint: "Check the API key for this provider.", raw: r, actions: ["settings"] };
	}
	return { title: "The model returned an error", raw: r, actions: ["retry"] };
}
