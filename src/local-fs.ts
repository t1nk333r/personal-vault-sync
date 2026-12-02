import { App, normalizePath, TFile, TFolder } from "obsidian";
import type { LocalEntry, LocalFs } from "./engine";
import { OwnWrites } from "./own-writes";
import { ancestorDirs, normalizeKey, parentDir, removeEmptyDirs } from "./util";

export interface VaultFsOptions {
	/** Also list files inside the config folder (Obsidian hides it from the vault index). */
	includeConfigDir: boolean;
	/** Folders never worth walking, e.g. this plugin's own folder. */
	skipDirs: string[];
}

/**
 * The vault as the sync engine sees it. Normal files go through the Vault API so Obsidian's index and
 * open editors stay current; dot-folders (only the config folder is synced) go through the adapter.
 */
export class VaultFs implements LocalFs {
	/** Normalized key -> the path as the vault actually spells it (macOS can hand out NFD names). */
	private paths = new Map<string, string>();
	/** Folder creations in flight, so parallel downloads into one new folder do not race. */
	private creating = new Map<string, Promise<void>>();
	/** What this sync changed, so the plugin can tell the vault events it causes from the user's edits. */
	readonly own = new OwnWrites();

	constructor(
		private readonly app: App,
		private readonly opts: VaultFsOptions,
	) {}

	async list(): Promise<Map<string, LocalEntry>> {
		const out = new Map<string, LocalEntry>();
		this.paths.clear();
		for (const file of this.app.vault.getFiles()) this.add(out, file.path, file.stat);
		if (this.opts.includeConfigDir) await this.walk(this.app.vault.configDir, out);
		return out;
	}

	async stat(key: string): Promise<LocalEntry | null> {
		const path = this.resolve(key);
		if (isHidden(path)) {
			const st = await this.app.vault.adapter.stat(path);
			return st?.type === "file" ? { mtime: st.mtime, size: st.size } : null;
		}
		const file = this.app.vault.getAbstractFileByPath(path);
		return file instanceof TFile ? { mtime: file.stat.mtime, size: file.stat.size } : null;
	}

	async read(key: string): Promise<ArrayBuffer> {
		const path = this.resolve(key);
		if (isHidden(path)) return this.app.vault.adapter.readBinary(path);
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) throw new Error(`${key} no longer exists`);
		return this.app.vault.readBinary(file);
	}

	async write(key: string, data: ArrayBuffer): Promise<LocalEntry> {
		const path = this.resolve(key);
		const { vault } = this.app;
		if (isHidden(path)) {
			for (const dir of ancestorDirs(path)) await this.ensureFolder(dir);
			await vault.adapter.writeBinary(path, data);
			const st = await vault.adapter.stat(path);
			const written = { mtime: st?.mtime ?? Date.now(), size: st?.size ?? data.byteLength };
			this.own.wrote(path, written.mtime);
			return written;
		}
		let file = vault.getAbstractFileByPath(path);
		if (file instanceof TFile) {
			await vault.modifyBinary(file, data);
		} else {
			if (file) throw new Error(`${key} is a folder on this device`);
			for (const dir of ancestorDirs(path)) await this.ensureFolder(dir);
			file = await vault.createBinary(path, data);
			this.paths.set(key, path);
		}
		const stat = (file as TFile).stat;
		this.own.wrote(path, stat.mtime);
		return { mtime: stat.mtime, size: stat.size };
	}

	async delete(key: string): Promise<void> {
		const path = this.resolve(key);
		const { vault, fileManager } = this.app;
		if (isHidden(path)) {
			await vault.adapter.trashLocal(path);
			this.own.deleted(path);
			return;
		}
		const file = vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return;
		this.own.deleted(path);
		// trashFile (1.6.6+) honours the user's "deleted files" preference; older apps get the system trash.
		if (typeof fileManager.trashFile === "function") await fileManager.trashFile(file);
		else await vault.trash(file, true);
		// Remote folder renames would otherwise leave empty folders behind on every other device. The file
		// is already gone, so a failure here is not a sync error.
		try {
			await removeEmptyDirs(vault.adapter, parentDir(path));
		} catch (e) {
			console.warn(`Personal Vault Sync: could not remove empty folders above ${path}`, e);
		}
	}

	private ensureFolder(dir: string): Promise<void> {
		let pending = this.creating.get(dir);
		if (!pending) {
			pending = this.createFolder(dir).finally(() => this.creating.delete(dir));
			this.creating.set(dir, pending);
		}
		return pending;
	}

	private async createFolder(dir: string): Promise<void> {
		const { vault } = this.app;
		if (isHidden(dir)) {
			if (!(await vault.adapter.exists(dir))) await vault.adapter.mkdir(dir);
			return;
		}
		const existing = vault.getAbstractFileByPath(dir);
		if (existing instanceof TFolder) return;
		if (existing) throw new Error(`${dir} is a file on this device`);
		await vault.createFolder(dir);
	}

	private resolve(key: string): string {
		return this.paths.get(key) ?? normalizePath(key);
	}

	private add(out: Map<string, LocalEntry>, path: string, stat: { mtime: number; size: number }): void {
		const key = normalizeKey(path);
		this.paths.set(key, path);
		out.set(key, { mtime: stat.mtime, size: stat.size });
	}

	private async walk(dir: string, out: Map<string, LocalEntry>): Promise<void> {
		if (this.opts.skipDirs.includes(dir)) return;
		const { adapter } = this.app.vault;
		const listing = await adapter.list(dir);
		for (const path of listing.files) {
			const st = await adapter.stat(path);
			if (st?.type === "file") this.add(out, path, st);
		}
		for (const sub of listing.folders) {
			const name = sub.slice(sub.lastIndexOf("/") + 1);
			if (name !== "node_modules" && name !== ".git") await this.walk(sub, out);
		}
	}
}

function isHidden(path: string): boolean {
	return path.split("/").some((s) => s.startsWith("."));
}
