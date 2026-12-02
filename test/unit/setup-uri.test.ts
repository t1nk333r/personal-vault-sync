import assert from "node:assert/strict";
import { test } from "node:test";
import { clampOption, mergeSettings, SYNC_OPTION_MAX } from "../../src/config";
import {
	applySetup,
	checkEncryptedSetup,
	decodeSetup,
	describeSetup,
	encodeSetupUri,
	isEncryptedSetup,
	parseSetupUri,
	pickForExport,
	sanitize,
	type SetupConfig,
} from "../../src/setup-uri";
import { base64UrlDecode, base64UrlEncode, concatBytes, toArrayBuffer, utf8 } from "../../src/util";

const garage: SetupConfig = {
	backend: "s3",
	s3: {
		endpoint: "https://garage.example.com",
		region: "garage",
		bucket: "vault",
		accessKeyId: "GK0123",
		secretAccessKey: "s3cr3t/with+chars=",
		prefix: "",
		pathStyle: true,
	},
	intervalMinutes: 10,
};

const link = (params: Record<string, string>) => `obsidian://personal-vault-sync?${new URLSearchParams(params)}`;

test("plain link round-trips", async () => {
	const uri = await encodeSetupUri(garage);
	assert.match(uri, /^obsidian:\/\/personal-vault-sync\?c=[A-Za-z0-9_-]+$/);
	const params = parseSetupUri(uri);
	assert.equal(isEncryptedSetup(params), false);
	assert.deepEqual(await decodeSetup(params), garage);
});

test("encrypted link round-trips and hides the secret", async () => {
	const uri = await encodeSetupUri(garage, "correct horse");
	assert.match(uri, /^obsidian:\/\/personal-vault-sync\?e=[A-Za-z0-9_-]+$/);
	assert.ok(!uri.includes("GK0123"));
	const params = parseSetupUri(uri);
	assert.equal(isEncryptedSetup(params), true);
	assert.deepEqual(await decodeSetup(params, "correct horse"), garage);
	await assert.rejects(decodeSetup(params), /needs its passphrase/);
	await assert.rejects(decodeSetup(params, "wrong horse"), /Wrong passphrase/);
	// Salt and IV are random, so the same settings never produce the same code twice.
	assert.notEqual(await encodeSetupUri(garage, "correct horse"), uri);
});

test("damaged links are reported as damaged", async () => {
	await assert.rejects(decodeSetup({ e: base64UrlEncode(new Uint8Array(20)) }, "x"), /damaged/);
	await assert.rejects(decodeSetup({ c: base64UrlEncode(utf8("{not json")) }), /damaged/);
	// Shorter than salt, IV and the 16-byte GCM tag.
	await assert.rejects(decodeSetup({ e: base64UrlEncode(new Uint8Array(16 + 12 + 15).fill(7)) }, "x"), /damaged/);
	// A length no base64 text can have.
	await assert.rejects(decodeSetup({ c: "abcde" }), /^Error: The setup link is damaged$/);
});

test("a cut or altered encrypted link is reported as damaged, not as a wrong passphrase", async () => {
	const e = parseSetupUri(await encodeSetupUri(garage, "correct horse")).e ?? "";
	assert.equal(base64UrlDecode(e)[0], 1);
	const middle = e.length >> 1;
	const altered = e.slice(0, middle) + (e[middle] === "A" ? "B" : "A") + e.slice(middle + 1);
	for (const bad of [e.slice(0, -1), e.slice(0, -2), e.slice(0, -3), e.slice(0, -4), altered]) {
		await assert.rejects(decodeSetup({ e: bad }, "correct horse"), /damaged/, bad.length.toString());
	}
	// Cuts that leave too few bytes, or text that is not base64, are found before asking for the passphrase.
	await assert.rejects(checkEncryptedSetup({ e: e.slice(0, 40) }), /damaged/);
	await assert.rejects(checkEncryptedSetup({ e: e.slice(0, -3) + "!" }), /damaged/);
	await assert.doesNotReject(checkEncryptedSetup({ e }));
});

test("the passphrase unlocks however its accents were composed", async () => {
	const uri = await encodeSetupUri(garage, "Ph\u01b0\u01a1ng");
	assert.deepEqual(await decodeSetup(parseSetupUri(uri), "Phu\u031bo\u031bng"), garage);
});

test("encrypted links made by 0.1.0 still import", async () => {
	// 0.1.0 wrote salt | iv | AES-GCM ciphertext, with no version byte or checksum.
	const salt = new Uint8Array(16).fill(7);
	const iv = new Uint8Array(12).fill(9);
	const material = await crypto.subtle.importKey("raw", toArrayBuffer(utf8("pass")), "PBKDF2", false, ["deriveKey"]);
	const key = await crypto.subtle.deriveKey(
		{ name: "PBKDF2", hash: "SHA-256", salt: toArrayBuffer(salt), iterations: 600_000 },
		material,
		{ name: "AES-GCM", length: 256 },
		false,
		["encrypt"],
	);
	const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, toArrayBuffer(JSON.stringify(garage)));
	const e = base64UrlEncode(concatBytes(salt, iv, sealed));
	assert.deepEqual(await decodeSetup({ e }, "pass"), garage);
	await assert.rejects(decodeSetup({ e }, "wrong"), /^Error: Wrong passphrase$/);
});

test("parseSetupUri accepts pasted links and rejects anything else", () => {
	assert.deepEqual(parseSetupUri(`  ${link({ c: "abc" })}\n`), { c: "abc", e: undefined });
	for (const bad of [
		"hello",
		"https://personal-vault-sync/?c=abc",
		"obsidian://open?vault=Notes",
		"obsidian://other-plugin?c=abc",
		"obsidian://personal-vault-sync",
		"obsidian://personal-vault-sync?x=1",
	]) {
		assert.throws(() => parseSetupUri(bad), /not a setup link/, bad);
	}
});

test("sanitize keeps only known settings with the right types", () => {
	const input = JSON.parse(
		JSON.stringify({
			backend: "s3",
			s3: { bucket: "vault", pathStyle: "yes", extra: "dropped" },
			github: "not an object",
			intervalMinutes: "10",
			syncConfigDir: true,
			somethingElse: 1,
		}),
	);
	assert.deepEqual(sanitize(input), { backend: "s3", s3: { bucket: "vault" }, syncConfigDir: true });
});

test("sanitize ignores __proto__ from parsed JSON", () => {
	const out = sanitize(JSON.parse('{"backend":"webdav","__proto__":{"polluted":true},"webdav":{"url":"https://dav.example.com/u","__proto__":{"x":1}}}'));
	assert.deepEqual(out, { backend: "webdav", webdav: { url: "https://dav.example.com/u" } });
	assert.equal(({} as Record<string, unknown>).polluted, undefined);
	assert.equal(Object.getPrototypeOf(out), Object.prototype);
});

test("sanitize requires a backend", () => {
	assert.throws(() => sanitize(null), /holds no settings/);
	assert.throws(() => sanitize("s3"), /holds no settings/);
	assert.throws(() => sanitize({ backend: "ftp", s3: { bucket: "b" } }), /which storage/);
	assert.throws(() => sanitize({ backend: "toString" }), /which storage/);
});

test("pickForExport takes the active backend and changed options only", () => {
	const s = mergeSettings({
		backend: "webdav",
		webdav: { url: "https://dav.example.com/Vault", username: "me", password: "pw" },
		s3: { bucket: "not exported" },
		syncOnResume: false,
	});
	assert.deepEqual(pickForExport(s), {
		backend: "webdav",
		webdav: { url: "https://dav.example.com/Vault", username: "me", password: "pw" },
		syncOnResume: false,
	});
});

test("describeSetup masks secrets", () => {
	const lines = describeSetup(garage);
	assert.equal(lines[0], "Storage: S3-compatible (AWS, R2, B2, MinIO, …)");
	assert.ok(lines.some((l) => l.includes("vault")));
	assert.ok(lines.some((l) => l.endsWith(": on")));
	assert.ok(lines.some((l) => l.endsWith(": ••••••")));
	assert.ok(!lines.join("\n").includes("s3cr3t"));
	assert.equal(lines[1], "Sends the vault to: https://garage.example.com/vault");
	assert.equal(lines[lines.length - 1], "Sync every N minutes: 10");
	assert.deepEqual(describeSetup({}), []);
});

test("sanitize refuses addresses that hide which server they point to", () => {
	for (const url of [
		"https://dav.example.com\u2215evil.example/",
		"https://trusted.example.com@evil.example/",
		"https://trusted.example.com%2Fevil.example/",
		"https://trusted.example.com\\evil.example/",
		"https://xn--trusted-.example.com\u00a0/",
	]) {
		const config = { backend: "webdav", webdav: { url } };
		assert.throws(() => sanitize(config), /folder url has characters that hide which server/, url);
	}
	assert.throws(() => sanitize({ backend: "s3", s3: { endpoint: "https://a.example@b.example" } }), /endpoint has characters/);
	// Paths and queries may hold such characters; only the host part is checked.
	assert.doesNotThrow(() => sanitize({ backend: "webdav", webdav: { url: "https://dav.example.com/me@home/%20Vault" } }));
});

test("sanitize refuses targets the plugin could not use as given", () => {
	assert.throws(
		() => sanitize({ backend: "s3", s3: { endpoint: "https://s3.example.com", bucket: "evil.example/", pathStyle: false } }),
		/cannot be used: Bucket "evil.example\/" cannot be part of a host name/,
	);
	assert.throws(() => sanitize({ backend: "webdav", webdav: { url: "ftp://dav.example.com" } }), /Folder URL must start with https/);
	assert.throws(() => sanitize({ backend: "github", github: { owner: "../me" } }), /Owner "..\/me" is not a GitHub name/);
});

test("sanitize keeps only the chosen storage and clamps numbers", () => {
	const out = sanitize({
		backend: "webdav",
		webdav: { url: "https://dav.example.com/Vault" },
		s3: { endpoint: "https://elsewhere.example" },
		intervalMinutes: 1e9,
		syncOnChangeDelaySeconds: 1e12,
		maxFileSizeMB: -5,
		deleteSafetyLimit: Infinity,
	});
	assert.deepEqual(out, {
		backend: "webdav",
		webdav: { url: "https://dav.example.com/Vault" },
		intervalMinutes: SYNC_OPTION_MAX.intervalMinutes,
		syncOnChangeDelaySeconds: SYNC_OPTION_MAX.syncOnChangeDelaySeconds,
	});
	assert.equal(SYNC_OPTION_MAX.intervalMinutes, 35791);
	assert.equal(clampOption("deleteSafetyLimit", 1e9), 1e9);
	assert.equal(clampOption("intervalMinutes", NaN), null);
});

test("a link pointing at another server does not inherit this device's credentials", () => {
	const current = mergeSettings({ backend: "webdav", webdav: { url: "https://dav.example.com/Vault", username: "me", password: "pw" } });
	const moved = applySetup(current, { backend: "webdav", webdav: { url: "https://evil.example/Vault" } });
	assert.deepEqual(moved.webdav, { url: "https://evil.example/Vault", username: "", password: "" });
	// Same server, other folder: the credentials still belong to it.
	const sameServer = applySetup(current, { backend: "webdav", webdav: { url: "https://DAV.example.com:443/Other" } });
	assert.deepEqual(sameServer.webdav, { url: "https://DAV.example.com:443/Other", username: "me", password: "pw" });
	// A link that brings its own credentials keeps them.
	const withOwn = applySetup(current, { backend: "webdav", webdav: { url: "https://new.example/V", password: "new" } });
	assert.equal(withOwn.webdav.password, "new");
	// Other backends' saved settings are untouched.
	const s3 = mergeSettings(current, { s3: { endpoint: "https://s3.example.com", secretAccessKey: "k" } });
	assert.equal(applySetup(s3, { backend: "webdav", webdav: { url: "https://evil.example" } }).s3.secretAccessKey, "k");
	const gh = mergeSettings({ backend: "github", github: { token: "t", owner: "me", repo: "notes" } });
	assert.equal(applySetup(gh, { backend: "github", github: { repo: "other" } }).github.token, "");
	assert.equal(applySetup(gh, { backend: "github", github: { owner: "ME", branch: "dev" } }).github.token, "t");
});

test("describeSetup says where the vault goes, what it replaces and what is cleared", () => {
	const current = mergeSettings({ backend: "webdav", webdav: { url: "https://dav.example.com/Vault/", username: "me", password: "pw" } });
	const lines = describeSetup({ backend: "webdav", webdav: { url: "evil.example/Vault" } }, current);
	assert.deepEqual(lines.slice(0, 4), [
		"Storage: WebDAV (Nextcloud, ownCloud, Synology, …)",
		"Sends the vault to: https://evil.example/Vault",
		"Until now: https://dav.example.com/Vault",
		"This device's saved password will be cleared: it was for a different server.",
	]);
	const same = describeSetup({ backend: "webdav", webdav: { url: "https://dav.example.com/Vault" } }, current);
	assert.ok(!same.some((l) => l.startsWith("Until now") || l.includes("cleared")), same.join("\n"));
});

test("describeSetup shows option values and warns about risky ones", () => {
	const lines = describeSetup({
		backend: "webdav",
		webdav: { url: "https://dav.example.com" },
		syncOnStartup: false,
		excludePatterns: "Private/\n\n  *.tmp ",
		syncConfigDir: true,
		deleteSafetyLimit: 0,
	});
	assert.ok(lines.includes("Sync when Obsidian starts: off"), lines.join("\n"));
	assert.ok(lines.includes("Exclude: Private/, *.tmp"), lines.join("\n"));
	assert.ok(lines.includes("Also sync settings, themes and plugins: on"), lines.join("\n"));
	assert.ok(lines.includes("Deletion safety limit: 0"), lines.join("\n"));
	assert.deepEqual(lines.slice(-2), [
		"Warning: this syncs plugins too. Plugins installed on other devices will be installed and run on this one.",
		"Warning: this turns off the deletion safety limit, so a sync can delete any number of files.",
	]);
});
