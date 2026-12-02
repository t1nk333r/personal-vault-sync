// `.env` <-> settings. The build reads a `.env` file to bake settings into the plugin; the setup
// webapp writes one. Only file contents are used, never the process environment.

import {
	BACKEND_FIELDS,
	BACKEND_LABELS,
	BackendKind,
	clampOption,
	DEFAULT_SETTINGS,
	DeepPartial,
	NumberOption,
	Settings,
	SYNC_OPTION_ENV,
	SyncOptions,
} from "./config";

/**
 * dotenv-style parsing: `KEY=value`, `export KEY=…`, # comments, '…' literal, "…" with \n \r \t \" \\
 * escapes (other backslashes are kept). A quote that is never closed ends at the end of its line and is
 * reported in `problems`, so a forgotten quote cannot swallow the variables after it.
 */
export function parseDotEnv(text: string, problems: string[] = []): Record<string, string> {
	const out: Record<string, string> = {};
	const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(lines[i]);
		if (!m) continue;
		let value = m[2];
		if (value.startsWith('"')) {
			// Double-quoted values may continue over several lines.
			let raw = value.slice(1);
			let last = i;
			while (closingQuote(raw) < 0 && last + 1 < lines.length) raw += "\n" + lines[++last];
			let end = closingQuote(raw);
			if (end < 0) {
				problems.push(`${m[1]} has an opening " but no closing one`);
				raw = value.slice(1);
				end = raw.length;
			} else {
				i = last;
			}
			value = raw.slice(0, end).replace(/\\(.)/g, (escape, c: string) => ESCAPES[c] ?? escape);
		} else if (value.startsWith("'")) {
			const end = value.indexOf("'", 1);
			if (end < 0) problems.push(`${m[1]} has an opening ' but no closing one`);
			value = value.slice(1, end < 0 ? value.length : end);
		} else {
			value = value.replace(/\s+#.*$/, "").trim();
		}
		out[m[1]] = value;
	}
	return out;
}

const ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\" };

function closingQuote(s: string): number {
	for (let i = 0; i < s.length; i++) {
		if (s[i] === "\\") i++;
		else if (s[i] === '"') return i;
	}
	return -1;
}

export interface EnvSettings {
	settings: DeepPartial<Settings>;
	warnings: string[];
	/** Names of the secret variables that were set (to warn that the build will contain them). */
	secrets: string[];
}

export function settingsFromEnv(env: Record<string, string>): EnvSettings {
	const settings: Record<string, unknown> = {};
	const warnings: string[] = [];
	const secrets: string[] = [];
	const known = new Set<string>(["SYNC_BACKEND"]);

	const backend = env.SYNC_BACKEND?.trim().toLowerCase();
	if (backend) {
		if (backend in BACKEND_LABELS) settings.backend = backend;
		else warnings.push(`SYNC_BACKEND=${env.SYNC_BACKEND} is not one of ${Object.keys(BACKEND_LABELS).join(", ")}`);
	}

	for (const kind of Object.keys(BACKEND_FIELDS) as BackendKind[]) {
		const group: Record<string, unknown> = {};
		for (const field of BACKEND_FIELDS[kind]) {
			known.add(field.env);
			const raw = env[field.env];
			if (raw === undefined || raw === "") continue;
			if (field.toggle) {
				const b = parseBool(raw);
				if (b === null) warnings.push(`${field.env}=${raw} is not true/false`);
				else group[field.key] = b;
			} else {
				group[field.key] = raw;
				if (field.secret) secrets.push(field.env);
			}
		}
		if (Object.keys(group).length) settings[kind] = group;
	}

	for (const [key, name] of Object.entries(SYNC_OPTION_ENV) as [keyof SyncOptions, string][]) {
		known.add(name);
		const raw = env[name];
		if (raw === undefined || raw === "") continue;
		const def = DEFAULT_SETTINGS[key];
		if (typeof def === "boolean") {
			const b = parseBool(raw);
			if (b === null) warnings.push(`${name}=${raw} is not true/false`);
			else settings[key] = b;
		} else if (typeof def === "number") {
			const n = clampOption(key as NumberOption, raw.trim() === "" ? NaN : Number(raw));
			if (n === null) warnings.push(`${name}=${raw} is not a number`);
			else {
				if (n !== Number(raw)) warnings.push(`${name}=${raw} is more than ${n}; using ${n}`);
				settings[key] = n;
			}
		} else {
			settings[key] = raw;
		}
	}

	if (!settings.backend) {
		const configured = (Object.keys(BACKEND_LABELS) as BackendKind[]).filter((k) => settings[k]);
		if (configured.length === 1) settings.backend = configured[0];
		else if (configured.length > 1) warnings.push(`Several backends are configured; set SYNC_BACKEND to one of ${configured.join(", ")}`);
	}

	for (const name of Object.keys(env)) {
		if (!known.has(name) && /^(SYNC|WEBDAV|S3|GITHUB|COUCHDB)_/.test(name)) warnings.push(`Unknown setting ${name} (ignored)`);
	}
	return { settings: settings as DeepPartial<Settings>, warnings, secrets };
}

const SECRETS_BANNER = "// This build of Personal Vault Sync contains baked credentials:";

/** First line of a main.js built with secrets, so anyone who opens or copies the file is warned. */
export function secretsBanner(secrets: string[]): string {
	return `${SECRETS_BANNER} ${secrets.join(", ")}. Do not share or publish it.`;
}

/** The secret variables a built main.js says it contains; empty for a build without them. */
export function bakedSecretsIn(mainJs: string): string[] {
	if (!mainJs.startsWith(SECRETS_BANNER)) return [];
	const end = mainJs.indexOf("\n");
	const line = mainJs.slice(SECRETS_BANNER.length, end < 0 ? undefined : end);
	return line.replace(/\. Do not share.*$/, "").split(",").map((s) => s.trim()).filter(Boolean);
}

/** The inverse of settingsFromEnv, for the setup webapp's "copy .env" button. */
export function settingsToEnv(config: DeepPartial<Settings>): string {
	const lines = ["# Personal Vault Sync – keep this file private; it holds credentials."];
	if (config.backend) lines.push(`SYNC_BACKEND=${config.backend}`);
	const kinds = config.backend ? [config.backend] : (Object.keys(BACKEND_FIELDS) as BackendKind[]);
	for (const kind of kinds) {
		const group = config[kind] as Record<string, unknown> | undefined;
		if (!group) continue;
		for (const field of BACKEND_FIELDS[kind]) {
			const value = group[field.key];
			if (value !== undefined && value !== "") lines.push(`${field.env}=${quote(String(value))}`);
		}
	}
	for (const [key, name] of Object.entries(SYNC_OPTION_ENV) as [keyof SyncOptions, string][]) {
		const value = config[key];
		if (value !== undefined && value !== DEFAULT_SETTINGS[key]) lines.push(`${name}=${quote(String(value))}`);
	}
	return lines.join("\n") + "\n";
}

function quote(value: string): string {
	if (/^[\w.:/@+-]*$/.test(value)) return value;
	return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
}

function parseBool(raw: string): boolean | null {
	const v = raw.trim().toLowerCase();
	if (["1", "true", "yes", "on"].includes(v)) return true;
	if (["0", "false", "no", "off"].includes(v)) return false;
	return null;
}
