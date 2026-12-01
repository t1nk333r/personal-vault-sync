import assert from "node:assert/strict";
import { test } from "node:test";
import jsQR from "jsqr";
import { qrMatrix } from "../../src/qr";
import { encodeSetupUri } from "../../src/setup-uri";

/** Render the matrix the way drawQr does (white quiet zone, square modules) and decode it with an independent reader. */
function scan(text: string, scale = 4, margin = 4): string | undefined {
	const matrix = qrMatrix(text);
	const size = (matrix.length + margin * 2) * scale;
	const rgba = new Uint8ClampedArray(size * size * 4).fill(255);
	matrix.forEach((row, r) =>
		row.forEach((dark, c) => {
			if (!dark) return;
			for (let y = 0; y < scale; y++) {
				for (let x = 0; x < scale; x++) {
					const i = (((r + margin) * scale + y) * size + (c + margin) * scale + x) * 4;
					rgba[i] = rgba[i + 1] = rgba[i + 2] = 0;
				}
			}
		}),
	);
	return jsQR(rgba, size, size)?.data;
}

test("a plain setup link scans back exactly", async () => {
	const link = await encodeSetupUri({
		backend: "webdav",
		webdav: { url: "https://cloud.example.com/remote.php/dav/files/me/Vault", username: "me", password: "app-password" },
	});
	assert.equal(scan(link), link);
});

test("a long encrypted setup link with options still scans", async () => {
	const link = await encodeSetupUri(
		{
			backend: "s3",
			s3: {
				endpoint: "https://garage.example.com",
				region: "garage",
				bucket: "obsidian-vault",
				accessKeyId: "GKexample-not-a-real-key-1",
				secretAccessKey: "example-secret-not-real-padded-to-the-length-of-a-garage-secret",
				prefix: "phone",
				pathStyle: true,
			},
			excludePatterns: "Private/\n*.mp4\nAttachments/Large/",
			syncConfigDir: true,
			intervalMinutes: 2,
		},
		"a passphrase",
	);
	assert.ok(link.length > 400, `link is ${link.length} chars`);
	assert.equal(scan(link), link);
});

test("the matrix is square and grows with the content", () => {
	const short = qrMatrix("obsidian://personal-vault-sync?c=e30");
	const long = qrMatrix("obsidian://personal-vault-sync?c=" + "A".repeat(600));
	assert.ok(short.every((row) => row.length === short.length));
	assert.ok(long.length > short.length);
	// Version n has 17 + 4n modules per side.
	assert.equal((short.length - 17) % 4, 0);
});
