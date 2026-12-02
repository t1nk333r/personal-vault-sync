import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EPOCH_KEY, SyncAbort, type SyncState } from "../../src/engine";
import { RateLimited } from "../../src/http";
import { fromUtf8 } from "../../src/util";
import { BatchingRemote, CaseInsensitiveRemote, contents, Device, MemoryRemote, type MemoryVault } from "../helpers/fakes";

/** Two devices sharing one remote. */
function pair(remote = new MemoryRemote()) {
	return { remote, a: new Device(remote), b: new Device(remote) };
}

/** What Obsidian's rename does: same bytes and mtime under a new path. */
function rename(vault: MemoryVault, from: string, to: string): void {
	vault.files.set(to, vault.files.get(from)!);
	vault.files.delete(from);
}

const nothing = { uploaded: [], downloaded: [], deletedLocal: [], deletedRemote: [], conflicts: [], skipped: [], errors: [] };

/** The epoch a device recorded; read through a call so assertions don't narrow it for later syncs. */
const epochOf = (d: Device) => d.state?.epoch;

describe("syncOnce", () => {
	it("uploads everything on the first sync, then has nothing to do", async () => {
		const { remote, a } = pair();
		a.vault.set("a.md", "A").set("Notes/b.md", "B");

		const first = await a.sync();
		assert.deepEqual(first.uploaded, ["Notes/b.md", "a.md"]);
		assert.equal(first.stateReset, true);
		assert.deepEqual(contents(remote), { "Notes/b.md": "B", "a.md": "A" });

		remote.calls.length = 0;
		const second = await a.sync();
		assert.deepEqual({ ...second, stateReset: undefined }, { ...nothing, stateReset: undefined, remoteReplaced: false });
		assert.equal(second.stateReset, false);
		assert.deepEqual(remote.calls, ["list"]);
	});

	it("brings two devices to the same files through creates, edits and deletes", async () => {
		const { remote, a, b } = pair();
		a.vault.set("a.md", "A").set("Notes/b.md", "B");
		await a.sync();

		assert.deepEqual((await b.sync()).downloaded, ["Notes/b.md", "a.md"]);

		a.vault.set("a.md", "A, edited on A");
		b.vault.files.delete("Notes/b.md");
		b.vault.set("c.md", "C from B");
		assert.deepEqual((await a.sync()).uploaded, ["a.md"]);

		const onB = await b.sync();
		assert.deepEqual(onB.downloaded, ["a.md"]);
		assert.deepEqual(onB.deletedRemote, ["Notes/b.md"]);
		assert.deepEqual(onB.uploaded, ["c.md"]);

		const onA = await a.sync();
		assert.deepEqual(onA.deletedLocal, ["Notes/b.md"]);
		assert.deepEqual(onA.downloaded, ["c.md"]);

		const expected = { "a.md": "A, edited on A", "c.md": "C from B" };
		assert.deepEqual(contents(a.vault), expected);
		assert.deepEqual(contents(b.vault), expected);
		assert.deepEqual(contents(remote), expected);
	});

	it("keeps both versions when a file was edited on two devices", async () => {
		const { remote, a, b } = pair();
		a.vault.set("Notes/x.md", "base");
		await a.sync();
		await b.sync();

		a.vault.set("Notes/x.md", "edited on A");
		b.vault.set("Notes/x.md", "edited on B, longer");
		await a.sync();
		const onB = await b.sync();

		const copy = "Notes/x (conflict 2026-12-01 153012).md";
		assert.deepEqual(onB.conflicts, ["Notes/x.md"]);
		assert.equal(b.vault.text("Notes/x.md"), "edited on B, longer");
		assert.equal(b.vault.text(copy), "edited on A");
		assert.equal(remote.text("Notes/x.md"), "edited on B, longer");
		assert.equal(remote.text(copy), "edited on A");

		await a.sync();
		assert.deepEqual(contents(a.vault), contents(b.vault));
		assert.deepEqual((await b.sync()).errors, []);
	});

	it("an edit wins over a delete on the other side", async () => {
		const { a, b } = pair();
		a.vault.set("kept-by-a.md", "1").set("kept-by-b.md", "2");
		await a.sync();
		await b.sync();

		a.vault.set("kept-by-a.md", "1, edited");
		a.vault.files.delete("kept-by-b.md");
		b.vault.files.delete("kept-by-a.md");
		b.vault.set("kept-by-b.md", "2, edited");
		await a.sync();
		const onB = await b.sync();
		assert.deepEqual(onB.downloaded, ["kept-by-a.md"]);
		assert.deepEqual(onB.uploaded, ["kept-by-b.md"]);
		await a.sync();

		const expected = { "kept-by-a.md": "1, edited", "kept-by-b.md": "2, edited" };
		assert.deepEqual(contents(a.vault), expected);
		assert.deepEqual(contents(b.vault), expected);
	});

	it("adopts identical files on a new device without transferring them", async () => {
		const remote = new MemoryRemote().set("a.md", "same");
		const b = new Device(remote);
		b.vault.set("a.md", "same");

		const result = await b.sync();
		assert.deepEqual(result.conflicts, []);
		assert.deepEqual(result.uploaded, []);
		assert.deepEqual(result.downloaded, []);
		assert.equal(b.state!.files["a.md"].rev, remote.files.get("a.md")!.rev);
		assert.deepEqual(remote.calls.filter((c) => c.startsWith("put")), [`put ${EPOCH_KEY}`]);
	});

	it("treats a new modification time with the same content as unchanged", async () => {
		const { remote, a } = pair();
		a.vault.set("a.md", "abc");
		await a.sync();

		a.vault.touch("a.md");
		remote.calls.length = 0;
		const result = await a.sync();
		assert.deepEqual(result.uploaded, []);
		assert.deepEqual(remote.calls, ["list"]);
		assert.equal(a.state!.files["a.md"].mtime, a.vault.files.get("a.md")!.mtime);

		// The new mtime was recorded, so the next sync does not need to read the file again.
		a.vault.failRead.add("a.md");
		assert.deepEqual((await a.sync()).errors, []);
	});

	it("uploads an edit that kept the same size", async () => {
		const { remote, a } = pair();
		a.vault.set("a.md", "abc");
		await a.sync();
		a.vault.set("a.md", "xyz");
		assert.deepEqual((await a.sync()).uploaded, ["a.md"]);
		assert.equal(remote.text("a.md"), "xyz");
	});

	it("stops instead of acting on an empty remote that used to have files", async () => {
		const { remote, a } = pair();
		a.vault.set("a.md", "A").set("b.md", "B");
		await a.sync();
		remote.files.clear();

		await assert.rejects(a.sync(), SyncAbort);
		assert.deepEqual(Object.keys(contents(a.vault)), ["a.md", "b.md"]);

		// Resetting the history uploads the vault again.
		a.state = null;
		assert.deepEqual((await a.sync()).uploaded, ["a.md", "b.md"]);
	});

	it("stops instead of acting on an empty vault that used to have files", async () => {
		const { remote, a } = pair();
		a.vault.set("a.md", "A").set("b.md", "B");
		await a.sync();
		a.vault.files.clear();

		await assert.rejects(a.sync(), /This vault looks empty/);
		assert.deepEqual(Object.keys(contents(remote)), ["a.md", "b.md"]);

		a.state = null;
		assert.deepEqual((await a.sync()).downloaded, ["a.md", "b.md"]);
	});

	it("settings files do not hide that the notes are gone", async () => {
		const remote = new MemoryRemote();
		const a = new Device(remote, { configDir: ".obsidian" });
		a.vault.set("a.md", "A").set("b.md", "B").set(".obsidian/community-plugins.json", "[]");
		await a.sync();
		a.vault.files.delete("a.md");
		a.vault.files.delete("b.md");

		await assert.rejects(a.sync(), /This vault looks empty, but 2 files/);
		assert.deepEqual(Object.keys(contents(remote)).sort(), [".obsidian/community-plugins.json", "a.md", "b.md"]);

		for (const key of ["a.md", "b.md"]) remote.files.delete(key);
		a.vault.set("a.md", "A").set("b.md", "B");
		await assert.rejects(a.sync(), /The remote is empty, but 2 files/);
	});

	it("a new device takes the settings the others use and keeps its own as a copy", async () => {
		const remote = new MemoryRemote();
		const desktop = new Device(remote, { configDir: ".obsidian" });
		desktop.vault.set(".obsidian/community-plugins.json", '["dataview"]').set("a.md", "A");
		await desktop.sync();

		const phone = new Device(remote, { configDir: ".obsidian" });
		phone.vault.set(".obsidian/community-plugins.json", '["personal-vault-sync"]').set("a.md", "phone");
		const result = await phone.sync();

		const copy = ".obsidian/community-plugins (conflict 2026-12-01 153012).json";
		assert.deepEqual(result.conflicts.sort(), [".obsidian/community-plugins.json", "a.md"]);
		assert.equal(phone.vault.text(".obsidian/community-plugins.json"), '["dataview"]');
		assert.equal(phone.vault.text(copy), '["personal-vault-sync"]');
		assert.equal(phone.vault.text("a.md"), "phone", "notes still keep this device's version");

		await desktop.sync();
		assert.equal(desktop.vault.text(".obsidian/community-plugins.json"), '["dataview"]');
		assert.deepEqual(contents(remote), contents(phone.vault));
	});

	it("enforces the deletion safety limit unless forced", async () => {
		const remote = new MemoryRemote();
		const a = new Device(remote, { deleteSafetyLimit: 3 });
		for (let i = 0; i < 6; i++) a.vault.set(`n${i}.md`, `note ${i}`);
		await a.sync();
		for (let i = 0; i < 5; i++) a.vault.files.delete(`n${i}.md`);

		await assert.rejects(a.sync(), /would delete 5 files \(0 on this device, 5 on the remote\)/);
		assert.equal(Object.keys(contents(remote)).length, 6);

		const forced = await a.sync({ force: true });
		assert.equal(forced.deletedRemote.length, 5);
		assert.deepEqual(Object.keys(contents(remote)), ["n5.md"]);
	});

	it("does not count a renamed folder against the deletion limit", async () => {
		const remote = new MemoryRemote();
		const a = new Device(remote, { deleteSafetyLimit: 25 });
		const b = new Device(remote, { deleteSafetyLimit: 25 });
		a.vault.set("keep.md", "k");
		for (let i = 0; i < 30; i++) a.vault.set(`Old/n${i}.md`, `note ${i}`);
		await a.sync();
		await b.sync();

		for (let i = 0; i < 30; i++) {
			a.vault.files.delete(`Old/n${i}.md`);
			a.vault.set(`New/n${i}.md`, `note ${i}`);
		}
		const onA = await a.sync();
		assert.equal(onA.deletedRemote.length, 30);
		assert.equal(onA.uploaded.length, 30);

		const onB = await b.sync();
		assert.equal(onB.deletedLocal.length, 30);
		assert.equal(onB.downloaded.length, 30);
		assert.deepEqual(contents(b.vault), contents(a.vault));
	});

	it("merges without deleting when the history belongs to another remote", async () => {
		const a = new Device(new MemoryRemote());
		a.vault.set("a.md", "A");
		await a.sync();

		// Applied to this remote, the old history would read a.md as deleted remotely and delete it here.
		const other = new MemoryRemote().set("z.md", "Z");
		const result = await a.sync({ backend: other, remoteId: "memory|other" });
		assert.equal(result.stateReset, true);
		assert.deepEqual(result.uploaded, ["a.md"]);
		assert.deepEqual(result.downloaded, ["z.md"]);
		assert.deepEqual(result.deletedLocal, []);
		assert.equal(a.state!.remote, "memory|other");
	});

	it("merges instead of taking stale files as edits when a behind device re-uploads into a wiped remote", async () => {
		const { remote, a, b } = pair();
		a.vault.set("a.md", "v1").set("b.md", "B");
		await a.sync();
		await b.sync();

		// A moves ahead while B falls behind; then the remote is wiped, and B follows the advice to reset.
		a.vault.set("a.md", "v2, edited on A").set("new.md", "N");
		await a.sync();
		remote.files.clear();
		await assert.rejects(b.sync(), /use "Reset sync history" to upload this vault again/);
		b.state = null;
		assert.deepEqual((await b.sync()).uploaded, ["a.md", "b.md"]);

		// A's history describes the old copy of the remote: applied to this one, it would read the
		// re-uploaded v1 as an edit to download and new.md as deleted elsewhere.
		const onA = await a.sync();
		assert.equal(onA.remoteReplaced, true);
		assert.equal(onA.stateReset, true);
		assert.deepEqual(onA.deletedLocal, []);
		assert.deepEqual(onA.conflicts, ["a.md"]);
		assert.deepEqual(onA.uploaded, ["new.md"]);
		assert.equal(a.vault.text("a.md"), "v2, edited on A");
		assert.equal(a.vault.text("a (conflict 2026-12-01 153012).md"), "v1");

		const onB = await b.sync();
		assert.equal(onB.stateReset, false);
		assert.deepEqual(contents(b.vault), contents(a.vault));
		assert.deepEqual(contents(remote), contents(a.vault));
		assert.equal((await a.sync()).stateReset, false);
	});

	it("carries on with history from 0.1.0, unless the remote was re-seeded since", async () => {
		const { remote, a, b } = pair();
		a.vault.set("a.md", "A");
		await a.sync();
		await b.sync();
		// What 0.1.0 leaves behind: no marker on the remote, no epoch in the history.
		remote.files.delete(EPOCH_KEY);
		delete a.state!.epoch;
		delete b.state!.epoch;

		a.vault.set("a.md", "A, edited");
		const onA = await a.sync();
		assert.deepEqual([onA.stateReset, onA.uploaded], [false, ["a.md"]]);
		assert.ok(epochOf(a), "the remote gets a marker");
		const onB = await b.sync();
		assert.deepEqual([onB.stateReset, onB.downloaded], [false, ["a.md"]]);
		assert.equal(epochOf(b)?.id, epochOf(a)?.id);

		// Wiped and re-uploaded by a device that reset: history from 0.1.0 is then set aside too.
		delete a.state!.epoch;
		a.vault.set("only-on-a.md", "kept");
		remote.files.clear();
		b.state = null;
		await b.sync();
		const merged = await a.sync();
		assert.deepEqual([merged.remoteReplaced, merged.deletedLocal, merged.uploaded], [true, [], ["only-on-a.md"]]);
	});

	it("keeps the epoch marker out of the vault and reads it only when it changed", async () => {
		const { remote, a, b } = pair();
		a.vault.set("a.md", "A");
		assert.deepEqual((await a.sync()).uploaded, ["a.md"]);
		assert.ok(remote.files.has(EPOCH_KEY));
		assert.deepEqual((await b.sync()).downloaded, ["a.md"]);
		assert.deepEqual([...b.vault.files.keys()], ["a.md"]);

		remote.calls.length = 0;
		await b.sync();
		assert.deepEqual(remote.calls, ["list"]);

		// An unreadable marker counts as missing: merge, then mark the remote again.
		remote.set(EPOCH_KEY, "{ not json");
		const merged = await b.sync();
		assert.deepEqual([merged.remoteReplaced, merged.deletedLocal, merged.errors], [true, [], []]);
		assert.equal(epochOf(b)?.rev, remote.files.get(EPOCH_KEY)!.rev);
	});

	it("still syncs when the epoch marker cannot be written, and says so", async () => {
		const remote = new MemoryRemote();
		const a = new Device(remote);
		a.vault.set("a.md", "A");
		remote.failPut.add(EPOCH_KEY);
		const first = await a.sync();
		assert.deepEqual(first.uploaded, ["a.md"]);
		assert.deepEqual(first.errors.map((e) => e.path), [EPOCH_KEY]);
		assert.equal(epochOf(a), undefined);

		remote.failPut.clear();
		const next = await a.sync();
		assert.deepEqual([next.stateReset, next.errors], [false, []]);
		assert.ok(epochOf(a));
	});

	it("leaves excluded files alone, and merges them again when they are included", async () => {
		const { remote, a } = pair();
		a.vault.set("a.md", "A").set("Private/secret.md", "S");
		await a.sync();
		assert.ok(a.state!.files["Private/secret.md"]);

		const notPrivate = (p: string) => !p.startsWith("Private/");
		a.vault.set("Private/secret.md", "S, edited while excluded");
		const excluded = await a.sync({ include: notPrivate });
		assert.deepEqual(excluded.uploaded, []);
		assert.equal(remote.text("Private/secret.md"), "S");
		assert.equal(a.state!.files["Private/secret.md"], undefined);

		// No history for it now, so both copies are kept rather than one side deleted.
		const included = await a.sync();
		assert.equal(included.stateReset, false);
		assert.deepEqual(included.conflicts, ["Private/secret.md"]);
		assert.deepEqual(included.deletedLocal, []);
		assert.deepEqual(included.deletedRemote, []);
	});

	it("only records remote changes of a batching backend once its commit succeeds", async () => {
		const remote = new BatchingRemote().set("from-remote.md", "R");
		const a = new Device(remote);
		a.vault.set("a.md", "A").set("b.md", "B");
		remote.failFlushFrom = 1;

		const failed = await a.sync();
		assert.deepEqual(failed.errors, [{ path: "(remote commit)", message: "commit rejected" }]);
		assert.deepEqual(failed.uploaded, []);
		assert.deepEqual(failed.downloaded, ["from-remote.md"]);
		assert.deepEqual(Object.keys(a.state!.files), ["from-remote.md"]);
		assert.deepEqual([...remote.files.keys()], ["from-remote.md"]);
		assert.equal(epochOf(a), undefined, "the epoch marker was not committed either");

		remote.failFlushFrom = 0;
		const retried = await a.sync();
		assert.deepEqual(retried.uploaded, ["a.md", "b.md"]);
		assert.deepEqual(contents(remote), contents(a.vault));
		assert.equal(epochOf(a)?.rev, remote.files.get(EPOCH_KEY)?.rev);
	});

	it("commits a large upload to a batching backend in parts, keeping the parts before a failed commit", async () => {
		const remote = new BatchingRemote(2);
		const a = new Device(remote, { concurrency: 1 });
		a.vault.set("1.md", "1").set("2.md", "2").set("3.md", "3").set("4.md", "4").set("5.md", "5");
		remote.failFlushFrom = 2;

		const failed = await a.sync();
		assert.deepEqual(failed.errors, [{ path: "(remote commit)", message: "commit rejected" }]);
		assert.deepEqual(failed.uploaded, ["1.md", "2.md"]);
		assert.deepEqual(contents(remote), { "1.md": "1", "2.md": "2" });
		assert.deepEqual(Object.keys(a.state!.files), ["1.md", "2.md"]);
		assert.equal(epochOf(a)?.rev, remote.files.get(EPOCH_KEY)?.rev, "the first commit carried the epoch marker");
		assert.ok(!remote.calls.includes("put 5.md"), "nothing is staged after a failed commit");

		remote.failFlushFrom = 0;
		const retried = await a.sync();
		assert.deepEqual([retried.uploaded, retried.errors], [["3.md", "4.md", "5.md"], []]);
		assert.deepEqual(contents(remote), contents(a.vault));
	});

	it("stops at a rate limit, reports it once and says how long to wait", async () => {
		const { remote, a } = pair();
		a.vault.set("1.md", "1").set("2.md", "2").set("3.md", "3").set("4.md", "4");
		let limited = false;
		remote.beforeWrite = (key) => {
			limited ||= key === "3.md";
			if (limited) throw new RateLimited(429, 120);
		};

		const result = await a.sync({ concurrency: 1 });
		assert.deepEqual(result.uploaded, ["1.md", "2.md"]);
		assert.deepEqual(result.errors, [{ path: "3.md", message: "The server is limiting requests (HTTP 429); sync stopped and resumes in about 2 min" }]);
		assert.equal(result.waitSeconds, 120);
		assert.ok(!remote.calls.includes("put 4.md"), "no request after the limit");

		remote.beforeWrite = undefined;
		const later = await a.sync();
		assert.deepEqual([later.uploaded, later.errors, later.waitSeconds], [["3.md", "4.md"], [], undefined]);
	});

	it("does not commit a batching backend's staged changes after a rate limit", async () => {
		const remote = new BatchingRemote(2);
		const a = new Device(remote, { concurrency: 1 });
		a.vault.set("1.md", "1").set("2.md", "2").set("3.md", "3").set("4.md", "4");
		remote.beforeWrite = (key) => {
			if (key === "4.md") throw new RateLimited(403, undefined);
		};

		const result = await a.sync();
		assert.deepEqual(result.uploaded, ["1.md", "2.md"]);
		assert.equal(result.waitSeconds, 60);
		assert.deepEqual(remote.calls.filter((c) => c === "flush"), ["flush"]);
		assert.deepEqual(contents(remote), { "1.md": "1", "2.md": "2" });
		assert.deepEqual(Object.keys(a.state!.files), ["1.md", "2.md"]);
	});

	it("skips files over the size limit on either side", async () => {
		const remote = new MemoryRemote().set("remote-big.bin", "y".repeat(3000));
		const a = new Device(remote, { maxFileSize: 2048 });
		a.vault.set("big.bin", "x".repeat(3000)).set("small.md", "s");

		const result = await a.sync();
		assert.deepEqual(result.uploaded, ["small.md"]);
		assert.deepEqual(
			result.skipped.map((s) => s.path).sort(),
			["big.bin", "remote-big.bin"],
		);
		assert.match(result.skipped[0].reason, /larger than 2 KB/);
		assert.ok(!remote.files.has("big.bin"));
		assert.ok(!a.vault.files.has("remote-big.bin"));
	});

	it("skips remote names with . or .. folders instead of resolving them", async () => {
		// A CouchDB document or a key written by another tool; "../x.md" written locally would leave the vault.
		const remote = new MemoryRemote().set("../escape.md", "x").set("Notes/../Plan.md", "y").set("./z.md", "z").set("Notes/ok.md", "ok");
		const a = new Device(remote);
		const result = await a.sync();
		assert.deepEqual(result.downloaded, ["Notes/ok.md"]);
		assert.deepEqual(result.skipped.map((s) => s.path).sort(), ["../escape.md", "./z.md", "Notes/../Plan.md"]);
		assert.match(result.skipped[0].reason, /folder named "\." or "\.\."/);
		assert.deepEqual(remote.calls.filter((c) => c.startsWith("get ")), ["get Notes/ok.md"]);
		assert.deepEqual([...a.vault.files.keys()], ["Notes/ok.md"]);
		// They stay skipped, and nothing is deleted on either side.
		const again = await a.sync();
		assert.equal(again.skipped.length, 3);
		for (const key of ["../escape.md", "./z.md", "Notes/../Plan.md", "Notes/ok.md"]) assert.ok(remote.files.has(key), key);
	});

	it("carries on past a file that fails, and retries it next time", async () => {
		const { remote, a } = pair();
		a.vault.set("bad.md", "x").set("good.md", "y");
		remote.failPut.add("bad.md");

		const result = await a.sync();
		assert.deepEqual(result.uploaded, ["good.md"]);
		assert.deepEqual(result.errors, [{ path: "bad.md", message: "cannot upload bad.md" }]);
		assert.equal(a.state!.files["bad.md"], undefined);

		remote.failPut.clear();
		assert.deepEqual((await a.sync()).uploaded, ["bad.md"]);
	});

	it("does not overwrite a file that changed on this device during the sync", async () => {
		const remote = new MemoryRemote().set("a.md", "from remote");
		const b = new Device(remote);
		const get = remote.get.bind(remote);
		remote.get = async (key) => {
			b.vault.set(key, "typed meanwhile");
			return get(key);
		};

		const result = await b.sync();
		assert.deepEqual(result.downloaded, []);
		assert.deepEqual(result.skipped, [{ path: "a.md", reason: "changed on this device during sync" }]);
		assert.equal(b.vault.text("a.md"), "typed meanwhile");
	});

	it("keeps an edit another device made during the sync, and reconciles it next time", async () => {
		const { remote, a } = pair();
		a.vault.set("x.md", "base").set("y.md", "base");
		await a.sync();
		const before = structuredClone(a.state!.files);

		a.vault.set("x.md", "edited on A");
		a.vault.files.delete("y.md");
		// Another device writes each file between this sync's listing and its write.
		remote.beforeWrite = (key) => {
			if (key !== EPOCH_KEY) remote.set(key, `${key} edited elsewhere`);
		};
		const raced = await a.sync();
		remote.beforeWrite = undefined;
		assert.deepEqual(raced.uploaded, []);
		assert.deepEqual(raced.deletedRemote, []);
		assert.deepEqual(raced.errors.map((e) => e.path).sort(), ["x.md", "y.md"]);
		for (const e of raced.errors) assert.match(e.message, /changed on the server during sync/);
		assert.deepEqual(a.state!.files, before);
		assert.equal(remote.text("x.md"), "x.md edited elsewhere");

		const next = await a.sync();
		assert.deepEqual(next.conflicts, ["x.md"]);
		assert.deepEqual(next.downloaded, ["y.md"]);
		assert.equal(a.vault.text("x.md"), "edited on A");
		assert.equal(a.vault.text("x (conflict 2026-12-01 153012).md"), "x.md edited elsewhere");
		assert.equal(a.vault.text("y.md"), "y.md edited elsewhere");
		assert.deepEqual(contents(a.vault), contents(remote));
	});

	it("keeps a note renamed only in letter case on a case-insensitive remote", async () => {
		const { remote, a, b } = pair(new CaseInsensitiveRemote());
		a.vault.set("todo.md", "- [ ] buy milk").set("projects/x.md", "X").set("projects/y.md", "Y");
		for (let i = 0; i < 5; i++) a.vault.set(`n${i}.md`, "old");
		await a.sync();
		await b.sync();

		// Other pending changes keep the requests overlapping, as they would on a real server.
		for (let i = 0; i < 5; i++) a.vault.set(`n${i}.md`, "new");
		rename(a.vault, "todo.md", "Todo.md");
		rename(a.vault, "projects/x.md", "Projects/x.md");
		rename(a.vault, "projects/y.md", "Projects/y.md");
		const onA = await a.sync();
		assert.deepEqual(onA.errors, []);
		assert.deepEqual(onA.deletedRemote, ["projects/x.md", "projects/y.md", "todo.md"]);
		assert.deepEqual(contents(remote), contents(a.vault));

		const again = await a.sync();
		assert.deepEqual([again.deletedLocal, again.errors], [[], []]);
		assert.equal(a.vault.text("Todo.md"), "- [ ] buy milk");

		const onB = await b.sync();
		assert.deepEqual(onB.errors, []);
		assert.deepEqual(contents(b.vault), contents(a.vault));
	});

	it("holds back a write whose old spelling could not be deleted", async () => {
		const { remote, a } = pair(new CaseInsensitiveRemote());
		a.vault.set("todo.md", "- [ ] buy milk");
		await a.sync();
		rename(a.vault, "todo.md", "Todo.md");
		a.vault.set("Todo.md", "- [x] buy milk");
		remote.failDelete.add("todo.md");

		const held = await a.sync();
		assert.deepEqual(held.errors, [{ path: "todo.md", message: "cannot delete todo.md" }]);
		assert.deepEqual(held.skipped, [{ path: "Todo.md", reason: 'waits until "todo.md" is deleted (the names differ only in letter case)' }]);
		assert.deepEqual(contents(remote), { "todo.md": "- [ ] buy milk" });

		remote.failDelete.clear();
		const retried = await a.sync();
		assert.deepEqual([retried.deletedRemote, retried.uploaded, retried.errors], [["todo.md"], ["Todo.md"], []]);
		assert.deepEqual(contents(remote), { "Todo.md": "- [x] buy milk" });
	});

	it("reports progress for every action", async () => {
		const { a } = pair();
		a.vault.set("1.md", "1").set("2.md", "2").set("3.md", "3");
		const seen: string[] = [];
		await a.sync({ onProgress: (done, total) => seen.push(`${done}/${total}`) });
		assert.deepEqual(seen, ["1/3", "2/3", "3/3"]);
	});

	it("skips what is left once the plugin stops, and finishes it on the next sync", async () => {
		const { remote, a, b } = pair();
		a.vault.set("1.md", "1").set("2.md", "2").set("3.md", "3");
		let done = 0;
		const cut = await a.sync({ concurrency: 1, onProgress: (n) => (done = n), stopped: () => done >= 1 });
		assert.deepEqual([cut.uploaded, cut.errors], [["1.md"], []]);
		assert.deepEqual(contents(remote), { "1.md": "1" });

		const rest = await a.sync();
		assert.deepEqual([rest.uploaded, rest.deletedLocal, rest.deletedRemote], [["2.md", "3.md"], [], []]);
		await b.sync();
		assert.deepEqual(contents(b.vault), contents(a.vault));
	});

	it("keeps at most maxBytesInFlight of file content in memory, and runs a larger file alone", async () => {
		class SlowRemote extends MemoryRemote {
			readonly overlaps: string[][] = [];
			private readonly inFlight = new Set<string>();
			override async get(key: string): Promise<ArrayBuffer> {
				this.inFlight.add(key);
				this.overlaps.push([...this.inFlight].sort());
				await new Promise((resolve) => setTimeout(resolve, 5));
				this.inFlight.delete(key);
				return super.get(key);
			}
		}
		const remote = new SlowRemote();
		const { a, b } = pair(remote);
		a.vault.set("1.md", "1".repeat(60)).set("2.md", "2".repeat(60)).set("3.md", "3".repeat(60));
		a.vault.set("big.md", "b".repeat(150)).set("small.md", "s".repeat(10));
		await a.sync();

		const result = await b.sync({ concurrency: 4, maxBytesInFlight: 100 });
		assert.deepEqual(result.downloaded, ["1.md", "2.md", "3.md", "big.md", "small.md"]);
		const size = (key: string) => remote.files.get(key)!.data.byteLength;
		for (const keys of remote.overlaps) {
			const bytes = keys.reduce((n, k) => n + size(k), 0);
			assert.ok(keys.length === 1 || bytes <= 100, `${keys.join(", ")} were in memory together (${bytes} bytes)`);
		}
		assert.ok(remote.overlaps.some((keys) => keys.length > 1), "small files still transfer in parallel");
	});

	it("saves the history during a long sync, so an interrupted one resumes where it stopped", async () => {
		const { remote, a, b } = pair();
		a.vault.set("1.md", "1").set("2.md", "2").set("3.md", "3");
		await a.sync();

		// A minute passes with every file, so each one is due for a checkpoint.
		let clock = new Date(2026, 11, 1, 15, 0).getTime();
		const checkpoints: SyncState[] = [];
		await b.sync({
			concurrency: 1,
			now: () => new Date(clock),
			onProgress: () => (clock += 60_000),
			checkpoint: async (state) => void checkpoints.push(state),
		});
		assert.deepEqual(Object.keys(checkpoints[0]?.files ?? {}), ["1.md"]);
		assert.deepEqual(checkpoints[0]?.epoch, epochOf(a));

		// The app was killed right after that checkpoint: only 1.md arrived, and only the checkpoint was saved.
		b.state = checkpoints[0]!;
		b.vault.files.delete("2.md");
		b.vault.files.delete("3.md");
		remote.calls.length = 0;
		const resumed = await b.sync();
		assert.deepEqual([resumed.downloaded, resumed.conflicts, resumed.errors], [["2.md", "3.md"], [], []]);
		assert.ok(!remote.calls.includes("get 1.md"), "1.md is not downloaded again");
		assert.deepEqual(contents(b.vault), contents(a.vault));
	});

	it("leaves changes a batching remote has not committed out of the saved history", async () => {
		const remote = new BatchingRemote(2);
		const a = new Device(remote);
		a.vault.set("1.md", "1").set("2.md", "2").set("3.md", "3");
		let clock = new Date(2026, 11, 1, 15, 0).getTime();
		const saved: { files: string[]; epoch: boolean; remote: string[]; marker: boolean }[] = [];
		await a.sync({
			concurrency: 1,
			now: () => new Date(clock),
			onProgress: () => (clock += 60_000),
			checkpoint: async (state) =>
				void saved.push({
					files: Object.keys(state.files).sort(),
					epoch: state.epoch !== undefined,
					remote: Object.keys(contents(remote)),
					marker: remote.files.has(EPOCH_KEY),
				}),
		});
		assert.ok(saved.length > 0, "the sync saved its progress");
		for (const s of saved) {
			assert.deepEqual(s.files.filter((f) => !s.remote.includes(f)), [], "only committed files are in the history");
			assert.ok(!s.epoch || s.marker, "the epoch is recorded only once its marker is committed");
		}
		assert.ok(saved.some((s) => s.files.length > 0), "committed files are saved");
	});

	it("keeps a file named __proto__ in the history", async () => {
		const { remote, a, b } = pair();
		a.vault.set("__proto__", "odd name").set("a.md", "a");
		await a.sync();
		await b.sync();
		for (const d of [a, b]) {
			// Saved as JSON and loaded back, as the plugin does.
			d.state = JSON.parse(JSON.stringify(d.state));
			assert.ok(Object.prototype.hasOwnProperty.call(d.state!.files, "__proto__"), "the file is in the history");
		}
		remote.calls.length = 0;
		assert.deepEqual(await b.sync(), { ...nothing, stateReset: false, remoteReplaced: false });
		assert.deepEqual(remote.calls.filter((c) => c.startsWith("get ")), [], "nothing is downloaded again");
		assert.equal(fromUtf8(b.vault.files.get("__proto__")!.data), "odd name");
	});
});
