import { Notice, Platform, Plugin, TAbstractFile, TFile, TFolder } from "obsidian";
import { createBackend } from "./backends";
import { cloneSettings, DeepPartial, diffSettings, MAX_TIMER_MS, mergeSettings, remoteIdentity, Settings, targetProblem, validateBackend } from "./config";
import { SyncAbort, SyncResult, SyncState, syncOnce } from "./engine";
import { makePathFilter } from "./filter";
import { VaultFs } from "./local-fs";
import { obsidianHttp, parseXml } from "./obsidian-http";
import { OwnWrites, VaultChange } from "./own-writes";
import { VaultSyncSettingTab } from "./settings-tab";
import {
	applySetup,
	checkEncryptedSetup,
	decodeSetup,
	describeSetup,
	isEncryptedSetup,
	parseSetupUri,
	pickForExport,
	PROTOCOL_ACTION,
	SetupConfig,
	SetupParams,
	setupWarnings,
} from "./setup-uri";
import { confirmDialog, promptText, SetupQrModal } from "./ui";
import { RateLimited } from "./http";
import { errorMessage } from "./util";

/** Settings from `.env`, injected by the build (`{}` for a build without credentials). */
declare const __BAKED_SETTINGS__: DeepPartial<Settings>;
const BAKED: DeepPartial<Settings> = __BAKED_SETTINGS__;

const STARTUP_DELAY_MS = 3000;
/** A sync's own writes fire vault events, some only after it ends; they are told apart for this long. */
const QUIET_AFTER_SYNC_MS = 5000;
const MIN_RESUME_GAP_MS = 15_000;

interface SyncOptions {
	manual: boolean;
	force?: boolean;
}

export default class VaultSyncPlugin extends Plugin {
	override settings!: Settings;
	readonly hasBakedSettings = Object.keys(BAKED).length > 0;
	onStatusChange: (() => void) | null = null;

	private running = false;
	private quietUntil = 0;
	/** A rate-limiting server asked for a break until then; automatic syncs wait for it. */
	private pausedUntil = 0;
	private lastFinished = 0;
	private lastStatus = "Not synced yet on this device.";
	/** The last automatic sync's error; a repeat of it gets no new notice, a different one does. */
	private lastAutoError: string | null = null;
	/** Set while the history is being removed, so no sync reads it halfway. */
	private resetting = false;
	private intervalId: number | null = null;
	private changeTimer: number | null = null;
	private statusBar: HTMLElement | null = null;
	private settingTab: VaultSyncSettingTab | null = null;
	/** Set once the plugin is disabled or reloaded; a sync still running stops at its next step. */
	private unloaded = false;
	/** Automatic syncs wait while the settings are open, so none runs against a half-typed address. */
	private settingsOpen = false;
	/** What the last sync wrote and deleted, to ignore the vault events it causes. */
	private ownWrites: OwnWrites | null = null;
	/** Vault events seen while a sync ran; any it did not cause start another sync after it. */
	private heldChanges: VaultChange[] = [];
	/** A sync for edits came due while another sync ran or the settings were open. */
	private changeWaiting = false;

	override async onload(): Promise<void> {
		await this.loadSettings();
		this.settingTab = new VaultSyncSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		this.addRibbonIcon("refresh-cw", "Sync vault now", () => void this.sync({ manual: true }));
		this.addCommand({ id: "sync-now", name: "Sync now", callback: () => void this.sync({ manual: true }) });
		this.addCommand({ id: "force-sync", name: "Force sync (skip safety checks)", callback: () => void this.forceSync() });
		this.addCommand({ id: "reset-state", name: "Reset sync history", callback: () => void this.resetState() });
		this.addCommand({ id: "show-setup-qr", name: "Show setup code for another device", callback: () => this.showSetupQr() });
		this.addCommand({ id: "import-setup-uri", name: "Import setup link", callback: () => void this.importSetupLink() });

		this.registerObsidianProtocolHandler(PROTOCOL_ACTION, (params) =>
			void this.handleSetupLink({ c: params.c, e: params.e }),
		);

		if (!Platform.isMobile) {
			this.statusBar = this.addStatusBarItem();
			this.statusBar.addClass("mod-clickable");
			this.statusBar.setAttribute("aria-label", "Sync vault now");
			this.registerDomEvent(this.statusBar, "click", () => void this.sync({ manual: true }));
		}

		this.app.workspace.onLayoutReady(() => {
			// Registered only now: while the vault loads, Obsidian fires a create event for every file.
			for (const name of ["create", "modify", "delete", "rename"] as const) {
				this.registerEvent(this.app.vault.on(name as "create", (file: TAbstractFile) => this.onVaultChange(name, file)));
			}
			this.registerDomEvent(document, "visibilitychange", () => {
				if (document.visibilityState !== "visible" || !this.settings.syncOnResume) return;
				if (Date.now() - this.lastFinished > MIN_RESUME_GAP_MS) void this.sync({ manual: false });
			});
			this.scheduleInterval();
			if (this.settings.syncOnStartup) {
				const startup = window.setTimeout(() => void this.sync({ manual: false }), STARTUP_DELAY_MS);
				this.register(() => window.clearTimeout(startup));
			}
		});
	}

	override onunload(): void {
		this.unloaded = true;
		if (this.intervalId !== null) window.clearInterval(this.intervalId);
		if (this.changeTimer !== null) window.clearTimeout(this.changeTimer);
	}

	// ---- settings ---------------------------------------------------------------------------------

	async loadSettings(): Promise<void> {
		this.settings = mergeSettings(BAKED, (await this.loadData()) as DeepPartial<Settings> | null);
	}

	/** Only what differs from the baked settings is stored, so a rebuilt plugin with new defaults still applies. */
	async saveSettings(): Promise<void> {
		await this.saveData(diffSettings(this.settings, mergeSettings(BAKED)));
		this.scheduleInterval();
	}

	private scheduleInterval(): void {
		if (this.intervalId !== null) window.clearInterval(this.intervalId);
		this.intervalId = null;
		const minutes = this.settings.intervalMinutes;
		if (minutes > 0) this.intervalId = window.setInterval(() => void this.sync({ manual: false }), Math.min(minutes * 60_000, MAX_TIMER_MS));
	}

	// ---- syncing ----------------------------------------------------------------------------------

	async sync(opts: SyncOptions): Promise<void> {
		if (this.unloaded) return;
		if (this.running || this.resetting) {
			if (opts.manual) new Notice("Vault sync is already running.");
			return;
		}
		if (!opts.manual && (Date.now() < this.pausedUntil || this.settingsOpen)) return;
		// Edits in the settings tab during the sync then apply to the next one, not halfway through this one.
		const settings = cloneSettings(this.settings);
		const problem = validateBackend(settings);
		if (problem) {
			if (opts.manual) new Notice(`Vault sync is not set up: ${problem}. Open Settings → Personal Vault Sync.`);
			return;
		}
		this.running = true;
		this.heldChanges = [];
		this.setStatus("Syncing…");
		const progress = opts.manual ? new Notice("Syncing vault…", 0) : null;
		const local = new VaultFs(this.app, { includeConfigDir: settings.syncConfigDir, skipDirs: [this.pluginDir()] });
		try {
			const history = await this.loadState();
			const remoteId = remoteIdentity(settings);
			if (!opts.manual && history && history.remote !== remoteId) {
				// A changed address may be a typo that points at other files; starting to sync with it is a deliberate step.
				const message = "the storage settings changed since the last sync. Use Sync now to start syncing with the new storage.";
				this.setStatus(`Not synced: ${message}`);
				if (this.lastAutoError !== message) new Notice(`Vault sync paused: ${message}`, 15_000);
				this.lastAutoError = message;
				return;
			}
			const { result, state } = await syncOnce({
				backend: createBackend(settings, obsidianHttp, parseXml, this.deviceLabel()),
				local,
				state: history,
				remoteId,
				configDir: this.app.vault.configDir,
				include: makePathFilter({
					configDir: this.app.vault.configDir,
					syncConfigDir: settings.syncConfigDir,
					excludePatterns: settings.excludePatterns,
					pluginId: this.manifest.id,
				}),
				maxFileSize: settings.maxFileSizeMB * 1024 * 1024,
				deleteSafetyLimit: settings.deleteSafetyLimit,
				force: opts.force,
				onProgress: (done, total) => progress?.setMessage(`Syncing vault… ${done}/${total}`),
				stopped: () => this.unloaded,
				checkpoint: async (sofar) => {
					if (!this.unloaded) await this.saveState(sofar);
				},
			});
			// A reloaded plugin may already be syncing; leaving the history alone is safe, as the files
			// this run did sync are identical on both sides and match without a conflict next time.
			if (this.unloaded) return;
			await this.saveState(state);
			this.pausedUntil = result.waitSeconds === undefined ? 0 : Date.now() + result.waitSeconds * 1000;
			this.report(result, opts.manual);
			this.lastAutoError = null;
		} catch (e) {
			if (e instanceof RateLimited) this.pausedUntil = Date.now() + (e.retryAfterSeconds ?? 60) * 1000;
			const message = errorMessage(e);
			console.error("Personal Vault Sync:", e);
			this.setStatus(`Sync failed: ${message}`);
			// An offline phone would otherwise get the same error every few minutes; a new one, such as
			// expired credentials once it is back online, is still shown.
			if (opts.manual || e instanceof SyncAbort || this.lastAutoError !== message) {
				new Notice(e instanceof SyncAbort ? `Vault sync stopped: ${message}` : `Vault sync failed: ${message}`, 15_000);
			}
			if (!opts.manual) this.lastAutoError = message;
		} finally {
			progress?.hide();
			this.running = false;
			this.lastFinished = Date.now();
			this.quietUntil = Date.now() + QUIET_AFTER_SYNC_MS;
			this.ownWrites = local.own;
			const edited = this.changeWaiting || this.heldChanges.some((change) => !local.own.includes(change));
			this.heldChanges = [];
			this.changeWaiting = false;
			if (edited) this.armChangeTimer();
		}
	}

	async forceSync(): Promise<void> {
		const ok = await confirmDialog(this.app, {
			title: "Force sync?",
			body: [
				"This sync runs without the safety checks: it will go ahead even if one side looks empty or many files would be deleted.",
				"Use it only when you know why the check stopped the last sync (for example you really did delete a folder).",
			],
			confirmText: "Force sync",
			warning: true,
		});
		if (ok) await this.sync({ manual: true, force: true });
	}

	async resetState(): Promise<void> {
		// A running sync saves the history as it goes and when it ends, which would undo the reset.
		const busy = () => {
			if (this.running) new Notice("Vault sync is running. Reset the history once it finishes.");
			return this.running;
		};
		if (busy()) return;
		const ok = await confirmDialog(this.app, {
			title: "Reset sync history?",
			body: "The next sync will merge this device and the remote without deleting anything. Files deleted since the last sync may come back, and files edited on both sides become conflict copies.",
			confirmText: "Reset",
		});
		if (!ok || busy()) return;
		this.resetting = true;
		try {
			for (const path of [this.statePath(), `${this.statePath()}.tmp`]) await this.app.vault.adapter.remove(path).catch(() => undefined);
		} finally {
			this.resetting = false;
		}
		this.setStatus("Sync history reset; the next sync merges both sides.");
		new Notice("Sync history reset.");
	}

	async testConnection(): Promise<void> {
		const settings = cloneSettings(this.settings);
		const problem = validateBackend(settings);
		if (problem) {
			new Notice(problem);
			return;
		}
		const notice = new Notice("Testing connection…", 0);
		try {
			const backend = createBackend(settings, obsidianHttp, parseXml, this.deviceLabel());
			new Notice(`✓ ${await backend.test()}`, 8000);
		} catch (e) {
			new Notice(`Connection failed: ${errorMessage(e)}`, 15_000);
		} finally {
			notice.hide();
		}
	}

	private onVaultChange(kind: VaultChange["kind"], file: TAbstractFile): void {
		if (this.settings.syncOnChangeDelaySeconds <= 0 || file.path.startsWith(this.pluginDir() + "/")) return;
		const change: VaultChange = { kind, path: file.path, folder: file instanceof TFolder, mtime: file instanceof TFile ? file.stat.mtime : undefined };
		// During a sync it is not yet known which events it causes itself; they are sorted out when it ends.
		if (this.running) this.heldChanges.push(change);
		else if (!(Date.now() < this.quietUntil && this.ownWrites?.includes(change))) this.armChangeTimer();
	}

	/** Syncs once the vault has been quiet for the configured delay, or after the sync running or the settings close. */
	private armChangeTimer(): void {
		const delay = this.settings.syncOnChangeDelaySeconds;
		if (delay <= 0 || this.unloaded) return;
		if (this.changeTimer !== null) window.clearTimeout(this.changeTimer);
		this.changeTimer = window.setTimeout(() => {
			this.changeTimer = null;
			if (this.running || this.settingsOpen) this.changeWaiting = true;
			else void this.sync({ manual: false });
		}, Math.min(delay * 1000, MAX_TIMER_MS));
	}

	/** Called by the settings tab as it opens and closes. */
	setSettingsOpen(open: boolean): void {
		this.settingsOpen = open;
		if (open || !this.changeWaiting) return;
		this.changeWaiting = false;
		this.armChangeTimer();
	}

	private report(result: SyncResult, manual: boolean): void {
		const parts: string[] = [];
		const count = (n: number, what: string) => n && parts.push(`${what} ${n}`);
		count(result.uploaded.length, "↑");
		count(result.downloaded.length, "↓");
		count(result.deletedLocal.length + result.deletedRemote.length, "deleted");
		const summary = parts.length ? parts.join(", ") : "up to date";
		const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
		this.setStatus(`Synced ${time}: ${summary}${result.errors.length ? `, ${result.errors.length} failed` : ""}`);

		const lines = [`Vault sync: ${summary}.`];
		if (result.remoteReplaced) lines.push("The remote was replaced since the last sync: merged both sides, keeping both versions of notes that differ.");
		else if (result.stateReset && (result.uploaded.length || result.downloaded.length)) lines.push("First sync with this storage: merged both sides.");
		if (result.conflicts.length) lines.push(`${result.conflicts.length} conflict(s); the other version was saved next to: ${list(result.conflicts)}`);
		if (result.skipped.length) lines.push(`Skipped ${result.skipped.length}: ${list(result.skipped.map((s) => `${s.path} (${s.reason})`))}`);
		if (result.errors.length) {
			lines.push(`Failed ${result.errors.length}: ${list(result.errors.map((e) => `${e.path}: ${e.message}`))}`);
			console.error("Personal Vault Sync errors:", result.errors);
		}
		const changedHere = result.downloaded.length || result.deletedLocal.length || result.conflicts.length || result.errors.length;
		if (manual || changedHere) new Notice(lines.join("\n"), result.conflicts.length || result.errors.length ? 20_000 : 5000);
	}

	statusText(): string {
		return this.lastStatus;
	}

	private setStatus(text: string): void {
		this.lastStatus = text;
		this.statusBar?.setText(text.length > 60 ? text.slice(0, 57) + "…" : text);
		this.onStatusChange?.();
	}

	// ---- sync history -----------------------------------------------------------------------------

	private pluginDir(): string {
		return this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
	}

	private statePath(): string {
		return `${this.pluginDir()}/sync-state.json`;
	}

	private async loadState(): Promise<SyncState | null> {
		const { adapter } = this.app.vault;
		const path = this.statePath();
		// A left-over .tmp is newer than the main file: saveState stopped after writing it, before or after
		// removing the old one. If it was cut off while being written, it does not parse and the main file is used.
		for (const candidate of [`${path}.tmp`, path]) {
			if (!(await adapter.exists(candidate))) continue;
			try {
				const state = JSON.parse(await adapter.read(candidate)) as SyncState | null;
				if (state && typeof state.remote === "string" && state.files && typeof state.files === "object") return state;
			} catch (e) {
				console.warn(`Personal Vault Sync: unreadable sync history in ${candidate}`, e);
			}
		}
		return null;
	}

	private async saveState(state: SyncState): Promise<void> {
		// Write then rename, so a crash mid-write cannot leave a truncated history behind.
		const path = this.statePath();
		const tmp = `${path}.tmp`;
		const { adapter } = this.app.vault;
		await adapter.write(tmp, JSON.stringify(state));
		// adapter.rename does not replace an existing file. Between these two steps only the .tmp holds the
		// history, which loadState reads first.
		if (await adapter.exists(path)) await adapter.remove(path);
		await adapter.rename(tmp, path);
	}

	private deviceLabel(): string {
		const device = Platform.isIosApp
			? "iOS"
			: Platform.isAndroidApp
				? "Android"
				: Platform.isMacOS
					? "macOS"
					: Platform.isWin
						? "Windows"
						: "Linux";
		return `Obsidian ${device} (${this.app.vault.getName()})`;
	}

	// ---- setup links ------------------------------------------------------------------------------

	showSetupQr(): void {
		const problem = validateBackend(this.settings);
		if (problem) {
			new Notice(`Set up the connection first: ${problem}.`);
			return;
		}
		new SetupQrModal(this.app, pickForExport(this.settings)).open();
	}

	async importSetupLink(): Promise<void> {
		const text = await promptText(this.app, {
			title: "Import setup link",
			desc: "Paste a link that starts with obsidian://personal-vault-sync",
			placeholder: "obsidian://personal-vault-sync?…",
			multiline: true,
			submitText: "Continue",
		});
		if (!text) return;
		try {
			await this.handleSetupLink(parseSetupUri(text));
		} catch (e) {
			new Notice(errorMessage(e));
		}
	}

	private async handleSetupLink(params: SetupParams): Promise<void> {
		let config: SetupConfig;
		try {
			config = await this.decodeWithPrompt(params);
		} catch (e) {
			if (!(e instanceof SetupCancelled)) new Notice(errorMessage(e));
			return;
		}
		const next = applySetup(this.settings, config);
		const problem = targetProblem(next);
		if (problem) {
			new Notice(`This setup link cannot be used: ${problem}`);
			return;
		}
		const ok = await confirmDialog(this.app, {
			title: "Use these sync settings?",
			body: [...describeSetup(config, this.settings), "Only import setup links from someone you trust."],
			confirmText: "Import",
			warning: setupWarnings(config).length > 0,
		});
		if (!ok) return;
		const history = await this.loadState();
		this.settings = next;
		await this.saveSettings();
		this.settingTab?.refresh();
		const missing = validateBackend(next);
		if (missing) {
			new Notice(`Sync settings imported. Fill in the rest in Settings → Personal Vault Sync: ${missing}`);
			return;
		}
		const switched = history !== null && history.remote !== remoteIdentity(next);
		new Notice(
			switched
				? "Sync settings imported. They point at different storage, so automatic syncs wait until you use Sync now once. Testing the connection…"
				: "Sync settings imported. Testing the connection…",
		);
		await this.testConnection();
	}

	/** Asks for the passphrase (again after a wrong one) when the link is encrypted. */
	private async decodeWithPrompt(params: SetupParams): Promise<SetupConfig> {
		if (!isEncryptedSetup(params)) return decodeSetup(params);
		await checkEncryptedSetup(params);
		let error: string | undefined;
		for (;;) {
			const passphrase = await promptText(this.app, {
				title: "Setup link passphrase",
				desc: "This setup link is protected. Enter the passphrase chosen when it was made.",
				password: true,
				submitText: "Unlock",
				error,
			});
			if (passphrase === null) throw new SetupCancelled();
			if (!passphrase) {
				error = "Enter the passphrase.";
				continue;
			}
			try {
				return await decodeSetup(params, passphrase);
			} catch (e) {
				if (errorMessage(e) !== "Wrong passphrase") throw e;
				error = "Wrong passphrase, try again.";
			}
		}
	}
}

class SetupCancelled extends Error {}

function list(items: string[], max = 5): string {
	return items.slice(0, max).join(", ") + (items.length > max ? ` and ${items.length - max} more` : "");
}
