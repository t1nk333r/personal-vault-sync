// Checks that dist/ is safe to make public, as a GitHub release or the GitHub Pages site: built with
// no settings baked in, and with versions that BRAT will accept.
//
//   npm run build:no-env && npm run check-public
//   npm run check-public -- --tag 0.1.0     also require the release tag to equal the version
//
// BRAT installs a release's main.js and manifest.json, and compares the manifest's version with the
// tag, so the tag, manifest.json and package.json must all agree.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { bakedSecretsIn } from "../src/env";

const root = resolve(__dirname, "..");
const dist = join(root, "dist");
const args = process.argv.slice(2);

function read(path: string): string {
	if (!existsSync(path)) throw new Error(`${path.slice(root.length + 1)} is missing: run \`npm run build:no-env\` first`);
	return readFileSync(path, "utf8");
}

function main(): void {
	const problems: string[] = [];

	const info = JSON.parse(read(join(dist, "build-info.json"))) as { bakedSettings: boolean; secrets: string[] };
	const secrets = bakedSecretsIn(read(join(dist, "plugin", "main.js")));
	if (info.bakedSettings || info.secrets.length || secrets.length) {
		problems.push("dist/plugin/main.js was built with settings from an env file; rebuild with `npm run build:no-env`");
	}

	const manifest = JSON.parse(read(join(root, "manifest.json"))) as { version: string };
	const pkg = JSON.parse(read(join(root, "package.json"))) as { version: string };
	if (read(join(dist, "plugin", "manifest.json")) !== read(join(root, "manifest.json"))) {
		problems.push("dist/plugin/manifest.json is out of date; rebuild");
	}
	if (pkg.version !== manifest.version) problems.push(`package.json has version ${pkg.version} but manifest.json has ${manifest.version}`);
	const tagFlag = args.indexOf("--tag");
	if (tagFlag >= 0) {
		const tag = args[tagFlag + 1] ?? "";
		if (tag !== manifest.version) problems.push(`tag "${tag}" does not match manifest.json version ${manifest.version} (BRAT needs them equal, no "v" prefix)`);
	}

	if (problems.length) throw new Error(problems.map((p) => `- ${p}`).join("\n"));
	console.log(`dist/ is credential-free; version ${manifest.version}.`);
}

try {
	main();
} catch (e: unknown) {
	console.error(e instanceof Error ? e.message : e);
	process.exit(1);
}
