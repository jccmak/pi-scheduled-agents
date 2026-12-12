export interface ChatStarter {
	id: string;
	label: string;
	prompt: string;
	category: "ask" | "organize" | "schedule";
	intent: "chat" | "draft-agent";
}

export const CREATE_AGENT_COMMAND = "/create-agent";
export const MANAGE_AGENTS_COMMAND = "/agents";
export const RUN_AGENT_COMMAND = "/run-agent";

/** Match only explicit run commands so ordinary chat remains an LLM request. */
export function agentRunRequest(text: string): { name?: string; slash: boolean; explicit: boolean } | undefined {
	const request = text.trim();
	const slash = /^\/run-agent(?:\s+(.+?))?\s*$/i.exec(request);
	if (slash) return { slash: true, explicit: true, ...(slash[1]?.trim() ? { name: slash[1].trim() } : {}) };
	const direct = /^(?:please\s+)?run\s+(.+?)(\s+now|\s+agent)[.!?]*$/i.exec(request);
	if (!direct) return undefined;
	const name = direct[1].trim().replace(/^the\s+/i, "").trim();
	return name ? { name: direct[2].trim().toLowerCase() === "agent" ? `${name} agent` : name, slash: false, explicit: direct[2].trim().toLowerCase() === "agent" } : undefined;
}

/** Resolve a requested name only when it matches one saved agent exactly. */
export function exactAgentMatches<T extends { spec: { name: string } }>(entries: T[], name: string, allowAgentSuffix = true): T[] {
	const key = name.trim().toLocaleLowerCase();
	const exact = entries.filter(({ spec }) => spec.name.trim().toLocaleLowerCase() === key);
	if (exact.length || !allowAgentSuffix || !/\s+agent$/i.test(name)) return exact;
	const withoutSuffix = key.replace(/\s+agent$/i, "");
	return entries.filter(({ spec }) => spec.name.trim().toLocaleLowerCase() === withoutSuffix);
}

export function shouldRunAgentRequest(request: { name?: string; slash: boolean; explicit: boolean }, matches: unknown[]): boolean {
	return request.slash || request.explicit || !request.name || matches.length > 0;
}

/** Open live controls for explicit management requests. */
export function isAgentManagementRequest(text: string): boolean {
	const request = text.trim().toLowerCase().replace(/[?!.]+$/, "");
	if (request === MANAGE_AGENTS_COMMAND) return true;
	return /^(?:(?:please|can you|could you)\s+)*(?:show|list|open|manage)\s+(?:me\s+)?(?:my\s+|the\s+)?(?:agents|agent schedules|agent approvals|pending agent approvals|agent activity)$/.test(request)
		|| /^(?:what|which) agents (?:need approval|need attention|are scheduled|will run next)$/.test(request);
}

/** Route explicit creation requests before ordinary chat attaches context or offers shell tools. */
export function isAgentDraftRequest(text: string): boolean {
	const request = text.trim();
	if (/^\/create-agent(?:\s|$)/i.test(request)) return true;
	const intent = /^(?:(?:please|can you|could you|would you|help me|i want you to|i want to|i'd like you to)\s+)*(?:(?:create|draft|make|build|set\s*up|configure|add)\s+(?:(?:me|us)\s+)?|i (?:want|need)\s+)/i.exec(request);
	if (!intent) return false;
	const subject = /^(?<prefix>(?:[\w-]+\s+){0,5}?)(?:sub[- ]?)?agent\b(?!\s+(?:report|summary|note|documentation)\b)/i.exec(request.slice(intent[0].length));
	return !!subject && !/\b(?:about|for|or|and|note|report|summary|documentation|file|folder|script|instructions?|how)\b/i.test(subject.groups?.prefix ?? "");
}

/** A new command or a standalone vault task can leave an in-progress agent draft. */
export function isDirectVaultRequest(text: string): boolean {
	const request = text.trim().replace(/^(?:(?:please|can you|could you|would you)\s+)*/i, "");
	if (request.startsWith("/")) return true;
	if (/\b(?:the|this|that|my|new)\s+(?:agent|draft|proposal)\b/i.test(request)) return false;
	return /^(?:read|scan|summari[sz]e|inspect|open|list|search|find|organize|move|file|tag|append|create|show|what|which|tell me|give me)\b/i.test(request)
		&& /\b(?:knowledge base|vault|folders?|notes?|files?)\b|\[\[/i.test(request);
}

export const NEW_AGENT_TASK = "[What should the agent do?]";

export const NEW_AGENT_STARTER: ChatStarter = {
	id: "new-agent",
	label: "Create an agent",
	category: "organize",
	intent: "draft-agent",
	prompt: `Help me create an agent.

Task: ${NEW_AGENT_TASK}
Folders: [What can it read or change?]
Schedule: [On demand, or when should it run?]

Ask me about any missing details before proposing a draft.`,
};

/** Starter bubbles for an empty chat. */
export const CHAT_STARTERS: readonly ChatStarter[] = [
	{ id: "summarize-note", label: "Summarize this note", prompt: "Summarize the selected note and pull out open questions. If no note is selected, ask me which note to summarize.", category: "ask", intent: "chat" },
	{ id: "organize-inbox", label: "Help me organize my inbox", prompt: "Inspect my inbox and suggest where its notes belong. Ask me which folder to use if the inbox isn't clear.", category: "organize", intent: "chat" },
	{ id: "daily-digest", label: "Give me a daily digest", prompt: "Draft a daily agent for recent notes and open tasks. Ask me which folders it may read and where it should save its digest.", category: "schedule", intent: "draft-agent" },
	{ id: "related-notes", label: "Find related notes", prompt: "Find relevant notes and explain the connection with links. Ask what note or topic to start from if it isn't clear.", category: "ask", intent: "chat" },
	{ id: "open-tasks", label: "Find open tasks", prompt: "List unchecked tasks from a folder I select. Ask me which folder to use if it isn't clear.", category: "ask", intent: "chat" },
	{ id: "project-summary", label: "Draft a project summary", prompt: "Read the relevant notes and draft a project summary here. Ask me which project to use if it isn't clear.", category: "organize", intent: "chat" },
	{ id: "weekly-review", label: "Prepare my weekly review", prompt: "Draft a weekly agent for changes, open tasks, and follow-ups in chosen folders. Ask me which folders it may read and where it should save its review.", category: "schedule", intent: "draft-agent" },
	NEW_AGENT_STARTER,
];
