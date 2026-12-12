import { Notice, setIcon } from "obsidian";
import type PiPlugin from "../main";
import { FoundServer, newProviderEntry, safeEndpointForDisplay, scanLocalServers, toModelEntry } from "../models/discovery";
import { formatTokens, isLocalUrl } from "../models/modelsConfig";
import { resolveLaunch } from "../runtime";
import { openProviderDialog } from "../settings/modelsTab";
import type { ConnectionTestResult } from "../models/connectionTest";

export interface SetupHost {
	plugin: PiPlugin;
	/** pi is installed or the model changed: (re)connect the chat. */
	onReady(): Promise<void>;
	/** Current model as reported by the running pi, if any. */
	currentModel(): { provider: string; id: string; name?: string; baseUrl?: string } | undefined;
	/** Run synthetic reply and tool-call diagnostics through an isolated Pi process. */
	testConnection(modelId: string): Promise<ConnectionTestResult>;
	onDismiss(completed: boolean): void;
}

export function diagnosticMatchesConfiguration(resultModelId: string | null, resultIdentity: string | null, modelId: string | null, identity: string | null, resultFingerprint?: string | null, fingerprint?: string | null): boolean {
	return !!modelId && resultModelId === modelId && !!identity && resultIdentity === identity
		&& (!resultFingerprint || resultFingerprint === fingerprint);
}

type StepState = "done" | "todo" | "working" | "error";

/**
 * Set up Pi, choose a local model, and test replies and tool calls.
 */
export class SetupCard {
	readonly el: HTMLElement;
	private busy = false;
	private servers: FoundServer[] | null = null;
	private serversExpanded = false;
	private explicitlySelectedProviders = new Set<string>();
	private diagnostic: ConnectionTestResult | null = null;
	private diagnosticModelId: string | null = null;
	private diagnosticIdentity: string | null = null;
	private renderGen = 0;

	constructor(
		parent: HTMLElement,
		private host: SetupHost,
	) {
		this.el = parent.createDiv({ cls: "pi-setup" });
		void this.render();
	}

	private get plugin(): PiPlugin {
		return this.host.plugin;
	}

	async render(): Promise<void> {
		const gen = ++this.renderGen;
		let piOk = false;
		let piText = "";
		try {
			piText = (await resolveLaunch(this.plugin.settings)).describe;
			piOk = true;
		} catch {
			piText = "pi isn't installed yet.";
		}
		// A newer render started while we were waiting: let it win.
		if (gen !== this.renderGen) return;
		const scroller = this.el.parentElement;
		const scrollTop = scroller?.scrollTop ?? 0;
		this.el.empty();
		this.build(piOk, piText);
		if (scroller) scroller.scrollTop = scrollTop;
	}

	private build(piOk: boolean, piText: string): void {
		const el = this.el;
		const head = el.createDiv({ cls: "pi-setup-head" });
		setIcon(head.createSpan({ cls: "pi-setup-icon" }), "sparkles");
		head.createSpan({ cls: "pi-setup-title", text: "Connect a local model" });
		const close = head.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Hide setup" } });
		setIcon(close, "x");
		close.onclick = () => this.finish(false);

		// ---------------------------------------------------- 1. pi
		const s1 = this.step(1, piOk ? "Pi is ready" : "Bring your own Pi", piOk ? "done" : this.busy ? "working" : "todo");
		if (piOk) {
			const details = s1.createEl("details", { cls: "pi-setup-log" });
			details.createEl("summary", { text: "Runtime details" });
			details.createDiv({ cls: "pi-setup-desc", text: piText });
		} else {
			const row = s1.createDiv({ cls: "pi-setup-actions" });
			row.createSpan({ cls: "pi-muted", text: "Install Pi and Node.js 22.19+ separately, then set their paths in settings if detection fails. Restart Obsidian if needed." });
			row.createEl("a", { text: "Pi installation instructions", href: "https://github.com/earendil-works/pi/tree/main/packages/coding-agent#installation" });
			const retry = row.createEl("button", { text: "Check again" });
			retry.onclick = () => void this.render();
		}

		// ---------------------------------------------------- 2. model
		const cur = this.host.currentModel();
		const wanted = this.plugin.settings.vaultDefaultModel;
		const modelOk = !!(cur && cur.baseUrl && isLocalUrl(cur.baseUrl)) || (!this.plugin.client.running && !!wanted);
		const modelDesc = cur
			? `${cur.name ?? cur.id}${cur.baseUrl && !isLocalUrl(cur.baseUrl) ? " (remote)" : ""}`
			: wanted
				? `Will use ${wanted}.`
				: "Choose a model on your computer or local network.";
		const s2 = this.step(2, "Model", modelOk ? "done" : "todo", modelDesc);
		if (modelOk || cur) {
			const choices = s2.createEl("details", { cls: "pi-setup-log" });
			choices.open = this.serversExpanded;
			choices.createEl("summary", { text: "Choose another model" });
			choices.ontoggle = () => {
				if (!choices.isConnected || choices.open === this.serversExpanded) return;
				this.serversExpanded = choices.open;
				if (choices.open && !choices.querySelector(".pi-setup-servers")) this.renderServerList(choices);
			};
			if (choices.open) this.renderServerList(choices);
		} else {
			this.renderServerList(s2);
		}

		// ---------------------------------------------------- 3. try it
		const ready = piOk && (modelOk || !!cur);
		const modelId = cur ? `${cur.provider}/${cur.id}` : wanted;
		const hasConfiguredDestination = !!modelId && !!this.plugin.piConfig.resolveDestination(modelId);
		const identity = modelId ? this.plugin.piConfig.configurationIdentity(modelId) : null;
		const fingerprint = modelId ? this.plugin.piConfig.configurationFingerprint(modelId) : null;
		if (this.diagnostic && !diagnosticMatchesConfiguration(this.diagnosticModelId, this.diagnosticIdentity, modelId, identity, this.diagnostic.configFingerprint, fingerprint)) {
			this.diagnostic = null;
			this.diagnosticModelId = null;
			this.diagnosticIdentity = null;
		}
		const s3 = this.step(
			3,
			"Connection test",
			this.diagnostic?.ok ? "done" : this.diagnostic ? "error" : "todo",
			this.diagnostic ? this.diagnostic.status : hasConfiguredDestination
				? "Checks replies and tool calls using sample text."
				: "Choose a configured model to run this test.",
		);
		const row3 = s3.createDiv({ cls: "pi-setup-actions" });
		if (this.diagnostic?.ok) {
			const done = row3.createEl("button", { cls: "mod-cta", text: "Start chatting" });
			done.onclick = () => this.finish(true);
		} else {
			const test = row3.createEl("button", { text: "Test connection", cls: ready ? "mod-cta" : "" });
			test.disabled = !ready || !hasConfiguredDestination || this.busy;
			test.onclick = () => void this.test(modelId!);
		}
		if (this.diagnostic) {
			const details = s3.createEl("details", { cls: "pi-diagnostic-details" });
			details.createEl("summary", { text: "Diagnostic details" });
			const rows = [
				["Connection", this.diagnostic.phase === "connection" && !this.diagnostic.ok ? "Failed" : "Passed"],
				["Model reply", this.diagnostic.phase === "connection" ? "Not run" : this.diagnostic.phase === "model-reply" && !this.diagnostic.ok ? "Failed" : "Passed"],
				["Tool calls", this.diagnostic.phase !== "tool-calls" ? "Not run" : this.diagnostic.ok ? "Passed" : "Failed"],
				["API", this.diagnostic.details?.api ?? "Unavailable"],
				["Model", this.diagnostic.details?.model ?? "Unavailable"],
				["Endpoint", this.diagnostic.details?.endpoint ? `Effective configured: ${this.diagnostic.details.endpoint}` : `Unavailable (configured: ${modelId ? safeEndpointForDisplay(this.plugin.piConfig.resolveDestination(modelId)?.baseUrl ?? "") : "Unavailable"})`],
				["Headers", this.diagnostic.details?.headerNames?.join(", ") ?? "Unavailable"],
			];
			for (const [label, value] of rows) details.createDiv({ cls: "pi-diagnostic-row", text: `${label}: ${value}` });
			if (this.diagnostic.details?.payloadSchema) details.createEl("pre", { cls: "pi-diagnostic-schema", text: JSON.stringify(this.diagnostic.details.payloadSchema, null, 2) });
		}
	}

	private step(n: number, title: string, state: StepState, desc?: string): HTMLElement {
		const s = this.el.createDiv({ cls: `pi-setup-step is-${state}` });
		const badge = s.createSpan({ cls: "pi-setup-badge" });
		if (state === "done") setIcon(badge, "check");
		else if (state === "working") setIcon(badge, "loader");
		else badge.setText(String(n));
		const body = s.createDiv({ cls: "pi-setup-body" });
		body.createDiv({ cls: "pi-setup-step-title", text: title });
		if (desc) body.createDiv({ cls: "pi-setup-desc", text: desc });
		return body;
	}

	private renderServerList(parent: HTMLElement): void {
		const list = parent.createDiv({ cls: "pi-setup-servers" });
		if (this.servers) this.renderServers(list);
		else {
			list.createDiv({ cls: "pi-muted", text: "Looking for model servers…" });
			void this.scan();
		}
	}

	private async scan(): Promise<void> {
		let configured = {};
		try {
			configured = this.plugin.piConfig.readModels().providers;
		} catch {
			/* broken models.json: scan defaults only */
		}
		this.servers = await scanLocalServers(configured, isLocalUrl, [...this.explicitlySelectedProviders]);
		void this.render();
	}

	private renderServers(list: HTMLElement): void {
		const found = this.servers!.filter((s) => s.ok);
		// LM Studio and others list embedding/reranking models too; those can't chat.
		const chatModels = (s: FoundServer) => s.models.filter((m) => !/embed|rerank|bge-|\be5-|minilm/i.test(m.id));
		const cur = this.host.currentModel();
		for (const s of found) {
			const box = list.createDiv({ cls: "pi-setup-server" });
			const head = box.createDiv({ cls: "pi-setup-server-head" });
			head.createSpan({ cls: "pi-dot pi-dot-up" });
			head.createSpan({ cls: "pi-setup-server-name", text: s.label });
			head.createSpan({ cls: "pi-muted pi-setup-url", text: `${s.providerKey ? "Configured: " : "Preset: "}${safeEndpointForDisplay(s.baseUrl)}` });
			const models = chatModels(s);
			if (!models.length) {
				box.createDiv({
					cls: "pi-muted",
					text: s.models.length
						? "Running, but only embedding models are loaded. Load a chat model in the server first."
						: "Running, but it reports no models. Load one in the server first.",
				});
			}
			for (const m of models.slice(0, 8)) {
				const row = box.createDiv({ cls: "pi-setup-model" });
				row.createSpan({ cls: "pi-setup-model-name", text: m.id });
				if (m.contextWindow) row.createSpan({ cls: "pi-badge", text: formatTokens(m.contextWindow) });
				const isCurrent = cur && cur.id === m.id && (s.providerKey ? cur.provider === s.providerKey : false);
				if (isCurrent) row.createSpan({ cls: "pi-setup-current", text: "In use" });
				else {
					const use = row.createEl("button", { text: "Use" });
					use.disabled = this.busy;
					use.onclick = () => void this.useModel(s, m.id);
				}
			}
		}
		const missing = this.servers!.filter((s) => !s.ok && !s.providerKey).map((s) => `${s.label} (${safeEndpointForDisplay(s.baseUrl)})`);
		const brokenConfigured = this.servers!.filter((s) => !s.ok && s.providerKey);
		for (const s of brokenConfigured) {
			const box = list.createDiv({ cls: "pi-setup-server is-down" });
			const head = box.createDiv({ cls: "pi-setup-server-head" });
			head.createSpan({ cls: "pi-dot pi-dot-down" });
			head.createSpan({ cls: "pi-setup-server-name", text: s.label });
			head.createSpan({ cls: "pi-muted", text: s.error ?? "not responding" });
			// A server may answer chat requests while omitting /models. Keep saved manual model IDs selectable.
			for (const m of chatModels(s)) {
				const row = box.createDiv({ cls: "pi-setup-model" });
				row.createSpan({ cls: "pi-setup-model-name", text: m.id });
				const isCurrent = cur && s.providerKey === cur.provider && m.id === cur.id;
				if (isCurrent) row.createSpan({ cls: "pi-setup-current", text: "In use" });
				else {
					const use = row.createEl("button", { text: "Use" });
					use.disabled = this.busy;
					use.onclick = () => void this.useModel(s, m.id);
				}
			}
		}
		if (!found.length) {
			const none = list.createDiv({ cls: "pi-setup-none" });
			none.createDiv({ text: "No running model server found." });
			const links = none.createDiv({ cls: "pi-setup-links" });
			links.appendText("Easiest to start: ");
			links.createEl("a", { text: "Ollama", href: "https://ollama.com/download" });
			links.appendText(" or ");
			links.createEl("a", { text: "LM Studio", href: "https://lmstudio.ai" });
			links.appendText(". Power users: ");
			links.createEl("a", { text: "llama.cpp", href: "https://github.com/ggml-org/llama.cpp" });
			links.appendText(".");
		}
		if (missing.length) list.createDiv({ cls: "pi-muted pi-setup-checked", text: `Also checked: ${missing.join(", ")}.` });
		const row = list.createDiv({ cls: "pi-setup-actions" });
		const again = row.createEl("button", { text: "Scan again" });
		again.onclick = () => {
			this.servers = null;
			void this.render();
		};
		const manual = row.createEl("button", { text: "Enter server address…" });
		manual.onclick = () =>
			openProviderDialog(this.plugin, (providerId) => {
				this.explicitlySelectedProviders.add(providerId);
				this.servers = null;
				void this.render();
			});
	}

	/** Configure the server in pi's models.json (if new) and make the model this vault's default. */
	private async useModel(s: FoundServer, modelId: string): Promise<void> {
		this.busy = true;
		const cfg = this.plugin.piConfig;
		let key = s.providerKey;
		try {
			if (key) {
				const p = cfg.readModels().providers[key];
				if (!p?.models?.some((m) => m.id === modelId)) {
					const d = s.models.find((m) => m.id === modelId)!;
					cfg.upsertModel(key, toModelEntry(d));
				}
			} else {
				const taken = Object.keys(cfg.readModels().providers);
				key = s.preset.providerKey;
				for (let i = 2; taken.includes(key); i++) key = `${s.preset.providerKey}-${i}`;
				cfg.upsertProvider(key, newProviderEntry(s.preset, s.baseUrl, undefined, s.models.map((m) => toModelEntry(m))));
			}
			this.plugin.settings.vaultDefaultModel = `${key}/${modelId}`;
			await this.plugin.saveSettings();
			if (this.plugin.client.running) {
				await this.plugin.refreshModels();
				await this.plugin.client.request("set_model", { provider: key, modelId });
			}
			await this.host.onReady();
			new Notice(`Using ${modelId}.`);
		} catch (e) {
			new Notice(`Couldn't set up ${modelId}: ${(e as Error).message}`);
		} finally {
			this.busy = false;
			this.servers = null; // rescan so "In use" reflects the new state
			void this.render();
		}
	}

	private async test(modelId: string): Promise<void> {
		this.busy = true;
		const identity = this.plugin.piConfig.configurationIdentity(modelId);
		void this.render();
		try {
			this.diagnostic = await this.host.testConnection(modelId);
			this.diagnosticModelId = modelId;
			this.diagnosticIdentity = identity;
			if (!this.diagnostic.ok) new Notice(this.diagnostic.status);
		} finally {
			this.busy = false;
			void this.render();
		}
	}

	private finish(completed: boolean): void {
		this.plugin.settings.setupDone = true;
		void this.plugin.saveSettings();
		this.el.remove();
		this.host.onDismiss(completed);
	}
}
