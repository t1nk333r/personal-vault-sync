// Run by `npm version`: copies the new package.json version into manifest.json, which is what
// Obsidian and BRAT read. With tag-version-prefix="" in .npmrc the tag is the bare version.
//
//   npm version patch && git push --follow-tags     tags 0.1.1; the Release workflow publishes it

import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(__dirname, "..");
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
const path = join(root, "manifest.json");
const manifest = JSON.parse(readFileSync(path, "utf8")) as { version: string };
manifest.version = version;
writeFileSync(path, JSON.stringify(manifest, null, 2) + "\n");
console.log(`manifest.json is now version ${version}`);
