import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentActivity, agentIssueSummary, summarizeAgentAttention } from "../src/ui/agentAttention";

function agent(name: string, status: AgentActivity["status"], needsApproval = false, failed = false): AgentActivity {
	return { name, path: `Agents/${name}.md`, status, needsApproval, failed };
}

test("chat attention keeps approvals and failures separate from the next eligible run", () => {
	const soon = new Date(2026, 11, 7, 9);
	const later = new Date(2026, 11, 7, 10);
	const items = [
		agent("Scheduled later", { kind: "scheduled", next: later }),
		agent("Manual automatic writes", { kind: "manual" }, true),
		agent("Changed schedule", { kind: "changed" }, true),
		agent("Invalid schedule", { kind: "invalid", error: "Needs a time" }, false, true),
		agent("Scheduled first", { kind: "scheduled", next: soon }),
		agent("Waiting on Pi", { kind: "waiting", until: soon, detail: "Server unavailable" }),
	];
	const attention = summarizeAgentAttention(items, true);
	assert.deepEqual(attention.approvals.map((item) => item.name), ["Manual automatic writes", "Changed schedule"]);
	assert.deepEqual(attention.issues.map((item) => item.name), ["Invalid schedule", "Waiting on Pi"]);
	assert.deepEqual(attention.next, { name: "Scheduled first", at: soon });
});

test("chat distinguishes an off-device schedule from a manual agent", () => {
	assert.equal(summarizeAgentAttention([agent("Manual", { kind: "manual" })], false).schedulesOff, false);
	const attention = summarizeAgentAttention([agent("Digest", { kind: "off-device" })], false);
	assert.equal(attention.schedulesOff, true);
	assert.equal(attention.next, undefined);
});

test("an agent without a configured model offers a model repair before approval", () => {
	const broken = agent("Scratch filing agent", { kind: "invalid", error: "Choose a configured model before running this agent." }, true);
	broken.modelProblem = "No model is set for this agent or the vault.";
	const details = summarizeAgentAttention([broken], true);
	assert.deepEqual(details.approvals, []);
	assert.deepEqual(details.issues.map(({ name, issue }) => [name, issue]), [[broken.name, {
		kind: "model", detail: "No model is set for this agent or the vault.",
	}]]);
});

test("schedule and runtime issues offer distinct repairs", () => {
	const badSchedule = agent("Digest", { kind: "invalid", error: "Choose a time" });
	badSchedule.scheduleError = "Choose a time";
	const offline = agent("Inbox", { kind: "waiting", until: new Date(), detail: "Waiting for local model" });
	const failed = agent("Reports", { kind: "manual" }, false, true);
	const details = summarizeAgentAttention([badSchedule, offline, failed], true);
	assert.deepEqual(details.issues.map(({ issue }) => issue.kind), ["schedule", "connection", "run"]);
});

test("chat tool summaries use a safe fixed description for note-derived errors", () => {
	assert.equal(agentIssueSummary({ kind: "configuration", detail: "invalid YAML near private text" }), "The agent has invalid settings. Open the agent note for details.");
	assert.equal(agentIssueSummary({ kind: "model", detail: "No model is set for this agent or the vault." }), "No model is set for this agent or the vault.");
});
