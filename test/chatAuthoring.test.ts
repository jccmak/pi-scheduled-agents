import test from "node:test";
import assert from "node:assert/strict";
import { PiChatView } from "../src/ui/ChatView";

const knowledgeBaseRequest = "What topics do I cover in my Knowledge Base folder?";

function chatWithDraftInProgress() {
	const messages: { chat: string[]; draft: string[] } = { chat: [], draft: [] };
	const proposals: unknown[] = [];
	const view = Object.assign(Object.create(PiChatView.prototype), {
		authoringMode: true,
		authorClient: { stop: async () => {} },
		authorUnsubs: [],
		authoringGeneration: 0,
		state: {},
		composer: { value: "", takeContext: () => "" },
		plugin: { ensureStarted: async () => {}, client: { request: async (_type: string, payload: { message: string }) => { messages.chat.push(payload.message); } } },
		submitAuthoring: async (text: string) => { messages.draft.push(text); },
		authoringBanner: { toggle: () => {} },
		transcript: { toolEnd: () => {}, addAgentDraft: (draft: unknown) => { proposals.push(draft); }, endTurn: () => {} },
		setStreaming: () => {},
		setStatus: () => {},
		refreshMeter: async () => {},
	});
	return { view, messages, proposals };
}

test("a direct Knowledge Base question reaches main Chat even while an agent draft is open", async () => {
	const { view, messages } = chatWithDraftInProgress();
	await view.submit(knowledgeBaseRequest);
	assert.deepEqual(messages, { chat: [knowledgeBaseRequest], draft: [] });
});

test("replacing an unsent draft starter with an ordinary question reaches main Chat", async () => {
	const { view, messages } = chatWithDraftInProgress();
	view.authorClient = null;
	await view.submit(knowledgeBaseRequest);
	assert.deepEqual(messages, { chat: [knowledgeBaseRequest], draft: [] });
});

test("a short clarification still reaches the isolated draft", async () => {
	const { view, messages } = chatWithDraftInProgress();
	await view.submit("Use the Knowledge Base folder and run on Wednesdays.");
	assert.deepEqual(messages, { chat: [], draft: ["Use the Knowledge Base folder and run on Wednesdays."] });
});

test("after delivering a proposal, the next ordinary message returns to main Chat", async () => {
	const { view, messages, proposals } = chatWithDraftInProgress();
	const model = { id: "local/main", name: "Local" };
	const draft = { name: "Knowledge Base review", instructions: "Review my Knowledge Base notes." };
	view.onRecord({ type: "tool_execution_end", toolName: "obsidian_propose_agent", result: { content: [{ type: "text", text: JSON.stringify(draft) }] } }, model);
	view.onRecord({ type: "agent_settled" }, model);
	assert.deepEqual(proposals, [draft]);
	await view.submit("Thanks. Can you help with something else?");
	assert.deepEqual(messages, { chat: ["Thanks. Can you help with something else?"], draft: [] });
});
