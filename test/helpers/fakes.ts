// In-memory stand-ins for the vault and the remote, so the engine can be tested without Obsidian or a server.

import type { Backend, RemoteEntry } from "../../src/backends/types";
import { changedDuringSync } from "../../src/http";
import { EPOCH_KEY, syncOnce, type LocalEntry, type LocalFs, type SyncRequest, type SyncState } from "../../src/engine";
import { fromUtf8, utf8 } from "../../src/util";

export class MemoryVault implements LocalFs {
	readonly files = new Map<string, { data: Uint8Array; mtime: number }>();
	private clock = 1_000;
	failRead = new Set<string>();

	set(path: string, text: string, mtime = this.tick()): this {
		this.files.set(path, { data: utf8(text), mtime });
		return this;
	}

	text(path: string): string | undefined {
		const f = this.files.get(path);
		return f && fromUtf8(f.data);
	}

	/** Same bytes, new modification time (what an editor does when saving unchanged content). */
	touch(path: string): void {
		this.files.get(path)!.mtime = this.tick();
	}

	tick(): number {
		return (this.clock += 1000);
	}

	async list(): Promise<Map<string, LocalEntry>> {
		return new Map([...this.files].map(([k, f]) => [k, { mtime: f.mtime, size: f.data.byteLength }]));
	}

	async stat(path: string): Promise<LocalEntry | null> {
		const f = this.files.get(path);
		return f ? { mtime: f.mtime, size: f.data.byteLength } : null;
	}

	async read(path: string): Promise<ArrayBuffer> {
		if (this.failRead.has(path)) throw new Error(`cannot read ${path}`);
		const f = this.files.get(path);
		if (!f) throw new Error(`${path} does not exist`);
		return f.data.slice().buffer;
	}

	async write(path: string, data: ArrayBuffer): Promise<LocalEntry> {
		const mtime = this.tick();
		this.files.set(path, { data: new Uint8Array(data.slice(0)), mtime });
		return { mtime, size: data.byteLength };
	}

	async delete(path: string): Promise<void> {
		this.files.delete(path);
	}
}

/**
 * Revs are a global counter, like ETags: they change on every write, even of identical bytes. Writes are
 * conditional on `prev`, as on S3, WebDAV and CouchDB. `beforeWrite` runs first, to land another device's
 * write in the middle of a sync.
 */
export class MemoryRemote implements Backend {
	readonly files = new Map<string, { data: Uint8Array; rev: string }>();
	readonly calls: string[] = [];
	private counter = 0;
	failPut = new Set<string>();
	failDelete = new Set<string>();
	beforeWrite?: (key: string) => void;

	constructor(readonly batching = false) {}

	set(path: string, text: string): this {
		this.files.set(path, { data: utf8(text), rev: this.nextRev() });
		return this;
	}

	protected nextRev(): string {
		return `r${++this.counter}`;
	}

	text(path: string): string | undefined {
		const f = this.files.get(path);
		return f && fromUtf8(f.data);
	}

	async list(): Promise<Map<string, RemoteEntry>> {
		this.calls.push("list");
		return new Map([...this.files].map(([k, f]) => [k, { rev: f.rev, size: f.data.byteLength }]));
	}

	async get(key: string): Promise<ArrayBuffer> {
		this.calls.push(`get ${key}`);
		const f = this.files.get(key);
		if (!f) throw new Error(`${key} is not on the remote`);
		return f.data.slice().buffer;
	}

	async put(key: string, data: ArrayBuffer, prev?: RemoteEntry): Promise<string> {
		this.calls.push(`put ${key}`);
		this.beforeWrite?.(key);
		if (this.failPut.has(key)) throw new Error(`cannot upload ${key}`);
		if (this.files.get(key)?.rev !== prev?.rev) throw changedDuringSync(key);
		const rev = this.nextRev();
		this.files.set(key, { data: new Uint8Array(data.slice(0)), rev });
		return rev;
	}

	async delete(key: string, prev: RemoteEntry): Promise<void> {
		this.calls.push(`delete ${key}`);
		this.beforeWrite?.(key);
		if (this.failDelete.has(key)) throw new Error(`cannot delete ${key}`);
		const current = this.files.get(key);
		if (current && current.rev !== prev.rev) throw changedDuringSync(key);
		this.files.delete(key);
	}

	async test(): Promise<string> {
		return "memory";
	}
}

/**
 * A batching remote: put/delete are staged and only become visible in flush(), like the GitHub backend.
 * Set `failFlushFrom` to reject commits from that one on (1 = the first).
 */
export class BatchingRemote extends MemoryRemote {
	private staged: (() => void)[] = [];
	private flushes = 0;
	failFlushFrom = 0;

	constructor(readonly commitEvery?: number) {
		super(true);
	}

	override async put(key: string, data: ArrayBuffer): Promise<string> {
		this.calls.push(`put ${key}`);
		this.beforeWrite?.(key);
		if (this.failPut.has(key)) throw new Error(`cannot upload ${key}`);
		const entry = { data: new Uint8Array(data.slice(0)), rev: this.nextRev() };
		this.staged.push(() => this.files.set(key, entry));
		return entry.rev;
	}

	override async delete(key: string): Promise<void> {
		this.calls.push(`delete ${key}`);
		this.staged.push(() => this.files.delete(key));
	}

	async flush(): Promise<void> {
		this.calls.push("flush");
		const ops = this.staged;
		this.staged = [];
		if (this.failFlushFrom && ++this.flushes >= this.failFlushFrom) throw new Error("commit rejected");
		for (const op of ops) op();
	}
}

/**
 * A case-insensitive, case-preserving remote, like WebDAV on NTFS or a macOS disk: a write to an existing
 * name in other letter case lands on that file and keeps its spelling. Deletes take a moment, as a real
 * request does, so requests running in parallel interleave.
 */
export class CaseInsensitiveRemote extends MemoryRemote {
	private find(key: string): string {
		const folded = key.toLowerCase();
		return [...this.files.keys()].find((k) => k.toLowerCase() === folded) ?? key;
	}

	override async get(key: string): Promise<ArrayBuffer> {
		return super.get(this.find(key));
	}

	override async put(key: string, data: ArrayBuffer, prev?: RemoteEntry): Promise<string> {
		return super.put(this.find(key), data, prev);
	}

	override async delete(key: string): Promise<void> {
		this.calls.push(`delete ${key}`);
		if (this.failDelete.has(key)) throw new Error(`cannot delete ${key}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
		this.files.delete(this.find(key));
	}
}

/** One device: its vault plus the sync history it keeps between runs. */
export class Device {
	state: SyncState | null = null;
	readonly vault = new MemoryVault();

	constructor(
		readonly remote: Backend,
		readonly options: Partial<SyncRequest> = {},
	) {}

	async sync(extra: Partial<SyncRequest> = {}) {
		const out = await syncOnce({
			backend: this.remote,
			local: this.vault,
			state: this.state,
			remoteId: "memory|test",
			include: () => true,
			maxFileSize: 1024 * 1024,
			deleteSafetyLimit: 0,
			now: () => new Date(2026, 11, 1, 15, 30, 12),
			...this.options,
			...extra,
		});
		this.state = out.state;
		return out.result;
	}
}

/** Text content of every file except the remote's epoch marker, sorted by path, for comparing two sides. */
export function contents(side: { files: Map<string, { data: Uint8Array }> }): Record<string, string> {
	const files = [...side.files].filter(([k]) => k !== EPOCH_KEY).sort(([a], [b]) => (a < b ? -1 : 1));
	return Object.fromEntries(files.map(([k, f]) => [k, fromUtf8(f.data)]));
}
