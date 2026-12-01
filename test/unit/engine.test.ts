import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SyncAbort } from "../../src/engine";
import { BatchingRemote, contents, Device, MemoryRemote } from "../helpers/fakes";

/** Two devices sharing one remote. */
function pair(remote = new MemoryRemote()) {
	return { remote, a: new Device(remote), b: new Device(remote) };
}

const nothing = { uploaded: [], downloaded: [], deletedLocal: [], deletedRemote: [], conflicts: [], skipped: [], errors: [] };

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
		assert.deepEqual({ ...second, stateReset: undefined }, { ...nothing, stateReset: undefined });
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
		assert.ok(!remote.calls.some((c) => c.startsWith("put")));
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
		assert.equal(remote.files.size, 2);

		a.state = null;
		assert.deepEqual((await a.sync()).downloaded, ["a.md", "b.md"]);
	});

	it("enforces the deletion safety limit unless forced", async () => {
		const remote = new MemoryRemote();
		const a = new Device(remote, { deleteSafetyLimit: 3 });
		for (let i = 0; i < 6; i++) a.vault.set(`n${i}.md`, `note ${i}`);
		await a.sync();
		for (let i = 0; i < 5; i++) a.vault.files.delete(`n${i}.md`);

		await assert.rejects(a.sync(), /would delete 5 files \(0 on this device, 5 on the remote\)/);
		assert.equal(remote.files.size, 6);

		const forced = await a.sync({ force: true });
		assert.equal(forced.deletedRemote.length, 5);
		assert.deepEqual([...remote.files.keys()], ["n5.md"]);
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
		remote.failFlush = true;

		const failed = await a.sync();
		assert.deepEqual(failed.errors, [{ path: "(remote commit)", message: "commit rejected" }]);
		assert.deepEqual(failed.uploaded, []);
		assert.deepEqual(failed.downloaded, ["from-remote.md"]);
		assert.deepEqual(Object.keys(a.state!.files), ["from-remote.md"]);
		assert.deepEqual([...remote.files.keys()], ["from-remote.md"]);

		remote.failFlush = false;
		const retried = await a.sync();
		assert.deepEqual(retried.uploaded, ["a.md", "b.md"]);
		assert.deepEqual(contents(remote), contents(a.vault));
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

	it("reports progress for every action", async () => {
		const { a } = pair();
		a.vault.set("1.md", "1").set("2.md", "2").set("3.md", "3");
		const seen: string[] = [];
		await a.sync({ onProgress: (done, total) => seen.push(`${done}/${total}`) });
		assert.deepEqual(seen, ["1/3", "2/3", "3/3"]);
	});
});
