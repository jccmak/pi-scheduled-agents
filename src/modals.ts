import { App, Modal, Notice, Setting } from "obsidian";
import type { PiRecord } from "./rpc";

/** Reply payload for an extension_ui_request dialog (without type/id). */
export type DialogReply = { value: string } | { confirmed: boolean } | { cancelled: true };

/**
 * Renders pi's extension UI dialogs (select / confirm / input / editor) as Obsidian
 * modals and resolves with the reply to send back. Closing a modal counts as cancel.
 */
class PiDialog extends Modal {
	private settled = false;

	constructor(
		app: App,
		private req: PiRecord,
		private done: (reply: DialogReply) => void,
	) {
		super(app);
	}

	private finish(reply: DialogReply): void {
		if (this.settled) return;
		this.settled = true;
		this.done(reply);
		this.close();
	}

	onOpen(): void {
		const { contentEl, req } = this;
		this.titleEl.setText(req.title ?? "pi");
		if (req.message) contentEl.createEl("p", { cls: "pi-dialog-message", text: req.message });

		switch (req.method) {
			case "select": {
				const list = contentEl.createDiv({ cls: "pi-dialog-options" });
				for (const opt of (req.options ?? []) as string[]) {
					const btn = list.createEl("button", { text: opt });
					btn.onclick = () => this.finish({ value: opt });
				}
				break;
			}
			case "confirm": {
				new Setting(contentEl)
					.addButton((b) => b.setButtonText(req.cancelLabel ?? "No").onClick(() => this.finish({ confirmed: false })))
					.addButton((b) => {
						b.setButtonText(req.confirmLabel ?? "Yes");
						if (req.confirmWarning) b.setWarning(); else b.setCta();
						b.onClick(() => this.finish({ confirmed: true }));
					});
				break;
			}
			case "input":
			case "editor": {
				const multi = req.method === "editor";
				const field = multi
					? contentEl.createEl("textarea", { cls: "pi-dialog-editor" })
					: contentEl.createEl("input", { type: "text", cls: "pi-dialog-input" });
				field.value = req.prefill ?? "";
				if (req.placeholder) field.placeholder = req.placeholder;
				(field as HTMLElement).addEventListener("keydown", (e: KeyboardEvent) => {
					if (e.key === "Enter" && (!multi || e.metaKey || e.ctrlKey)) {
						e.preventDefault();
						this.finish({ value: field.value });
					}
				});
				new Setting(contentEl)
					.addButton((b) => b.setButtonText("Cancel").onClick(() => this.finish({ cancelled: true })))
					.addButton((b) =>
						b
							.setButtonText("OK")
							.setCta()
							.onClick(() => this.finish({ value: field.value })),
					);
				window.setTimeout(() => field.focus(), 0);
				break;
			}
		}

		if (typeof req.timeout === "number" && req.timeout > 0) {
			// pi resolves the dialog itself on timeout; just get out of the way.
			window.setTimeout(() => {
				if (!this.settled) {
					this.settled = true;
					this.close();
				}
			}, req.timeout);
		}
	}

	onClose(): void {
		this.contentEl.empty();
		if (!this.settled) {
			this.settled = true;
			this.done({ cancelled: true });
		}
	}
}

export function showDialog(app: App, req: PiRecord): Promise<DialogReply> {
	return new Promise((resolve) => new PiDialog(app, req, resolve).open());
}

/** Yes/no modal used when the chat view isn't open to host an inline confirmation. */
export async function askConfirm(app: App, title: string, detail: string, options: { confirmLabel?: string; cancelLabel?: string; warning?: boolean } = {}): Promise<boolean> {
	const reply = await showDialog(app, { type: "extension_ui_request", id: "local", method: "confirm", title, message: detail,
		confirmLabel: options.confirmLabel, cancelLabel: options.cancelLabel, confirmWarning: options.warning });
	return "confirmed" in reply && reply.confirmed;
}

export function isDialog(req: PiRecord): boolean {
	return ["select", "confirm", "input", "editor"].includes(req.method);
}

export function showNotify(req: PiRecord): void {
	const prefix = req.notifyType === "error" ? "pi error: " : req.notifyType === "warning" ? "pi: ⚠ " : "pi: ";
	new Notice(prefix + (req.message ?? ""), req.notifyType === "error" ? 10000 : 5000);
}
