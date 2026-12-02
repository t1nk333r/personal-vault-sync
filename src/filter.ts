import { compileGlobs } from "./util";

export interface FilterOptions {
	/** The vault's config folder name, normally ".obsidian". */
	configDir: string;
	syncConfigDir: boolean;
	/** User globs, one per line. */
	excludePatterns: string;
	/** This plugin's id; its folder holds credentials and sync state and must never sync. */
	pluginId: string;
}

const ALWAYS_EXCLUDED = [".DS_Store", "Thumbs.db", "desktop.ini", "node_modules/", ".git/", ".trash/"];

/** Finder's custom folder icon. Windows cannot write the carriage return, and globs trim it away. */
const FINDER_ICON = "Icon\r";

/** Inside the config folder: device-specific or regenerated files that would fight between devices. */
const CONFIG_EXCLUDED = ["workspace.json", "workspace-mobile.json", "cache/"];

/** Returns a predicate telling whether a vault path takes part in sync. */
export function makePathFilter(opts: FilterOptions): (path: string) => boolean {
	const user = compileGlobs(opts.excludePatterns.split(/\r?\n/));
	const always = compileGlobs(ALWAYS_EXCLUDED);
	const configExcluded = compileGlobs([...CONFIG_EXCLUDED.map((p) => "/" + p), `/plugins/${opts.pluginId}/`]);
	const configPrefix = opts.configDir.replace(/\/+$/, "") + "/";

	return (path) => {
		if (!path || always(path) || user(path) || path.slice(path.lastIndexOf("/") + 1) === FINDER_ICON) return false;
		if (!hasHiddenSegment(path)) return true;
		if (!opts.syncConfigDir || !path.startsWith(configPrefix)) return false;
		const inner = path.slice(configPrefix.length);
		return !hasHiddenSegment(inner) && !configExcluded(inner);
	};
}

function hasHiddenSegment(path: string): boolean {
	return path.split("/").some((s) => s.startsWith("."));
}
