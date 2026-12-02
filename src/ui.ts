import { App, Modal, Notice, Setting } from "obsidian";
import { drawQr } from "./qr";
import { encodeSetupUri, SetupConfig } from "./setup-uri";
import { errorMessage } from "./util";

interface ConfirmOptions {
	title: string;
	body: string | string[];
	confirmText: string;
	warning?: boolean;
}

export function confirmDialog(app: App, opts: ConfirmOptions): Promise<boolean> {
	return new Promise((resolve) => {
		let answered = false;
		const modal = new Modal(app);
		modal.titleEl.setText(opts.title);
		for (const line of Array.isArray(opts.body) ? opts.body : [opts.body]) modal.contentEl.createEl("p", { text: line });
		new Setting(modal.contentEl)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => modal.close()))
			.addButton((b) => {
				b.setButtonText(opts.confirmText).onClick(() => {
					answered = true;
					modal.close();
				});
				if (opts.warning) b.setWarning();
				else b.setCta();
			});
		modal.onClose = () => resolve(answered);
		modal.open();
	});
}

interface PromptOptions {
	title: string;
	desc?: string;
	placeholder?: string;
	password?: boolean;
	multiline?: boolean;
	submitText: string;
	error?: string;
}

/** Resolves to the entered text, or null if the dialog was dismissed. */
export function promptText(app: App, opts: PromptOptions): Promise<string | null> {
	return new Promise((resolve) => {
		let value = "";
		let submitted = false;
		const modal = new Modal(app);
		modal.titleEl.setText(opts.title);
		if (opts.desc) modal.contentEl.createEl("p", { text: opts.desc });
		if (opts.error) modal.contentEl.createEl("p", { text: opts.error, cls: "mod-warning" });
		const submit = () => {
			submitted = true;
			modal.close();
		};
		const input = opts.multiline
			? modal.contentEl.createEl("textarea", { cls: "pvs-prompt-input", attr: { rows: "4" } })
			: modal.contentEl.createEl("input", { cls: "pvs-prompt-input", type: opts.password ? "password" : "text" });
		input.placeholder = opts.placeholder ?? "";
		input.style.width = "100%";
		input.addEventListener("input", () => (value = input.value));
		input.addEventListener("keydown", (e) => {
			if (e instanceof KeyboardEvent && e.key === "Enter" && !opts.multiline) submit();
		});
		new Setting(modal.contentEl)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => modal.close()))
			.addButton((b) => b.setButtonText(opts.submitText).setCta().onClick(submit));
		modal.onClose = () => resolve(submitted ? value : null);
		modal.open();
		input.focus();
	});
}

/** Shows the current connection settings as a setup link + QR code for another device. */
export class SetupQrModal extends Modal {
	constructor(
		app: App,
		private readonly config: SetupConfig,
	) {
		super(app);
	}

	override onOpen(): void {
		const { contentEl } = this;
		this.titleEl.setText("Set up another device");
		contentEl.createEl("p", {
			text: "Scan this with the phone's camera (Obsidian and this plugin must already be installed there), or copy the link and open it on the other device.",
		});
		contentEl.createEl("p", {
			cls: "mod-warning",
			text: "The code contains your storage credentials. Add a passphrase if anyone else could see or photograph it.",
		});
		let passphrase = "";
		new Setting(contentEl)
			.setName("Passphrase")
			.setDesc("Optional. You will type it on the other device.")
			.addText((t) => {
				t.inputEl.type = "password";
				t.onChange((v) => {
					// Encrypting is deliberately slow, so the code is redrawn on request rather than per keystroke.
					passphrase = v;
					pending = null;
					canvas.style.visibility = "hidden";
					tooLong.hide();
				});
			});
		const canvasWrap = contentEl.createDiv({ cls: "pvs-qr" });
		canvasWrap.style.textAlign = "center";
		const canvas = canvasWrap.createEl("canvas");
		canvas.style.maxWidth = "100%";
		canvas.style.imageRendering = "pixelated";
		const tooLong = contentEl.createEl("p", {
			cls: "mod-warning",
			text: "These settings are too long for a QR code. Use Copy link and open the link on the other device.",
		});
		tooLong.hide();
		// The link for the current passphrase; a new one is started whenever the passphrase changes, and a
		// link made for an earlier passphrase is never shown or copied.
		let pending: Promise<string> | null = null;
		const linkFor = (): Promise<string> => (pending ??= encodeSetupUri(this.config, passphrase || undefined));
		const render = async () => {
			try {
				const request = linkFor();
				const link = await request;
				if (request !== pending) return;
				try {
					drawQr(canvas, link);
					canvas.style.visibility = "visible";
					tooLong.hide();
				} catch {
					canvas.style.visibility = "hidden";
					tooLong.show();
				}
			} catch (e) {
				new Notice(`Could not create the code: ${errorMessage(e)}`);
			}
		};
		new Setting(contentEl)
			.addButton((b) =>
				b.setButtonText("Copy link").onClick(async () => {
					try {
						await navigator.clipboard.writeText(await linkFor());
						new Notice("Setup link copied");
					} catch (e) {
						new Notice(`Could not copy the link: ${errorMessage(e)}`);
					}
				}),
			)
			.addButton((b) => b.setButtonText("Show code").setCta().onClick(() => void render()));
		void render();
	}

	override onClose(): void {
		this.contentEl.empty();
	}
}
