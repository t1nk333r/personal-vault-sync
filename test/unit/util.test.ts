import assert from "node:assert/strict";
import { test } from "node:test";
import {
	ancestorDirs,
	base64Decode,
	base64Encode,
	base64UrlDecode,
	base64UrlEncode,
	compileGlobs,
	conflictPath,
	encodePath,
	encodeSegment,
	fromUtf8,
	hasDotSegment,
	normalizeKey,
	removeEmptyDirs,
	runPool,
	unsupportedGlobs,
	utf8,
} from "../../src/util";

test("normalizeKey", () => {
	assert.equal(normalizeKey("/Notes//Daily\\2026.md/"), "Notes/Daily/2026.md");
	// macOS and some servers hand back decomposed names; both must be the same key.
	assert.equal(normalizeKey("Cafe\u0301.md"), "Caf\u00e9.md");
	// A screenshot saved by macOS ("... at 10.00.00\u202FAM.png"): the vault stores it with a plain space.
	assert.equal(normalizeKey("Shot at 10.00.00\u202FAM.png"), "Shot at 10.00.00 AM.png");
	assert.equal(normalizeKey("a\u00A0b.md"), "a b.md");
});

test("compileGlobs: names without a slash match anywhere", () => {
	const m = compileGlobs(["*.mp4", "Private"]);
	assert.ok(m("clip.mp4"));
	assert.ok(m("Media/2026/clip.mp4"));
	assert.ok(m("Private"));
	assert.ok(m("Private/diary.md"));
	assert.ok(m("Work/Private/notes.md"));
	assert.ok(!m("clip.mp4.md"));
	assert.ok(!m("PrivateNotes.md"));
});

test("compileGlobs: a slash anchors to the vault root", () => {
	const m = compileGlobs(["/Archive/", "/Inbox/*.tmp", "Attachments/**/*.pdf"]);
	assert.ok(m("Archive/old.md"));
	assert.ok(m("Archive/2020/old.md"));
	assert.ok(!m("Work/Archive/old.md"));
	// As in .gitignore, a trailing slash alone does not anchor: "Archive/" is any folder named Archive.
	assert.ok(compileGlobs(["Archive/"])("Work/Archive/old.md"));
	assert.ok(!compileGlobs(["Archive/"])("Archive.md"));
	assert.ok(m("Inbox/a.tmp"));
	assert.ok(!m("Inbox/sub/a.tmp"));
	assert.ok(m("Attachments/a.pdf"));
	assert.ok(m("Attachments/x/y/a.pdf"));
	assert.ok(!m("Other/Attachments/a.pdf"));
});

test("compileGlobs: ?, comments, blanks and regex characters", () => {
	const m = compileGlobs(["# a comment", "", "  ", "draft?.md", "a+b (1).md"]);
	assert.ok(m("draft1.md"));
	assert.ok(!m("draft12.md"));
	assert.ok(!m("draft/.md"));
	assert.ok(m("a+b (1).md"));
	assert.ok(!m("aab (1).md"));
	assert.ok(!m("# a comment"));
	assert.ok(!compileGlobs([])("anything.md"));
});

test("compileGlobs: [...] classes, never across a folder", () => {
	const m = compileGlobs(["[Pp]rivate/", "draft[0-9].md", "x[!a-c].md", "y[^a].md", "[]]z.md"]);
	assert.ok(m("Private/diary.md"));
	assert.ok(m("Work/private/diary.md"));
	assert.ok(!m("Xrivate/diary.md"));
	assert.ok(m("draft7.md"));
	assert.ok(!m("draftx.md"));
	assert.ok(m("xd.md"));
	assert.ok(!m("xb.md"));
	assert.ok(!m("x/.md"), "a negated class does not match /");
	assert.ok(m("yb.md") && !m("ya.md"));
	assert.ok(m("]z.md"));
	assert.ok(!compileGlobs(["a[/]b"])("a/b"), "a class never matches /");
	// No closing bracket, or a reversed range: the brackets are plain characters.
	assert.ok(compileGlobs(["[draft.md"])("[draft.md"));
	assert.ok(compileGlobs(["[z-a].md"])("[z-a].md"));
	// ? and a class take one whole character, even outside the Basic Multilingual Plane.
	assert.ok(compileGlobs(["?.md"])("😀.md"));
	assert.ok(compileGlobs(["[😀😁].md"])("😁.md"));
});

test("compileGlobs: a pattern typed decomposed matches the composed path", () => {
	// macOS input often arrives as NFD; vault paths are compared in NFC (normalizeKey).
	const nfd = "Re\u0301sume\u0301/";
	assert.ok(compileGlobs([nfd])(normalizeKey("R\u00e9sum\u00e9/cv.md")));
	assert.ok(compileGlobs(["Shot\u00A0*.png"])(normalizeKey("Shot\u00A0at 10.png")));
});

test("unsupportedGlobs flags .gitignore negation and escapes, not comments", () => {
	assert.deepEqual(unsupportedGlobs(["*.pdf", "!keep.pdf", "\\#todo.md", "# C:\\notes", "Private/"]), ["!keep.pdf", "\\#todo.md"]);
});

test("conflictPath", () => {
	const when = new Date(2026, 11, 1, 15, 30, 12);
	assert.equal(conflictPath("Notes/Plan.md", when), "Notes/Plan (conflict 2026-12-01 153012).md");
	assert.equal(conflictPath("Plan.md", when, 1), "Plan (conflict 2026-12-01 153012 2).md");
	assert.equal(conflictPath("a.b/README", when), "a.b/README (conflict 2026-12-01 153012)");
	assert.equal(conflictPath(".obsidian/.hotkeys", when), ".obsidian/.hotkeys (conflict 2026-12-01 153012)");
	assert.equal(conflictPath("x.tar.gz", when), "x.tar (conflict 2026-12-01 153012).gz");
});

test("conflictPath shortens names that would pass 255 bytes, without splitting a character", () => {
	const when = new Date(2026, 11, 1, 15, 30, 12);
	const bytes = (s: string) => utf8(s).byteLength;
	const name = (p: string) => p.slice(p.lastIndexOf("/") + 1);
	// 76 CJK characters are 228 bytes: a valid name that the suffix would push past the limit.
	for (const original of ["Notes/" + "記".repeat(76) + ".md", "😀".repeat(63) + ".md", "a." + "x".repeat(252)]) {
		for (const attempt of [0, 9]) {
			const copy = conflictPath(original, when, attempt);
			assert.ok(bytes(name(copy)) <= 255, `${bytes(name(copy))} bytes`);
			assert.equal(fromUtf8(utf8(copy)), copy, "no character is cut in half");
			assert.match(copy, attempt ? / \(conflict 2026-12-01 153012 10\)/ : / \(conflict 2026-12-01 153012\)/);
		}
	}
	assert.equal(conflictPath("記".repeat(76) + ".md", when), "記".repeat(74) + " (conflict 2026-12-01 153012).md");
	assert.ok(conflictPath("Notes/" + "記".repeat(76) + ".md", when).startsWith("Notes/記"));
});

test("encodeSegment and encodePath follow RFC 3986", () => {
	assert.equal(encodeSegment("It's (done)!*"), "It%27s%20%28done%29%21%2A");
	assert.equal(encodeSegment("a/b"), "a%2Fb");
	assert.equal(encodePath("Notes/\u00dcn\u00ef c\u00f6d\u00e9 #1.md"), "Notes/%C3%9Cn%C3%AF%20c%C3%B6d%C3%A9%20%231.md");
});

test("hasDotSegment finds folders named . or .., not dots in names", () => {
	for (const p of [".", "..", "./a.md", "a/../b.md", "a/.", "notes/.."]) assert.ok(hasDotSegment(p), p);
	for (const p of ["", "a.md", ".obsidian/app.json", "...md", "a/..b/c.md", "x./y"]) assert.ok(!hasDotSegment(p), p);
});

test("ancestorDirs", () => {
	assert.deepEqual(ancestorDirs("a/b/c.md"), ["a", "a/b"]);
	assert.deepEqual(ancestorDirs("c.md"), []);
});

test("base64url round-trips every byte value without padding", () => {
	const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
	for (let n = 0; n <= 5; n++) {
		const slice = bytes.slice(0, 250 + n);
		const encoded = base64UrlEncode(slice);
		assert.match(encoded, /^[A-Za-z0-9_-]*$/);
		assert.deepEqual(base64UrlDecode(encoded), slice);
	}
});

test("base64 encodes files of any size the way Node does", () => {
	// Lengths around the encoder's pieces: a piece that is not a multiple of 3 bytes would pad in the middle.
	for (const length of [0, 1, 2, 3, 3 * 0x2000 - 1, 3 * 0x2000, 3 * 0x2000 + 1, 2 * 3 * 0x2000 + 2, 1_000_000]) {
		const bytes = Uint8Array.from({ length }, (_, i) => (i * 7 + (i >> 8)) & 0xff);
		const encoded = base64Encode(bytes);
		assert.equal(encoded, Buffer.from(bytes).toString("base64"), `${length} bytes`);
		assert.deepEqual(base64Decode(encoded), bytes);
	}
});

test("runPool keeps at most `limit` tasks in flight and runs them all", async () => {
	let inFlight = 0;
	let peak = 0;
	const done: number[] = [];
	await runPool([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
		peak = Math.max(peak, ++inFlight);
		await new Promise((r) => setTimeout(r, 5));
		done.push(n);
		inFlight--;
	});
	assert.equal(peak, 3);
	assert.deepEqual(done.sort(), [1, 2, 3, 4, 5, 6, 7]);
});

/** A disk with the given files; folders exist where files imply them or are listed explicitly. */
function disk(files: string[], extraDirs: string[] = []) {
	const removed: string[] = [];
	const live = new Set(files);
	const dirs = new Set(extraDirs);
	for (const f of files) for (let d = f.slice(0, f.lastIndexOf("/")); d; d = d.slice(0, Math.max(0, d.lastIndexOf("/")))) dirs.add(d);
	const childrenOf = (dir: string, of: Set<string>) => [...of].filter((p) => p.startsWith(dir + "/") && !p.slice(dir.length + 1).includes("/"));
	return {
		removed,
		adapter: {
			async list(dir: string) {
				return { files: childrenOf(dir, live), folders: childrenOf(dir, dirs) };
			},
			async rmdir(dir: string, recursive: boolean) {
				assert.equal(recursive, false);
				// Mobile adapters delete recursively whatever they are told, so a non-empty rmdir loses data.
				assert.deepEqual([...childrenOf(dir, live), ...childrenOf(dir, dirs)], [], `${dir} is not empty`);
				dirs.delete(dir);
				removed.push(dir);
			},
		},
	};
}

test("removeEmptyDirs removes the emptied folder and its empty parents", async () => {
	const d = disk(["Keep/other.md"], ["Keep/Old/Deeper/Deepest"]);
	await removeEmptyDirs(d.adapter, "Keep/Old/Deeper/Deepest");
	assert.deepEqual(d.removed, ["Keep/Old/Deeper/Deepest", "Keep/Old/Deeper", "Keep/Old"]);
});

test("removeEmptyDirs keeps folders that hold only hidden entries", async () => {
	// The vault index never shows dot-entries, so a folder holding a .git checkout looks empty to it.
	const d = disk(["Code/repo/.git/HEAD", "Photos/.DS_Store"]);
	await removeEmptyDirs(d.adapter, "Code/repo");
	await removeEmptyDirs(d.adapter, "Photos");
	assert.deepEqual(d.removed, []);
});
