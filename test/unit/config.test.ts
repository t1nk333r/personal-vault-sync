import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKEND_FIELDS, cloneSettings, DEFAULT_SETTINGS, diffSettings, enteredValue, mergeSettings, remoteIdentity, remoteTarget, s3Location, serverUrl, validateBackend } from "../../src/config";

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

test("settings load and copy where structuredClone is missing (iOS before 15.4)", () => {
	const g = globalThis as { structuredClone?: unknown };
	const saved = g.structuredClone;
	delete g.structuredClone;
	try {
		const s = mergeSettings({ backend: "webdav", webdav: { url: "https://dav.example.com/vault" } });
		assert.equal(s.webdav.url, "https://dav.example.com/vault");
		const copy = cloneSettings(s);
		copy.webdav.url = "changed";
		assert.equal(s.webdav.url, "https://dav.example.com/vault");
		assert.deepEqual(copy, { ...s, webdav: { ...s.webdav, url: "changed" } });
	} finally {
		g.structuredClone = saved;
	}
});

test("passwords keep leading and trailing spaces; addresses and tokens lose them", () => {
	const field = (kind: keyof typeof BACKEND_FIELDS, key: string) => BACKEND_FIELDS[kind].find((f) => f.key === key)!;
	for (const kind of ["webdav", "couchdb"] as const) assert.equal(enteredValue(field(kind, "password"), " pass word "), " pass word ");
	assert.equal(enteredValue(field("webdav", "url"), " https://dav.example.com/vault\n"), "https://dav.example.com/vault");
	assert.equal(enteredValue(field("github", "token"), "github_pat_x\n"), "github_pat_x");
	assert.equal(enteredValue(field("s3", "secretAccessKey"), " key "), "key");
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

test("addresses without a scheme mean https, and unusable ones are named by their field", () => {
	assert.equal(serverUrl(" dav.example.com/Vault ").href, "https://dav.example.com/Vault");
	assert.equal(serverUrl("http://dav.example.com").protocol, "http:");
	assert.equal(validateBackend(mergeSettings({ webdav: { url: "dav.example.com/Vault" } })), null);
	assert.equal(validateBackend(mergeSettings({ webdav: { url: "https://exa mple.com" } })), "Folder URL is not a valid address");
	assert.equal(validateBackend(mergeSettings({ webdav: { url: "ftp://dav.example.com" } })), "Folder URL must start with https:// or http://");
	assert.equal(
		validateBackend(mergeSettings({ backend: "couchdb", couchdb: { url: "http://[::1" } })),
		"Server URL is not a valid address",
	);
	assert.equal(
		validateBackend(mergeSettings({ backend: "github", github: { token: "t", owner: "me", repo: "a/b" } })),
		'Repository "a/b" is not a GitHub name',
	);
});

test("a folder prefix cannot name . or .. folders", () => {
	const s3 = { endpoint: "https://s3.example.com", bucket: "vault", accessKeyId: "k", secretAccessKey: "s" };
	for (const prefix of [".", "./", "/./", "notes/..", "a/./b"]) {
		assert.equal(
			validateBackend(mergeSettings({ backend: "s3", s3: { ...s3, prefix } })),
			'Folder in bucket cannot have a folder named "." or ".."; leave it empty to use the whole bucket',
			prefix,
		);
	}
	assert.equal(
		validateBackend(mergeSettings({ backend: "github", github: { token: "t", owner: "o", repo: "r", prefix: "../vault" } })),
		'Folder in repository cannot have a folder named "." or ".."; leave it empty to use the whole repository',
	);
	for (const prefix of ["", "/", "phone", ".vault/notes", "v1.2"]) {
		assert.equal(validateBackend(mergeSettings({ backend: "s3", s3: { ...s3, prefix } })), null, prefix);
	}
});

test("a bucket in the host name must be a plain host label", () => {
	const s3 = { ...DEFAULT_SETTINGS.s3, endpoint: "https://s3.example.com/base/", bucket: "my.vault", pathStyle: false };
	assert.deepEqual(s3Location(s3), { protocol: "https:", host: "my.vault.s3.example.com", path: "/base" });
	assert.deepEqual(s3Location({ ...s3, pathStyle: true, bucket: "My Vault" }), { protocol: "https:", host: "s3.example.com", path: "/base/My%20Vault" });
	for (const bucket of ["evil.example/", "evil.example#", "Vault", "a", "a..b", "-ab"]) {
		assert.throws(() => s3Location({ ...s3, bucket }), /cannot be part of a host name/, bucket);
		const s = mergeSettings({ backend: "s3", s3: { ...s3, bucket, accessKeyId: "k", secretAccessKey: "s" } });
		assert.match(validateBackend(s) ?? "", /cannot be part of a host name/, bucket);
		assert.equal(remoteTarget(s), null);
	}
});

test("remoteTarget shows where each backend sends the vault", () => {
	const s3 = mergeSettings({ backend: "s3", s3: { endpoint: "s3.example.com", bucket: "vault", prefix: "/phone/" } });
	assert.equal(remoteTarget(s3), "https://s3.example.com/vault/phone");
	const gh = mergeSettings({ backend: "github", github: { owner: "me", repo: "notes", prefix: "vault" } });
	assert.equal(remoteTarget(gh), "https://github.com/me/notes, branch main, folder vault");
	const couch = mergeSettings({ backend: "couchdb", couchdb: { url: "https://couch.example.com/", database: "my db" } });
	assert.equal(remoteTarget(couch), "https://couch.example.com/my%20db");
	assert.equal(remoteTarget(mergeSettings()), null);
});
