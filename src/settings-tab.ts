import { App, PluginSettingTab, Setting } from "obsidian";
import { BACKEND_FIELDS, BACKEND_LABELS, BackendKind, clampOption, enteredValue, NumberOption, S3_PRESETS, Settings, SYNC_OPTION_MAX, SyncOptions } from "./config";
import { excludeWarning } from "./filter";
import type VaultSyncPlugin from "./main";

export class VaultSyncSettingTab extends PluginSettingTab {
	/** Advice for the S3 preset picked last, shown until the tab is closed. */
	private presetNote = "";
	private shown = false;

	constructor(
		app: App,
		private readonly plugin: VaultSyncPlugin,
	) {
		super(app, plugin);
	}

	override display(): void {
		const { containerEl, plugin } = this;
		// Handlers look the settings up when they run: an imported setup link replaces the whole object.
		const s = plugin.settings;
		containerEl.empty();
		this.shown = true;
		plugin.setSettingsOpen(true);

		if (plugin.hasBakedSettings) {
			containerEl.createEl("p", {
				cls: "setting-item-description",
				text: "This copy of the plugin was built with settings from a .env file. Changes made here are kept on this device on top of them.",
			});
		}
		const status = containerEl.createEl("p", { cls: "setting-item-description", text: plugin.statusText() });
		plugin.onStatusChange = () => status.setText(plugin.statusText());

		new Setting(containerEl).setName("Storage").setHeading();
		new Setting(containerEl).setName("Backend").addDropdown((d) =>
			d
				.addOptions(BACKEND_LABELS)
				.setValue(s.backend)
				.onChange(async (v) => {
					plugin.settings.backend = v as BackendKind;
					await plugin.saveSettings();
					this.display();
				}),
		);
		if (s.backend === "s3") this.addS3Presets();
		this.addBackendFields(s.backend);

		new Setting(containerEl)
			.addButton((b) => b.setButtonText("Test connection").onClick(() => void plugin.testConnection()))
			.addButton((b) => b.setButtonText("Sync now").setCta().onClick(() => void plugin.sync({ manual: true })));

		new Setting(containerEl).setName("When to sync").setHeading();
		this.numberSetting("intervalMinutes", "Every N minutes", "While Obsidian is open. 0 turns it off.");
		this.toggleSetting("syncOnStartup", "When Obsidian starts");
		this.toggleSetting("syncOnResume", "When Obsidian comes back to the foreground", "Mostly useful on phones.");
		this.numberSetting("syncOnChangeDelaySeconds", "After edits (seconds)", "Sync this many seconds after the last change. 0 turns it off.");

		new Setting(containerEl).setName("What to sync").setHeading();
		this.toggleSetting(
			"syncConfigDir",
			"Settings, themes and plugins",
			`Also sync the ${this.app.vault.configDir} folder (except the workspace layout, caches and this plugin's own folder). Reload Obsidian on other devices after changes arrive.`,
		);
		const exclude = new Setting(containerEl)
			.setName("Exclude")
			.setDesc("One pattern per line, e.g. Private/ or *.mp4 or **/drafts/*.md");
		const excludeWarn = exclude.descEl.createDiv({ cls: "mod-warning", text: excludeWarning(s.excludePatterns) });
		exclude.addTextArea((t) => {
			t.inputEl.rows = 4;
			t.setValue(s.excludePatterns).onChange(async (v) => {
				plugin.settings.excludePatterns = v;
				excludeWarn.setText(excludeWarning(v));
				await plugin.saveSettings();
			});
		});
		this.numberSetting("maxFileSizeMB", "Largest file (MB)", "Bigger files are skipped. Phones may run out of memory above ~100 MB.");
		this.numberSetting(
			"deleteSafetyLimit",
			"Deletion safety limit",
			"If one sync would delete more files than this, it stops and asks you to use Force sync. 0 turns the check off.",
		);

		new Setting(containerEl).setName("Other devices").setHeading();
		new Setting(containerEl)
			.setName("Show setup code")
			.setDesc("A QR code / link that copies these connection settings to another device.")
			.addButton((b) => b.setButtonText("Show").onClick(() => plugin.showSetupQr()));
		new Setting(containerEl)
			.setName("Import setup link")
			.setDesc("Paste a link made on another device or by setup.html.")
			.addButton((b) => b.setButtonText("Import").onClick(() => void plugin.importSetupLink()));

		new Setting(containerEl).setName("Troubleshooting").setHeading();
		new Setting(containerEl)
			.setName("Force sync")
			.setDesc("Run once without the safety checks (empty-side and deletion limit). Only after checking why they triggered.")
			.addButton((b) => b.setButtonText("Force sync").setWarning().onClick(() => void plugin.forceSync()));
		new Setting(containerEl)
			.setName("Reset sync history")
			.setDesc("Forget what was synced before. The next sync merges both sides without deleting anything; deleted files may come back.")
			.addButton((b) => b.setButtonText("Reset").onClick(() => void plugin.resetState()));
	}

	override hide(): void {
		this.shown = false;
		this.presetNote = "";
		this.plugin.onStatusChange = null;
		this.plugin.setSettingsOpen(false);
	}

	/** Shows settings that changed outside the tab, such as an imported setup link, if it is open. */
	refresh(): void {
		if (this.shown) this.display();
	}

	private addBackendFields(kind: BackendKind): void {
		const group = () => this.plugin.settings[kind] as unknown as Record<string, string | boolean>;
		for (const field of BACKEND_FIELDS[kind]) {
			const setting = new Setting(this.containerEl).setName(field.label);
			if (field.desc) setting.setDesc(field.desc);
			if (field.toggle) {
				setting.addToggle((t) =>
					t.setValue(group()[field.key] as boolean).onChange(async (v) => {
						group()[field.key] = v;
						await this.plugin.saveSettings();
					}),
				);
				continue;
			}
			setting.addText((t) => {
				if (field.secret) t.inputEl.type = "password";
				t.inputEl.autocapitalize = "off";
				t.inputEl.spellcheck = false;
				t.setPlaceholder(field.placeholder ?? "")
					.setValue(group()[field.key] as string)
					.onChange(async (v) => {
						group()[field.key] = enteredValue(field, v);
						await this.plugin.saveSettings();
					});
			});
		}
	}

	private addS3Presets(): void {
		const options: Record<string, string> = { "": "Choose…" };
		for (const [id, preset] of Object.entries(S3_PRESETS)) options[id] = preset.label;
		const setting = new Setting(this.containerEl)
			.setName("Preset")
			.setDesc(this.presetNote || "Fills in the endpoint, region and URL style for a known service.");
		setting.addDropdown((d) =>
			d.addOptions(options).onChange(async (id) => {
				const preset = S3_PRESETS[id];
				if (!preset) return;
				const { s3 } = this.plugin.settings;
				s3.endpoint = preset.endpoint;
				s3.region = preset.region;
				s3.pathStyle = preset.pathStyle;
				await this.plugin.saveSettings();
				this.presetNote = `${preset.label}: ${preset.note}`;
				this.display();
			}),
		);
	}

	private numberSetting(key: NumberOption, name: string, desc?: string): void {
		const setting = new Setting(this.containerEl).setName(name);
		if (desc) setting.setDesc(desc);
		setting.addText((t) => {
			t.inputEl.type = "number";
			t.inputEl.min = "0";
			if (Number.isFinite(SYNC_OPTION_MAX[key])) t.inputEl.max = String(SYNC_OPTION_MAX[key]);
			t.setValue(String(this.plugin.settings[key])).onChange(async (v) => {
				const n = v.trim() === "" ? null : clampOption(key, Number(v));
				if (n === null) return;
				this.plugin.settings[key] = n;
				await this.plugin.saveSettings();
			});
		});
	}

	private toggleSetting(key: keyof SyncOptions & BooleanKeys, name: string, desc?: string): void {
		const setting = new Setting(this.containerEl).setName(name);
		if (desc) setting.setDesc(desc);
		setting.addToggle((t) =>
			t.setValue(this.plugin.settings[key]).onChange(async (v) => {
				this.plugin.settings[key] = v;
				await this.plugin.saveSettings();
			}),
		);
	}
}

type KeysOfType<T, V> = { [K in keyof T]: T[K] extends V ? K : never }[keyof T];
type BooleanKeys = KeysOfType<Settings, boolean>;
