// Builds the plugin into dist/plugin/ and the setup page into dist/setup.html.
//
//   npm run build                 settings from ./.env are baked into the plugin
//   npm run build -- --no-env     a plugin without credentials (set it up by QR / settings)
//   npm run build -- --env FILE   read another file instead of ./.env
//   npm run dev                   rebuild on change (re-run to pick up .env edits)
//
// Only the contents of the chosen file are used, never the shell environment, so nothing from the
// machine that runs the build leaks into the plugin by accident.

import * as esbuild from "esbuild";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { DeepPartial, mergeSettings, Settings, validateBackend } from "../src/config";
import { parseDotEnv, secretsBanner, settingsFromEnv } from "../src/env";

const root = resolve(__dirname, "..");
const out = join(root, "dist");
const args = process.argv.slice(2);
const watch = args.includes("--watch");

interface Baked {
	settings: DeepPartial<Settings>;
	/** Names of the secret variables in `settings`. */
	secrets: string[];
}

function bakedSettings(): Baked {
	if (args.includes("--no-env")) {
		console.log("Building without baked settings (--no-env).");
		return { settings: {}, secrets: [] };
	}
	const flag = args.indexOf("--env");
	const envPath = resolve(root, flag >= 0 ? args[flag + 1] ?? "" : ".env");
	if (!existsSync(envPath)) {
		if (flag >= 0) throw new Error(`${envPath} does not exist`);
		console.log("No .env file; building without baked settings (copy .env.example to .env to bake some).");
		return { settings: {}, secrets: [] };
	}
	const shown = relative(root, envPath) || envPath;
	const problems: string[] = [];
	const env = parseDotEnv(readFileSync(envPath, "utf8"), problems);
	// A value cut short could leave a credential out of the warning below, so do not build at all.
	if (problems.length) throw new Error(`${shown}: ${problems.join("; ")}`);
	const { settings, warnings, secrets } = settingsFromEnv(env);
	for (const w of warnings) console.warn(`  warning: ${w}`);
	const problem = validateBackend(mergeSettings(settings));
	if (problem) console.warn(`  warning: the baked connection is incomplete: ${problem}`);
	console.log(`Baked settings from ${shown}.`);
	if (secrets.length) {
		const bar = "!".repeat(72);
		console.warn(
			`\n${bar}\n  dist/plugin/main.js contains ${secrets.join(", ")}.\n` +
				"  Anyone with that file can use these credentials. Do not publish or commit dist/.\n" +
				`${bar}\n`,
		);
	}
	return { settings, secrets };
}

/** "owner/repo" from package.json: the setup page links to BRAT, which installs from that repository's releases. */
function pluginRepo(): string {
	const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { repository?: string | { url?: string } };
	const url = typeof pkg.repository === "string" ? pkg.repository : (pkg.repository?.url ?? "");
	const match = /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url);
	if (!match) throw new Error("package.json needs a GitHub repository URL (the setup page's install links use it)");
	return match[1];
}

/** Runs after each plugin build: Obsidian loads main.js + manifest.json from the plugin folder. */
const copyManifest: esbuild.Plugin = {
	name: "copy-manifest",
	setup(build) {
		build.onEnd((result) => {
			if (result.errors.length) return;
			copyFileSync(join(root, "manifest.json"), join(out, "plugin", "manifest.json"));
		});
	},
};

/** The setup page is a single self-contained file that works offline (and from file://). */
const inlineIntoHtml: esbuild.Plugin = {
	name: "inline-into-html",
	setup(build) {
		build.onEnd((result) => {
			if (result.errors.length || !result.outputFiles) return;
			const js = result.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
			const html = readFileSync(join(root, "webapp", "index.html"), "utf8");
			const marker = '<script src="./app.ts"></script>';
			if (!html.includes(marker)) throw new Error(`webapp/index.html must contain ${marker}`);
			writeFileSync(join(out, "setup.html"), html.replace(marker, () => `<script>\n${js}</script>`));
			console.log("Wrote dist/setup.html");
		});
	},
};

async function main(): Promise<void> {
	mkdirSync(join(out, "plugin"), { recursive: true });
	const baked = bakedSettings();
	// scripts/check-public.ts reads this before anything is released or published.
	writeFileSync(join(out, "build-info.json"), JSON.stringify({ bakedSettings: Object.keys(baked.settings).length > 0, secrets: baked.secrets }) + "\n");

	const plugin: esbuild.BuildOptions = {
		entryPoints: [join(root, "src", "main.ts")],
		outfile: join(out, "plugin", "main.js"),
		bundle: true,
		format: "cjs",
		// "browser" so an accidental Node import fails the build instead of the plugin on a phone.
		platform: "browser",
		target: "es2020",
		external: ["obsidian", "electron", "@codemirror/*", "@lezer/*"],
		define: { __BAKED_SETTINGS__: JSON.stringify(baked.settings) },
		banner: baked.secrets.length ? { js: secretsBanner(baked.secrets) } : undefined,
		sourcemap: watch ? "inline" : false,
		logLevel: "info",
		plugins: [copyManifest],
	};
	const webapp: esbuild.BuildOptions = {
		entryPoints: [join(root, "webapp", "app.ts")],
		bundle: true,
		format: "iife",
		platform: "browser",
		target: "es2020",
		minify: !watch,
		define: { __PLUGIN_REPO__: JSON.stringify(pluginRepo()) },
		write: false,
		logLevel: "info",
		plugins: [inlineIntoHtml],
	};

	if (watch) {
		const contexts = await Promise.all([esbuild.context(plugin), esbuild.context(webapp)]);
		await Promise.all(contexts.map((c) => c.watch()));
		console.log("Watching for changes…");
		return;
	}
	await Promise.all([esbuild.build(plugin), esbuild.build(webapp)]);
}

main().catch((e: unknown) => {
	console.error(e instanceof Error ? e.message : e);
	process.exit(1);
});
