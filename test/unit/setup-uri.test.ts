import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeSettings } from "../../src/config";
import {
	decodeSetup,
	describeSetup,
	encodeSetupUri,
	isEncryptedSetup,
	parseSetupUri,
	pickForExport,
	sanitize,
	type SetupConfig,
} from "../../src/setup-uri";
import { base64UrlEncode, utf8 } from "../../src/util";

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
	const out = sanitize(JSON.parse('{"backend":"webdav","__proto__":{"polluted":true},"webdav":{"url":"u","__proto__":{"x":1}}}'));
	assert.deepEqual(out, { backend: "webdav", webdav: { url: "u" } });
	assert.equal(({} as Record<string, unknown>).polluted, undefined);
	assert.equal(Object.getPrototypeOf(out), Object.prototype);
});

test("sanitize requires a backend", () => {
	assert.throws(() => sanitize(null), /holds no settings/);
	assert.throws(() => sanitize("s3"), /holds no settings/);
	assert.throws(() => sanitize({ backend: "ftp", s3: { bucket: "b" } }), /which storage/);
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
	assert.equal(lines[lines.length - 1], "Also sets: intervalMinutes");
	assert.deepEqual(describeSetup({}), []);
});
