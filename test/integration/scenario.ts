// The same two-device story, run against every real backend: both phones must end up with identical files.

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { createBackend, type Backend } from "../../src/backends";
import { EPOCH_KEY } from "../../src/engine";
import { mergeSettings, type Settings } from "../../src/config";
import { Device } from "../helpers/fakes";
import { nodeHttp, nodeParseXml } from "../helpers/node-http";

export interface Server {
	settings: Partial<Settings>;
	stop(): void;
}

const CONFLICT = " (conflict 2026-12-01 153012)";
const TRICKY = [
	"Names/Spaces and #hash & 100% + plus's (1).md",
	"Names/Ünïcödé café 日本語.md",
	"Names/[brackets] {braces} ~tilde=equals,comma;semi@at.md",
	// Sorts after "\ufff0" by UTF-8 bytes: CouchDB's _all_docs range once missed it.
	"🗂️ Archive/x.md",
];

function backendFor(settings: Settings, label: string): Backend {
	return createBackend(settings, nodeHttp, nodeParseXml, label);
}

function sha(data: Uint8Array | ArrayBuffer): string {
	return createHash("sha256").update(new Uint8Array(data)).digest("hex").slice(0, 16);
}

function setBytes(device: Device, path: string, data: Uint8Array): void {
	device.vault.files.set(path, { data, mtime: device.vault.tick() });
}

function vaultDigest(device: Device): Record<string, string> {
	return Object.fromEntries([...device.vault.files].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, f]) => [k, sha(f.data)]));
}

/** What a third device would download right now. */
async function remoteDigest(backend: Backend): Promise<Record<string, string>> {
	const entries = [...(await backend.list())].filter(([key]) => key !== EPOCH_KEY).sort(([a], [b]) => (a < b ? -1 : 1));
	const out: Record<string, string> = {};
	for (const [key, entry] of entries) out[key] = sha(await backend.get(key, entry));
	return out;
}

function quiet(result: Awaited<ReturnType<Device["sync"]>>): void {
	assert.deepEqual(result.errors, []);
	assert.deepEqual(
		[result.uploaded, result.downloaded, result.deletedLocal, result.deletedRemote, result.conflicts],
		[[], [], [], [], []],
		"a sync with no changes on either side must do nothing",
	);
}

export function describeBackend(name: string, start: () => Promise<Server>, skip: string | false = false): void {
	describe(name, { skip }, () => {
		let server: Server;
		let settings: Settings;
		let a: Device;
		let b: Device;
		let probe: Backend;

		const converged = async () => {
			const expected = vaultDigest(a);
			assert.deepEqual(vaultDigest(b), expected, "both devices hold the same files");
			assert.deepEqual(await remoteDigest(probe), expected, "the remote holds the same files");
		};

		before(async () => {
			server = await start();
			settings = mergeSettings(server.settings);
			const options = { remoteId: `${name}|integration`, maxFileSize: 16 * 1024 * 1024 };
			a = new Device(backendFor(settings, "Device A"), options);
			b = new Device(backendFor(settings, "Device B"), options);
			probe = backendFor(settings, "Probe");
		});

		after(() => server?.stop());

		it("connects", async () => {
			assert.match(await probe.test(), /\S/);
		});

		it("copies a first vault to a second device byte for byte", async () => {
			a.vault.set("Welcome.md", "# Hello\n").set("Daily/2026/2026-12-01.md", "- [ ] sync phones\n").set("Empty.md", "");
			for (const path of TRICKY) a.vault.set(path, `content of ${path}`);
			setBytes(a, "Attachments/every byte.bin", Uint8Array.from({ length: 1024 }, (_, i) => i % 256));
			setBytes(a, "Attachments/photo.jpg", new Uint8Array(randomBytes(3 * 1024 * 1024)));

			const first = await a.sync();
			assert.deepEqual(first.errors, []);
			assert.equal(first.uploaded.length, a.vault.files.size);

			const onB = await b.sync();
			assert.deepEqual(onB.errors, []);
			assert.equal(onB.downloaded.length, a.vault.files.size);
			await converged();
		});

		it("does nothing when nothing changed (revs read back match the listing)", async () => {
			quiet(await a.sync());
			quiet(await b.sync());
		});

		it("carries edits, new folders and deletes both ways", async () => {
			a.vault.set("Welcome.md", "# Hello again\n");
			a.vault.files.delete("Empty.md");
			b.vault.files.delete("Daily/2026/2026-12-01.md");
			b.vault.set("Projects/New/idea.md", "from B");

			const onA = await a.sync();
			assert.deepEqual([onA.uploaded, onA.deletedRemote, onA.errors], [["Welcome.md"], ["Empty.md"], []]);
			const onB = await b.sync();
			assert.deepEqual(onB.errors, []);
			assert.deepEqual(onB.downloaded, ["Welcome.md"]);
			assert.deepEqual(onB.deletedLocal, ["Empty.md"]);
			assert.deepEqual(onB.uploaded, ["Projects/New/idea.md"]);
			assert.deepEqual(onB.deletedRemote, ["Daily/2026/2026-12-01.md"]);
			const back = await a.sync();
			assert.deepEqual([back.downloaded, back.deletedLocal, back.errors], [["Projects/New/idea.md"], ["Daily/2026/2026-12-01.md"], []]);
			await converged();
			quiet(await b.sync());
		});

		it("keeps both versions when the same note is edited on two devices", async () => {
			a.vault.set(TRICKY[1], "edited on A");
			b.vault.set(TRICKY[1], "edited on B");
			assert.deepEqual((await a.sync()).uploaded, [TRICKY[1]]);
			const onB = await b.sync();
			assert.deepEqual([onB.conflicts, onB.errors], [[TRICKY[1]], []]);
			await a.sync();
			const copy = TRICKY[1].replace(/\.md$/, `${CONFLICT}.md`);
			assert.equal(a.vault.text(TRICKY[1]), "edited on B");
			assert.equal(a.vault.text(copy), "edited on A");
			await converged();
		});

		it("re-creates a file at a path that was deleted earlier", async () => {
			a.vault.files.delete("Welcome.md");
			await a.sync();
			assert.deepEqual((await b.sync()).deletedLocal, ["Welcome.md"]);
			b.vault.set("Welcome.md", "# Back again\n");
			const onB = await b.sync();
			assert.deepEqual([onB.uploaded, onB.errors], [["Welcome.md"], []]);
			assert.deepEqual((await a.sync()).downloaded, ["Welcome.md"]);
			assert.equal(a.vault.text("Welcome.md"), "# Back again\n");
			await converged();
		});

		it("a new device merges with an existing remote without deleting anything", async () => {
			const c = new Device(backendFor(settings, "Device C"), { remoteId: `${name}|integration`, maxFileSize: 16 * 1024 * 1024 });
			c.vault.set("Welcome.md", "# Back again\n").set("Only on C.md", "C");
			const onC = await c.sync();
			assert.equal(onC.stateReset, true);
			assert.deepEqual([onC.uploaded, onC.deletedLocal, onC.deletedRemote, onC.conflicts, onC.errors], [["Only on C.md"], [], [], [], []]);
			assert.ok(onC.downloaded.includes("Projects/New/idea.md"));
			assert.equal(c.vault.text("Only on C.md"), "C");
			assert.deepEqual(new Set(Object.keys(vaultDigest(c))), new Set([...Object.keys(vaultDigest(a)), "Only on C.md"]));
			assert.equal(c.vault.text(TRICKY[0]), `content of ${TRICKY[0]}`);
		});
	});
}
