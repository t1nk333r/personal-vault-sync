import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeSettings } from "../../src/config";
import { bakedSecretsIn, parseDotEnv, secretsBanner, settingsFromEnv, settingsToEnv } from "../../src/env";
import type { SetupConfig } from "../../src/setup-uri";

test("parseDotEnv: comments, export, quotes and escapes", () => {
	const env = parseDotEnv(
		[
			"\uFEFF# comment",
			"PLAIN=value",
			"export EXPORTED = spaced value  ",
			"TRAILING=abc # a comment",
			"HASH=abc#not-a-comment",
			"SINGLE='literal \\n # kept'",
			'DOUBLE="tab\\there \\"quoted\\" C:\\\\"',
			'MULTI="line one',
			'line two"',
			"EMPTY=",
			"not a variable",
			"1BAD=x",
		].join("\r\n"),
	);
	assert.deepEqual(env, {
		PLAIN: "value",
		EXPORTED: "spaced value",
		TRAILING: "abc",
		HASH: "abc#not-a-comment",
		SINGLE: "literal \\n # kept",
		DOUBLE: 'tab\there "quoted" C:\\',
		MULTI: "line one\nline two",
		EMPTY: "",
	});
});

test("settingsFromEnv infers the backend and flags secrets", () => {
	const { settings, warnings, secrets } = settingsFromEnv({
		S3_ENDPOINT: "https://garage.example.com",
		S3_REGION: "garage",
		S3_BUCKET: "vault",
		S3_ACCESS_KEY_ID: "GK1",
		S3_SECRET_ACCESS_KEY: "secret",
		S3_PATH_STYLE: "yes",
		SYNC_ON_RESUME: "off",
		SYNC_INTERVAL_MINUTES: "0",
		WEBDAV_URL: "",
	});
	assert.deepEqual(warnings, []);
	assert.deepEqual(secrets, ["S3_SECRET_ACCESS_KEY"]);
	assert.deepEqual(settings, {
		backend: "s3",
		s3: {
			endpoint: "https://garage.example.com",
			region: "garage",
			bucket: "vault",
			accessKeyId: "GK1",
			secretAccessKey: "secret",
			pathStyle: true,
		},
		syncOnResume: false,
		intervalMinutes: 0,
	});
});

test("settingsFromEnv warns instead of guessing", () => {
	const { settings, warnings } = settingsFromEnv({
		WEBDAV_URL: "https://dav.example.com",
		COUCHDB_URL: "https://couch.example.com",
		S3_PATH_STYLE: "maybe",
		SYNC_MAX_FILE_SIZE_MB: "-1",
		SYNC_ON_STARTUP: "2",
		S3_BUKET: "typo",
		HOME: "/Users/me",
	});
	assert.equal(settings.backend, undefined);
	assert.deepEqual(warnings.sort(), [
		"S3_PATH_STYLE=maybe is not true/false",
		"SYNC_MAX_FILE_SIZE_MB=-1 is not a number",
		"SYNC_ON_STARTUP=2 is not true/false",
		"Several backends are configured; set SYNC_BACKEND to one of webdav, couchdb",
		"Unknown setting S3_BUKET (ignored)",
	]);
	assert.deepEqual(settingsFromEnv({ SYNC_BACKEND: "FTP" }).warnings, ["SYNC_BACKEND=FTP is not one of webdav, s3, github, couchdb"]);
	assert.equal(settingsFromEnv({ SYNC_BACKEND: " GitHub ", WEBDAV_URL: "x", COUCHDB_URL: "y" }).settings.backend, "github");
});

test("settingsFromEnv caps timer options at what a timer can wait", () => {
	const { settings, warnings } = settingsFromEnv({ SYNC_INTERVAL_MINUTES: "99999999", SYNC_DELETE_SAFETY_LIMIT: "100000" });
	assert.equal(settings.intervalMinutes, 35791);
	assert.equal(settings.deleteSafetyLimit, 100000);
	assert.deepEqual(warnings, ["SYNC_INTERVAL_MINUTES=99999999 is more than 35791; using 35791"]);
});

test("settingsToEnv round-trips through parseDotEnv and settingsFromEnv", () => {
	const config: SetupConfig = {
		backend: "s3",
		s3: {
			endpoint: "https://garage.example.com",
			region: "garage",
			bucket: "vault",
			accessKeyId: "GK1",
			secretAccessKey: 'p@ss "word" with \\ and # and = signs',
			prefix: "phone vault/",
			pathStyle: false,
		},
		excludePatterns: "Private/\n*.mp4\n# comment",
		syncConfigDir: true,
		maxFileSizeMB: 50,
	};
	const text = settingsToEnv(config);
	assert.match(text, /^# Personal Vault Sync/);
	assert.match(text, /^SYNC_BACKEND=s3$/m);
	assert.match(text, /^S3_ENDPOINT=https:\/\/garage\.example\.com$/m);
	assert.doesNotMatch(text, /SYNC_MAX_FILE_SIZE_MB/, "defaults are left out");
	const back = settingsFromEnv(parseDotEnv(text));
	assert.deepEqual(back.warnings, []);
	assert.deepEqual(mergeSettings(back.settings), mergeSettings(config));
});

test("settingsToEnv writes only the active backend", () => {
	const text = settingsToEnv({ backend: "webdav", webdav: { url: "https://dav.example.com" }, couchdb: { url: "https://couch" } });
	assert.match(text, /WEBDAV_URL=/);
	assert.doesNotMatch(text, /COUCHDB_URL/);
});

test("the secrets banner names what a built main.js contains", () => {
	const built = `${secretsBanner(["S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"])}\n"use strict";\n`;
	assert.deepEqual(bakedSecretsIn(built), ["S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"]);
	assert.deepEqual(bakedSecretsIn(secretsBanner(["GITHUB_TOKEN"])), ["GITHUB_TOKEN"]);
	assert.deepEqual(bakedSecretsIn('"use strict";\n// This build of Personal Vault Sync contains baked credentials: X'), []);
});
