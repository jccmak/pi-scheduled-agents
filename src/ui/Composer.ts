import { App, FuzzySuggestModal, Menu, Platform, setIcon, TFile, TFolder } from "obsidian";
import { browsePrompts, promptHistoryDirection, type PromptRecall } from "./promptRecall";

/** Things attached to the next message. The active note is tracked live, not stored. */
export type Attachment =
	| { kind: "note"; path: string }
	| { kind: "folder"; path: string }
	| { kind: "selection"; text: string; source?: string };

export interface SlashCommand {
	name: string;
	description?: string;
}

export interface ComposerHost {
	app: App;
	activeFile(): TFile | null;
	selectionInEditor(): { text: string; source?: string } | null;
	commands(): SlashCommand[];
	pastPrompts(): readonly string[];
	sendShortcut(): "enter" | "mod-enter";
	isStreaming(): boolean;
	onSubmit(text: string): void;
	onStop(): void;
	renderCommandPermissions(el: HTMLElement): void;
	mountModelControls(el: HTMLElement): void;
	contextMeter: HTMLElement;
}

interface SuggestItem {
	label: string;
	detail?: string;
	icon?: string;
	apply: () => void;
}

/**
 * One typing box with a note and model strip, a growing textarea, and a bottom
 * row with attachments, permissions, context size, and send/stop.
 * `[[` searches notes, `@` notes and folders, `/` pi commands and skills.
 */
export class Composer {
	readonly el: HTMLElement;
	private notesRailEl: HTMLElement;
	private badgesEl: HTMLElement;
	private input: HTMLTextAreaElement;
	private sendBtn: HTMLElement;
	private suggestEl: HTMLElement;
	private bannerEl: HTMLElement;
	private items: SuggestItem[] = [];
	private index = 0;
	private trigger: { start: number; kind: "[[" | "@" | "/" } | null = null;
	private recall: PromptRecall | null = null;

	attachments: Attachment[] = [];
	includeActive: boolean;
	/** Set while editing an earlier message (send will fork from it). */
	editing: { entryId: string } | null = null;
	onEditCancel: (() => void) | null = null;

	constructor(
		parent: HTMLElement,
		private host: ComposerHost,
		includeActive: boolean,
	) {
		this.includeActive = includeActive;
		this.el = parent.createDiv({ cls: "pi-composer" });
		this.suggestEl = this.el.createDiv({ cls: "pi-suggest" });
		this.suggestEl.hide();
		this.bannerEl = this.el.createDiv({ cls: "pi-composer-banner" });
		this.bannerEl.hide();
		const strip = this.el.createDiv({ cls: "pi-composer-strip" });
		this.notesRailEl = strip.createDiv({ cls: "pi-composer-note-scroll", attr: { role: "group", "aria-label": "Attached notes" } });
		this.badgesEl = this.notesRailEl.createDiv({ cls: "pi-badges-row" });
		this.host.mountModelControls(strip.createDiv({ cls: "pi-composer-model-controls", attr: { role: "group", "aria-label": "Chat model controls" } }));
		this.input = this.el.createEl("textarea", {
			cls: "pi-composer-input",
			attr: {
				rows: "3",
				placeholder: `Ask anything · / for commands · [[ to include a note · ${Platform.isMacOS ? "⌘⌥" : "Alt+"}↑/↓ for past prompts`,
				"aria-label": "Chat prompt",
				"aria-keyshortcuts": Platform.isMacOS ? "Meta+Alt+ArrowUp Meta+Alt+ArrowDown" : "Alt+ArrowUp Alt+ArrowDown",
				title: `Recall past prompts with ${Platform.isMacOS ? "⌘⌥" : "Alt+"}↑ / ↓`,
			},
		});
		const bottom = this.el.createDiv({ cls: "pi-composer-bottom" });
		const add = bottom.createDiv({ cls: "clickable-icon pi-add-context", attr: { "aria-label": "Add context" } });
		setIcon(add, "plus");
		add.onclick = (e) => this.openAddMenu(e);
		this.host.renderCommandPermissions(bottom);
		bottom.createDiv({ cls: "pi-spacer" });
		bottom.appendChild(this.host.contextMeter);
		this.sendBtn = bottom.createDiv({ cls: "pi-send-btn" });
		this.sendBtn.onclick = () => (this.showsStop() ? host.onStop() : this.submit());

		this.input.addEventListener("keydown", (e) => this.onKeyDown(e));
		this.input.addEventListener("input", () => {
			this.recall = null;
			this.autosize();
			this.updateSuggest();
			this.refreshButton();
		});
		this.input.addEventListener("blur", () => window.setTimeout(() => this.hideSuggest(), 150));
		this.renderBadges();
		this.refreshButton();
	}

	// ------------------------------------------------------------ public

	get value(): string {
		return this.input.value;
	}
	set value(v: string) {
		this.recall = null;
		this.input.value = v;
		this.autosize();
		this.refreshButton();
	}
	focus(select?: string): void {
		this.input.focus();
		const start = select ? this.input.value.indexOf(select) : -1;
		if (start >= 0 && select) this.input.setSelectionRange(start, start + select.length);
		else this.input.setSelectionRange(this.input.value.length, this.input.value.length);
	}
	insertAtCursor(text: string): void {
		const { selectionStart: s, selectionEnd: e, value } = this.input;
		this.value = value.slice(0, s) + text + value.slice(e);
		this.input.setSelectionRange(s + text.length, s + text.length);
	}
	refreshButton(): void {
		const stop = this.showsStop();
		this.sendBtn.empty();
		setIcon(this.sendBtn, stop ? "square" : "arrow-up");
		this.sendBtn.toggleClass("is-stop", stop);
		this.sendBtn.setAttr("aria-label", stop ? "Stop (Esc)" : this.host.isStreaming() ? "Send now — pi reads it after its current step" : "Send");
	}

	addAttachment(a: Attachment): void {
		const dup = this.attachments.some((x) => x.kind === a.kind && (x.kind === "selection" ? x.text === (a as any).text : (x as any).path === (a as any).path));
		if (dup) return;
		this.attachments.push(a);
		this.renderBadges();
		this.notesRailEl.scrollLeft = this.notesRailEl.scrollWidth;
	}

	setEditing(entryId: string, text: string): void {
		this.editing = { entryId };
		this.value = text;
		this.bannerEl.empty();
		this.bannerEl.createSpan({ text: "Editing an earlier message — sending starts a new branch from there." });
		const cancel = this.bannerEl.createEl("button", { text: "Cancel", cls: "mod-muted" });
		cancel.onclick = () => this.clearEditing(true);
		this.bannerEl.show();
		this.focus();
	}

	clearEditing(resetText = false): void {
		if (resetText) this.value = "";
		this.editing = null;
		this.bannerEl.hide();
		this.onEditCancel?.();
	}

	/** Build the hidden context block for the next message and clear one-shot attachments. */
	takeContext(): string {
		const lines: string[] = [];
		const active = this.includeActive ? this.host.activeFile() : null;
		if (active) lines.push(`Active note: ${active.path}`);
		const notes = this.attachments.filter((a) => a.kind === "note").map((a) => (a as any).path);
		if (notes.length) lines.push(`Attached notes: ${notes.join(", ")}`);
		const folders = this.attachments.filter((a) => a.kind === "folder").map((a) => (a as any).path + "/");
		if (folders.length) lines.push(`Attached folders: ${folders.join(", ")}`);
		for (const a of this.attachments) {
			if (a.kind === "selection") lines.push(`Selected text${a.source ? ` from ${a.source}` : ""}:\n"""\n${a.text}\n"""`);
		}
		this.attachments = [];
		this.renderBadges();
		return lines.length ? `<obsidian-context>\n${lines.join("\n")}\n</obsidian-context>\n\n` : "";
	}

	// ------------------------------------------------------------ badges

	renderBadges(): void {
		const el = this.badgesEl;
		const scrollLeft = this.notesRailEl.scrollLeft;
		el.empty();
		const active = this.host.activeFile();
		if (active && this.includeActive) {
			this.badge(el, "file-text", active.basename, "Current", active.path, () => {
				this.includeActive = false;
				this.renderBadges();
			});
		}
		for (const a of this.attachments) {
			if (a.kind === "note") {
				this.badge(el, "file-text", a.path.split("/").pop()!.replace(/\.md$/, ""), undefined, a.path, () => this.remove(a));
			} else if (a.kind === "folder") {
				this.badge(el, "folder", a.path.split("/").pop() || "/", undefined, a.path + "/", () => this.remove(a));
			} else {
				const preview = a.text.replace(/\s+/g, " ").slice(0, 30);
				this.badge(el, "text-select", preview, a.source ? a.source.split("/").pop() : undefined, a.text.slice(0, 500), () => this.remove(a));
			}
		}
		if (!el.childElementCount) el.createSpan({ cls: "pi-composer-notes-empty", text: "No notes attached" });
		this.notesRailEl.scrollLeft = scrollLeft;
	}

	private remove(a: Attachment): void {
		this.attachments = this.attachments.filter((x) => x !== a);
		this.renderBadges();
	}

	private badge(parent: HTMLElement, icon: string, label: string, suffix: string | undefined, tooltip: string, onRemove: () => void): void {
		const b = parent.createDiv({ cls: "pi-ctx-badge", attr: { title: tooltip, tabindex: "0" } });
		const slot = b.createSpan({ cls: "pi-ctx-badge-icon" });
		setIcon(slot, icon);
		b.createSpan({ cls: "pi-ctx-badge-label", text: label });
		if (suffix) b.createSpan({ cls: "pi-ctx-badge-suffix", text: suffix });
		// Icon slot swaps to ✕ on hover so the pill never changes width.
		b.onmouseenter = () => {
			slot.empty();
			setIcon(slot, "x");
		};
		b.onmouseleave = () => {
			slot.empty();
			setIcon(slot, icon);
		};
		slot.onclick = onRemove;
		b.onkeydown = (e) => {
			if (e.key === "Enter" || e.key === " " || e.key === "Backspace" || e.key === "Delete") {
				e.preventDefault();
				onRemove();
			}
		};
	}

	private openAddMenu(e: MouseEvent): void {
		const menu = new Menu();
		const active = this.host.activeFile();
		if (active && !this.includeActive) {
			menu.addItem((i) =>
				i
					.setTitle(`Active note (${active.basename})`)
					.setIcon("file-text")
					.onClick(() => {
						this.includeActive = true;
						this.renderBadges();
					}),
			);
		}
		menu.addItem((i) => i.setTitle("Note…").setIcon("file-plus").onClick(() => this.pickFile(false)));
		menu.addItem((i) => i.setTitle("Folder…").setIcon("folder-plus").onClick(() => this.pickFile(true)));
		const sel = this.host.selectionInEditor();
		if (sel) {
			menu.addItem((i) =>
				i
					.setTitle("Selected text")
					.setIcon("text-select")
					.onClick(() => this.addAttachment({ kind: "selection", text: sel.text, source: sel.source })),
			);
		}
		menu.showAtMouseEvent(e);
	}

	private pickFile(folders: boolean): void {
		const app = this.host.app;
		const self = this;
		class Picker extends FuzzySuggestModal<TFile | TFolder> {
			getItems() {
				return folders ? app.vault.getAllLoadedFiles().filter((f): f is TFolder => f instanceof TFolder && !f.isRoot()) : app.vault.getMarkdownFiles();
			}
			getItemText(f: TFile | TFolder) {
				return f.path;
			}
			onChooseItem(f: TFile | TFolder) {
				self.addAttachment(folders ? { kind: "folder", path: f.path } : { kind: "note", path: f.path });
				self.focus();
			}
		}
		const p = new Picker(app);
		p.setPlaceholder(folders ? "Attach a folder…" : "Attach a note…");
		p.open();
	}

	// ------------------------------------------------------------ input

	private showsStop(): boolean {
		return this.host.isStreaming() && !this.input.value.trim();
	}

	private autosize(): void {
		this.input.rows = this.input.value ? 1 : 3;
		this.input.addClass("pi-autosize-measuring");
		const height = Math.min(this.input.scrollHeight, 240);
		this.input.removeClass("pi-autosize-measuring");
		this.input.setCssProps({ height: height + "px" });
	}

	private submit(): void {
		const text = this.input.value.trim();
		if (!text) return;
		this.hideSuggest();
		this.host.onSubmit(text);
	}

	private onKeyDown(e: KeyboardEvent): void {
		const direction = promptHistoryDirection(e, Platform.isMacOS);
		if (direction && !this.editing) {
			const { value: text, selectionStart: start, selectionEnd: end } = this.input;
			const recalled = browsePrompts(this.host.pastPrompts(), direction, { text, start, end }, this.recall);
			if (recalled) {
				e.preventDefault();
				this.value = recalled.value.text;
				this.recall = recalled.recall;
				this.input.setSelectionRange(recalled.value.start, recalled.value.end);
				this.hideSuggest();
				return;
			}
		}
		if (this.suggestEl.isShown() && this.items.length) {
			if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.isComposing) {
				e.preventDefault();
				this.index = (this.index + (e.key === "ArrowDown" ? 1 : -1) + this.items.length) % this.items.length;
				this.renderSuggest();
				return;
			}
			if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
				e.preventDefault();
				this.items[this.index]?.apply();
				this.hideSuggest();
				return;
			}
			if (e.key === "Escape") {
				e.preventDefault();
				this.hideSuggest();
				return;
			}
		}
		if (e.key === "Escape") {
			if (this.editing) {
				e.preventDefault();
				this.clearEditing(true);
			} else if (this.host.isStreaming()) {
				e.preventDefault();
				this.host.onStop();
			}
			return;
		}
		if (e.key !== "Enter" || e.isComposing) return;
		const mod = e.ctrlKey || e.metaKey;
		const send = this.host.sendShortcut() === "enter" ? !e.shiftKey && !mod : mod;
		if (send) {
			e.preventDefault();
			this.submit();
		}
	}

	private updateSuggest(): void {
		const pos = this.input.selectionStart;
		const before = this.input.value.slice(0, pos);
		let m: RegExpExecArray | null;
		if ((m = /\[\[([^\]\n]*)$/.exec(before))) {
			this.trigger = { start: pos - m[0].length, kind: "[[" };
			this.items = this.noteItems(m[1], (f) => this.replaceTrigger(`[[${f.basename}]]`, { kind: "note", path: f.path }));
		} else if ((m = /(^|\s)@([^\s@]*)$/.exec(before))) {
			this.trigger = { start: pos - m[2].length - 1, kind: "@" };
			const q = m[2];
			this.items = [
				...this.folderItems(q, (f) => this.replaceTrigger("", { kind: "folder", path: f.path })),
				...this.noteItems(q, (f) => this.replaceTrigger("", { kind: "note", path: f.path })),
			].slice(0, 30);
			const active = this.host.activeFile();
			if (active && !this.includeActive && "active note".includes(q.toLowerCase())) {
				this.items.unshift({
					label: "Active note",
					detail: active.path,
					icon: "file-text",
					apply: () => {
						this.includeActive = true;
						this.replaceTrigger("");
					},
				});
			}
		} else if ((m = /^\/(\S*)$/.exec(before)) && this.host.commands().length) {
			this.trigger = { start: 0, kind: "/" };
			const q = m[1].toLowerCase();
			this.items = this.host
				.commands()
				.filter((c) => c.name.toLowerCase().includes(q) && c.name !== "obsidian-refresh-models")
				.sort((a, b) => Number(!a.name.toLowerCase().startsWith(q)) - Number(!b.name.toLowerCase().startsWith(q)))
				.slice(0, 30)
				.map((c) => ({
					label: "/" + c.name,
					detail: c.description,
					icon: c.name.startsWith("skill:") ? "wand-2" : "terminal",
					apply: () => this.replaceTrigger(`/${c.name} `),
				}));
		} else {
			this.hideSuggest();
			return;
		}
		this.index = 0;
		if (!this.items.length) return this.hideSuggest();
		this.renderSuggest();
		this.suggestEl.show();
	}

	private noteItems(q: string, pick: (f: TFile) => void): SuggestItem[] {
		const ql = q.toLowerCase();
		const files = this.host.app.vault.getMarkdownFiles();
		const scored = files
			.map((f) => {
				const b = f.basename.toLowerCase();
				const score = !ql ? f.stat.mtime : b.startsWith(ql) ? 3e13 + f.stat.mtime : b.includes(ql) ? 2e13 + f.stat.mtime : f.path.toLowerCase().includes(ql) ? 1e13 + f.stat.mtime : 0;
				return { f, score };
			})
			.filter((x) => x.score > 0)
			.sort((a, b) => b.score - a.score)
			.slice(0, 20);
		return scored.map(({ f }) => ({ label: f.basename, detail: f.parent?.isRoot() ? undefined : f.parent?.path, icon: "file-text", apply: () => pick(f) }));
	}

	private folderItems(q: string, pick: (f: TFolder) => void): SuggestItem[] {
		const ql = q.toLowerCase();
		return this.host.app.vault
			.getAllLoadedFiles()
			.filter((f): f is TFolder => f instanceof TFolder && !f.isRoot() && f.path.toLowerCase().includes(ql))
			.slice(0, 8)
			.map((f) => ({ label: f.path + "/", icon: "folder", apply: () => pick(f) }));
	}

	private replaceTrigger(text: string, attach?: Attachment): void {
		if (!this.trigger) return;
		const pos = this.input.selectionStart;
		const v = this.input.value;
		this.value = v.slice(0, this.trigger.start) + text + v.slice(pos);
		const caret = this.trigger.start + text.length;
		this.input.setSelectionRange(caret, caret);
		if (attach) this.addAttachment(attach);
		this.trigger = null;
		this.input.focus();
	}

	private renderSuggest(): void {
		this.suggestEl.empty();
		this.items.forEach((it, i) => {
			const row = this.suggestEl.createDiv({ cls: "pi-suggest-item" + (i === this.index ? " is-selected" : "") });
			if (it.icon) setIcon(row.createSpan({ cls: "pi-suggest-icon" }), it.icon);
			row.createSpan({ cls: "pi-suggest-name", text: it.label });
			if (it.detail) row.createSpan({ cls: "pi-suggest-desc", text: it.detail });
			row.onmousedown = (e) => {
				e.preventDefault(); // keep focus in the textarea
				it.apply();
				this.hideSuggest();
			};
			if (i === this.index) row.scrollIntoView({ block: "nearest" });
		});
	}

	private hideSuggest(): void {
		this.suggestEl.hide();
		this.items = [];
	}
}
