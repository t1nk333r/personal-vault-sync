// Tells the vault events a sync caused apart from edits made while it ran, so that the first do not
// start another sync and the second are not lost. Kept free of Obsidian imports so it can be tested.

export interface VaultChange {
	kind: "create" | "modify" | "delete" | "rename";
	/** Vault path after the change. */
	path: string;
	folder: boolean;
	/** The file's mtime after the change; absent for deletions and folders. */
	mtime?: number;
}

/** Paths the sync itself wrote or deleted, by vault path. */
export class OwnWrites {
	private written = new Map<string, number>();
	private removed = new Set<string>();

	wrote(path: string, mtime: number): void {
		this.written.set(path, mtime);
		this.removed.delete(path);
	}

	deleted(path: string): void {
		this.removed.add(path);
		this.written.delete(path);
	}

	/**
	 * Whether `change` is one the sync made. A write counts only while the file still has the mtime the
	 * sync left, so an edit straight after it is not mistaken for it; renames never come from a sync.
	 */
	includes(change: VaultChange): boolean {
		if (change.kind === "rename") return false;
		if (change.folder) {
			const below = change.path + "/";
			return [...this.written.keys(), ...this.removed].some((path) => path.startsWith(below));
		}
		if (change.kind === "delete") return this.removed.has(change.path);
		return change.mtime !== undefined && this.written.get(change.path) === change.mtime;
	}
}
