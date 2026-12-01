import assert from "node:assert/strict";
import { test } from "node:test";
import {
	ancestorDirs,
	base64UrlDecode,
	base64UrlEncode,
	compileGlobs,
	conflictPath,
	encodePath,
	encodeSegment,
	normalizeKey,
	runPool,
} from "../../src/util";

test("normalizeKey", () => {
	assert.equal(normalizeKey("/Notes//Daily\\2026.md/"), "Notes/Daily/2026.md");
	// macOS and some servers hand back decomposed names; both must be the same key.
	assert.equal(normalizeKey("Cafe\u0301.md"), "Caf\u00e9.md");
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

test("conflictPath", () => {
	const when = new Date(2026, 11, 1, 15, 30, 12);
	assert.equal(conflictPath("Notes/Plan.md", when), "Notes/Plan (conflict 2026-12-01 153012).md");
	assert.equal(conflictPath("Plan.md", when, 1), "Plan (conflict 2026-12-01 153012 2).md");
	assert.equal(conflictPath("a.b/README", when), "a.b/README (conflict 2026-12-01 153012)");
	assert.equal(conflictPath(".obsidian/.hotkeys", when), ".obsidian/.hotkeys (conflict 2026-12-01 153012)");
	assert.equal(conflictPath("x.tar.gz", when), "x.tar (conflict 2026-12-01 153012).gz");
});

test("encodeSegment and encodePath follow RFC 3986", () => {
	assert.equal(encodeSegment("It's (done)!*"), "It%27s%20%28done%29%21%2A");
	assert.equal(encodeSegment("a/b"), "a%2Fb");
	assert.equal(encodePath("Notes/\u00dcn\u00ef c\u00f6d\u00e9 #1.md"), "Notes/%C3%9Cn%C3%AF%20c%C3%B6d%C3%A9%20%231.md");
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
