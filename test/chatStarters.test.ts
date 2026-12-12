import test from "node:test";
import assert from "node:assert/strict";
import { agentRunRequest, exactAgentMatches, shouldRunAgentRequest, CHAT_STARTERS, NEW_AGENT_STARTER, NEW_AGENT_TASK, isAgentDraftRequest, isAgentManagementRequest } from "../src/ui/chatStarters";
import { settleSetupStarter } from "../src/ui/setupSelection";
import { agentCheckRequest } from "../src/ui/agentAttention";

test("starter IDs are unique and intents and categories are valid", () => {
	assert.equal(new Set(CHAT_STARTERS.map((starter) => starter.id)).size, CHAT_STARTERS.length);
	assert.deepEqual(new Set(CHAT_STARTERS.map((starter) => starter.category)), new Set(["ask", "organize", "schedule"]));
	for (const starter of CHAT_STARTERS) assert.ok(["chat", "draft-agent"].includes(starter.intent));
	assert.deepEqual(CHAT_STARTERS.map((starter) => starter.label), [
		"Summarize this note", "Help me organize my inbox", "Give me a daily digest", "Find related notes", "Find open tasks", "Draft a project summary", "Prepare my weekly review", "Create an agent",
	]);
});

test("the new-agent button and chat bubble share an editable authoring starter", () => {
	assert.equal(CHAT_STARTERS.at(-1), NEW_AGENT_STARTER);
	assert.equal(NEW_AGENT_STARTER.intent, "draft-agent");
	assert.ok(NEW_AGENT_STARTER.prompt.includes(NEW_AGENT_TASK));
	assert.ok(isAgentDraftRequest(NEW_AGENT_STARTER.prompt));
});

test("schedule starters route to agent authoring", () => {
	assert.ok(CHAT_STARTERS.filter((starter) => starter.category === "schedule").every((starter) => starter.intent === "draft-agent"));
});

test("one-off inbox and project requests use general-purpose Chat", () => {
	for (const id of ["organize-inbox", "project-summary"]) {
		const starter = CHAT_STARTERS.find((entry) => entry.id === id);
		assert.equal(starter?.intent, "chat");
		assert.equal(isAgentDraftRequest(starter!.prompt), false);
	}
});

test("completed setup keeps the chosen prompt and intent, while dismissal restores the prior draft", () => {
	const state = { composerValue: "Draft an agent", draftBeforePendingSetup: "Earlier draft", pendingStarter: CHAT_STARTERS[3], authoringMode: true };
	const completed = settleSetupStarter(state, true);
	assert.equal(completed.composerValue, "Draft an agent");
	assert.equal(completed.authoringMode, true);
	assert.equal(completed.draftBeforePendingSetup, null);
	assert.equal(completed.pendingStarter, null);
	const dismissed = settleSetupStarter(state, false);
	assert.equal(dismissed.composerValue, "Earlier draft");
	assert.equal(dismissed.authoringMode, false);
	assert.equal(dismissed.pendingStarter, null);
});
test("direct agent creation and the slash shortcut route to isolated authoring", () => {
	for (const message of ["Create an agent called Scratch filing agent", "Can you set up an agent for my inbox?", "Please draft a weekly agent for open tasks", "I want an agent to review my inbox", "/create-agent Check my inbox", "Can you set up a scratch filing agent?"]) {
		assert.equal(isAgentDraftRequest(message), true, message);
	}
	for (const message of ["How do I create an agent?", "Summarize how to create an agent", "Don't create an agent", "Create a note about an agent", "Create an agent report"]) {
		assert.equal(isAgentDraftRequest(message), false, message);
	}
});

test("explicit management requests open live agent controls", () => {
	for (const text of ["/agents", "Show my agent schedules", "What agents need approval?", "Can you list pending agent approvals?"]) assert.equal(isAgentManagementRequest(text), true, text);
	for (const text of ["Create a weekly agent", "Explain agent schedules", "Find my appointments", "Show my holidays"]) assert.equal(isAgentManagementRequest(text), false, text);
});

test("only explicit run-agent commands route to saved agents", () => {
	assert.deepEqual(agentRunRequest("/run-agent"), { slash: true, explicit: true });
	assert.deepEqual(agentRunRequest("/run-agent Weekly digest"), { name: "Weekly digest", slash: true, explicit: true });
	const direct = agentRunRequest("Run Weekly digest now");
	assert.deepEqual(direct, { name: "Weekly digest", slash: false, explicit: false });
	assert.equal(shouldRunAgentRequest(direct!, []), false);
	assert.equal(shouldRunAgentRequest(direct!, [{}]), true);
	assert.deepEqual(agentRunRequest("Please run the Filing agent"), { name: "Filing agent", slash: false, explicit: true });
	for (const text of ["How do I run an agent?", "Run an agent now, please"]) assert.equal(agentRunRequest(text), undefined, text);
	const ordinary = agentRunRequest("Run to the store now");
	assert.ok(ordinary);
	assert.equal(shouldRunAgentRequest(ordinary, []), false);
});

test("agent name matching is exact, case-insensitive, and keeps ambiguity visible", () => {
	const entries = [{ spec: { name: "Weekly digest" } }, { spec: { name: "weekly digest" } }, { spec: { name: "Filing agent" } }];
	assert.equal(exactAgentMatches(entries, "Filing agent").length, 1);
	assert.equal(exactAgentMatches(entries, "Filing").length, 0);
	assert.equal(exactAgentMatches(entries, "Filing", false).length, 0);
	assert.equal(exactAgentMatches(entries, "Filing agent", false).length, 1);
	assert.equal(exactAgentMatches(entries, "WEEKLY DIGEST").length, 2);
});

test("chat can route general and named agent checks without sending them to the model", () => {
	assert.deepEqual(agentCheckRequest("What needs attention?"), {});
	assert.deepEqual(agentCheckRequest("Why can't Scratch filing agent run?"), { name: "Scratch filing agent" });
	assert.deepEqual(agentCheckRequest("/check-agents Scratch filing agent"), { name: "Scratch filing agent" });
	assert.equal(agentCheckRequest("Check my spelling"), undefined);
	assert.equal(agentCheckRequest("Why can't this note be renamed?"), undefined);
});
