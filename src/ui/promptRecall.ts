export interface PromptDraft {
	text: string;
	start: number;
	end: number;
}

export interface PromptRecall {
	prompts: readonly string[];
	index: number;
	draft: PromptDraft;
}

export function promptHistoryDirection(event: Pick<KeyboardEvent, "key" | "altKey" | "metaKey" | "ctrlKey" | "shiftKey" | "isComposing">, mac: boolean): -1 | 1 | undefined {
	if (!event.altKey || event.metaKey !== mac || event.ctrlKey || event.shiftKey || event.isComposing) return;
	if (event.key === "ArrowUp") return -1;
	if (event.key === "ArrowDown") return 1;
}

/** Walk the current chat's prompts without losing the text or selection in the original draft. */
export function browsePrompts(
	prompts: readonly string[],
	direction: -1 | 1,
	current: PromptDraft,
	recall: PromptRecall | null,
): { value: PromptDraft; recall: PromptRecall | null } | undefined {
	const active = recall?.prompts === prompts ? recall : null;
	const index = (active?.index ?? prompts.length) + direction;
	if (index < 0 || index > prompts.length) return;
	if (index === prompts.length) return active ? { value: active.draft, recall: null } : undefined;
	const text = prompts[index];
	return { value: { text, start: text.length, end: text.length }, recall: { prompts, index, draft: active?.draft ?? current } };
}
