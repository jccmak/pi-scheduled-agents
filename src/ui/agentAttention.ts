import type { ScheduleStatus } from "../agents/scheduler";

export interface AgentActivity {
	name: string;
	path: string;
	status: ScheduleStatus;
	needsApproval: boolean;
	failed: boolean;
	modelProblem?: string;
	scheduleError?: string;
	connectionProblem?: string;
	writeBlocker?: { path: string; suggestedFolder?: string };
}

export type AgentIssue = { kind: "model" | "schedule" | "configuration" | "connection" | "run" | "permissions"; detail: string; suggestedWriteFolder?: string };

/** Tool output uses fixed descriptions because validation errors can include content from the agent note. */
export function agentIssueSummary(issue: AgentIssue): string {
	switch (issue.kind) {
		case "model": return issue.detail === "No model is set for this agent or the vault." ? issue.detail : "The agent's model is not configured in Pi.";
		case "schedule": return "The schedule is invalid.";
		case "configuration": return "The agent has invalid settings. Open the agent note for details.";
		case "connection": return "The agent is waiting for its model server.";
		case "permissions": return "Write permissions blocked a change in the last run. Open Agent attention to review access.";
		case "run": return "The last run did not finish successfully.";
	}
}

function issueFor(item: AgentActivity): AgentIssue | undefined {
	if (item.scheduleError) return { kind: "schedule", detail: item.scheduleError };
	if (item.modelProblem) return { kind: "model", detail: item.modelProblem };
	if (item.status.kind === "invalid") return { kind: "configuration", detail: item.status.error };
	if (item.writeBlocker && !["disabled", "paused"].includes(item.status.kind)) {
		const { path, suggestedFolder } = item.writeBlocker;
		return { kind: "permissions", detail: suggestedFolder ? `Write access to ${suggestedFolder}/ is missing.` : `Writing to ${path} is blocked.`, suggestedWriteFolder: suggestedFolder };
	}
	if (item.connectionProblem && !["paused", "disabled"].includes(item.status.kind)) return { kind: "connection", detail: item.connectionProblem };
	if (item.status.kind === "waiting") return { kind: "connection", detail: item.status.detail };
	if (item.failed && !["disabled", "paused"].includes(item.status.kind)) return { kind: "run", detail: "The last run did not finish successfully." };
}

export function summarizeAgentAttention(items: AgentActivity[], schedulesEnabled: boolean) {
	const issues = items.flatMap((item) => {
		const issue = issueFor(item);
		return issue ? [{ ...item, issue }] : [];
	});
	const approvals = items.filter((item) => item.needsApproval && !issues.some(({ path, issue }) => path === item.path && ["model", "schedule", "configuration"].includes(issue.kind)));
	let next: { name: string; at: Date } | undefined;
	for (const item of items) {
		const { status } = item;
		if (schedulesEnabled && !item.needsApproval && !item.connectionProblem && status.kind === "scheduled" && status.next && (!next || status.next < next.at)) {
			next = { name: item.name, at: status.next };
		}
	}
	const schedulesOff = !schedulesEnabled && items.some(({ status }) => ["off-device", "changed", "needs-approval"].includes(status.kind));
	return { approvals, issues, next, schedulesOff };
}

/** These requests stay inside the plugin even if the model is unavailable. */
export function agentCheckRequest(text: string): { name?: string } | undefined {
	const request = text.trim().replace(/[?!.]+$/, "");
	if (/^(?:check (?:my )?agents|what needs attention|(?:which|what)(?: of my)? agents need attention|(?:why (?:can't|can’t|couldn't|couldn’t|didn't|didn’t) my agents? run))$/i.test(request)) return {};
	const named = /^(?:\/check-agents(?:\s+(.+))?|why (?:can't|can’t|couldn't|couldn’t|didn't|didn’t) (.+\bagent) run|(?:check|diagnose|help me fix) (.+\bagent))$/i.exec(request);
	if (!named) return;
	const name = named[1] ?? named[2] ?? named[3];
	return name ? { name } : {};
}

/** Local time shared with the agent rows and chat cues. */
export function whenLabel(when: Date, now: Date): string {
	const dayStamp = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
	const days = (dayStamp(when) - dayStamp(now)) / 86_400_000;
	const time = when.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
	if (days === 0) return `today ${time}`;
	if (days === 1) return `tomorrow ${time}`;
	const day = when.toLocaleDateString(undefined, days > 1 && days < 7 ? { weekday: "short" } : { month: "short", day: "numeric" });
	return `${day} ${time}`;
}
