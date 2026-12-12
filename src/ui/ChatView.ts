import { FuzzySuggestModal, ItemView, MarkdownView, Menu, Notice, setIcon, TFile, WorkspaceLeaf } from "obsidian";
import type PiPlugin from "../main";
import { formatTokens, isLocalUrl, ModelDestination } from "../models/modelsConfig";
import { PiRpcClient, type PiRecord } from "../rpc";
import { AgentsStrip, describeAgentResult } from "./AgentsStrip";
import { Composer, SlashCommand } from "./Composer";
import { friendlyError, FriendlyError, ModelInfo } from "./errors";
import { findSessionDir, listSessions, relativeTime } from "./history";
import { resolveLaunch, SHELL_POLICY_LABELS, type ShellPolicy } from "../runtime";
import { SetupCard } from "./Setup";
import { CONTEXT_RE, Transcript, textOf } from "./Transcript";
import { agentRunRequest, exactAgentMatches, shouldRunAgentRequest, CREATE_AGENT_COMMAND, MANAGE_AGENTS_COMMAND, NEW_AGENT_STARTER, NEW_AGENT_TASK, RUN_AGENT_COMMAND, ChatStarter, isAgentDraftRequest, isAgentManagementRequest, isDirectVaultRequest } from "./chatStarters";
import { AgentDraft, validateAgentDraft } from "../agents/agentDraft";
import { settleSetupStarter } from "./setupSelection";
import { AGENTS_ICON, CHAT_ICON } from "./icons";
import { AgentManagementPanel, AgentManagementSection } from "./AgentsView";
import { openAgentCreation } from "./AgentCreationModal";
import { openAgentModel } from "./AgentModelModal";
import { openAgentPermissions } from "./AgentPermissionsModal";
import { openAgentSchedule } from "./AgentScheduleModal";
import { agentCheckRequest, agentIssueSummary, whenLabel, type AgentIssue } from "./agentAttention";
import { openReview } from "./ReviewModal";
import { openRunLog } from "./RunLogModal";
import type { AgentEntry } from "../agents/scheduler";

export const VIEW_TYPE_PI = "pi-copilot-chat";
let workspaceTabId = 0;
type AttentionTopic = "issue" | "approval" | "review" | "schedule" | "trash";
const COMPOSER_SHELL_LABEL: Record<ShellPolicy, string> = { ask: "Ask", allow: "Allow", off: "Blocked" };

interface Model extends ModelInfo {
	reasoning?: boolean;
	input?: string[];
}

function authoringRouteKey(model: string, destination: ModelDestination): string {
	return JSON.stringify([model, destination.api, destination.baseUrl]);
}

export class PiChatView extends ItemView {
	private transcript!: Transcript;
	private composer!: Composer;
	private bannerEl!: HTMLElement;
	private authoringBanner!: HTMLElement;
	private railEl!: HTMLElement;
	private queueEl!: HTMLElement;
	private statusEl!: HTMLElement;
	private meterEl!: HTMLElement;
	private agentsBadgeEl!: HTMLElement;
	private chatTab!: HTMLButtonElement;
	private agentsTab!: HTMLButtonElement;
	private chatActions!: HTMLElement;
	private modelControls!: HTMLElement;
	private shellPermissionButton!: HTMLButtonElement;
	private shellPermissionLabel!: HTMLElement;
	private agentActions!: HTMLElement;
	private chatEl!: HTMLElement;
	private managementEl!: HTMLElement;
	private attentionEl!: HTMLElement;
	private attentionButton!: HTMLButtonElement;
	private attentionDot!: HTMLElement;
	private attentionReport!: HTMLElement;
	private attentionFilter?: string;
	private attentionOpen = false;
	private attentionPrompt?: { text: string; agent?: string; topic: AttentionTopic };
	private management: AgentManagementPanel | null = null;
	private attentionTimer: number | null = null;
	private attentionGeneration = 0;
	private attentionKey = "";
	private popoverEl: HTMLElement | null = null;

	private unsubs: Array<() => void> = [];
	private streaming = false;
	private state: any = {};
	private models: Model[] = [];
	private commands: SlashCommand[] = [];
	private thinkingLevels: string[] = ["off"];
	private lastError: string | null = null;
	private setupHostEl!: HTMLElement;
	private agents!: AgentsStrip;
	private setup: SetupCard | null = null;
	/** Time-to-first-token tracking for the message just sent. */
	private sentAt = 0;
	private awaitingFirstToken = false;
	private firstTokenWaiters: Array<(ms: number | null) => void> = [];
	private authorClient: PiRpcClient | null = null;
	private authorUnsubs: Array<() => void> = [];
	private authoringMode = false;
	private authoringComplete = false;
	private authoringGeneration = 0;
	private pendingStarter: ChatStarter | null = null;
	private draftBeforePendingSetup: string | null = null;
	private authoringRoute: string | null = null;

	constructor(
		leaf: WorkspaceLeaf,
		private plugin: PiPlugin,
	) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE_PI;
	}
	getDisplayText(): string {
		return "Pi chat";
	}
	getIcon(): string {
		return CHAT_ICON;
	}

	private get client() {
		return this.plugin.client;
	}
	private get model(): Model | undefined {
		return this.state?.model;
	}

	// ------------------------------------------------------------------ layout

	async onOpen(): Promise<void> {
		this.contentEl.empty();
		this.contentEl.addClass("pi-view");
		const id = `pi-workspace-${++workspaceTabId}`;
		this.buildWorkspaceStrip(id);
		const root = (this.chatEl = this.contentEl.createDiv({ cls: "pi-chat-workspace", attr: { id: `${id}-chat`, role: "tabpanel", "aria-labelledby": this.chatTab.id } }));
		this.managementEl = this.contentEl.createDiv({ cls: "pi-chat-management", attr: { id: `${id}-agents`, role: "tabpanel", "aria-labelledby": this.agentsTab.id } });
		this.managementEl.hide();

		this.bannerEl = root.createDiv({ cls: "pi-banner" });
		this.bannerEl.hide();
		this.authoringBanner = root.createDiv({ cls: "pi-banner", attr: { "aria-label": "Agent drafting" } });
		this.authoringBanner.createSpan({ text: "Drafting an agent" });
		const exitDraft = this.authoringBanner.createEl("button", { text: "Back to chat", attr: { type: "button" } });
		exitDraft.onclick = () => {
			if (this.pendingStarter?.prompt === this.composer.value) this.composer.value = "";
			void this.exitAgentAuthoring();
			this.composer.focus();
		};
		this.authoringBanner.hide();
		this.setupHostEl = root.createDiv({ cls: "pi-setup-host" });
		this.transcript = new Transcript(root, {
			app: this.app,
			component: this,
			vaultPath: this.plugin.vaultPath,
			sourcePath: () => this.plugin.activeFile()?.path ?? "",
			onEdit: (i, text) => void this.startEdit(i, text),
			onRegenerate: (i) => void this.regenerate(i),
			onErrorAction: (a) => this.errorAction(a),
			insertText: (t, mode) => this.insertIntoNote(t, mode),
			canReplace: () => !!this.editor()?.somethingSelected(),
			copy: (t) => void navigator.clipboard.writeText(t).then(() => new Notice("Copied.")),
			openPath: (p) => void this.app.workspace.openLinkText(p, "", false),
			suggest: (starter) => this.selectStarter(starter),
			saveAgentDraft: (draft, config) => this.plugin.saveAgentDraft(draft, config),
			previewAgent: (file) => this.plugin.previewAgent(file),
			runAgent: (file) => this.plugin.runAgentManually(file),
			setAgentSchedule: (file, suggested) => openAgentSchedule(this.plugin, file, suggested),
			openAgents: () => this.openAgentManagement("agents"),
			reviewPreview: (root) => void openReview(this.plugin, root),
		});

		const dock = root.createDiv({ cls: "pi-dock" });
		this.attentionEl = this.chatActions.createDiv({ cls: "pi-chat-agent-attention" });
		this.attentionButton = this.attentionEl.createEl("button", { cls: "clickable-icon", attr: { type: "button", "aria-label": "Agent attention", title: "Agent attention", "aria-expanded": "false", "aria-controls": `${id}-attention` } });
		setIcon(this.attentionButton, "bot");
		this.attentionDot = this.attentionButton.createSpan({ cls: "pi-agent-attention-dot", attr: { "aria-hidden": "true" } });
		this.attentionButton.onclick = () => {
			if (this.attentionOpen) this.toggleAgentCheck(false);
			else this.checkAgents();
		};
		this.attentionReport = this.attentionEl.createDiv({ cls: "pi-agent-attention-report", attr: { id: `${id}-attention`, role: "menu", "aria-label": "Agent attention and statuses" } });
		this.attentionEl.addEventListener("keydown", (event) => {
			if (event.key === "Escape") {
				event.preventDefault();
				this.toggleAgentCheck(false);
				this.attentionButton.focus();
			} else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				const items = Array.from(this.attentionReport.querySelectorAll<HTMLElement>("[role='menuitem'], .pi-agent-attention-action"));
				if (!items.length) return;
				event.preventDefault();
				const current = items.indexOf(this.contentEl.ownerDocument.activeElement as HTMLElement);
				items[(current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus();
			}
		});
		this.toggleAgentCheck(false);
		this.attentionKey = "";
		this.railEl = dock.createDiv({ cls: "pi-rail" });
		this.agents = new AgentsStrip(dock, {
			model: (id) => {
				if (!id) return null;
				const m = this.models.find((x) => `${x.provider}/${x.id}` === id || x.id === id);
				if (!m) return null;
				return { name: m.name ?? m.id, local: isLocalUrl(m.baseUrl), health: m.baseUrl ? this.plugin.health.get(m.baseUrl).state : "unknown" };
			},
			stop: (runId) => void this.client.request("prompt", { message: `/subagents-stop ${runId}` }).catch((e) => new Notice(`Couldn't stop the agent: ${(e as Error).message}`)),
		});
		this.registerInterval(window.setInterval(() => this.agents.tick(), 1000));
		this.queueEl = dock.createDiv({ cls: "pi-queue" });
		this.queueEl.hide();

		this.statusEl = dock.createDiv({ cls: "pi-status" });
		this.meterEl = this.contentEl.ownerDocument.createElement("div");
		this.meterEl.addClass("pi-meter");
		this.meterEl.setAttr("role", "img");
		this.meterEl.hide();
		this.refreshAgentsBadge();
		this.registerEvent(this.plugin.events.on("pending-count", () => this.refreshAgentsBadge()));
		this.registerEvent(this.plugin.events.on("agents-changed", () => this.scheduleAgentAttention()));
		this.registerEvent(this.plugin.events.on("agent-run", () => this.scheduleAgentAttention()));
		this.register(this.plugin.health.onChange(() => this.scheduleAgentAttention()));
		this.registerInterval(window.setInterval(() => this.scheduleAgentAttention(), 30_000));

		this.composer = new Composer(
			dock,
			{
				app: this.app,
				activeFile: () => this.plugin.activeFile(),
				selectionInEditor: () => {
					const ed = this.editor();
					const text = ed?.getSelection();
					return text ? { text, source: this.plugin.lastMarkdownView?.file?.path } : null;
				},
				commands: () => [
					{ name: RUN_AGENT_COMMAND.slice(1), description: "Run a saved agent now" },
					{ name: CREATE_AGENT_COMMAND.slice(1), description: "Draft a scheduled agent in chat" },
					{ name: MANAGE_AGENTS_COMMAND.slice(1), description: "Review agent activity, approvals and schedules" },
					{ name: "check-agents", description: "Check agents for issues, approvals and pending reviews" },
					...this.commands,
				],
				sendShortcut: () => this.plugin.settings.sendShortcut,
				pastPrompts: () => this.transcript.pastPrompts,
				isStreaming: () => this.streaming,
				onSubmit: (t) => void this.submit(t),
				onStop: () => void this.abort(),
				renderCommandPermissions: (el) => this.renderShellPermissions(el),
				mountModelControls: (el) => {
					this.modelControls = el;
					this.renderModelControls();
				},
				contextMeter: this.meterEl,
			},
			this.plugin.settings.includeActiveNote,
		);
		this.registerEvent(this.plugin.events.on("shell-policy-changed", () => this.refreshShellPermissionButton()));
		this.registerEvent(this.plugin.events.on("pi-started", () => this.refreshShellPermissionButton()));

		const rerenderBadges = () => this.composer.renderBadges();
		this.registerEvent(this.app.workspace.on("active-leaf-change", () => {
			rerenderBadges();
			this.scheduleAgentAttention();
		}));
		this.registerEvent(this.app.workspace.on("file-open", rerenderBadges));
		this.registerEvent(this.plugin.events.on("models-changed", () => {
			void this.reloadModels();
			this.scheduleAgentAttention();
		}));
		this.registerDomEvent(document, "mousedown", (e) => {
			if (this.popoverEl && !this.popoverEl.contains(e.target as Node)) this.closePopover();
		});

		this.scheduleAgentAttention();
		await this.connect();
	}

	async onClose(): Promise<void> {
		this.attentionGeneration++;
		if (this.attentionTimer !== null) window.clearTimeout(this.attentionTimer);
		this.attentionTimer = null;
		if (this.management) this.removeChild(this.management);
		this.management = null;
		this.unsubs.forEach((u) => u());
		this.unsubs = [];
		await this.stopAuthoringClient();
		this.closePopover();
	}

	private buildWorkspaceStrip(id: string): void {
		const strip = this.contentEl.createDiv({ cls: "pi-workspace-strip" });
		const tabs = strip.createDiv({ cls: "pi-workspace-tabs", attr: { role: "tablist", "aria-label": "Pi workspace" } });
		const tab = (mode: "chat" | "agents", label: string, icon: string) => {
			const selected = mode === "chat";
			const button = tabs.createEl("button", { attr: {
				id: `${id}-${mode}-tab`, type: "button", role: "tab", "aria-controls": `${id}-${mode}`,
				"aria-selected": String(selected), tabindex: selected ? "0" : "-1",
			} });
			setIcon(button.createSpan({ attr: { "aria-hidden": "true" } }), icon);
			button.createSpan({ text: label });
			button.onclick = () => selected ? this.showChat() : this.openAgentManagement();
			return button;
		};
		this.chatTab = tab("chat", "Chat", CHAT_ICON);
		this.agentsTab = tab("agents", "Agents", AGENTS_ICON);
		this.agentsBadgeEl = this.agentsTab.createSpan({ cls: "pi-agents-badge", attr: { "aria-hidden": "true" } });
		tabs.addEventListener("keydown", (event) => {
			if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
			event.preventDefault();
			const selectChat = event.key === "Home" || (event.key !== "End" && event.target === this.agentsTab);
			if (selectChat) this.showChat();
			else this.openAgentManagement();
		});
		this.chatActions = strip.createDiv({ cls: "pi-workspace-actions", attr: { role: "group", "aria-label": "Chat actions" } });
		this.iconButton(this.chatActions, "plus", "New chat", () => void this.newSession());
		this.iconButton(this.chatActions, "history", "Chat history", (e) => this.openHistory(e));
		this.iconButton(this.chatActions, "more-horizontal", "More", (e) => this.openMore(e));
		this.agentActions = strip.createDiv({ cls: "pi-workspace-actions", attr: { role: "group", "aria-label": "Agent actions" } });
		this.agentActions.hide();
	}

	openAgentManagement(section?: AgentManagementSection, focusTab = true): void {
		this.closePopover();
		if (!this.management) {
			const setup = () => { this.showChat(); this.showSetup(); };
			this.management = this.addChild(new AgentManagementPanel(this.managementEl, this.plugin, {
				section,
				actionsEl: this.agentActions,
				onNewAgent: () => this.startAgentAuthoring(),
				onManualAgent: () => {
					const model = this.model;
					openAgentCreation(this.plugin, { preferredModel: model && `${model.provider}/${model.id}`, onSetup: setup });
				},
				onSetup: setup,
			}));
		} else if (section) this.management.showSection(section);
		this.selectWorkspaceTab(false, focusTab);
	}

	showChat(focusTab = true): void {
		if (!this.chatEl.isShown()) this.closePopover();
		this.management?.cancelConfirmation();
		this.selectWorkspaceTab(true, focusTab);
		this.scheduleAgentAttention();
	}

	private selectWorkspaceTab(chat: boolean, focusTab: boolean): void {
		this.chatEl.toggle(chat);
		this.chatActions.toggle(chat);
		this.managementEl.toggle(!chat);
		this.agentActions.toggle(!chat);
		this.chatTab.setAttr("aria-selected", String(chat));
		this.agentsTab.setAttr("aria-selected", String(!chat));
		this.chatTab.tabIndex = chat ? 0 : -1;
		this.agentsTab.tabIndex = chat ? -1 : 0;
		if (focusTab) (chat ? this.chatTab : this.agentsTab).focus();
	}

	private scheduleAgentAttention(): void {
		if (!this.chatEl.isShown() || this.attentionTimer !== null) return;
		this.attentionTimer = window.setTimeout(() => {
			this.attentionTimer = null;
			void this.renderAgentAttention().catch((error) => console.error("[pi-copilot] couldn't refresh agent attention", error));
		}, 150);
	}

	private async renderAgentAttention(): Promise<void> {
		const gen = ++this.attentionGeneration;
		const { pending, entries, issues, approvals, schedulesOff, trash, next } = await this.plugin.agentCheckSnapshot();
		if (gen !== this.attentionGeneration) return;
		const nextLabel = next ? `Next ${whenLabel(next.at, new Date())} · ${next.name}` : "";
		const key = JSON.stringify([pending.map((run) => [run.root, run.manifest.agent]), approvals, issues,
			schedulesOff, trash.length, nextLabel, this.attentionFilter, entries.map(({ path, spec }) => [path, spec.name, spec.model, spec.schedule, spec.raw.reads, spec.raw.writes, spec.raw.exclude, this.plugin.lastRuns.get(path)?.logPath])]);
		if (key === this.attentionKey) return;
		this.attentionKey = key;
		const count = pending.length + approvals.length + issues.length + Number(schedulesOff);
		this.attentionDot.toggle(count > 0);
		this.attentionButton.setAttr("aria-label", count ? `Agent attention, ${count} ${count === 1 ? "item needs" : "items need"} action` : "Agent attention, no items need action");
		this.attentionButton.title = count ? `Agent attention (${count})` : "Agent attention";
		this.attentionReport.empty();
		const matches = (name: string) => !this.attentionFilter || name.toLowerCase() === this.attentionFilter.toLowerCase();
		const report = this.attentionReport;
		if (this.attentionFilter) {
			const clearFilter = report.createEl("button", { text: "Check all agents", attr: { type: "button" } });
			clearFilter.onclick = () => this.checkAgents();
		}
		let reports = 0;
		for (const item of issues.filter(({ name }) => matches(name))) {
			const entry = entries.find(({ path }) => path === item.path);
			if (entry) this.addAttentionRow(report, item.name, item.issue.detail, this.issueAction(entry, item.issue), { text: `Help me resolve this issue for the agent “${item.name}”. ${agentIssueSummary(item.issue)}`, agent: item.name, topic: "issue" });
			reports++;
		}
		for (const { path, name, status } of approvals.filter(({ name }) => matches(name))) {
			this.addAttentionRow(report, name, status.kind === "changed" ? "Changed since it was approved." : "Needs approval on this device.", {
				label: "Review approval", run: () => {
					const file = this.app.vault.getAbstractFileByPath(path);
					if (file instanceof TFile) void this.plugin.approveAgent(file);
				},
			}, { text: `Help me review the approval for agent “${name}”.`, agent: name, topic: "approval" });
			reports++;
		}
		for (const run of pending.filter(({ manifest }) => matches(manifest.agent))) {
			this.addAttentionRow(report, run.manifest.agent, "Changes are ready for review.", { label: "Review changes", run: () => void openReview(this.plugin, run.root) }, { text: `Help me review the changes from “${run.manifest.agent}”.`, agent: run.manifest.agent, topic: "review" });
			reports++;
		}
		if (!this.attentionFilter && schedulesOff) {
			this.addAttentionRow(report, "Scheduled runs", "Off on this device.", { label: "Open scheduling", run: () => this.openAgentManagement("agents") }, { text: "Help me review scheduled runs on this device.", topic: "schedule" });
			reports++;
		}
		if (!reports && (this.attentionFilter || !trash.length)) report.createDiv({ cls: "pi-muted", text: this.attentionFilter && !entries.some(({ spec }) => matches(spec.name))
			? `No agent named ${this.attentionFilter}.` : "Nothing needs attention here." });
		if (!this.attentionFilter && trash.length) this.addAttentionRow(report, "Trash", `${trash.length} recoverable ${trash.length === 1 ? "run" : "runs"}.`, {
			label: "View trash", run: () => this.openAgentManagement("trash"),
		}, { text: "Show me recoverable agent runs in Trash.", topic: "trash" });
		if (nextLabel) report.createDiv({ cls: "pi-agent-attention-info", text: nextLabel });
	}

	checkAgents(name?: string): void {
		if (!this.attentionEl) return;
		this.attentionKey = "";
		this.attentionReport.setText("Checking agents…");
		this.attentionFilter = name;
		this.showChat(false);
		this.toggleAgentCheck(true);
		this.scheduleAgentAttention();
	}

	private toggleAgentCheck(open: boolean): void {
		this.attentionOpen = open;
		this.attentionButton.setAttr("aria-expanded", String(open));
		this.attentionReport.toggle(open);
		if (open) this.scheduleAgentAttention();
	}

	private addAttentionRow(parent: HTMLElement, name: string, detail: string, action: { label: string; run: () => void }, prompt: { text: string; agent?: string; topic: AttentionTopic }): void {
		const row = parent.createDiv({ cls: "pi-agent-attention-row" });
		const select = row.createEl("button", { cls: "pi-agent-attention-select", attr: { type: "button", role: "menuitem", "aria-label": `Ask about ${name}: ${detail}` } });
		select.createEl("strong", { text: name });
		select.createDiv({ cls: "pi-muted", text: detail });
		select.onclick = () => {
			this.attentionPrompt = prompt;
			this.composer.value = prompt.text;
			this.toggleAgentCheck(false);
			this.composer.focus();
		};
		row.createEl("button", { cls: "pi-agent-attention-action", text: action.label, attr: { type: "button", "aria-label": `${action.label} for ${name}`, title: action.label } }).onclick = () => {
			this.toggleAgentCheck(false);
			action.run();
		};
	}

	private async respondToAttentionPrompt({ agent, topic }: { agent?: string; topic: AttentionTopic }): Promise<void> {
		try {
			const { pending, entries, issues, approvals, schedulesOff, trash } = await this.plugin.agentCheckSnapshot();
			const matches = (name: string) => !agent || agent === name;
			const issue = topic === "issue" ? issues.find(({ name }) => matches(name)) : undefined;
			if (issue) {
				const entry = entries.find(({ path }) => path === issue.path);
				if (entry) {
					const action = this.issueAction(entry, issue.issue);
					this.transcript.addAgentCheckResult(issue.name, [issue.issue.detail], action);
					return;
				}
			}
			const status: string[] = [];
			const reviews = pending.filter(({ manifest }) => matches(manifest.agent)).length;
			const needed = approvals.filter(({ name }) => matches(name)).length;
			if (topic === "review" && reviews) status.push(`${reviews} ${reviews === 1 ? "run needs" : "runs need"} review.`);
			if (topic === "approval" && needed) status.push(`${needed} ${needed === 1 ? "agent needs" : "agents need"} approval.`);
			if (topic === "schedule") status.push(schedulesOff ? "Scheduled runs are off on this device." : "No scheduling action is required.");
			if (topic === "trash") status.push(`${trash.length} recoverable ${trash.length === 1 ? "run" : "runs"} in Trash.`);
			this.transcript.addAgentCheckResult(agent ?? "Agent status", status.length ? status : ["Nothing needs attention here."], { label: "Open agent attention", run: () => this.checkAgents(agent) });
		} catch (error) {
			console.error("[pi-copilot] couldn't check agent status", error);
			this.transcript.addAgentCheckResult("Agent status", ["Couldn't read current status."], { label: "Try again", run: () => void this.respondToAttentionPrompt({ agent, topic }) });
		}
	}

	private issueAction(entry: AgentEntry, issue: AgentIssue): { label: string; run: () => void } {
		const withFile = (action: (file: TFile) => void) => () => {
			const file = this.app.vault.getAbstractFileByPath(entry.path);
			if (file instanceof TFile) action(file);
		};
		if (issue.kind === "model") return { label: "Choose model", run: withFile((file) => openAgentModel(this.plugin, file, {
			selected: entry.spec.model,
			preferred: this.model && `${this.model.provider}/${this.model.id}`,
			onSetup: () => this.showSetup(),
		})) };
		if (issue.kind === "schedule") return { label: "Edit schedule", run: withFile((file) => openAgentSchedule(this.plugin, file, entry.spec.schedule)) };
		if (issue.kind === "permissions") return {
			label: issue.suggestedWriteFolder ? `Allow ${issue.suggestedWriteFolder}/` : "Edit permissions",
			run: withFile((file) => openAgentPermissions(this.plugin, file, entry.spec, issue.suggestedWriteFolder)),
		};
		if (issue.kind === "connection" && !entry.spec.steps.length) {
			const model = entry.spec.model || this.plugin.settings.vaultDefaultModel;
			if (model) return { label: "Test connection", run: () => {
				new Notice("Testing the agent’s model through Pi…");
			void this.plugin.testConnection(model).then(({ status, ok }) => {
				new Notice(status);
				if (ok) void this.plugin.modelServerProblem(entry.spec).catch(console.error);
			}, () => new Notice("Couldn't test the model connection."));
			} };
		}
		const log = this.plugin.lastRuns.get(entry.path)?.logPath;
		if (issue.kind === "run" && log) return { label: "View run log", run: () => openRunLog(this.plugin, log) };
		return { label: "Open agent note", run: withFile((file) => void this.app.workspace.getLeaf(false).openFile(file)) };
	}

	/** Pending staged-change count on the Agents tab. */
	private refreshAgentsBadge(): void {
		const n = this.plugin.pendingCount;
		this.agentsBadgeEl.setText(String(n));
		this.agentsBadgeEl.toggle(n > 0);
		this.agentsTab.setAttr("aria-label", n ? `Agents, ${n} ${n === 1 ? "run" : "runs"} to review` : "Agents");
	}

	private iconButton(parent: HTMLElement, icon: string, label: string, onClick: (e: MouseEvent) => void): HTMLElement {
		const b = parent.createEl("button", { cls: "clickable-icon", attr: { type: "button", "aria-label": label } });
		setIcon(b, icon);
		b.onclick = onClick;
		return b;
	}

	private selectStarter(starter: ChatStarter): void {
		const drafting = starter.intent === "draft-agent";
		if (this.authoringMode && !drafting) void this.exitAgentAuthoring();
		this.setAuthoringMode(drafting);
		this.pendingStarter = starter;
		if (!this.model && this.draftBeforePendingSetup === null) this.draftBeforePendingSetup = this.composer.value;
		this.composer.value = starter.prompt;
		this.composer.focus(starter.id === NEW_AGENT_STARTER.id ? NEW_AGENT_TASK : undefined);
		if (!this.model) {
			this.showSetup();
			this.bannerEl.empty();
			const connect = this.bannerEl.createEl("button", { cls: "mod-cta", text: "Connect a model" });
			connect.onclick = () => this.showSetup();
			this.bannerEl.show();
			new Notice("Connect a model to continue. Your example prompt is ready in the composer.", 8000);
		}
	}

	/** Generic custom task entry point, used by the Agents panel's New agent button. */
	startAgentAuthoring(): void {
		this.showChat(false);
		this.selectStarter(NEW_AGENT_STARTER);
	}

	private setAuthoringMode(on: boolean): void {
		this.authoringMode = on;
		if (!on) this.authoringComplete = false;
		this.authoringBanner.toggle(on);
	}

	private async exitAgentAuthoring(): Promise<void> {
		this.setAuthoringMode(false);
		this.pendingStarter = null;
		this.draftBeforePendingSetup = null;
		await this.stopAuthoringClient();
	}

	private async submitAuthoring(text: string): Promise<void> {
		const chatClient = this.client;
		let generation = this.authoringGeneration;
		const current = () => this.authoringMode && this.client === chatClient && this.authoringGeneration === generation;
		if (chatClient.running) {
			try {
				const state = await chatClient.request("get_state");
				if (!current()) return;
				this.state = state;
			} catch (error) {
				if (current()) new Notice(`Couldn't verify the selected model: ${(error as Error).message}`);
				return;
			}
		}
		const model = this.model;
		if (!model) {
			this.composer.value = text;
			this.showSetup();
			new Notice("Connect a model before drafting an agent.");
			return;
		}
		try {
			const selectedModel = `${model.provider}/${model.id}`;
			const destination = this.plugin.agentAuthoringDestination(selectedModel);
			const route = authoringRouteKey(selectedModel, destination);
			if (this.authorClient && this.authoringRoute !== route) {
				const stopped = this.stopAuthoringClient();
				generation = this.authoringGeneration;
				await stopped;
				if (!current()) return;
			}
			if (!this.authorClient) {
				const client = (this.authorClient = new PiRpcClient());
				const launch = await this.plugin.agentAuthoringLaunch(selectedModel, destination);
				if (!current() || this.authorClient !== client) return;
				client.start(launch, this.plugin.vaultPath);
				this.authorUnsubs.push(client.onRecord((record) => {
					if (current() && this.authorClient === client) this.onRecord(record, { id: selectedModel, name: model.name ?? model.id });
				}));
				this.authorUnsubs.push(client.onExit(() => {
					if (this.authorClient === client) this.authorClient = null;
					this.setStreaming(false);
				}));
				const isolatedState = await client.request("get_state");
				if (!current() || this.authorClient !== client) return;
				const isolatedModel = isolatedState?.model;
				const childId = isolatedModel ? `${isolatedModel.provider}/${isolatedModel.id}` : "";
				if (childId !== selectedModel || isolatedModel?.api !== destination.api || isolatedModel?.baseUrl !== destination.baseUrl) {
					throw new Error(`The isolated session route didn't match ${selectedModel} and its configured API. No prompt was sent.`);
				}
				this.authoringRoute = route;
			}
			const client = this.authorClient;
			if (!client) throw new Error("The isolated authoring session stopped.");
			this.composer.value = "";
			await client.request("prompt", { message: text });
		} catch (error) {
			if (!current()) return;
			void this.stopAuthoringClient();
			this.composer.value = text;
			this.transcript.error({ title: "Couldn't start isolated agent authoring", raw: (error as Error).message, actions: ["settings"] });
		}
	}

	private async stopAuthoringClient(): Promise<void> {
		const generation = ++this.authoringGeneration;
		this.authorUnsubs.forEach((unsubscribe) => unsubscribe());
		this.authorUnsubs = [];
		const client = this.authorClient;
		this.authorClient = null;
		this.authoringRoute = null;
		await client?.stop();
		if (this.authoringGeneration !== generation) return;
		this.setStreaming(false);
		this.setStatus("");
	}

	private transcriptToolText(result: any): string {
		return textOf(result?.content);
	}

	private editor() {
		return (this.app.workspace.getActiveViewOfType(MarkdownView) ?? this.plugin.lastMarkdownView)?.editor ?? null;
	}

	// ------------------------------------------------------------------ connection

	async connect(): Promise<void> {
		this.unsubs.forEach((u) => u());
		this.unsubs = [];
		this.setStatus("Starting pi…");
		this.unsubs.push(this.client.onRecord((r) => this.onRecord(r)));
		this.unsubs.push(
			this.client.onExit((code, stderr) => {
				this.setStreaming(false);
				this.setStatus("");
				const tail = stderr
					.split(/\r?\n/)
					.filter((l) => l.trim() && !/^Warning: Extension package/.test(l))
					.slice(-8)
					.join("\n");
				this.transcript.error({
					title: `pi stopped${code !== null ? ` (exit code ${code})` : ""}`,
					hint: "Restart it from here. If it keeps stopping, check Settings → Pi Copilot → General.",
					raw: tail,
					actions: ["retry"],
				});
				this.lastError = "exit";
			}),
		);
		// No pi yet: show the setup card instead of an error.
		if (!this.client.running) {
			const ok = await resolveLaunch(this.plugin.settings).then(
				() => true,
				() => false,
			);
			if (!ok) {
				this.setStatus("");
				this.transcript.clear();
				this.transcript.renderEmpty();
				this.showSetup();
				return;
			}
		}
		try {
			await this.plugin.ensureStarted();
			await this.refreshAll(true);
			this.setStatus("");
			if (!this.plugin.settings.setupDone) this.showSetup();
			else void this.setup?.render();
		} catch (e) {
			this.setStatus("");
			this.transcript.error({ title: "Couldn't start pi", hint: "Check Settings → Pi Copilot → General.", raw: (e as Error).message, actions: ["settings"] });
		}
	}

	/** Show (or refresh) the first-run setup card above the chat. */
	showSetup(): void {
		if (this.setup) {
			void this.setup.render();
			return;
		}
		this.setup = new SetupCard(this.setupHostEl, {
			plugin: this.plugin,
			currentModel: () => (this.client.running ? this.model : undefined),
			onReady: async () => {
				if (!this.client.running) await this.connect();
				else await this.reloadModels();
			},
			testConnection: (modelId) => this.plugin.testConnection(modelId),
			onDismiss: (completed) => {
				this.setup = null;
			const settled = settleSetupStarter({
				composerValue: this.composer.value,
				draftBeforePendingSetup: this.draftBeforePendingSetup,
				pendingStarter: this.pendingStarter,
				authoringMode: this.authoringMode,
			}, completed);
			this.composer.value = settled.composerValue;
			this.draftBeforePendingSetup = settled.draftBeforePendingSetup;
			this.pendingStarter = settled.pendingStarter;
			this.setAuthoringMode(settled.authoringMode);
				this.composer.focus(settled.authoringMode ? NEW_AGENT_TASK : undefined);
			},
		});
	}

	private resolveFirstToken(ms: number | null): void {
		this.awaitingFirstToken = false;
		const waiters = this.firstTokenWaiters;
		this.firstTokenWaiters = [];
		waiters.forEach((w) => w(ms));
	}

	private async refreshAll(loadHistory: boolean): Promise<void> {
		const [state, models, commands] = await Promise.all([
			this.client.request("get_state"),
			this.client.request("get_available_models").catch(() => ({ models: [] })),
			this.client.request("get_commands").catch(() => ({ commands: [] })),
		]);
		this.state = state;
		this.models = models.models ?? [];
		this.commands = commands.commands ?? [];
		await this.refreshThinking();
		this.setStreaming(!!state.isStreaming);
		this.renderModelControls();
		this.checkModelBanner();
		if (loadHistory) {
			const { messages } = await this.client.request("get_messages");
			const visible = (messages ?? []).filter((m: any) => m.role !== "system");
			if (visible.length) this.transcript.renderHistory(visible);
			else {
				this.transcript.clear();
				this.transcript.renderEmpty();
			}
		}
		void this.refreshMeter();
		this.prefetchHealth();
	}

	private async reloadModels(): Promise<void> {
		if (!this.client.running) return;
		const [state, models] = await Promise.all([this.client.request("get_state"), this.client.request("get_available_models")]);
		this.state = state;
		this.models = models.models ?? [];
		await this.refreshThinking();
		this.renderModelControls();
		this.checkModelBanner();
		this.prefetchHealth();
	}

	private prefetchHealth(): void {
		const urls = new Set(this.models.map((m) => m.baseUrl).filter((u): u is string => !!u && isLocalUrl(u)));
		for (const u of urls) void this.plugin.health.check(u).then(() => this.renderModelControls());
	}

	/** Never switch models silently: say so when the vault default isn't what's running. */
	private checkModelBanner(): void {
		this.bannerEl.empty();
		const want = this.plugin.settings.vaultDefaultModel;
		const cur = this.model ? `${this.model.provider}/${this.model.id}` : "";
		let msg = "";
		if (!this.model) msg = "No model is selected. Add a local model server in Settings → Models, or pick a model below.";
		else if (want && want !== cur && !this.models.some((m) => `${m.provider}/${m.id}` === want)) {
			msg = `This vault's default model "${want}" isn't available, so pi is using ${this.model.name ?? cur}. Fix it in Settings → Models.`;
		}
		if (!msg) return void this.bannerEl.hide();
		setIcon(this.bannerEl.createSpan({ cls: "pi-banner-icon" }), "alert-triangle");
		this.bannerEl.createSpan({ text: msg });
		const b = this.bannerEl.createEl("button", { text: "Settings" });
		b.onclick = () => this.openSettings();
		this.bannerEl.show();
	}

	private openSettings(): void {
		const setting = (this.app as any).setting;
		setting?.open();
		setting?.openTabById(this.plugin.manifest.id);
	}

	// ------------------------------------------------------------------ model controls

	private renderModelControls(): void {
		const el = this.modelControls;
		el.empty();
		const m = this.model;
		const label = m ? `Choose model · ${m.name ?? m.id}` : "Choose a model";
		const btn = el.createEl("button", { cls: "pi-ghost-btn pi-model-btn", attr: { type: "button", title: label, "aria-label": label, "aria-haspopup": "dialog" } });
		if (m?.baseUrl && isLocalUrl(m.baseUrl)) {
			const h = this.plugin.health.get(m.baseUrl);
			btn.createSpan({ cls: `pi-dot pi-dot-${h.state}`, attr: { title: h.state === "down" ? h.error ?? "Not responding" : h.state } });
		}
		btn.createSpan({ cls: "pi-model-btn-name", text: m ? m.name ?? m.id : "Choose model" });
		setIcon(btn.createSpan({ cls: "pi-ghost-chevron" }), "chevron-down");
		btn.onclick = (e) => {
			e.stopPropagation();
			this.openModelPicker(btn);
		};
	}

	private async refreshThinking(): Promise<void> {
		const r = await this.client.request("get_available_thinking_levels").catch(() => ({ levels: ["off"] }));
		this.thinkingLevels = r.levels ?? ["off"];
	}

	private openModelPicker(anchor: HTMLElement): void {
		this.closePopover();
		const pop = (this.popoverEl = this.contentEl.createDiv({ cls: "pi-popover pi-model-popover", attr: { role: "dialog", "aria-label": "Choose a model" } }));
		const search = pop.createEl("input", { type: "text", cls: "pi-popover-search", attr: { placeholder: "Search models…" } });
		const list = pop.createDiv({ cls: "pi-popover-list" });
		if (this.models.length && this.thinkingLevels.length > 1) {
			const label = pop.createEl("label", { cls: "pi-popover-thinking", text: "Thinking level" });
			const select = label.createEl("select");
			for (const level of this.thinkingLevels) select.createEl("option", { value: level, text: level });
			select.value = this.state.thinkingLevel ?? "off";
			select.onchange = async () => {
				const level = select.value;
				select.disabled = true;
				try {
					await this.client.request("set_thinking_level", { level });
					this.state.thinkingLevel = level;
				} catch (error) {
					select.value = this.state.thinkingLevel ?? "off";
					new Notice(error instanceof Error ? error.message : String(error));
				} finally {
					select.disabled = false;
				}
			};
		}
		const render = () => {
			list.empty();
			const q = search.value.toLowerCase();
			const groups = new Map<string, Model[]>();
			for (const m of this.models) {
				if (q && !`${m.provider}/${m.id} ${m.name ?? ""}`.toLowerCase().includes(q)) continue;
				if (!groups.has(m.provider)) groups.set(m.provider, []);
				groups.get(m.provider)!.push(m);
			}
			// Local providers first.
			const sorted = [...groups.entries()].sort(([, a], [, b]) => Number(isLocalUrl(b[0]?.baseUrl)) - Number(isLocalUrl(a[0]?.baseUrl)));
			if (!sorted.length) list.createDiv({ cls: "pi-muted pi-popover-empty", text: this.models.length ? "No match." : "No models. Add a server in Settings → Models." });
			for (const [provider, ms] of sorted) {
				const head = list.createDiv({ cls: "pi-popover-group" });
				const local = isLocalUrl(ms[0]?.baseUrl);
				setIcon(head.createSpan({ cls: "pi-popover-group-icon" }), local ? "hard-drive" : "cloud");
				head.createSpan({ text: provider });
				if (local && ms[0].baseUrl) {
					const h = this.plugin.health.get(ms[0].baseUrl);
					head.createSpan({ cls: `pi-dot pi-dot-${h.state}`, attr: { title: h.state === "down" ? h.error ?? "" : h.state } });
					head.createSpan({ cls: "pi-popover-url", text: ms[0].baseUrl.replace(/^https?:\/\//, "") });
				}
				for (const m of ms) {
					const row = list.createDiv({ cls: "pi-popover-item" });
					const cur = this.model && m.id === this.model.id && m.provider === this.model.provider;
					if (cur) row.addClass("is-current");
					row.createSpan({ cls: "pi-popover-item-name", text: m.name ?? m.id });
					if (m.contextWindow) row.createSpan({ cls: "pi-badge", text: formatTokens(m.contextWindow) });
					if (m.input?.includes("image")) setIcon(row.createSpan({ cls: "pi-badge pi-badge-icon", attr: { title: "Images" } }), "image");
					if (m.reasoning) setIcon(row.createSpan({ cls: "pi-badge pi-badge-icon", attr: { title: "Thinking" } }), "brain");
					row.onclick = () => void this.selectModel(m);
				}
			}
		};
		search.oninput = render;
		search.onkeydown = (e) => {
			if (e.key === "Escape") {
				this.closePopover();
				anchor.focus();
			}
		};
		render();
		this.placePopover(pop, anchor, "above");
		search.focus();
		// Refresh health while open so dots are current.
		for (const u of new Set(this.models.map((m) => m.baseUrl).filter((u): u is string => !!u && isLocalUrl(u)))) {
			void this.plugin.health.check(u, undefined, true).then(() => this.popoverEl === pop && render());
		}
	}

	private closePopover(): void {
		this.popoverEl?.remove();
		this.popoverEl = null;
	}

	private async selectModel(m: Model): Promise<void> {
		this.closePopover();
		try {
			await this.stopAuthoringClient();
			await this.client.request("set_model", { provider: m.provider, modelId: m.id });
			this.state = await this.client.request("get_state");
			await this.refreshThinking();
			this.renderModelControls();
			this.checkModelBanner();
			void this.refreshMeter();
		} catch (e) {
			new Notice(`Couldn't switch model: ${(e as Error).message}`);
		}
	}

	// ------------------------------------------------------------------ sending

	private async submit(text: string): Promise<void> {
		const trimmed = text.trim();
		const attention = this.attentionPrompt;
		this.attentionPrompt = undefined;
		if (attention && attention.text === trimmed) {
			this.composer.value = "";
			await this.respondToAttentionPrompt(attention);
			return;
		}
		const agentRun = agentRunRequest(trimmed);
		if (agentRun) {
			let entries: AgentEntry[] = [];
			entries = await this.plugin.agentEntries();
			const matches = agentRun.name ? exactAgentMatches(entries, agentRun.name, !agentRun.slash) : [];
			// “Run … now” is also ordinary language; intercept it only when it names a saved agent.
			if (shouldRunAgentRequest(agentRun, matches)) {
				if (this.streaming) return void new Notice("Stop the current reply before running an agent.");
				this.composer.value = "";
				void this.runAgentFromChat(agentRun.name, entries, !agentRun.slash);
				return;
			}
		}
		const check = agentCheckRequest(trimmed);
		if (check) {
			this.composer.value = "";
			this.checkAgents(check.name);
			return;
		}
		if (isAgentManagementRequest(trimmed)) {
			this.composer.value = "";
			this.openAgentManagement(trimmed.toLowerCase() === MANAGE_AGENTS_COMMAND ? "review" : "agents");
			return;
		}
		if (trimmed.toLowerCase() === CREATE_AGENT_COMMAND) {
			if (this.streaming) return void new Notice("Stop the current reply before drafting an agent.");
			this.startAgentAuthoring();
			return;
		}
		const explicitDraft = isAgentDraftRequest(trimmed);
		if (this.authoringMode && !explicitDraft && (!this.authorClient || isDirectVaultRequest(trimmed))) {
			await this.exitAgentAuthoring();
		}
		if (!this.authoringMode && explicitDraft) {
			if (this.streaming) return void new Notice("Stop the current reply before drafting an agent.");
			this.setAuthoringMode(true);
		}
		if (this.authoringMode) text = trimmed.replace(/^\/create-agent\s+/i, "");
		if (this.authoringMode) return this.submitAuthoring(text);
		try {
			await this.plugin.ensureStarted();
		} catch (e) {
			this.transcript.error({ title: "Couldn't start pi", raw: (e as Error).message, actions: ["settings"] });
			return;
		}

		if (this.composer.editing) {
			const { entryId } = this.composer.editing;
			try {
				const res = await this.client.request("fork", { entryId });
				if (res?.cancelled) return void new Notice("Edit was cancelled by an extension.");
			} catch (e) {
				return void new Notice(`Couldn't branch the chat: ${(e as Error).message}`);
			}
			this.composer.clearEditing();
			await this.refreshAll(true);
		}

		// Pre-send health check: refuse to send to a dead local server, with a clear reason.
		const m = this.model;
		if (!this.streaming && m?.baseUrl && isLocalUrl(m.baseUrl) && !text.startsWith("/")) {
			const prev = this.plugin.health.get(m.baseUrl);
			const h = await this.plugin.health.check(m.baseUrl, undefined, prev.state !== "up");
			this.renderModelControls();
			if (h.state === "down") {
				this.transcript.error({
					title: `${m.provider} isn't responding`,
					hint: `${h.error ?? "No answer"} — ${m.name ?? m.id} runs at ${m.baseUrl}. Start the server, or choose another model. Your message is still in the box.`,
					raw: "",
					actions: ["retry", "choose-model"],
				});
				return;
			}
		}

		const isCommand = text.startsWith("/");
		const message = (isCommand ? "" : this.composer.takeContext()) + text;
		this.composer.value = "";
		this.lastError = null;
		try {
			const payload: Record<string, unknown> = { message };
			if (this.streaming) payload.streamingBehavior = "steer";
			else if (!isCommand) {
				this.sentAt = Date.now();
				this.awaitingFirstToken = true;
			}
			const res = await this.client.request("prompt", payload);
			if (res?.disposition === "handled" && isCommand) this.setStatus(`Ran ${text.split(" ")[0]}`);
		} catch (e) {
			this.composer.value = text;
			this.transcript.error(friendlyError((e as Error).message, m));
		}
	}

	private async runAgentFromChat(name?: string, knownEntries?: AgentEntry[], allowAgentSuffix = true): Promise<void> {
		try {
			const entries = knownEntries ?? await this.plugin.agentEntries();
			if (!entries.length) return void new Notice("No saved agents are available to run.");
			if (name) {
				const matches = exactAgentMatches(entries, name, allowAgentSuffix);
				if (matches.length === 0) return void new Notice(`No saved agent named “${name}”. Use /run-agent to choose one.`);
				if (matches.length > 1) return void new Notice(`More than one saved agent is named “${name}”. Rename one or choose an agent from the Agents panel.`);
				void this.runAgentEntry(matches[0]);
				return;
			}
			const view = this;
			class AgentPicker extends FuzzySuggestModal<AgentEntry> {
				getItems(): AgentEntry[] { return entries; }
				getItemText(entry: AgentEntry): string { return entry.spec.name; }
				onChooseItem(entry: AgentEntry): void { void view.runAgentEntry(entry); }
			}
			new AgentPicker(this.app).open();
		} catch (error) {
			new Notice(`Couldn't find saved agents: ${(error as Error).message}`);
		}
	}

	private async runAgentEntry(entry: AgentEntry): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(entry.path);
		if (!(file instanceof TFile)) return void new Notice(`Couldn't find the saved agent “${entry.spec.name}”.`);
		const card = this.transcript.addAgentRunStatus(entry.spec.name);
		const actions = {
			checkAgents: () => this.checkAgents(entry.spec.name),
			openLog: (logPath: string) => openRunLog(this.plugin, logPath),
			review: (root: string) => void openReview(this.plugin, root),
		};
		try {
			const result = await this.plugin.runAgentManually(file);
			this.transcript.finishAgentRunStatus(card, result, actions);
		} catch (error) {
			this.transcript.finishAgentRunStatus(card, null, actions);
			new Notice(`Couldn't run ${entry.spec.name}: ${(error as Error).message}`);
		}
	}

	private async abort(): Promise<void> {
		try {
			if (this.authoringMode && this.authorClient) {
				await this.authorClient.request("abort");
				return;
			}
			const q = await this.client.request("clear_queue").catch(() => ({}));
			const restored = [...(q.steering ?? []), ...(q.followUp ?? [])].map((t: string) => t.replace(CONTEXT_RE, "")).join("\n\n");
			if (restored) this.composer.value = restored + (this.composer.value ? "\n\n" + this.composer.value : "");
			await this.client.request("abort");
		} catch (e) {
			new Notice((e as Error).message);
		}
	}

	async newSession(): Promise<void> {
		this.closePopover();
		try {
			await this.exitAgentAuthoring();
			await this.plugin.ensureStarted();
			const res = await this.client.request("new_session");
			if (res?.cancelled) return;
			this.transcript.clear();
			this.state = await this.client.request("get_state");
			this.transcript.renderEmpty();
			this.composer.includeActive = this.plugin.settings.includeActiveNote;
			this.composer.renderBadges();
			void this.refreshMeter();
			this.composer.focus();
		} catch (e) {
			new Notice((e as Error).message);
		}
	}

	addSelection(text: string, source?: string): void {
		this.composer.addAttachment({ kind: "selection", text, source });
		this.composer.focus();
	}

	addNote(file: { path: string }): void {
		this.composer.addAttachment({ kind: "note", path: file.path });
		this.composer.focus();
	}

	private async forkEntryFor(userIndex: number): Promise<string | null> {
		const r = await this.client.request("get_fork_messages").catch(() => null);
		const list: Array<{ entryId: string; text: string }> = r?.messages ?? r ?? [];
		return list[userIndex]?.entryId ?? null;
	}

	private async startEdit(userIndex: number, text: string): Promise<void> {
		if (this.streaming) return void new Notice("Wait for pi to finish (or stop it) before editing.");
		const entryId = await this.forkEntryFor(userIndex);
		if (!entryId) return void new Notice("Couldn't find that message in the session.");
		this.composer.setEditing(entryId, text);
	}

	private async regenerate(userIndex: number): Promise<void> {
		if (this.streaming) return void new Notice("pi is still working.");
		const entryId = await this.forkEntryFor(userIndex);
		if (!entryId) return void new Notice("Couldn't find the message to regenerate from.");
		try {
			const res = await this.client.request("fork", { entryId });
			if (res?.cancelled) return;
			await this.refreshAll(true);
			if (res?.text) await this.client.request("prompt", { message: res.text });
		} catch (e) {
			new Notice(`Couldn't regenerate: ${(e as Error).message}`);
		}
	}

	private insertIntoNote(text: string, mode: "insert" | "replace"): void {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView) ?? this.plugin.lastMarkdownView;
		if (!view?.editor) return void new Notice("Open a note first.");
		if (mode === "insert" && view.editor.somethingSelected()) {
			const to = view.editor.getCursor("to");
			view.editor.setCursor(to);
		}
		view.editor.replaceSelection(text);
		new Notice(`${mode === "replace" ? "Replaced selection in" : "Inserted into"} ${view.file?.basename ?? "note"}.`);
	}

	private errorAction(a: FriendlyError["actions"][number]): void {
		if (a === "settings") return this.openSettings();
		if (a === "new-chat") return void this.newSession();
		if (a === "choose-model") {
			const btn = this.contentEl.querySelector(".pi-model-btn") as HTMLElement | null;
			if (btn) this.openModelPicker(btn);
			return;
		}
		if (a === "retry") {
			if (!this.client.running) return void this.connect();
			if (this.composer.value.trim()) return void this.submit(this.composer.value.trim());
			// Re-run the last user prompt by regenerating from it.
			void this.client.request("get_fork_messages").then((r: any) => {
				const list = r?.messages ?? r ?? [];
				if (list.length) void this.regenerate(list.length - 1);
			});
		}
	}

	// ------------------------------------------------------------------ events

	private onRecord(r: PiRecord, authoringModel?: { id: string; name: string }): void {
		switch (r.type) {
			case "agent_start":
				this.setStreaming(true);
				this.setStatus("Working…");
				break;
			case "agent_settled":
				if (this.awaitingFirstToken) this.resolveFirstToken(null);
				this.setStreaming(false);
				this.setStatus(r.aborted ? "Stopped." : "");
				this.transcript.endTurn();
				if (authoringModel && this.authoringComplete) void this.exitAgentAuthoring();
				void this.refreshMeter();
				break;
			case "message_start":
				if (r.message?.role === "user") this.transcript.addUser(this.userText(r.message.content));
				else if (r.message?.role === "assistant") this.transcript.assistantStart();
				else if (r.message?.role === "custom" && r.message.customType === "subagent-notify") {
					const d = describeAgentResult(r.message.details, this.userText(r.message.content));
					const runs: any[] = r.message.details?.runs ?? [];
					const modelId = this.agents.modelFor(runs[0]?.runId, runs[0]?.agent);
					const model = modelId ? this.models.find((x) => `${x.provider}/${x.id}` === modelId) : undefined;
					this.transcript.agentResult(d.title + (modelId ? ` · ${model?.name ?? modelId}` : ""), d.body, d.failed);
				} else if (r.message?.role === "custom" && r.message.display) this.transcript.note(this.userText(r.message.content), "message-square");
				break;
			case "message_update":
				if (this.awaitingFirstToken && /_delta$/.test(r.assistantMessageEvent?.type ?? "")) {
					const ms = Date.now() - this.sentAt;
					this.transcript.setFirstToken(ms);
					this.resolveFirstToken(ms);
				}
				this.transcript.assistantUpdate(r.assistantMessageEvent);
				break;
			case "message_end":
				this.transcript.assistantEnd(r.message);
				if (r.message?.role === "assistant" && r.message.stopReason === "error" && r.message.errorMessage) {
					this.lastError = r.message.errorMessage;
					this.transcript.error(friendlyError(r.message.errorMessage, this.model));
					if (this.model?.baseUrl) void this.plugin.health.check(this.model.baseUrl, undefined, true).then(() => this.renderModelControls());
				}
				break;
			case "tool_execution_start":
				this.transcript.toolStart(r.toolCallId, r.toolName, r.args);
				break;
			case "tool_execution_update":
				this.transcript.toolUpdate(r.toolCallId, r.partialResult);
				break;
			case "tool_execution_end":
				this.transcript.toolEnd(r.toolCallId, r.result, !!r.isError);
				if (authoringModel && !r.isError && r.toolName === "obsidian_propose_agent") {
					try {
						const raw = this.transcriptToolText(r.result);
						const parsed = validateAgentDraft(JSON.parse(raw));
						if (parsed.ok) {
							this.transcript.addAgentDraft(parsed.draft, authoringModel);
							this.authoringComplete = true;
						}
						else this.transcript.error({ title: "The proposal needs a correction", raw: parsed.errors.join(" "), actions: [] });
					} catch (error) {
						this.transcript.error({ title: "Couldn't read the agent proposal", raw: (error as Error).message, actions: [] });
					}
				}
				break;
			case "auto_retry_start":
				this.setStatus(`Retrying (${r.attempt}/${r.maxAttempts})…`);
				break;
			case "auto_retry_end":
				if (!r.success && r.finalError) this.transcript.error(friendlyError(r.finalError, this.model));
				break;
			case "compaction_start":
				this.setStatus(r.reason === "overflow" ? "Context is full — compacting…" : "Compacting context…");
				break;
			case "compaction_end":
				this.setStatus(this.streaming ? "Working…" : "");
				if (r.result) {
					const before = r.result.tokensBefore;
					const after = r.result.estimatedTokensAfter;
					this.transcript.note(before && after ? `Context compacted ${formatTokens(before)} → ${formatTokens(after)}` : "Context compacted", "fold-vertical");
				} else if (r.errorMessage) this.transcript.error({ title: "Couldn't compact the conversation", raw: r.errorMessage, actions: ["new-chat"] });
				void this.refreshMeter();
				break;
			case "queue_update":
				this.renderQueue(r.steering ?? [], r.followUp ?? []);
				break;
			case "thinking_level_changed":
				this.state.thinkingLevel = r.level;
				this.renderModelControls();
				break;
			case "extension_ui_request":
				void this.onExtensionUi(r);
				break;
			case "extension_error":
				console.warn("[pi-copilot] extension error", r);
				break;
		}
	}

	private userText(content: unknown): string {
		if (typeof content === "string") return content;
		if (Array.isArray(content)) return content.filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n");
		return "";
	}

	private async onExtensionUi(r: PiRecord): Promise<void> {
		switch (r.method) {
			case "select":
			case "confirm":
			case "input":
			case "editor": {
				const reply = await this.dialogCard(r);
				if (this.client.running) this.client.send({ type: "extension_ui_response", id: r.id, ...reply });
				return;
			}
			case "notify":
				if (String(r.message ?? "").startsWith("[obsidian-pi]")) return; // internal plumbing
				new Notice(`pi: ${r.message ?? ""}`, r.notifyType === "error" ? 10000 : 5000);
				return;
			case "set_editor_text":
				this.composer.value = r.text ?? "";
				return;
			case "setWidget":
				this.agents.update(String(r.widgetKey ?? ""), r.widgetLines);
				return;
			case "setStatus":
				if (r.statusText) this.setStatus(r.statusText);
				return;
		}
	}

	// ------------------------------------------------------------------ rail (inline dialogs)

	/** Inline confirmation card above the composer; used by the vault bridge. */
	confirmInline(title: string, detail: string): Promise<boolean> {
		return this.dialogCard({ type: "extension_ui_request", id: "bridge", method: "confirm", title, message: detail }, "shield-question").then(
			(r) => "confirmed" in r && !!r.confirmed,
		);
	}

	private dialogCard(req: PiRecord, icon = "message-circle-question"): Promise<{ value: string } | { confirmed: boolean } | { cancelled: true }> {
		return new Promise((resolve) => {
			const card = this.railEl.createDiv({ cls: "pi-rail-card" });
			let settled = false;
			const done = (v: { value: string } | { confirmed: boolean } | { cancelled: true }) => {
				if (settled) return;
				settled = true;
				card.remove();
				resolve(v);
			};
			const head = card.createDiv({ cls: "pi-rail-head" });
			setIcon(head.createSpan({ cls: "pi-rail-icon" }), icon);
			head.createSpan({ text: req.title ?? "pi needs your input" });
			if (req.message) card.createEl("pre", { cls: "pi-rail-body", text: req.message });
			const actions = card.createDiv({ cls: "pi-rail-actions" });
			if (req.method === "confirm") {
				if (req.title === "Run this shell command?" || req.title === "Run a shell command that reaches outside the vault?") {
					this.iconButton(actions, "terminal", "Command permissions", (e) => this.openShellPermissions(e.currentTarget as HTMLElement))
						.setAttr("aria-haspopup", "menu");
				}
				const no = actions.createEl("button", { text: "No" });
				no.onclick = () => done({ confirmed: false });
				const yes = actions.createEl("button", { text: "Yes", cls: "mod-cta" });
				yes.onclick = () => done({ confirmed: true });
				window.setTimeout(() => yes.focus(), 0);
			} else if (req.method === "select") {
				for (const o of (req.options ?? []) as string[]) {
					const b = actions.createEl("button", { text: o });
					b.onclick = () => done({ value: o });
				}
				const c = actions.createEl("button", { text: "Cancel", cls: "mod-muted" });
				c.onclick = () => done({ cancelled: true });
			} else {
				const multi = req.method === "editor";
				const field = multi ? card.createEl("textarea", { cls: "pi-rail-input" }) : card.createEl("input", { type: "text", cls: "pi-rail-input" });
				field.value = req.prefill ?? "";
				if (req.placeholder) field.setAttr("placeholder", req.placeholder);
				card.insertBefore(field, actions);
				(field as HTMLElement).addEventListener("keydown", (e: KeyboardEvent) => {
					if (e.key === "Enter" && (!multi || e.ctrlKey || e.metaKey)) {
						e.preventDefault();
						done({ value: field.value });
					}
				});
				const c = actions.createEl("button", { text: "Cancel" });
				c.onclick = () => done({ cancelled: true });
				const ok = actions.createEl("button", { text: "OK", cls: "mod-cta" });
				ok.onclick = () => done({ value: field.value });
				window.setTimeout(() => field.focus(), 0);
			}
			if (typeof req.timeout === "number" && req.timeout > 0) window.setTimeout(() => done({ cancelled: true }), req.timeout);
			this.transcript.scrollToEnd();
		});
	}

	// ------------------------------------------------------------------ queue, meter, status

	private renderQueue(steering: string[], followUp: string[]): void {
		const el = this.queueEl;
		el.empty();
		if (!steering.length && !followUp.length) return void el.hide();
		el.show();
		const section = (title: string, items: string[], withSendNow: boolean) => {
			if (!items.length) return;
			const head = el.createDiv({ cls: "pi-queue-head" });
			head.createSpan({ text: title });
			if (withSendNow) {
				const b = head.createEl("button", { text: "Send now", cls: "mod-muted" });
				b.title = "Stop the current step so pi reads these right away";
				b.onclick = () => void this.client.request("abort").catch(() => {});
			}
			items.forEach((t, i) => {
				const row = el.createDiv({ cls: "pi-queue-row" });
				setIcon(row.createSpan({ cls: "pi-queue-icon" }), "clock");
				row.createSpan({ cls: "pi-queue-text", text: t.replace(CONTEXT_RE, "").split("\n")[0] });
				const x = row.createSpan({ cls: "clickable-icon", attr: { "aria-label": "Withdraw" } });
				setIcon(x, "x");
				x.onclick = () => void this.withdraw(withSendNow ? "steering" : "followUp", i);
			});
		};
		section("pi reads these at its next step", steering, true);
		section("Sends when pi finishes", followUp, false);
	}

	private async withdraw(kind: "steering" | "followUp", index: number): Promise<void> {
		const q = await this.client.request("clear_queue");
		const steering: string[] = q.steering ?? [];
		const followUp: string[] = q.followUp ?? [];
		const list = kind === "steering" ? steering : followUp;
		const [taken] = list.splice(index, 1);
		for (const s of steering) await this.client.request("steer", { message: s }).catch(() => {});
		for (const f of followUp) await this.client.request("follow_up", { message: f }).catch(() => {});
		if (taken) {
			this.composer.value = taken.replace(CONTEXT_RE, "") + (this.composer.value ? "\n\n" + this.composer.value : "");
			this.composer.focus();
		}
	}

	private async refreshMeter(): Promise<void> {
		const stats = await this.client.request("get_session_stats").catch(() => null);
		const u = stats?.contextUsage;
		const el = this.meterEl;
		el.empty();
		if (!u?.contextWindow) return void el.hide();
		el.show();
		const pct = typeof u.percent === "number" ? u.percent : u.tokens ? (u.tokens / u.contextWindow) * 100 : 0;
		const r = 7;
		const c = 2 * Math.PI * r;
		const svg = el.createSvg("svg", { attr: { viewBox: "0 0 18 18", width: "15", height: "15", "aria-hidden": "true" } });
		svg.createSvg("circle", { attr: { cx: "9", cy: "9", r: String(r), class: "pi-meter-track" } });
		svg.createSvg("circle", {
			attr: {
				cx: "9",
				cy: "9",
				r: String(r),
				class: "pi-meter-fill",
				"stroke-dasharray": `${(Math.min(pct, 100) / 100) * c} ${c}`,
				transform: "rotate(-90 9 9)",
			},
		});
		el.createSpan({ text: `${Math.round(pct)}%`, attr: { "aria-hidden": "true" } });
		el.toggleClass("is-warning", pct >= 85);
		el.setAttr(
			"aria-label",
			u.tokens == null ? `Context: ${formatTokens(u.contextWindow)} window (usage updates after the next reply)` : `Context: ${formatTokens(u.tokens)} of ${formatTokens(u.contextWindow)} (${Math.round(pct)}%)`,
		);
	}

	private setStreaming(on: boolean): void {
		this.streaming = on;
		this.composer?.refreshButton();
		this.contentEl.toggleClass("is-streaming", on);
	}

	private setStatus(text: string): void {
		this.statusEl.empty();
		if (!text) return;
		if (this.streaming) setIcon(this.statusEl.createSpan({ cls: "pi-status-spin" }), "loader");
		this.statusEl.createSpan({ text });
	}

	// ------------------------------------------------------------------ history & menu

	private openHistory(e: MouseEvent): void {
		this.closePopover();
		const anchor = e.currentTarget as HTMLElement;
		const pop = (this.popoverEl = this.contentEl.createDiv({ cls: "pi-popover pi-history-popover" }));
		const search = pop.createEl("input", { type: "text", cls: "pi-popover-search", attr: { placeholder: "Search chats…" } });
		const list = pop.createDiv({ cls: "pi-popover-list" });
		const dir = findSessionDir(this.plugin.piConfig.dir, this.plugin.vaultPath, this.state?.sessionFile);
		const sessions = dir ? listSessions(dir) : [];
		const render = () => {
			list.empty();
			const q = search.value.toLowerCase();
			const shown = sessions.filter((s) => !q || s.title.toLowerCase().includes(q));
			if (!shown.length) list.createDiv({ cls: "pi-muted pi-popover-empty", text: sessions.length ? "No match." : "No saved chats for this vault yet." });
			for (const s of shown) {
				const row = list.createEl("button", { cls: "pi-popover-item pi-history-item", attr: { type: "button" } });
				if (s.file === this.state?.sessionFile) row.addClass("is-current");
				row.createSpan({ cls: "pi-popover-item-name", text: s.title });
				row.createSpan({ cls: "pi-muted pi-history-time", text: relativeTime(s.mtime) });
				row.onclick = () => void this.switchTo(s.file);
			}
		};
		search.oninput = render;
		render();
		this.placePopover(pop, anchor, "below");
		search.focus();
	}

	/** Position a popover next to its anchor, clamped inside a narrow sidebar. */
	private placePopover(pop: HTMLElement, anchor: HTMLElement, direction: "above" | "below"): void {
		const r = anchor.getBoundingClientRect();
		const host = this.contentEl.getBoundingClientRect();
		const width = Math.min(340, host.width - 16);
		pop.style.width = `${width}px`;
		const wanted = r.right - host.left - width;
		pop.style.left = `${Math.min(Math.max(8, wanted), host.width - width - 8)}px`;
		if (direction === "above") pop.style.bottom = `${host.bottom - r.top + 6}px`;
		else pop.style.top = `${r.bottom - host.top + 6}px`;
	}

	private async switchTo(file: string): Promise<void> {
		this.closePopover();
		if (this.streaming) return void new Notice("Stop pi before switching chats.");
		try {
			if (this.authoringMode) await this.exitAgentAuthoring();
			const res = await this.client.request("switch_session", { sessionPath: file });
			if (res?.cancelled) return;
			await this.refreshAll(true);
		} catch (e) {
			new Notice(`Couldn't open that chat: ${(e as Error).message}`);
		}
	}

	private renderShellPermissions(parent: HTMLElement): void {
		const button = parent.createEl("button", { cls: "pi-ghost-btn pi-command-permissions", attr: { type: "button", "aria-haspopup": "menu" } });
		this.shellPermissionButton = button;
		setIcon(button.createSpan({ cls: "pi-ghost-icon", attr: { "aria-hidden": "true" } }), "terminal");
		this.shellPermissionLabel = button.createSpan();
		setIcon(button.createSpan({ cls: "pi-ghost-chevron", attr: { "aria-hidden": "true" } }), "chevron-down");
		button.onclick = () => this.openShellPermissions(button);
		this.refreshShellPermissionButton();
	}

	private refreshShellPermissionButton(): void {
		const policy = this.plugin.settings.shellPolicy;
		const needsRestart = this.plugin.shellPolicyNeedsRestart();
		const label = `Command permissions · ${SHELL_POLICY_LABELS[policy]}${needsRestart ? " · Restart Pi to apply" : ""}`;
		this.shellPermissionLabel.setText(COMPOSER_SHELL_LABEL[policy]);
		this.shellPermissionButton.setAttr("aria-label", label);
		this.shellPermissionButton.title = label;
		this.shellPermissionButton.toggleClass("pi-command-permissions-allow", policy === "allow" && !needsRestart);
	}

	private openShellPermissions(anchor: HTMLElement): void {
		const menu = new Menu();
		for (const policy of Object.keys(SHELL_POLICY_LABELS) as ShellPolicy[]) {
			menu.addItem((item) => item.setTitle(SHELL_POLICY_LABELS[policy])
				.setChecked(this.plugin.settings.shellPolicy === policy)
				.onClick(async () => {
					try {
						await this.plugin.setShellPolicy(policy);
						if (this.plugin.shellPolicyNeedsRestart()) new Notice("Restart Pi to apply this change.");
					} catch {
						new Notice("Couldn't save command permissions.");
					}
				}));
		}
		if (this.plugin.shellPolicyNeedsRestart()) {
			menu.addSeparator();
			menu.addItem((item) => item.setTitle("Restart Pi to apply").setIcon("rotate-ccw").setDisabled(this.streaming)
				.onClick(() => void this.plugin.restart().catch(() => new Notice("Couldn't restart Pi."))));
		}
		const rect = anchor.getBoundingClientRect();
		menu.showAtPosition({ x: rect.left, y: rect.bottom }, anchor.ownerDocument);
	}

	private openMore(e: MouseEvent): void {
		const menu = new Menu();
		menu.addItem((i) =>
			i
				.setTitle("Rename chat…")
				.setIcon("pencil")
				.onClick(async () => {
					const reply = await this.dialogCard({ type: "extension_ui_request", id: "rename", method: "input", title: "Rename chat", prefill: this.state?.sessionName ?? "" }, "pencil");
					if ("value" in reply && reply.value.trim()) {
						await this.client.request("set_session_name", { name: reply.value.trim() }).catch((err) => new Notice(err.message));
						this.state.sessionName = reply.value.trim();
					}
				}),
		);
		menu.addItem((i) =>
			i
				.setTitle("Compact context now")
				.setIcon("fold-vertical")
				.onClick(() => void this.client.request("compact").then(() => this.refreshMeter(), (err) => new Notice(err.message))),
		);
		menu.addItem((i) =>
			i
				.setTitle("Export chat as HTML")
				.setIcon("download")
				.onClick(async () => {
					const r = await this.client.request("export_html").catch((err) => new Notice(err.message));
					if (r?.path) new Notice(`Exported to ${r.path}`);
				}),
		);
		menu.addSeparator();
		menu.addItem((i) => i.setTitle("Restart pi").setIcon("rotate-ccw").onClick(() => void this.plugin.restart()));
		menu.addItem((i) => i.setTitle("Settings").setIcon("settings").onClick(() => this.openSettings()));
		menu.showAtMouseEvent(e);
	}
}
