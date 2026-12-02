// Three-way sync: each file is compared between this device, the remote and the snapshot taken at the
// end of the last successful sync. Pure logic over two small interfaces, so it is tested without Obsidian.

import type { Backend, RemoteEntry } from "./backends/types";
import { RateLimited } from "./http";
import { conflictPath, errorMessage, fromUtf8, hasDotSegment, randomHex, runPool, sha256Hex, toArrayBuffer } from "./util";

export interface LocalEntry {
	mtime: number;
	size: number;
}

/** The vault, addressed by normalized keys (see normalizeKey). */
export interface LocalFs {
	list(): Promise<Map<string, LocalEntry>>;
	stat(path: string): Promise<LocalEntry | null>;
	read(path: string): Promise<ArrayBuffer>;
	/** Create or overwrite (creating folders as needed) and return the resulting stat. */
	write(path: string, data: ArrayBuffer): Promise<LocalEntry>;
	delete(path: string): Promise<void>;
}

/** What both sides looked like when a file was last in sync. */
export interface FileRecord {
	rev: string;
	hash: string;
	mtime: number;
	size: number;
}

export interface SyncState {
	/** remoteIdentity() of the remote these records belong to. */
	remote: string;
	files: Record<string, FileRecord>;
	/** The remote's epoch marker when these records were taken; absent in state saved by 0.1.0. */
	epoch?: { id: string; rev: string };
}

/**
 * A small hidden object naming the current copy of the remote. A wiped and re-uploaded remote gets a new
 * one, so devices whose history belongs to the old copy merge instead of taking the re-uploaded (possibly
 * older) files as edits and deleting what is missing. Hidden paths are never synced, so no device lists it.
 */
export const EPOCH_KEY = ".personal-vault-sync/epoch.json";

interface EpochMarker {
	id: string;
	/** "seed" when it was written into an empty or replaced remote, "existing" when added to one in use. */
	created: "seed" | "existing";
}

export interface SyncResult {
	uploaded: string[];
	downloaded: string[];
	deletedLocal: string[];
	deletedRemote: string[];
	conflicts: string[];
	skipped: { path: string; reason: string }[];
	errors: { path: string; message: string }[];
	/** True when there was no usable history, so both sides were merged without deleting anything. */
	stateReset: boolean;
	/** The history was dropped because the remote was wiped and re-uploaded since the last sync. */
	remoteReplaced: boolean;
	/** The server is rate-limiting: sync stopped early and should not run again for this many seconds. */
	waitSeconds?: number;
}

/** Sync refused to run because it looked destructive; nothing was changed. */
export class SyncAbort extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SyncAbort";
	}
}

export interface SyncRequest {
	backend: Backend;
	local: LocalFs;
	state: SyncState | null;
	remoteId: string;
	include: (path: string) => boolean;
	/** The vault's settings folder, when its files are synced too. */
	configDir?: string;
	maxFileSize: number;
	/** Abort if more files than this would be deleted; 0 disables. */
	deleteSafetyLimit: number;
	/** Skip the safety checks (the user confirmed). */
	force?: boolean;
	concurrency?: number;
	/** Files are held in memory whole while they move; more wait while this many bytes are in flight. */
	maxBytesInFlight?: number;
	now?: () => Date;
	onProgress?: (done: number, total: number) => void;
	/** Asked before each step; once it says true the remaining steps are skipped (the plugin was unloaded). */
	stopped?: () => boolean;
	/** Handed the history so far every few seconds of a long sync, to save in case the run is cut short. */
	checkpoint?: (state: SyncState) => Promise<void>;
}

/** Default for maxBytesInFlight. A single larger file still runs, alone. */
const BYTES_IN_FLIGHT = 16 * 1024 * 1024;
const CHECKPOINT_MS = 10_000;

type LocalStatus = "absent" | "new" | "deleted" | "same" | "changed" | "maybe";
type RemoteStatus = "absent" | "new" | "deleted" | "same" | "changed";
type ActionType = "upload" | "download" | "deleteLocal" | "deleteRemote" | "forget" | "reconcile" | "touch";
type Outcome = "uploaded" | "downloaded" | "deletedLocal" | "deletedRemote" | "conflicts";

interface Action {
	type: ActionType;
	key: string;
	local?: LocalEntry;
	remote?: RemoteEntry;
	snap?: FileRecord;
}

/** A snapshot change, applied once the remote side of it is durable. */
interface Update {
	key: string;
	record: FileRecord | null;
	/** Waits in a batching backend's staging area; only valid once backend.flush() commits it. */
	staged: boolean;
	outcome?: Outcome;
}

const ACTIONS: Record<Exclude<LocalStatus, "maybe">, Partial<Record<RemoteStatus, ActionType>>> = {
	new: { new: "reconcile", absent: "upload" },
	absent: { new: "download" },
	deleted: { same: "deleteRemote", changed: "download", deleted: "forget" },
	same: { changed: "download", deleted: "deleteLocal" },
	changed: { same: "upload", changed: "reconcile", deleted: "upload" },
};

export async function syncOnce(req: SyncRequest): Promise<{ result: SyncResult; state: SyncState }> {
	const { backend, local, include } = req;
	const now = req.now ?? (() => new Date());
	const history = req.state?.remote === req.remoteId ? req.state : null;

	// Records for files that are now excluded are dropped, so un-excluding later merges instead of deleting.
	const snapshot = new Map<string, FileRecord>();
	if (history) {
		for (const [key, rec] of Object.entries(history.files)) if (include(key)) snapshot.set(key, rec);
	}
	const localFiles = filterMap(await local.list(), include);
	const listing = await backend.list();
	const markerEntry = listing.get(EPOCH_KEY);
	listing.delete(EPOCH_KEY);
	const remoteFiles = filterMap(listing, include);

	// Settings files are always there while this plugin runs, so only notes tell whether a side is empty.
	const configPrefix = req.configDir ? req.configDir.replace(/\/+$/, "") + "/" : null;
	const isConfig = (key: string) => configPrefix !== null && key.startsWith(configPrefix);
	const notes = (keys: Iterable<string>) => [...keys].filter((key) => !isConfig(key)).length;
	const syncedNotes = notes(snapshot.keys());
	if (!req.force && syncedNotes > 0) {
		if (notes(remoteFiles.keys()) === 0) {
			throw new SyncAbort(
				`The remote is empty, but ${syncedNotes} files were synced with it before. Nothing was deleted. ` +
					`If the remote was wiped or replaced, use "Reset sync history" to upload this vault again; ` +
					`your other devices then merge with it, keeping both versions of notes that differ.`,
			);
		}
		if (notes(localFiles.keys()) === 0) {
			throw new SyncAbort(
				`This vault looks empty, but ${syncedNotes} files were synced from it before. Nothing was deleted on the remote. ` +
					`Use "Reset sync history" to download everything again.`,
			);
		}
	}

	// Which copy of the remote is this? History taken against another copy describes files that may since
	// have been re-uploaded in an older version, or not at all, so it is set aside and both sides merged.
	let marker: { id: string; rev: string } | null = null;
	let seeded = false;
	if (markerEntry) {
		if (history?.epoch?.rev === markerEntry.rev) marker = history.epoch;
		else {
			const parsed = parseMarker(await backend.get(EPOCH_KEY, markerEntry));
			if (parsed) {
				marker = { id: parsed.id, rev: markerEntry.rev };
				seeded = parsed.created === "seed";
			}
		}
	}
	// History saved by 0.1.0 has no epoch: only a marker written into an emptied remote sets it aside.
	const remoteReplaced = !!history && (marker ? (history.epoch ? marker.id !== history.epoch.id : seeded) : !!history.epoch);
	const stateReset = !history || remoteReplaced;
	if (remoteReplaced) snapshot.clear();
	const result: SyncResult = {
		uploaded: [],
		downloaded: [],
		deletedLocal: [],
		deletedRemote: [],
		conflicts: [],
		skipped: [],
		errors: [],
		stateReset,
		remoteReplaced,
	};

	// Classify every file and pick an action.
	const keys = new Set([...localFiles.keys(), ...remoteFiles.keys(), ...snapshot.keys()]);
	const pending: Action[] = [];
	const toVerify: Action[] = [];
	const localStatus = new Map<string, LocalStatus>();
	const remoteStatus = new Map<string, RemoteStatus>();
	for (const key of keys) {
		const l = localFiles.get(key);
		const r = remoteFiles.get(key);
		const snap = snapshot.get(key);
		// Such a name cannot be sent as is (URLs resolve the folders away), and written here it could land outside the vault.
		if (hasDotSegment(key)) {
			result.skipped.push({ path: key, reason: 'has a folder named "." or ".." in its path' });
			continue;
		}
		if ((l && l.size > req.maxFileSize) || (r?.size !== undefined && r.size > req.maxFileSize)) {
			result.skipped.push({ path: key, reason: `larger than ${formatSize(req.maxFileSize)}` });
			continue;
		}
		const ls = classifyLocal(l, snap);
		const rs = classifyRemote(r, snap);
		localStatus.set(key, ls);
		remoteStatus.set(key, rs);
		const action: Action = { type: "upload", key, local: l, remote: r, snap };
		if (ls === "maybe") toVerify.push(action);
		else if (ACTIONS[ls][rs]) pending.push({ ...action, type: ACTIONS[ls][rs]! });
	}

	// Whole files are held in memory while they move (GitHub uploads hold several copies), so a phone syncing
	// large attachments in parallel would run out of it. A file that does not fit the budget waits.
	const budget = req.maxBytesInFlight ?? BYTES_IN_FLIGHT;
	let inFlight = 0;
	let waiting: (() => void)[] = [];
	const withMemory = async <T>(bytes: number, task: () => Promise<T>): Promise<T> => {
		while (bytes > 0 && inFlight > 0 && inFlight + bytes > budget) await new Promise<void>((resolve) => waiting.push(resolve));
		inFlight += bytes;
		try {
			return await task();
		} finally {
			inFlight -= bytes;
			const wake = waiting;
			waiting = [];
			for (const resume of wake) resume();
		}
	};

	// Same size, different mtime: only the content hash can tell a touch from an edit.
	await runPool(toVerify, req.concurrency ?? 4, async (action) => {
		try {
			const hash = await withMemory(action.local!.size, async () => sha256Hex(await local.read(action.key)));
			const ls: LocalStatus = hash === action.snap!.hash ? "same" : "changed";
			const type = ACTIONS[ls][remoteStatus.get(action.key)!] ?? "touch";
			localStatus.set(action.key, ls);
			pending.push({ ...action, type });
		} catch (e) {
			result.errors.push({ path: action.key, message: errorMessage(e) });
		}
	});

	if (!req.force && req.deleteSafetyLimit > 0) {
		const deletions = countDeletions(pending, localFiles, remoteFiles, localStatus, remoteStatus);
		if (deletions.total > req.deleteSafetyLimit) {
			throw new SyncAbort(
				`This sync would delete ${deletions.total} files (${deletions.local} on this device, ${deletions.remote} on the remote), ` +
					`more than the safety limit of ${req.deleteSafetyLimit}. Nothing was changed. ` +
					`If that is expected, run "Force sync"; otherwise check the remote settings.`,
			);
		}
	}

	// Execute.
	const updates: Update[] = [];
	const reserved = new Set<string>();
	const batching = backend.batching;
	// A rate limit stops the run: every further request would only prolong the server's penalty.
	let halted = false;
	const fail = (path: string, e: unknown, prefix = "") => {
		if (e instanceof RateLimited) {
			if (halted) return;
			result.waitSeconds = e.retryAfterSeconds ?? 60;
			halted = true;
		}
		result.errors.push({ path, message: prefix + errorMessage(e) });
	};

	// A remote without a (readable) marker gets one now, before any file changes.
	let epoch: { id: string; rev: string } | undefined = marker ?? undefined;
	let epochWritten = false;
	if (!marker) {
		const created: EpochMarker = { id: randomHex(16), created: remoteReplaced || (stateReset && remoteFiles.size === 0) ? "seed" : "existing" };
		try {
			epoch = { id: created.id, rev: await backend.put(EPOCH_KEY, toArrayBuffer(JSON.stringify(created)), markerEntry) };
			epochWritten = true;
		} catch (e) {
			fail(EPOCH_KEY, e, "Could not mark this copy of the remote: ");
		}
	}
	let done = 0;
	const total = pending.length;

	const run = async (a: Action): Promise<void> => {
		switch (a.type) {
			case "touch":
				updates.push({ key: a.key, record: { ...a.snap!, mtime: a.local!.mtime, size: a.local!.size }, staged: false });
				return;
			case "forget":
				updates.push({ key: a.key, record: null, staged: false });
				return;
			case "upload": {
				const data = await local.read(a.key);
				const hash = await sha256Hex(data);
				const rev = await backend.put(a.key, data, a.remote);
				// The listed mtime predates the read, so a later edit always shows up as a change next time.
				updates.push({
					key: a.key,
					record: { rev, hash, mtime: a.local!.mtime, size: data.byteLength },
					staged: batching,
					outcome: "uploaded",
				});
				return;
			}
			case "download": {
				const data = await backend.get(a.key, a.remote!);
				if (data.byteLength > req.maxFileSize) {
					result.skipped.push({ path: a.key, reason: `larger than ${formatSize(req.maxFileSize)}` });
					return;
				}
				if (!sameStat(await local.stat(a.key), a.local)) {
					result.skipped.push({ path: a.key, reason: "changed on this device during sync" });
					return;
				}
				const written = await local.write(a.key, data);
				updates.push({
					key: a.key,
					record: { rev: a.remote!.rev, hash: await sha256Hex(data), mtime: written.mtime, size: data.byteLength },
					staged: false,
					outcome: "downloaded",
				});
				return;
			}
			case "deleteRemote":
				await backend.delete(a.key, a.remote!);
				updates.push({ key: a.key, record: null, staged: batching, outcome: "deletedRemote" });
				return;
			case "deleteLocal":
				if (!sameStat(await local.stat(a.key), a.local)) {
					result.skipped.push({ path: a.key, reason: "changed on this device during sync" });
					return;
				}
				await local.delete(a.key);
				updates.push({ key: a.key, record: null, staged: false, outcome: "deletedLocal" });
				return;
			case "reconcile":
				return reconcile(a);
		}
	};

	// Both sides have content and no shared history (or both changed): keep both unless they are identical.
	const reconcile = async (a: Action): Promise<void> => {
		const localData = await local.read(a.key);
		const localHash = await sha256Hex(localData);
		const remote = a.remote!;
		const adopt = () =>
			updates.push({ key: a.key, record: { rev: remote.rev, hash: localHash, mtime: a.local!.mtime, size: localData.byteLength }, staged: false });

		if (backend.revFor && (await backend.revFor(localData)) === remote.rev) return void adopt();
		const remoteData = await backend.get(a.key, remote);
		const remoteHash = await sha256Hex(remoteData);
		if (remoteHash === localHash) return void adopt();

		// Settings this device never synced: the version the other devices already use wins, so a new device's
		// defaults do not turn off their plugins and theme. This device's version becomes the sibling copy.
		if (!a.snap && isConfig(a.key)) {
			if (!sameStat(await local.stat(a.key), a.local)) {
				result.skipped.push({ path: a.key, reason: "changed on this device during sync" });
				return;
			}
			const copy = await freeConflictPath(a.key);
			const writtenCopy = await local.write(copy, localData);
			const copyRev = await backend.put(copy, localData);
			updates.push({
				key: copy,
				record: { rev: copyRev, hash: localHash, mtime: writtenCopy.mtime, size: localData.byteLength },
				staged: batching,
			});
			const written = await local.write(a.key, remoteData);
			updates.push({
				key: a.key,
				record: { rev: remote.rev, hash: remoteHash, mtime: written.mtime, size: remoteData.byteLength },
				staged: false,
				outcome: "conflicts",
			});
			return;
		}

		// Real conflict: this device's version keeps the name, the remote's version becomes a sibling copy.
		const copy = await freeConflictPath(a.key);
		const written = await local.write(copy, remoteData);
		const copyRev = await backend.put(copy, remoteData);
		updates.push({
			key: copy,
			record: { rev: copyRev, hash: remoteHash, mtime: written.mtime, size: remoteData.byteLength },
			staged: batching,
		});
		const rev = await backend.put(a.key, localData, remote);
		updates.push({
			key: a.key,
			record: { rev, hash: localHash, mtime: a.local!.mtime, size: localData.byteLength },
			staged: batching,
			outcome: "conflicts",
		});
	};

	const freeConflictPath = async (key: string): Promise<string> => {
		const when = now();
		for (let attempt = 0; ; attempt++) {
			const candidate = conflictPath(key, when, attempt);
			if (localFiles.has(candidate) || remoteFiles.has(candidate) || reserved.has(candidate)) continue;
			reserved.add(candidate);
			if (await local.stat(candidate)) continue;
			return candidate;
		}
	};

	const step = async (a: Action): Promise<void> => {
		if (!halted && req.stopped?.()) halted = true;
		if (!halted) {
			try {
				await withMemory(footprint(a), () => run(a));
			} catch (e) {
				fail(a.key, e);
			}
		}
		req.onProgress?.(++done, total);
		maybeCheckpoint();
	};

	// The history as it stands: the snapshot plus every finished change whose remote side is durable.
	// This is also what a run that stopped right here returns, so saving it loses nothing.
	const stateNow = (): SyncState => {
		// A Map, then fromEntries: assigning files["__proto__"] would set the object's prototype instead.
		const files = new Map(snapshot);
		for (const u of updates) {
			if (u.staged) continue;
			if (u.record) files.set(u.key, u.record);
			else files.delete(u.key);
		}
		// A batching backend's marker only exists once a commit succeeded.
		const durable = epochWritten && !committed ? undefined : epoch;
		return { remote: req.remoteId, files: Object.fromEntries(files), ...(durable ? { epoch: durable } : {}) };
	};

	// A phone app is often suspended or killed mid-sync; without these a long first sync would start over.
	let lastCheckpoint = now().getTime();
	let checkpointing: Promise<void> | null = null;
	const maybeCheckpoint = () => {
		if (!req.checkpoint || checkpointing || now().getTime() - lastCheckpoint < CHECKPOINT_MS) return;
		lastCheckpoint = now().getTime();
		checkpointing = req
			.checkpoint(stateNow())
			.catch(() => {
				// Only a fallback: the whole history is saved when the sync ends.
			})
			.finally(() => (checkpointing = null));
	};

	// A batching backend makes its staged changes real here; until then the remote is unchanged, so staged
	// updates stay out of the snapshot. Long runs commit every `commitEvery` actions, so a failure late in a
	// large first upload keeps what was committed before it.
	let committed = !batching;
	const commit = async (): Promise<void> => {
		if (!batching || halted || !backend.flush) return;
		try {
			await backend.flush();
		} catch (e) {
			fail("(remote commit)", e);
			halted = true;
			return;
		}
		committed = true;
		for (const u of updates) u.staged = false;
	};

	// Deletes go first. On a case-insensitive remote or vault, renaming todo.md to Todo.md is a delete of
	// one name and a write of the other, and the same file answers to both: a write that runs first lands on
	// the old file, and the delete then removes it. A write whose old spelling could not be deleted waits.
	const isDelete = (a: Action) => a.type === "deleteRemote" || a.type === "deleteLocal";
	await runPool(pending.filter(isDelete), req.concurrency ?? 4, step);
	const deleted = new Set(updates.map((u) => u.key));
	const heldRemote = new Map<string, string>();
	const heldLocal = new Map<string, string>();
	for (const a of pending) {
		if (!isDelete(a) || deleted.has(a.key)) continue;
		(a.type === "deleteRemote" ? heldRemote : heldLocal).set(a.key.toLowerCase(), a.key);
	}
	const heldBy = (a: Action) =>
		a.type === "download" ? heldLocal.get(a.key.toLowerCase()) : a.type === "touch" || a.type === "forget" ? undefined : heldRemote.get(a.key.toLowerCase());
	const others = pending.filter((a) => !isDelete(a));
	const perCommit = (batching && backend.commitEvery) || others.length;
	for (let i = 0; i < others.length && !halted; i += perCommit) {
		await runPool(others.slice(i, i + perCommit), req.concurrency ?? 4, async (a) => {
			const old = heldBy(a);
			if (old === undefined) return step(a);
			result.skipped.push({ path: a.key, reason: `waits until "${old}" is deleted (the names differ only in letter case)` });
			req.onProgress?.(++done, total);
		});
		if (i + perCommit < others.length) await commit();
	}
	await commit();
	// A checkpoint still being written must not land after the final history.
	await checkpointing;

	for (const u of updates) if (!u.staged && u.outcome) result[u.outcome].push(u.key);
	for (const list of [result.uploaded, result.downloaded, result.deletedLocal, result.deletedRemote, result.conflicts]) list.sort();

	return { result, state: stateNow() };
}

/** Bytes of file content an action holds in memory at once. */
function footprint(a: Action): number {
	const local = a.local?.size ?? 0;
	const remote = a.remote?.size ?? 0;
	return a.type === "upload" ? local : a.type === "download" ? remote : a.type === "reconcile" ? local + remote : 0;
}

function parseMarker(data: ArrayBuffer): EpochMarker | null {
	try {
		const m = JSON.parse(fromUtf8(data)) as Partial<EpochMarker>;
		if (typeof m.id === "string" && m.id && (m.created === "seed" || m.created === "existing")) return { id: m.id, created: m.created };
	} catch {
		// Not ours, or cut short: replaced below.
	}
	return null;
}

function classifyLocal(l: LocalEntry | undefined, snap: FileRecord | undefined): LocalStatus {
	if (!l) return snap ? "deleted" : "absent";
	if (!snap) return "new";
	if (l.size !== snap.size) return "changed";
	return l.mtime === snap.mtime ? "same" : "maybe";
}

function classifyRemote(r: RemoteEntry | undefined, snap: FileRecord | undefined): RemoteStatus {
	if (!r) return snap ? "deleted" : "absent";
	if (!snap) return "new";
	return r.rev === snap.rev ? "same" : "changed";
}

/**
 * Deletions that the safety limit counts. A deleted file whose name reappears elsewhere on the same side
 * with the same size is a move (folder rename), not a loss, so it does not count.
 */
function countDeletions(
	actions: Action[],
	localFiles: Map<string, LocalEntry>,
	remoteFiles: Map<string, RemoteEntry>,
	localStatus: Map<string, LocalStatus>,
	remoteStatus: Map<string, RemoteStatus>,
): { total: number; local: number; remote: number } {
	const index = (entries: Iterable<[string, { size?: number }]>) => {
		const out = new Map<string, Set<number | undefined>>();
		for (const [key, entry] of entries) {
			const name = baseName(key);
			if (!out.has(name)) out.set(name, new Set());
			out.get(name)!.add(entry.size);
		}
		return out;
	};
	const newLocal = index([...localFiles].filter(([k]) => localStatus.get(k) === "new"));
	const newRemote = index([...remoteFiles].filter(([k]) => remoteStatus.get(k) === "new"));
	const isMove = (a: Action, arrivals: Map<string, Set<number | undefined>>) =>
		arrivals.get(baseName(a.key))?.has(a.snap!.size) ?? false;

	let local = 0;
	let remote = 0;
	for (const a of actions) {
		if (a.type === "deleteLocal" && !isMove(a, newRemote)) local++;
		if (a.type === "deleteRemote" && !isMove(a, newLocal)) remote++;
	}
	return { total: local + remote, local, remote };
}

function filterMap<V>(map: Map<string, V>, include: (key: string) => boolean): Map<string, V> {
	return new Map([...map].filter(([key]) => include(key)));
}

function sameStat(a: LocalEntry | null, b: LocalEntry | undefined): boolean {
	if (!a || !b) return !a && !b;
	return a.mtime === b.mtime && a.size === b.size;
}

function baseName(path: string): string {
	return path.slice(path.lastIndexOf("/") + 1);
}

function formatSize(bytes: number): string {
	return bytes >= 1024 * 1024 ? `${Math.round(bytes / 1024 / 1024)} MB` : `${Math.round(bytes / 1024)} KB`;
}
