// Packs the built plugin into an empty vault that has it installed and enabled, for phones where
// copying into a hidden .obsidian folder is awkward (the iOS Files app does not show it).
//
//   npm run build && npm run starter-vault         dist/starter-vault/Vault/ and Vault.zip
//   npm run starter-vault -- --name "My Notes"     the folder name becomes the vault name
//   npm run starter-vault -- --no-zip              only the folder
//
// The vault holds no notes: on its first sync it simply downloads the remote. If the plugin was
// built with credentials, the folder and the zip hold them too.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { bakedSecretsIn } from "../src/env";

const root = resolve(__dirname, "..");
const pluginBuild = join(root, "dist", "plugin");
const outDir = join(root, "dist", "starter-vault");
const args = process.argv.slice(2);

export function vaultName(): string {
	const flag = args.indexOf("--name");
	const name = (flag >= 0 ? args[flag + 1] ?? "" : "Vault").trim();
	if (!name || name.startsWith(".") || /[\\/:*?"<>|]/.test(name)) {
		throw new Error(`"${name}" cannot be a vault name: use letters, numbers and spaces, not / \\ : * ? " < > | or a leading dot`);
	}
	return name;
}

export interface StarterVault {
	vault: string;
	zipPath: string | null;
	baked: Baked;
}

export interface Baked {
	/** Whether the plugin was built with any settings from an env file, such as a server address. */
	settings: boolean;
	/** Names of the credentials baked into the plugin, if any. */
	secrets: string[];
}

/**
 * What the current dist/plugin build holds, from dist/build-info.json and the main.js banner. A missing
 * or unreadable build-info.json counts as baked, since nothing then says otherwise.
 */
export function bakedIntoBuild(dist = join(root, "dist")): Baked {
	const secrets = bakedSecretsIn(readFileSync(join(dist, "plugin", "main.js"), "utf8"));
	let info: { bakedSettings?: unknown; secrets?: unknown } = {};
	try {
		info = JSON.parse(readFileSync(join(dist, "build-info.json"), "utf8")) as typeof info;
	} catch {
		return { settings: true, secrets };
	}
	const listed = Array.isArray(info.secrets) ? info.secrets.map(String) : [];
	return { settings: info.bakedSettings !== false || listed.length > 0 || secrets.length > 0, secrets: [...new Set([...secrets, ...listed])] };
}

/** Writes dist/starter-vault/<name>/ (and <name>.zip) from the current dist/plugin build. */
export function writeStarterVault(name: string, withZip: boolean): StarterVault {
	const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")) as { id: string; version: string };
	const mainJs = join(pluginBuild, "main.js");
	if (!existsSync(mainJs)) throw new Error("dist/plugin/main.js is missing: run `npm run build` first");

	const vault = join(outDir, name);
	const pluginDir = join(vault, ".obsidian", "plugins", manifest.id);
	rmSync(vault, { recursive: true, force: true });
	mkdirSync(pluginDir, { recursive: true });
	copyFileSync(mainJs, join(pluginDir, "main.js"));
	copyFileSync(join(pluginBuild, "manifest.json"), join(pluginDir, "manifest.json"));
	writeFileSync(join(vault, ".obsidian", "community-plugins.json"), JSON.stringify([manifest.id], null, 2) + "\n");
	console.log(`Wrote ${relative(root, vault)}/ with ${manifest.id} ${manifest.version} enabled.`);

	let zipPath: string | null = null;
	if (withZip) {
		zipPath = join(outDir, `${name}.zip`);
		writeFileSync(zipPath, zip(outDir, name));
		console.log(`Wrote ${relative(root, zipPath)}`);
	}
	return { vault, zipPath, baked: bakedIntoBuild() };
}

function main(): void {
	const { baked } = writeStarterVault(vaultName(), !args.includes("--no-zip"));
	const { secrets } = baked;
	if (secrets.length) {
		const bar = "!".repeat(72);
		console.warn(
			`\n${bar}\n  The starter vault contains ${secrets.join(", ")}.\n` +
				"  Move it to your own devices directly (AirDrop, USB cable) and delete the copies afterwards;\n" +
				"  do not email it or leave it in shared or cloud storage.\n" +
				`${bar}\n`,
		);
	} else if (baked.settings) {
		console.log("The plugin has baked settings but no credentials: enter them on the phone, or scan a setup code (dist/setup.html).");
	} else {
		console.log("The plugin has no baked settings: set it up on the phone by scanning a setup code (dist/setup.html).");
	}
}

// ---- zip --------------------------------------------------------------------------------------------

interface ZipEntry {
	name: string;
	data: Buffer | null;
}

/** Everything under `base/top`, including dot-folders, stored as `top/...` in the archive. */
function collect(base: string, path: string, out: ZipEntry[]): ZipEntry[] {
	const full = join(base, path);
	if (statSync(full).isDirectory()) {
		out.push({ name: `${path}/`, data: null });
		for (const child of readdirSync(full).sort()) collect(base, `${path}/${child}`, out);
	} else {
		out.push({ name: path, data: readFileSync(full) });
	}
	return out;
}

/** A plain zip (deflate, UTF-8 names, Unix permissions) that the iOS Files app and Android file managers open. */
function zip(base: string, top: string): Buffer {
	const now = new Date();
	const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
	const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;

	for (const entry of collect(base, top, [])) {
		const name = Buffer.from(entry.name, "utf8");
		const data = entry.data ?? Buffer.alloc(0);
		const packed = entry.data ? deflateRawSync(data, { level: 9 }) : data;
		const method = entry.data ? 8 : 0;
		const crc = crc32(data);

		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4); // version needed: 2.0
		local.writeUInt16LE(0x0800, 6); // names are UTF-8
		local.writeUInt16LE(method, 8);
		local.writeUInt16LE(dosTime, 10);
		local.writeUInt16LE(dosDate, 12);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(packed.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(name.length, 26);
		locals.push(local, name, packed);

		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, so the permissions below apply
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0x0800, 8);
		central.writeUInt16LE(method, 10);
		central.writeUInt16LE(dosTime, 12);
		central.writeUInt16LE(dosDate, 14);
		central.writeUInt32LE(crc, 16);
		central.writeUInt32LE(packed.length, 20);
		central.writeUInt32LE(data.length, 24);
		central.writeUInt16LE(name.length, 28);
		central.writeUInt32LE((entry.data ? 0o100644 : 0o40755) * 0x10000 + (entry.data ? 0 : 0x10), 38);
		central.writeUInt32LE(offset, 42);
		centrals.push(central, name);
		offset += local.length + name.length + packed.length;
	}

	const directory = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(centrals.length / 2, 8);
	end.writeUInt16LE(centrals.length / 2, 10);
	end.writeUInt32LE(directory.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, directory, end]);
}

if (require.main === module) {
	try {
		main();
	} catch (e: unknown) {
		console.error(e instanceof Error ? e.message : e);
		process.exit(1);
	}
}
