import assert from "node:assert/strict";
import { test } from "node:test";
import { OwnWrites } from "../../src/own-writes";

test("a sync's own writes and deletions are recognised, edits made meanwhile are not", () => {
	const own = new OwnWrites();
	own.wrote("Notes/a.md", 100);
	own.deleted("Old/b.md");

	assert.equal(own.includes({ kind: "modify", path: "Notes/a.md", folder: false, mtime: 100 }), true);
	assert.equal(own.includes({ kind: "create", path: "Notes/a.md", folder: false, mtime: 100 }), true);
	assert.equal(own.includes({ kind: "modify", path: "Notes/a.md", folder: false, mtime: 101 }), false, "edited after the sync wrote it");
	assert.equal(own.includes({ kind: "modify", path: "Notes/other.md", folder: false, mtime: 100 }), false);
	assert.equal(own.includes({ kind: "delete", path: "Old/b.md", folder: false }), true);
	assert.equal(own.includes({ kind: "delete", path: "Notes/a.md", folder: false }), false, "the sync wrote it, the user deleted it");

	assert.equal(own.includes({ kind: "create", path: "Notes", folder: true }), true, "folder made for a download");
	assert.equal(own.includes({ kind: "delete", path: "Old", folder: true }), true, "emptied folder removed after a deletion");
	assert.equal(own.includes({ kind: "create", path: "Note", folder: true }), false);
	assert.equal(own.includes({ kind: "rename", path: "Notes/a.md", folder: false, mtime: 100 }), false);
});

test("the latest of a write and a deletion of the same path wins", () => {
	const own = new OwnWrites();
	own.wrote("a.md", 1);
	own.deleted("a.md");
	assert.equal(own.includes({ kind: "modify", path: "a.md", folder: false, mtime: 1 }), false);
	assert.equal(own.includes({ kind: "delete", path: "a.md", folder: false }), true);
	own.wrote("a.md", 2);
	assert.equal(own.includes({ kind: "delete", path: "a.md", folder: false }), false);
	assert.equal(own.includes({ kind: "create", path: "a.md", folder: false, mtime: 2 }), true);
});
