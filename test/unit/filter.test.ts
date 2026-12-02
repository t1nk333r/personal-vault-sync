import assert from "node:assert/strict";
import { test } from "node:test";
import { excludeWarning, makePathFilter } from "../../src/filter";

const base = { configDir: ".obsidian", syncConfigDir: false, excludePatterns: "", pluginId: "personal-vault-sync" };

test("notes and attachments sync; junk and hidden files do not", () => {
	const include = makePathFilter(base);
	for (const p of ["Note.md", "Folder/Sub/Note.md", "Attachments/photo.jpg", "Folder/notes.v2.md"]) {
		assert.ok(include(p), p);
	}
	for (const p of [
		"",
		".DS_Store",
		"Folder/.DS_Store",
		"Thumbs.db",
		"desktop.ini",
		"node_modules/pkg/index.js",
		"tools/node_modules/x.js",
		".git/HEAD",
		".trash/old.md",
		".hidden.md",
		"Folder/.secret/a.md",
		".obsidian/app.json",
	]) {
		assert.ok(!include(p), p);
	}
});

test("the config folder syncs when enabled, minus device files and this plugin", () => {
	const include = makePathFilter({ ...base, syncConfigDir: true });
	for (const p of [
		".obsidian/app.json",
		".obsidian/hotkeys.json",
		".obsidian/community-plugins.json",
		".obsidian/plugins/dataview/main.js",
		".obsidian/themes/Minimal/theme.css",
		".obsidian/snippets/wide.css",
	]) {
		assert.ok(include(p), p);
	}
	for (const p of [
		".obsidian/workspace.json",
		".obsidian/workspace-mobile.json",
		".obsidian/cache/x",
		".obsidian/plugins/personal-vault-sync/data.json",
		".obsidian/plugins/personal-vault-sync/sync-state.json",
		".obsidian/plugins/personal-vault-sync/main.js",
		".obsidian/plugins/dataview/.git/HEAD",
		".obsidian/.DS_Store",
		".other-config/app.json",
		"Notes/.obsidian/app.json",
	]) {
		assert.ok(!include(p), p);
	}
	// Only the top-level workspace file is device-specific.
	assert.ok(include(".obsidian/plugins/dataview/workspace.json"));
	// A plugin whose id merely starts with this one's id is a different plugin.
	assert.ok(include(".obsidian/plugins/personal-vault-sync-extra/main.js"));
});

test("a custom config folder name is honoured", () => {
	const include = makePathFilter({ ...base, configDir: ".config-mobile/", syncConfigDir: true });
	assert.ok(include(".config-mobile/app.json"));
	assert.ok(!include(".obsidian/app.json"));
	assert.ok(!include(".config-mobile/plugins/personal-vault-sync/data.json"));
});

test("user patterns exclude paths, one per line", () => {
	const include = makePathFilter({ ...base, syncConfigDir: true, excludePatterns: "Private/\r\n*.mp4\n\n# comment\n.obsidian/plugins/" });
	assert.ok(!include("Private/diary.md"));
	assert.ok(!include("Media/clip.mp4"));
	assert.ok(!include(".obsidian/plugins/dataview/main.js"));
	assert.ok(include(".obsidian/app.json"));
	assert.ok(include("Public/Private.md"));
	assert.ok(include("# comment"));
});

test("Finder's folder icon file stays local; files merely named Icon sync", () => {
	const include = makePathFilter(base);
	// macOS writes "Icon\r" into folders with a custom icon; Windows and Android cannot create that name.
	assert.ok(!include("Icon\r"));
	assert.ok(!include("Folder/Icon\r"));
	assert.ok(include("Icon"));
	assert.ok(include("Folder/Icon.md"));
	assert.ok(include("Icon\r.md"));
});

test("exclude lines that mean something else in .gitignore get a warning", () => {
	assert.equal(excludeWarning("Private/\n*.mp4\n[Dd]rafts/\n# a comment"), "");
	const warning = excludeWarning("*.pdf\r\n!keep.pdf\nWork\\Private");
	assert.match(warning, /Check: !keep\.pdf, Work\\Private$/);
});
