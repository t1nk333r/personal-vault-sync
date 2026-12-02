// Uploads the setup page and a starter vault with the credential-free plugin to a bucket that Garage
// serves as a website, so a phone can open the page and download the vault in its browser instead of
// receiving it by AirDrop or cable.
//
//   npm run build:no-env && npm run publish-site -- --bucket vault-setup
//   npm run publish-site -- --bucket vault-setup --env site.env     take the S3 key from another file
//   npm run publish-site -- --bucket vault-setup --name "My Notes"  folder name inside Vault.zip
//
// Reads S3_ENDPOINT, S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY and S3_PATH_STYLE from the env
// file (./.env by default); the bucket comes from --bucket. Anyone who can reach a website bucket can
// download from it, so this refuses to upload a plugin built with any settings from an env file.

import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { S3Backend } from "../src/backends/s3";
import { mergeSettings, S3Config } from "../src/config";
import { parseDotEnv, settingsFromEnv } from "../src/env";
import { nodeHttp, nodeParseXml } from "../test/helpers/node-http";
import { bakedIntoBuild, vaultName, writeStarterVault } from "./starter-vault";

const root = resolve(__dirname, "..");
const args = process.argv.slice(2);

function flag(name: string): string | undefined {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] ?? "" : undefined;
}

function siteConfig(bucket: string): S3Config {
	const envPath = resolve(root, flag("--env") ?? ".env");
	const shown = relative(root, envPath) || envPath;
	if (!existsSync(envPath)) throw new Error(`${shown} does not exist: it needs S3_ENDPOINT, S3_REGION, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY`);
	const problems: string[] = [];
	const { settings } = settingsFromEnv(parseDotEnv(readFileSync(envPath, "utf8"), problems));
	if (problems.length) throw new Error(`${shown}: ${problems.join("; ")}`);
	const s3: S3Config = { ...mergeSettings(settings).s3, bucket, prefix: "" };
	const missing = (
		[
			["endpoint", "S3_ENDPOINT"],
			["region", "S3_REGION"],
			["accessKeyId", "S3_ACCESS_KEY_ID"],
			["secretAccessKey", "S3_SECRET_ACCESS_KEY"],
		] as const
	).filter(([key]) => !s3[key].trim());
	if (missing.length) throw new Error(`${shown} has no ${missing.map(([, env]) => env).join(", ")}`);
	return s3;
}

async function main(): Promise<void> {
	const bucket = flag("--bucket");
	if (!bucket) throw new Error("Name the website bucket: npm run publish-site -- --bucket vault-setup");

	const mainJs = join(root, "dist", "plugin", "main.js");
	const page = join(root, "dist", "setup.html");
	if (!existsSync(mainJs) || !existsSync(page)) throw new Error("dist/ is incomplete: run `npm run build:no-env` first");
	// Not only credentials: a server address or account name has no place in a public download either.
	const baked = bakedIntoBuild();
	if (baked.settings) {
		const what = baked.secrets.length ? baked.secrets.join(", ") : "settings from an env file";
		throw new Error(
			`dist/plugin/main.js contains ${what}, and a website bucket is readable by anyone who can reach it. ` +
				"Rebuild with `npm run build:no-env`, then publish.",
		);
	}

	const s3 = siteConfig(bucket);
	const site = new S3Backend(s3, nodeHttp, nodeParseXml);
	console.log(await site.test());

	const vault = writeStarterVault(vaultName(), true);
	const files: [key: string, path: string, contentType: string][] = [
		["index.html", page, "text/html; charset=utf-8"],
		["Vault.zip", vault.zipPath ?? "", "application/zip"],
	];
	for (const [key, path, contentType] of files) {
		const data = new Uint8Array(readFileSync(path));
		await site.put(key, data.buffer, undefined, { contentType, overwrite: true });
		console.log(`Uploaded ${key} (${(data.length / 1024).toFixed(1)} KB)`);
	}
	console.log(
		`\nGarage serves the bucket at its name followed by root_domain from [s3_web] in garage.toml,\n` +
			`for example https://${bucket}.web.example.com/. If the page is not found there, run\n` +
			`\`garage bucket website --allow ${bucket}\` on the server.`,
	);
}

main().catch((e: unknown) => {
	console.error(e instanceof Error ? e.message : e);
	process.exit(1);
});
