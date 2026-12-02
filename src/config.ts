// Settings shape shared by the plugin, the setup webapp and the build script.
// Keep this file free of Obsidian imports so it can run in a plain browser/Node.

import { encodeSegment, errorMessage, hasDotSegment } from "./util";

export type BackendKind = "webdav" | "s3" | "github" | "couchdb";

export const BACKEND_LABELS: Record<BackendKind, string> = {
	webdav: "WebDAV (Nextcloud, ownCloud, Synology, …)",
	s3: "S3-compatible (AWS, R2, B2, MinIO, …)",
	github: "GitHub repository",
	couchdb: "CouchDB",
};

export interface WebDavConfig {
	/** Folder URL that holds the vault, e.g. https://cloud.example.com/remote.php/dav/files/me/Vault */
	url: string;
	username: string;
	password: string;
}

export interface S3Config {
	/** Service endpoint without the bucket, e.g. https://s3.us-east-1.amazonaws.com or https://<acct>.r2.cloudflarestorage.com */
	endpoint: string;
	region: string;
	bucket: string;
	accessKeyId: string;
	secretAccessKey: string;
	/** Optional key prefix (folder) inside the bucket. */
	prefix: string;
	/** Path-style (endpoint/bucket/key) instead of virtual-hosted (bucket.endpoint/key). */
	pathStyle: boolean;
}

export interface GitHubConfig {
	/** Fine-grained or classic personal access token with contents read/write on the repo. */
	token: string;
	owner: string;
	repo: string;
	branch: string;
	/** Optional folder inside the repo. */
	prefix: string;
}

export interface CouchDbConfig {
	/** Server URL, e.g. https://couch.example.com */
	url: string;
	database: string;
	username: string;
	password: string;
}

export interface SyncOptions {
	/** Minutes between automatic syncs; 0 disables. */
	intervalMinutes: number;
	syncOnStartup: boolean;
	/** Sync when the app comes back to the foreground (mobile). */
	syncOnResume: boolean;
	/** Seconds after the last local edit before syncing; 0 disables. */
	syncOnChangeDelaySeconds: number;
	/** Also sync the vault's config folder (.obsidian), minus device-specific files. */
	syncConfigDir: boolean;
	/** Glob patterns (one per line) of vault paths to leave alone. */
	excludePatterns: string;
	maxFileSizeMB: number;
	/** Refuse to delete more than this many files in one sync without the force command; 0 disables. */
	deleteSafetyLimit: number;
}

export interface Settings extends SyncOptions {
	backend: BackendKind;
	webdav: WebDavConfig;
	s3: S3Config;
	github: GitHubConfig;
	couchdb: CouchDbConfig;
}

export const DEFAULT_SETTINGS: Settings = {
	backend: "webdav",
	webdav: { url: "", username: "", password: "" },
	s3: {
		endpoint: "",
		region: "us-east-1",
		bucket: "",
		accessKeyId: "",
		secretAccessKey: "",
		prefix: "",
		pathStyle: true,
	},
	github: { token: "", owner: "", repo: "", branch: "main", prefix: "" },
	couchdb: { url: "", database: "obsidian-vault-sync", username: "", password: "" },
	intervalMinutes: 5,
	syncOnStartup: true,
	syncOnResume: true,
	syncOnChangeDelaySeconds: 0,
	syncConfigDir: false,
	excludePatterns: "",
	maxFileSizeMB: 50,
	deleteSafetyLimit: 25,
};

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

/** A deep copy. Settings are plain JSON data; structuredClone is missing from older mobile WebViews. */
export function cloneSettings(s: Settings): Settings {
	return JSON.parse(JSON.stringify(s)) as Settings;
}

/** Merge layers onto the defaults; later layers win, nested backend objects merge field by field. */
export function mergeSettings(...layers: (DeepPartial<Settings> | null | undefined)[]): Settings {
	const out = cloneSettings(DEFAULT_SETTINGS);
	for (const layer of layers) {
		if (!layer) continue;
		for (const [key, value] of Object.entries(layer)) {
			// Own keys only: a "__proto__" key from parsed JSON must not reach the prototype.
			if (value === undefined || !Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key)) continue;
			const target = out as unknown as Record<string, unknown>;
			if (value && typeof value === "object" && !Array.isArray(value) && typeof target[key] === "object") {
				target[key] = { ...(target[key] as object), ...stripUndefined(value as object) };
			} else {
				target[key] = value;
			}
		}
	}
	return out;
}

function stripUndefined(obj: object): object {
	return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

/** Stable identity of the remote location. Sync history is only valid for the remote it was recorded against. */
export function remoteIdentity(s: Settings): string {
	switch (s.backend) {
		case "webdav":
			return `webdav|${s.webdav.url.replace(/\/+$/, "")}|${s.webdav.username}`;
		case "s3":
			return `s3|${s.s3.endpoint.replace(/\/+$/, "")}|${s.s3.bucket}|${trimSlashes(s.s3.prefix)}`;
		case "github":
			return `github|${s.github.owner}/${s.github.repo}|${s.github.branch}|${trimSlashes(s.github.prefix)}`;
		case "couchdb":
			return `couchdb|${s.couchdb.url.replace(/\/+$/, "")}|${s.couchdb.database}`;
	}
}

export function trimSlashes(p: string): string {
	return p.replace(/^\/+|\/+$/g, "");
}

/** A server address as typed, with https:// assumed when it has no scheme. Throws if it does not parse. */
export function serverUrl(address: string): URL {
	const text = address.trim();
	return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
}

/** Bucket names that can be the first label of a host name (virtual-hosted requests). */
const HOST_BUCKET = /^(?!.*\.\.)[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

/** Where S3 requests go: the endpoint, with the bucket in the path (path-style) or in the host name. */
export function s3Location(cfg: S3Config): { protocol: string; host: string; path: string } {
	const endpoint = serverUrl(cfg.endpoint);
	const basePath = endpoint.pathname.replace(/\/+$/, "");
	if (cfg.pathStyle) return { protocol: endpoint.protocol, host: endpoint.host, path: `${basePath}/${encodeSegment(cfg.bucket)}` };
	if (!HOST_BUCKET.test(cfg.bucket)) {
		throw new Error(
			`Bucket "${cfg.bucket}" cannot be part of a host name. Turn on path-style URLs, or use 3–63 lowercase letters, digits, dots and hyphens.`,
		);
	}
	return { protocol: endpoint.protocol, host: `${cfg.bucket}.${endpoint.host}`, path: basePath };
}

/** The field holding the server address, for backends where the user types one. */
export const ADDRESS_FIELDS: Partial<Record<BackendKind, string>> = { webdav: "url", s3: "endpoint", couchdb: "url" };

/** Where the active backend sends the vault, as shown before connecting; null if the settings do not say yet. */
export function remoteTarget(s: Settings): string | null {
	try {
		switch (s.backend) {
			case "webdav": {
				if (!s.webdav.url.trim()) return null;
				const u = serverUrl(s.webdav.url);
				return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
			}
			case "s3": {
				if (!s.s3.endpoint.trim() || !s.s3.bucket) return null;
				const { protocol, host, path } = s3Location(s.s3);
				const prefix = trimSlashes(s.s3.prefix);
				return `${protocol}//${host}${path}${prefix ? `/${prefix}` : ""}`;
			}
			case "github": {
				const { owner, repo, branch } = s.github;
				const prefix = trimSlashes(s.github.prefix);
				if (!owner || !repo) return null;
				return `https://github.com/${owner}/${repo}, branch ${branch}${prefix ? `, folder ${prefix}` : ""}`;
			}
			case "couchdb": {
				if (!s.couchdb.url.trim()) return null;
				const u = serverUrl(s.couchdb.url);
				const db = s.couchdb.database ? `/${encodeURIComponent(s.couchdb.database)}` : "";
				return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}${db}`;
			}
		}
	} catch {
		return null;
	}
}

/**
 * Who a backend's saved credentials are for: the server's scheme and host (GitHub: the repository).
 * A setup link that changes it must not inherit them. Null when the settings do not name a server.
 */
export function serverIdentity(s: Settings, kind: BackendKind = s.backend): string | null {
	try {
		switch (kind) {
			case "webdav":
				return s.webdav.url.trim() ? serverUrl(s.webdav.url).origin : null;
			case "s3":
				return s.s3.endpoint.trim() ? serverUrl(s.s3.endpoint).origin : null;
			case "github":
				return s.github.owner && s.github.repo ? `${s.github.owner}/${s.github.repo}`.toLowerCase() : null;
			case "couchdb":
				return s.couchdb.url.trim() ? serverUrl(s.couchdb.url).origin : null;
		}
	} catch {
		return null;
	}
}

/** A problem with where the active backend points, or null. Fields that are still empty are not checked. */
export function targetProblem(s: Settings): string | null {
	const label = (key: string) => BACKEND_FIELDS[s.backend].find((f) => f.key === key)?.label ?? key;
	const address = ADDRESS_FIELDS[s.backend];
	if (address) {
		const value = (s[s.backend] as unknown as Record<string, string>)[address];
		if (value.trim()) {
			let url: URL;
			try {
				url = serverUrl(value);
			} catch {
				return `${label(address)} is not a valid address`;
			}
			if (url.protocol !== "https:" && url.protocol !== "http:") return `${label(address)} must start with https:// or http://`;
		}
	}
	if (s.backend === "s3" && s.s3.endpoint.trim() && s.s3.bucket) {
		try {
			s3Location(s.s3);
		} catch (e) {
			return errorMessage(e);
		}
	}
	if ((s.backend === "s3" || s.backend === "github") && hasDotSegment(trimSlashes(s[s.backend].prefix))) {
		return `${label("prefix")} cannot have a folder named "." or ".."; leave it empty to use the whole ${s.backend === "s3" ? "bucket" : "repository"}`;
	}
	if (s.backend === "github") {
		for (const key of ["owner", "repo"] as const) {
			const name = s.github[key];
			if (name && (!/^[A-Za-z0-9_.-]+$/.test(name) || name === "." || name === "..")) return `${label(key)} "${name}" is not a GitHub name`;
		}
	}
	return null;
}

/** Returns a human-readable problem with the active backend's settings, or null if it looks usable. */
export function validateBackend(s: Settings): string | null {
	const missing = (fields: Record<string, string>) => {
		const empty = Object.entries(fields).filter(([, v]) => !v.trim()).map(([k]) => k);
		return empty.length ? `Missing ${empty.join(", ")}` : null;
	};
	const fields: Record<string, string> =
		s.backend === "webdav"
			? { URL: s.webdav.url }
			: s.backend === "s3"
				? {
						endpoint: s.s3.endpoint,
						region: s.s3.region,
						bucket: s.s3.bucket,
						"access key ID": s.s3.accessKeyId,
						"secret access key": s.s3.secretAccessKey,
					}
				: s.backend === "github"
					? { token: s.github.token, owner: s.github.owner, repo: s.github.repo, branch: s.github.branch }
					: { URL: s.couchdb.url, database: s.couchdb.database };
	return missing(fields) ?? targetProblem(s);
}

/** setTimeout/setInterval run a longer delay immediately, so the timer options stop at this. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

export type NumberOption = { [K in keyof SyncOptions]: SyncOptions[K] extends number ? K : never }[keyof SyncOptions];

/** Largest value of each numeric sync option. */
export const SYNC_OPTION_MAX: Record<NumberOption, number> = {
	intervalMinutes: Math.floor(MAX_TIMER_MS / 60_000),
	syncOnChangeDelaySeconds: Math.floor(MAX_TIMER_MS / 1000),
	maxFileSizeMB: Infinity,
	deleteSafetyLimit: Infinity,
};

/** A numeric sync option brought down to its largest value, or null if `value` is not a number ≥ 0. */
export function clampOption(key: NumberOption, value: unknown): number | null {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
	return Math.min(value, SYNC_OPTION_MAX[key]);
}

export const SYNC_OPTION_KEYS: (keyof SyncOptions)[] = [
	"intervalMinutes",
	"syncOnStartup",
	"syncOnResume",
	"syncOnChangeDelaySeconds",
	"syncConfigDir",
	"excludePatterns",
	"maxFileSizeMB",
	"deleteSafetyLimit",
];

/** How the setup webapp and the import dialog name each sync option, with an optional hint. */
export const SYNC_OPTION_LABELS: Record<keyof SyncOptions, [label: string, hint?: string]> = {
	intervalMinutes: ["Sync every N minutes", "While Obsidian is open. 0 turns it off."],
	syncOnStartup: ["Sync when Obsidian starts"],
	syncOnResume: ["Sync when Obsidian comes back to the foreground"],
	syncOnChangeDelaySeconds: ["Sync N seconds after edits", "0 turns it off."],
	syncConfigDir: ["Also sync settings, themes and plugins", "The .obsidian folder, except the workspace layout and caches."],
	excludePatterns: ["Exclude", "One pattern per line, e.g. Private/ or *.mp4"],
	maxFileSizeMB: ["Largest file (MB)", "Bigger files are skipped."],
	deleteSafetyLimit: ["Deletion safety limit", "Stop a sync that would delete more files than this. 0 turns it off."],
};

/** The fields of `current` that differ from `base` (what is worth persisting on top of baked defaults). */
export function diffSettings(current: Settings, base: Settings): DeepPartial<Settings> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(current)) {
		const baseValue = (base as unknown as Record<string, unknown>)[key];
		if (value && typeof value === "object") {
			const nested = Object.fromEntries(
				Object.entries(value).filter(([k, v]) => v !== (baseValue as Record<string, unknown>)?.[k]),
			);
			if (Object.keys(nested).length) out[key] = nested;
		} else if (value !== baseValue) {
			out[key] = value;
		}
	}
	return out as DeepPartial<Settings>;
}

export interface S3Preset {
	label: string;
	endpoint: string;
	region: string;
	pathStyle: boolean;
	note: string;
}

/** Starting points for common S3-compatible services; `<…>` parts still need filling in. */
export const S3_PRESETS: Record<string, S3Preset> = {
	garage: {
		label: "Garage",
		endpoint: "https://s3.garage.example.com",
		region: "garage",
		pathStyle: true,
		note: "The endpoint is Garage's S3 API (api_bind_addr in garage.toml, usually behind a reverse proxy), not its web UI or website endpoint. Region must match s3_region in garage.toml (default \"garage\"). Create a key with `garage key create` and grant it the bucket with `garage bucket allow --read --write`.",
	},
	r2: {
		label: "Cloudflare R2",
		endpoint: "https://<account-id>.r2.cloudflarestorage.com",
		region: "auto",
		pathStyle: true,
		note: "Use an R2 API token with Object Read & Write on the bucket.",
	},
	b2: {
		label: "Backblaze B2",
		endpoint: "https://s3.<region>.backblazeb2.com",
		region: "<region>",
		pathStyle: true,
		note: "Region is the part of the bucket's S3 endpoint after \"s3.\", e.g. us-west-004.",
	},
	aws: {
		label: "Amazon S3",
		endpoint: "https://s3.<region>.amazonaws.com",
		region: "<region>",
		pathStyle: false,
		note: "Use an IAM user limited to this bucket (s3:ListBucket, s3:GetObject, s3:PutObject, s3:DeleteObject).",
	},
	minio: {
		label: "MinIO",
		endpoint: "https://minio.example.com",
		region: "us-east-1",
		pathStyle: true,
		note: "Phones need HTTPS with a certificate they trust.",
	},
};

/** One connection setting, described once for the settings tab, the setup webapp and `.env` files. */
export interface FieldSpec {
	key: string;
	label: string;
	/** Variable name in `.env`. */
	env: string;
	desc?: string;
	placeholder?: string;
	secret?: boolean;
	/** Kept as typed instead of trimmed: a password may begin or end with a space. */
	exact?: boolean;
	toggle?: boolean;
}

/** What a typed value is stored as. Addresses, names and tokens lose stray spaces from pasting. */
export function enteredValue(field: FieldSpec, typed: string): string {
	return field.exact ? typed : typed.trim();
}

export const BACKEND_FIELDS: Record<BackendKind, FieldSpec[]> = {
	webdav: [
		{ key: "url", label: "Folder URL", env: "WEBDAV_URL", placeholder: "https://cloud.example.com/remote.php/dav/files/me/Vault", desc: "WebDAV folder for the vault; created if missing." },
		{ key: "username", label: "Username", env: "WEBDAV_USERNAME" },
		{ key: "password", label: "Password", env: "WEBDAV_PASSWORD", secret: true, exact: true, desc: "Prefer an app password where the server offers one." },
	],
	s3: [
		{ key: "endpoint", label: "Endpoint", env: "S3_ENDPOINT", placeholder: "https://garage.example.com", desc: "Service URL without the bucket name." },
		{ key: "region", label: "Region", env: "S3_REGION", placeholder: "garage" },
		{ key: "bucket", label: "Bucket", env: "S3_BUCKET", placeholder: "obsidian" },
		{ key: "accessKeyId", label: "Access key ID", env: "S3_ACCESS_KEY_ID" },
		{ key: "secretAccessKey", label: "Secret access key", env: "S3_SECRET_ACCESS_KEY", secret: true },
		{ key: "prefix", label: "Folder in bucket", env: "S3_PREFIX", placeholder: "optional", desc: "Keeps the vault under this prefix, so one bucket can hold several vaults." },
		{ key: "pathStyle", label: "Path-style URLs", env: "S3_PATH_STYLE", toggle: true, desc: "endpoint/bucket/key instead of bucket.endpoint/key. Needed by Garage, MinIO and most self-hosted servers." },
	],
	github: [
		{ key: "token", label: "Access token", env: "GITHUB_TOKEN", secret: true, desc: "Fine-grained token limited to this repository with Contents: read and write." },
		{ key: "owner", label: "Owner", env: "GITHUB_OWNER", placeholder: "your-user-or-org" },
		{ key: "repo", label: "Repository", env: "GITHUB_REPO", placeholder: "vault", desc: "Use a private repository; it must already exist (it may be empty)." },
		{ key: "branch", label: "Branch", env: "GITHUB_BRANCH" },
		{ key: "prefix", label: "Folder in repository", env: "GITHUB_PREFIX", placeholder: "optional" },
	],
	couchdb: [
		{ key: "url", label: "Server URL", env: "COUCHDB_URL", placeholder: "https://couch.example.com" },
		{ key: "database", label: "Database", env: "COUCHDB_DATABASE", desc: "Created if missing. Not compatible with Self-hosted LiveSync databases." },
		{ key: "username", label: "Username", env: "COUCHDB_USERNAME" },
		{ key: "password", label: "Password", env: "COUCHDB_PASSWORD", secret: true, exact: true },
	],
};

/** `.env` names for the sync options. */
export const SYNC_OPTION_ENV: Record<keyof SyncOptions, string> = {
	intervalMinutes: "SYNC_INTERVAL_MINUTES",
	syncOnStartup: "SYNC_ON_STARTUP",
	syncOnResume: "SYNC_ON_RESUME",
	syncOnChangeDelaySeconds: "SYNC_ON_CHANGE_DELAY_SECONDS",
	syncConfigDir: "SYNC_CONFIG_DIR",
	excludePatterns: "SYNC_EXCLUDE",
	maxFileSizeMB: "SYNC_MAX_FILE_SIZE_MB",
	deleteSafetyLimit: "SYNC_DELETE_SAFETY_LIMIT",
};
