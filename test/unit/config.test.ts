import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SETTINGS, diffSettings, mergeSettings, remoteIdentity, validateBackend } from "../../src/config";

test("mergeSettings layers nested backend fields over the defaults", () => {
	const baked = { backend: "s3" as const, s3: { endpoint: "https://garage.example.com", region: "garage", bucket: "vault" } };
	const saved = { s3: { bucket: "phone", prefix: undefined }, intervalMinutes: 1 };
	const s = mergeSettings(baked, saved);
	assert.equal(s.backend, "s3");
	assert.deepEqual(s.s3, { ...DEFAULT_SETTINGS.s3, endpoint: "https://garage.example.com", region: "garage", bucket: "phone" });
	assert.equal(s.intervalMinutes, 1);
	assert.equal(s.webdav.url, "");
	// The defaults themselves are never modified.
	assert.equal(DEFAULT_SETTINGS.s3.bucket, "");
	s.s3.bucket = "changed";
	assert.equal(mergeSettings().s3.bucket, "");
});

test("mergeSettings ignores unknown keys and __proto__", () => {
	const loaded = JSON.parse('{"__proto__":{"polluted":true},"toString":"x","stale":1,"backend":"github"}');
	const s = mergeSettings(loaded);
	assert.equal(s.backend, "github");
	assert.equal(Object.getPrototypeOf(s), Object.prototype);
	assert.equal((s as unknown as Record<string, unknown>).polluted, undefined);
	assert.ok(!Object.keys(s).includes("toString"));
	assert.ok(!Object.keys(s).includes("stale"));
	assert.equal(mergeSettings(null, undefined).backend, DEFAULT_SETTINGS.backend);
});

test("diffSettings keeps what differs from the baked base, and merging it back restores the settings", () => {
	const baked = mergeSettings({ backend: "s3", s3: { endpoint: "https://garage.example.com", bucket: "vault" } });
	const current = mergeSettings(baked, { s3: { bucket: "other" }, syncConfigDir: true, excludePatterns: "Private/" });
	const diff = diffSettings(current, baked);
	assert.deepEqual(diff, { s3: { bucket: "other" }, syncConfigDir: true, excludePatterns: "Private/" });
	assert.deepEqual(mergeSettings(baked, diff), current);
	assert.deepEqual(diffSettings(baked, baked), {});
});

test("remoteIdentity ignores cosmetic slashes but not the location", () => {
	const a = mergeSettings({ backend: "s3", s3: { endpoint: "https://g.example.com/", bucket: "vault", prefix: "/phone/" } });
	const b = mergeSettings({ backend: "s3", s3: { endpoint: "https://g.example.com", bucket: "vault", prefix: "phone" } });
	const c = mergeSettings({ backend: "s3", s3: { endpoint: "https://g.example.com", bucket: "vault", prefix: "laptop" } });
	assert.equal(remoteIdentity(a), remoteIdentity(b));
	assert.notEqual(remoteIdentity(b), remoteIdentity(c));
	// Credentials are not part of the identity: rotating a key keeps the sync history.
	const rotated = mergeSettings(b, { s3: { accessKeyId: "new", secretAccessKey: "new" } });
	assert.equal(remoteIdentity(rotated), remoteIdentity(b));
});

test("validateBackend names the missing fields", () => {
	assert.equal(validateBackend(mergeSettings()), "Missing URL");
	assert.equal(
		validateBackend(mergeSettings({ backend: "s3", s3: { endpoint: "https://g", bucket: "v" } })),
		"Missing access key ID, secret access key",
	);
	assert.equal(validateBackend(mergeSettings({ backend: "couchdb", couchdb: { url: "https://c" } })), null);
	assert.equal(validateBackend(mergeSettings({ backend: "github", github: { token: "t", owner: "o", repo: "r" } })), null);
});
