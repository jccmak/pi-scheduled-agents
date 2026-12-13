import { App, Modal, Notice, Setting, setIcon } from "obsidian";
import type PiPlugin from "../main";
import {
	DiscoveredModel,
	newProviderEntry,
	PRESETS,
	ProbeResult,
	probe,
	safeEndpointForDisplay,
	toModelEntry,
} from "../models/discovery";
import { formatTokens, isLocalUrl, ModelEntry, ProviderEntry } from "../models/modelsConfig";

/** Settings → Models: local-first provider cards backed by pi's models.json. */
export function renderModelsTab(el: HTMLElement, plugin: PiPlugin, rerender: () => void): void {
	const cfg = plugin.piConfig;
	let data;
	try {
		data = cfg.readModels();
	} catch (e) {
		el.createDiv({ cls: "pi-callout pi-callout-error", text: (e as Error).message });
		return;
	}

	const intro = el.createDiv({ cls: "setting-item-description pi-models-intro" });
	intro.appendText("Models live in pi's ");
	intro.createEl("code", { text: cfg.modelsPath });
	intro.appendText(", shared with pi in your terminal. Changes apply to the running chat without a restart.");

	// ---------------------------------------------------------- defaults
	const providers = Object.entries(data.providers);
	const allModels = providers.flatMap(([pid, p]) => (p.models ?? []).map((m) => ({ key: `${pid}/${m.id}`, label: `${p.name ?? pid} / ${m.name ?? m.id}` })));

	new Setting(el)
		.setName("Default model for this vault")
		.setDesc("Used when pi starts in this vault. If it isn't available you'll see a warning instead of a silent switch to another model.")
		.addDropdown((d) => {
			d.addOption("", "pi's own default");
			for (const m of allModels) d.addOption(m.key, m.label);
			if (plugin.settings.vaultDefaultModel && !allModels.some((m) => m.key === plugin.settings.vaultDefaultModel)) {
				d.addOption(plugin.settings.vaultDefaultModel, `${plugin.settings.vaultDefaultModel} (missing!)`);
			}
			d.setValue(plugin.settings.vaultDefaultModel).onChange(async (v) => {
				plugin.settings.vaultDefaultModel = v;
				await plugin.saveSettings();
				if (v && plugin.client.running) {
					const [provider, ...rest] = v.split("/");
					await plugin.client.request("set_model", { provider, modelId: rest.join("/") }).catch((e) => new Notice(e.message));
				}
				plugin.agentsChanged();
				plugin.events.trigger("models-changed");
			});
		});

	const timeout = cfg.getIdleTimeoutMs();
	new Setting(el)
		.setName("Response timeout")
		.setDesc("How long pi waits for a model to send anything before giving up. Large local contexts can take minutes to process. Applies to pi everywhere.")
		.addDropdown((d) =>
			d
				.addOptions({ "": "Default (5 minutes)", "600000": "10 minutes", "1800000": "30 minutes", disabled: "Never time out" })
				.setValue(timeout === undefined ? "" : String(timeout))
				.onChange(async (v) => {
					cfg.setIdleTimeoutMs(v === "" ? undefined : v === "disabled" ? "disabled" : Number(v));
					new Notice("Saved. Restart pi for the timeout to take effect.");
				}),
		);

	// ---------------------------------------------------------- providers
	const head = new Setting(el).setName("Providers").setHeading();
	head.addButton((b) =>
		b
			.setButtonText("Add local server")
			.setCta()
			.onClick(() => new ProviderDialog(plugin.app, plugin, null, rerender).open()),
	);

	if (!providers.length) {
		el.createDiv({ cls: "pi-empty-card", text: "No providers in models.json yet. Add your llama.cpp, Ollama, LM Studio, or vLLM server." });
	}

	// Local providers first.
	providers.sort(([, a], [, b]) => Number(isLocalUrl(b.baseUrl)) - Number(isLocalUrl(a.baseUrl)));
	for (const [pid, p] of providers) renderProviderCard(el, plugin, pid, p, rerender);

	el.createDiv({
		cls: "setting-item-description",
		text: "Cloud providers you've logged into with pi (e.g. `pi auth login anthropic`) appear in the chat's model picker too; they aren't listed here.",
	});
}

function renderProviderCard(el: HTMLElement, plugin: PiPlugin, pid: string, p: ProviderEntry, rerender: () => void): void {
	const card = el.createDiv({ cls: "pi-provider-card" });
	const top = card.createDiv({ cls: "pi-provider-head" });
	const icon = top.createSpan({ cls: "pi-provider-icon" });
	const local = isLocalUrl(p.baseUrl);
	setIcon(icon, local ? "hard-drive" : "cloud");
	icon.title = local ? "Runs on this computer or your local network" : "Remote endpoint: prompts leave this machine";
	const title = top.createDiv({ cls: "pi-provider-title" });
	title.createDiv({ cls: "pi-provider-name", text: p.name ?? pid });
	title.createDiv({ cls: "pi-provider-url", text: `${pid} · Configured: ${p.baseUrl ? safeEndpointForDisplay(p.baseUrl) : "(no base URL)"}` });
	const pill = top.createSpan({ cls: "pi-pill" });

	const actions = top.createDiv({ cls: "pi-provider-actions" });
	const btn = (iconName: string, label: string, onClick: () => void) => {
		const b = actions.createDiv({ cls: "clickable-icon", attr: { "aria-label": label } });
		setIcon(b, iconName);
		b.onclick = onClick;
	};
	btn("refresh-cw", "Check server and look for new models", () => new ProviderDialog(plugin.app, plugin, { id: pid, entry: p }, rerender, true).open());
	btn("pencil", "Edit provider", () => new ProviderDialog(plugin.app, plugin, { id: pid, entry: p }, rerender).open());
	btn("trash-2", "Remove provider", () => {
		void (async () => {
			if (!(await plugin.confirm(`Remove provider "${pid}"?`, `This removes it and its ${p.models?.length ?? 0} model(s) from models.json. A backup is kept in models.json.bak.`))) return;
			plugin.piConfig.removeProvider(pid);
			await plugin.refreshModels();
			rerender();
		})().catch((error: unknown) => new Notice(`Could not remove provider: ${String(error)}`));
	});

	if (p.baseUrl) {
		const setPill = (state: string, text: string, tip?: string) => {
			pill.className = `pi-pill pi-pill-${state}`;
			pill.setText(text);
			pill.title = tip ?? "";
		};
		setPill("checking", "Checking…");
		void plugin.health.check(p.baseUrl, p.apiKey, true).then((h) => {
			if (h.state === "up") setPill("up", "Running");
			else setPill("down", "Not responding", h.error);
		}).catch(() => setPill("down", "Not responding", "Could not check server."));
	}

	const list = card.createDiv({ cls: "pi-model-rows" });
	for (const m of p.models ?? []) {
		const row = list.createDiv({ cls: "pi-model-row" });
		const name = row.createDiv({ cls: "pi-model-name" });
		name.createSpan({ text: m.name ?? m.id });
		if (m.name && m.name !== m.id) name.createSpan({ cls: "pi-model-id", text: m.id });
		const badges = row.createDiv({ cls: "pi-badges" });
		if (m.contextWindow) badges.createSpan({ cls: "pi-badge", text: formatTokens(m.contextWindow) });
		if (m.input?.includes("image")) badge(badges, "image", "Accepts images");
		if (m.reasoning) badge(badges, "brain", "Thinking");
		const reserve = plugin.piConfig.getReserveTokens(pid, m.id);
		if (reserve) badges.createSpan({ cls: "pi-badge pi-badge-muted", text: `compact @${Math.round(((m.contextWindow ?? 0) - reserve) / 1024)}K`, attr: { title: `Compacts when fewer than ${reserve} tokens remain` } });
		const ra = row.createDiv({ cls: "pi-provider-actions" });
		const edit = ra.createDiv({ cls: "clickable-icon", attr: { "aria-label": "Edit model" } });
		setIcon(edit, "settings-2");
		edit.onclick = () => new ModelDialog(plugin.app, plugin, pid, p, m, rerender).open();
		const rm = ra.createDiv({ cls: "clickable-icon", attr: { "aria-label": "Remove model" } });
		setIcon(rm, "x");
		rm.onclick = async () => {
			plugin.piConfig.removeModel(pid, m.id);
			await plugin.refreshModels();
			rerender();
		};
	}
	if (!p.models?.length) list.createDiv({ cls: "pi-model-row pi-muted", text: "No models. Use ↻ to discover them from the server." });
}

/** Embedding, reranking and similar models can't chat or call tools; skip the tool test for them. */
const NON_CHAT_ID = /embed|rerank|bge-|\be5-|minilm/i;

function canCallTools(m: { id: string; [key: string]: unknown }): boolean {
	return m.tools !== false && !NON_CHAT_ID.test(m.id);
}

/**
 * Chat test, then (for chat models) a tool-call test. Returns the text to show and whether
 * everything passed. `progress` gets the interim text while the tool test runs.
 */
async function checkModel(
	plugin: PiPlugin,
	providerKey: string,
	model: { id: string; [key: string]: unknown },
	progress: (text: string) => void,
): Promise<{ ok: boolean; text: string; details?: import("../models/connectionTest").DiagnosticDetails }> {
	const key = `${providerKey}/${model.id}`;
	progress("Checking connection, model reply, and tool calls through Pi…");
	const result = await plugin.testConnection(key);
	return { ok: result.ok && canCallTools(model), text: result.status, details: result.details };
}

function badge(parent: HTMLElement, icon: string, title: string): void {
	const b = parent.createSpan({ cls: "pi-badge pi-badge-icon", attr: { title } });
	setIcon(b, icon);
}

// ------------------------------------------------------------------ dialogs

/** Add or edit an OpenAI-compatible provider; discovers models from the server. */
class ProviderDialog extends Modal {
	private presetId = "llamacpp";
	private key = "";
	private name = "";
	private baseUrl = "";
	private api = "openai-completions";
	private apiKey = "";
	private clearApiKey = false;
	private keepNoAuthPlaceholder = false;
	private authHeader = false;
	private headersText = "{}";
	private compatText = "{}";
	private discovered: DiscoveredModel[] = [];
	private selected = new Set<string>();
	private statusEl!: HTMLElement;
	private listEl!: HTMLElement;

	constructor(
		app: App,
		private plugin: PiPlugin,
		private existing: { id: string; entry: ProviderEntry } | null,
		private onSaved: (providerId: string) => void,
		private autoProbe = false,
	) {
		super(app);
		if (existing) {
			this.key = existing.id;
			this.name = existing.entry.name ?? "";
			this.baseUrl = existing.entry.baseUrl ?? "";
			this.api = existing.entry.api ?? "openai-completions";
			this.authHeader = !!existing.entry.authHeader;
			this.headersText = JSON.stringify(existing.entry.headers ?? {}, null, 2);
			this.compatText = JSON.stringify(existing.entry.compat ?? {}, null, 2);
			this.apiKey = existing.entry.apiKey === "local" ? "" : existing.entry.apiKey ?? "";
			this.keepNoAuthPlaceholder = existing.entry.apiKey === "local";
			for (const m of existing.entry.models ?? []) this.selected.add(m.id);
			this.discovered = (existing.entry.models ?? []).map((m) => ({ id: m.id, contextWindow: m.contextWindow, vision: m.input?.includes("image"), reasoning: m.reasoning }));
		} else {
			this.applyPreset("llamacpp");
		}
	}

	private applyPreset(id: string): void {
		const p = PRESETS.find((x) => x.id === id)!;
		this.presetId = id;
		this.baseUrl = p.baseUrl;
		this.api = "openai-completions";
		this.compatText = JSON.stringify(p.compat, null, 2);
		const taken = Object.keys(this.plugin.piConfig.readModels().providers);
		let key = p.providerKey;
		for (let i = 2; taken.includes(key); i++) key = `${p.providerKey}-${i}`;
		this.key = key;
	}

	onOpen(): void {
		this.modalEl.addClass("pi-provider-dialog");
		this.titleEl.setText(this.existing ? `Configure ${this.existing.entry.name ?? this.existing.id}` : "Add a local model server");
		this.render();
		if (this.autoProbe || !this.existing) void this.runProbe();
	}

	private render(): void {
		const { contentEl } = this;
		contentEl.empty();

		if (!this.existing) {
			new Setting(contentEl).setName("Server type").addDropdown((d) => {
				for (const p of PRESETS) d.addOption(p.id, p.label);
				d.setValue(this.presetId).onChange((v) => {
					this.applyPreset(v);
					this.discovered = [];
					this.selected.clear();
					this.render();
					void this.runProbe();
				});
			});
			contentEl.createDiv({ cls: "setting-item-description pi-hint-line", text: PRESETS.find((p) => p.id === this.presetId)?.hint ?? "" });
		}

		new Setting(contentEl)
			.setName("Server URL")
			.setDesc("Usually ends in /v1.")
			.addText((t) => {
				t.setValue(this.baseUrl).onChange((v) => (this.baseUrl = v.trim()));
				t.inputEl.addClass("pi-wide-input");
			})
			.addButton((b) => b.setButtonText("Check server").onClick(() => this.runProbe()));

		new Setting(contentEl)
			.setName("Authentication")
			.setDesc("Optional. Enter a literal key or an environment reference such as $MODEL_API_KEY.")
			.addText((t) => {
				t.inputEl.type = "password";
				t.setPlaceholder("Optional key or $ENV_NAME").setValue(this.apiKey).onChange((v) => {
					this.apiKey = v.trim();
					if (this.apiKey) this.clearApiKey = false;
				});
			})
			.addButton((b) => b.setButtonText("Clear key").setDisabled(!this.existing || !this.apiKey).onClick(() => {
				this.apiKey = "";
				this.clearApiKey = true;
				this.render();
			}));

		const advanced = contentEl.createEl("details", { cls: "pi-provider-advanced" });
		advanced.createEl("summary", { text: "Advanced" });
		if (this.clearApiKey) new Setting(advanced).setName("Keep Pi's no-auth placeholder")
			.setDesc("Use the nonsecret local marker for servers that require a key entry.")
			.addToggle((t) => t.setValue(this.keepNoAuthPlaceholder).onChange((v) => (this.keepNoAuthPlaceholder = v)));
		new Setting(advanced).setName("API dialect").addDropdown((d) => {
			for (const api of ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"]) d.addOption(api, api);
			if (!d.selectEl.querySelector(`option[value="${this.api}"]`)) d.addOption(this.api, this.api);
			d.setValue(this.api).onChange((v) => (this.api = v));
		});
		new Setting(advanced).setName("Send API key as bearer auth").setDesc("Pi adds Authorization: Bearer using the configured key.")
			.addToggle((t) => t.setValue(this.authHeader).onChange((v) => (this.authHeader = v)));
		const headers = new Setting(advanced).setName("Custom headers").setDesc("JSON object. Values may be literal text or $ENV references.");
		headers.controlEl.createEl("textarea", { text: this.headersText, attr: { rows: "3", spellcheck: "false" } }).addEventListener("input", (event) => (this.headersText = (event.target as HTMLTextAreaElement).value));
		const compat = new Setting(advanced).setName("Compatibility flags").setDesc("Pi compat JSON. Unknown fields are preserved when saving.");
		compat.controlEl.createEl("textarea", { text: this.compatText, attr: { rows: "5", spellcheck: "false" } }).addEventListener("input", (event) => (this.compatText = (event.target as HTMLTextAreaElement).value));

		new Setting(contentEl)
			.setName("Provider id")
			.setDesc("Short name used in pi, e.g. homelab → homelab/model-id.")
			.addText((t) => {
				t.setValue(this.key).onChange((v) => (this.key = v.trim().replace(/[^\w.-]/g, "-")));
				t.setDisabled(!!this.existing);
			});

		new Setting(contentEl).setName("Display name").addText((t) => t.setPlaceholder(this.key).setValue(this.name).onChange((v) => (this.name = v.trim())));

		this.statusEl = contentEl.createDiv({ cls: "pi-probe-status" });
		contentEl.createDiv({ cls: "pi-section-label", text: "Models" });
		this.listEl = contentEl.createDiv({ cls: "pi-model-checklist" });
		this.renderList();

		const manual = new Setting(contentEl).setName("Add model id manually");
		let manualId = "";
		manual.addText((t) => t.setPlaceholder("e.g. qwen2.5-coder:7b").onChange((v) => (manualId = v.trim())));
		manual.addButton((b) =>
			b.setButtonText("Add").onClick(() => {
				if (!manualId || this.discovered.some((m) => m.id === manualId)) return;
				this.discovered.push({ id: manualId });
				this.selected.add(manualId);
				this.renderList();
			}),
		);

		const footer = new Setting(contentEl);
		footer.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()));
		footer.addButton((b) =>
			b
				.setButtonText("Save")
				.setCta()
				.onClick(() => this.save()),
		);
	}

	private renderList(): void {
		const el = this.listEl;
		el.empty();
		if (!this.discovered.length) {
			el.createDiv({ cls: "pi-muted", text: "No models yet. Start the server and press Test, or add a model id below." });
			return;
		}
		for (const m of this.discovered) {
			const row = el.createEl("label", { cls: "pi-check-row" });
			const cb = row.createEl("input", { type: "checkbox" });
			cb.checked = this.selected.has(m.id);
			cb.onchange = () => (cb.checked ? this.selected.add(m.id) : this.selected.delete(m.id));
			row.createSpan({ cls: "pi-model-name", text: m.id });
			const badges = row.createDiv({ cls: "pi-badges" });
			if (m.contextWindow) badges.createSpan({ cls: "pi-badge", text: formatTokens(m.contextWindow) });
			if (m.vision) badge(badges, "image", "Accepts images");
			if (m.reasoning) badge(badges, "brain", "Thinking");
			if (m.loaded === false) badges.createSpan({ cls: "pi-badge pi-badge-muted", text: "not loaded" });
		}
	}

	private async runProbe(): Promise<void> {
		if (!this.baseUrl) return;
		this.statusEl.className = "pi-probe-status is-checking";
		this.statusEl.setText(`Checking ${safeEndpointForDisplay(this.baseUrl)}…`);
		const r: ProbeResult = await probe(this.baseUrl, this.apiKey || undefined);
		if (!r.ok) {
			this.statusEl.className = "pi-probe-status is-error";
			this.statusEl.setText(r.error ?? "Failed");
			return;
		}
		// Merge: keep existing entries, add newly discovered, refresh discovered metadata.
		for (const d of r.models) {
			const i = this.discovered.findIndex((m) => m.id === d.id);
			if (i >= 0) this.discovered[i] = { ...this.discovered[i], ...d };
			else {
				this.discovered.push(d);
				if (!this.existing) this.selected.add(d.id);
			}
		}
		this.renderList();
		const msg = `Connected in ${r.latencyMs}ms · ${r.models.length} model${r.models.length === 1 ? "" : "s"} reported`;
		this.statusEl.className = "pi-probe-status is-ok";
		this.statusEl.setText(msg);
	}

	private async save(): Promise<void> {
		if (!this.key) return void new Notice("Give the provider an id.");
		if (!this.baseUrl) return void new Notice("Enter the server's base URL.");
		if (!this.selected.size) return void new Notice("Select at least one model.");
		const cfg = this.plugin.piConfig;
		const existingModels = new Map((this.existing?.entry.models ?? []).map((m) => [m.id, m]));
		const models: ModelEntry[] = this.discovered
			.filter((d) => this.selected.has(d.id))
			.map((d) => {
				const prev = existingModels.get(d.id);
				if (prev) {
					// Keep user-tuned fields; only fill gaps from discovery.
					return { ...prev, contextWindow: prev.contextWindow ?? d.contextWindow };
				}
				return toModelEntry(d);
			});
		try {
			const headersValue = JSON.parse(this.headersText || "{}");
			const compatValue = JSON.parse(this.compatText || "{}");
			if (!headersValue || typeof headersValue !== "object" || Array.isArray(headersValue) || Object.values(headersValue).some((v) => typeof v !== "string")) {
				return void new Notice("Custom headers must be a JSON object with string values.");
			}
			if (!compatValue || typeof compatValue !== "object" || Array.isArray(compatValue)) return void new Notice("Compatibility flags must be a JSON object.");
			if (this.existing) {
				cfg.upsertProvider(this.key, {
					baseUrl: this.baseUrl.replace(/\/+$/, ""),
					api: this.api,
					authHeader: this.clearApiKey ? false : this.authHeader,
					headers: headersValue,
					compat: compatValue,
					...(this.apiKey ? { apiKey: this.apiKey } : {}),
					...(this.name ? { name: this.name } : {}),
					models,
				}, { clearApiKey: this.clearApiKey, noAuthPlaceholder: this.keepNoAuthPlaceholder });
			} else {
				if (cfg.readModels().providers[this.key]) return void new Notice(`A provider called "${this.key}" already exists.`);
				const preset = PRESETS.find((p) => p.id === this.presetId)!;
				cfg.upsertProvider(this.key, {
					...newProviderEntry(preset, this.baseUrl, this.apiKey || undefined, models, this.name || undefined),
					api: this.api,
					authHeader: this.authHeader,
					headers: headersValue,
					compat: compatValue,
				});
			}
		} catch (e) {
			return void new Notice((e as Error).message);
		}
		this.close();
		await this.plugin.refreshModels();
		new Notice(`Saved ${this.key} (${models.length} model${models.length === 1 ? "" : "s"}).`);
		this.onSaved(this.key);
	}
}

/** Edit one model's limits and capabilities. */
class ModelDialog extends Modal {
	constructor(
		app: App,
		private plugin: PiPlugin,
		private pid: string,
		private provider: ProviderEntry,
		private model: ModelEntry,
		private onSaved: () => void,
	) {
		super(app);
	}

	onOpen(): void {
		const m = { ...this.model };
		const cfg = this.plugin.piConfig;
		let reserve = cfg.getReserveTokens(this.pid, m.id);
		const { contentEl } = this;
		this.titleEl.setText(`${this.provider.name ?? this.pid} / ${m.name ?? m.id}`);

		new Setting(contentEl).setName("Display name").addText((t) => t.setValue(m.name ?? "").onChange((v) => (m.name = v || undefined)));
		const numSetting = (name: string, desc: string, get: () => number | undefined, set: (v: number | undefined) => void) =>
			new Setting(contentEl)
				.setName(name)
				.setDesc(desc)
				.addText((t) => {
					t.inputEl.type = "number";
					t.setValue(get() ? String(get()) : "").onChange((v) => set(v ? Math.max(1, parseInt(v, 10)) : undefined));
				});
		numSetting("Context window", "Tokens the server accepts. Match the server's -c / n_ctx, not the model's maximum.", () => m.contextWindow, (v) => (m.contextWindow = v));
		numSetting("Max output tokens", "Upper bound per reply.", () => m.maxTokens, (v) => (m.maxTokens = v));
		numSetting(
			"Compact when this many tokens remain",
			"pi summarises older turns when free context drops below this. Larger values compact earlier and leave room for long tool outputs.",
			() => reserve,
			(v) => (reserve = v),
		);
		new Setting(contentEl).setName("Accepts images").addToggle((t) =>
			t.setValue(!!m.input?.includes("image")).onChange((v) => (m.input = v ? ["text", "image"] : ["text"])),
		);
		new Setting(contentEl)
			.setName("Thinking")
			.setDesc("Model can reason before answering; enables the thinking-level picker.")
			.addToggle((t) => t.setValue(!!m.reasoning).onChange((v) => (m.reasoning = v)));

		const status = contentEl.createDiv({ cls: "pi-probe-status" });
		const requestDetails = contentEl.createEl("details", { cls: "pi-diagnostic-details" });
		requestDetails.createEl("summary", { text: "Sanitized diagnostic request details" });
		const requestDetailsBody = requestDetails.createDiv();
		const footer = new Setting(contentEl);
		footer.addButton((b) =>
			b.setButtonText("Test").onClick(async () => {
				status.className = "pi-probe-status is-checking";
				status.setText("Asking the model for a one-token reply…");
				const c = await checkModel(this.plugin, this.pid, m, (s) => status.setText(s));
				status.className = `pi-probe-status ${c.ok ? "is-ok" : "is-error"}`;
				status.setText(c.text);
				requestDetailsBody.empty();
				const d = c.details;
				for (const [label, value] of [["API", d?.api], ["Model", d?.model], ["Effective configured endpoint", d?.endpoint], ["Headers", d?.headerNames?.join(", ")]] as Array<[string, string | undefined]>) {
					requestDetailsBody.createDiv({ cls: "pi-diagnostic-row", text: `${label}: ${value ?? "Unavailable"}` });
				}
				if (d?.payloadSchema) requestDetailsBody.createEl("pre", { cls: "pi-diagnostic-schema", text: JSON.stringify(d.payloadSchema, null, 2) });
			}),
		);
		footer.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()));
		footer.addButton((b) =>
			b
				.setButtonText("Save")
				.setCta()
				.onClick(async () => {
					const reserveChanged = reserve !== cfg.getReserveTokens(this.pid, m.id);
					try {
						cfg.upsertModel(this.pid, m);
						cfg.setReserveTokens(this.pid, m.id, reserve);
					} catch (e) {
						return void new Notice((e as Error).message);
					}
					this.close();
					await this.plugin.refreshModels();
					// settings.json isn't re-read by a model refresh.
					if (reserveChanged && this.plugin.client.running) new Notice("Compaction change saved. Restart pi to apply it.");
					this.onSaved();
				}),
		);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** Open the add-a-server dialog from elsewhere (e.g. the first-run setup card). */
export function openProviderDialog(plugin: PiPlugin, onSaved: (providerId: string) => void): void {
	new ProviderDialog(plugin.app, plugin, null, onSaved).open();
}
