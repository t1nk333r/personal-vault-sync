// Setup links: obsidian://personal-vault-sync?c=<config> or ?e=<encrypted config>.
// Shared by the plugin (show / import) and the setup webapp (generate), so no Obsidian imports here.

import {
	ADDRESS_FIELDS,
	BACKEND_FIELDS,
	BACKEND_LABELS,
	BackendKind,
	clampOption,
	DEFAULT_SETTINGS,
	DeepPartial,
	mergeSettings,
	NumberOption,
	remoteTarget,
	serverIdentity,
	Settings,
	SYNC_OPTION_KEYS,
	SYNC_OPTION_LABELS,
	targetProblem,
} from "./config";
import { base64UrlDecode, base64UrlEncode, concatBytes, fromUtf8, toArrayBuffer, utf8 } from "./util";

export const PROTOCOL_ACTION = "personal-vault-sync";
export type SetupConfig = DeepPartial<Settings>;

const PBKDF2_ITERATIONS = 600_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;

/** The active backend's connection details plus any sync options changed from the defaults. */
export function pickForExport(s: Settings): SetupConfig {
	const out: Record<string, unknown> = { backend: s.backend, [s.backend]: { ...s[s.backend] } };
	for (const key of SYNC_OPTION_KEYS) if (s[key] !== DEFAULT_SETTINGS[key]) out[key] = s[key];
	return out as SetupConfig;
}

export async function encodeSetupUri(config: SetupConfig, passphrase?: string): Promise<string> {
	const json = utf8(JSON.stringify(config));
	if (!passphrase) return `obsidian://${PROTOCOL_ACTION}?c=${base64UrlEncode(json)}`;
	const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
	const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
	const key = await deriveKey(passphrase, salt);
	const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, toArrayBuffer(json));
	return `obsidian://${PROTOCOL_ACTION}?e=${base64UrlEncode(concatBytes(salt, iv, sealed))}`;
}

export interface SetupParams {
	c?: string;
	e?: string;
}

/** Accepts a full setup link (pasted or scanned). Throws if it is not one. */
export function parseSetupUri(text: string): SetupParams {
	let url: URL;
	try {
		url = new URL(text.trim());
	} catch {
		throw new Error("That is not a setup link");
	}
	const action = url.hostname || url.pathname.replace(/^\/+/, "");
	const c = url.searchParams.get("c") ?? undefined;
	const e = url.searchParams.get("e") ?? undefined;
	if (url.protocol !== "obsidian:" || action !== PROTOCOL_ACTION || (!c && !e)) throw new Error("That is not a setup link");
	return { c, e };
}

export function isEncryptedSetup(params: SetupParams): boolean {
	return !params.c && !!params.e;
}

export async function decodeSetup(params: SetupParams, passphrase?: string): Promise<SetupConfig> {
	let json: string;
	if (params.c) {
		json = fromUtf8(base64UrlDecode(params.c));
	} else if (params.e) {
		if (!passphrase) throw new Error("This setup link needs its passphrase");
		const bytes = base64UrlDecode(params.e);
		if (bytes.length <= SALT_BYTES + IV_BYTES) throw new Error("The setup link is damaged");
		const salt = bytes.slice(0, SALT_BYTES);
		const iv = bytes.slice(SALT_BYTES, SALT_BYTES + IV_BYTES);
		const key = await deriveKey(passphrase, salt);
		try {
			json = fromUtf8(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, toArrayBuffer(bytes.slice(SALT_BYTES + IV_BYTES))));
		} catch {
			throw new Error("Wrong passphrase");
		}
	} else {
		throw new Error("That is not a setup link");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		throw new Error("The setup link is damaged");
	}
	return sanitize(parsed);
}

/**
 * Keep only the chosen storage's settings and known options with the right types; a scanned code is not
 * trusted to shape the settings object. Rejects server addresses that do not plainly say where they go.
 */
export function sanitize(input: unknown): SetupConfig {
	if (!input || typeof input !== "object") throw new Error("The setup link holds no settings");
	const src = input as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	const kind = src.backend;
	if (typeof kind !== "string" || !Object.prototype.hasOwnProperty.call(BACKEND_LABELS, kind)) {
		throw new Error("The setup link does not say which storage to use");
	}
	out.backend = kind;
	const given = src[kind];
	if (given && typeof given === "object") {
		const clean: Record<string, unknown> = {};
		for (const [field, def] of Object.entries(DEFAULT_SETTINGS[kind as BackendKind])) {
			const value = (given as Record<string, unknown>)[field];
			if (typeof value === typeof def) clean[field] = value;
		}
		const address = ADDRESS_FIELDS[kind as BackendKind];
		if (address && typeof clean[address] === "string" && hidesServer(clean[address])) {
			const label = BACKEND_FIELDS[kind as BackendKind].find((f) => f.key === address)?.label ?? address;
			throw new Error(`The setup link's ${label.toLowerCase()} has characters that hide which server it points to`);
		}
		if (Object.keys(clean).length) out[kind] = clean;
	}
	for (const key of SYNC_OPTION_KEYS) {
		const value = src[key];
		const def = DEFAULT_SETTINGS[key];
		if (typeof def === "number") {
			const n = clampOption(key as NumberOption, value);
			if (n !== null) out[key] = n;
		} else if (typeof value === typeof def) {
			out[key] = value;
		}
	}
	const problem = targetProblem(mergeSettings(out as SetupConfig));
	if (problem) throw new Error(`The setup link cannot be used: ${problem}`);
	return out as SetupConfig;
}

/**
 * True when the host part of an address could read as one server but connect to another: user info
 * (`trusted.example@other.example`), backslashes or percent escapes the URL parser turns into other
 * characters, and anything beyond printable ASCII (look-alike slashes and letters).
 */
function hidesServer(address: string): boolean {
	const authority = /^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/?#]*)/i.exec(address.trim())?.[1] ?? "";
	return !/^[\x21-\x7e]*$/.test(authority) || /[@\\%]/.test(authority);
}

/**
 * Settings after importing a setup link. When the link points the storage at a different server, the
 * credentials saved for the old one are dropped instead of being sent to the new one.
 */
export function applySetup(current: Settings, config: SetupConfig): Settings {
	const next = mergeSettings(current, config);
	const kind = next.backend;
	if (serverIdentity(current, kind) !== serverIdentity(next, kind)) {
		Object.assign(next, { [kind]: mergeSettings({ [kind]: config[kind] })[kind] });
	}
	return next;
}

async function deriveKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
	const material = await crypto.subtle.importKey("raw", toArrayBuffer(utf8(passphrase)), "PBKDF2", false, ["deriveKey"]);
	return crypto.subtle.deriveKey(
		{ name: "PBKDF2", hash: "SHA-256", salt: toArrayBuffer(salt), iterations: PBKDF2_ITERATIONS },
		material,
		{ name: "AES-GCM", length: 256 },
		false,
		["encrypt", "decrypt"],
	);
}

/** Settings in a setup link that need a second look before importing. */
export function setupWarnings(config: SetupConfig): string[] {
	const out: string[] = [];
	if (config.syncConfigDir === true) {
		out.push("Warning: this syncs plugins too. Plugins installed on other devices will be installed and run on this one.");
	}
	if (config.deleteSafetyLimit === 0) out.push("Warning: this turns off the deletion safety limit, so a sync can delete any number of files.");
	return out;
}

/**
 * Human-readable lines describing what a setup link would configure (secrets masked). With `current`,
 * also says what changes on this device.
 */
export function describeSetup(config: SetupConfig, current?: Settings): string[] {
	const kind = config.backend;
	if (!kind) return [];
	const after = applySetup(current ?? DEFAULT_SETTINGS, config);
	const lines = [`Storage: ${BACKEND_LABELS[kind]}`];
	const target = remoteTarget(after);
	if (target) lines.push(`Sends the vault to: ${target}`);
	if (current) {
		const before = remoteTarget(current);
		if (before && before !== target) lines.push(`Until now: ${before}`);
		const oldServer = serverIdentity(current, kind);
		if (oldServer !== null && oldServer !== serverIdentity(after, kind)) {
			const old = current[kind] as unknown as Record<string, unknown>;
			const cleared = BACKEND_FIELDS[kind].filter((f) => f.secret && old[f.key] && !(after[kind] as unknown as Record<string, unknown>)[f.key]);
			if (cleared.length) {
				lines.push(`This device's saved ${cleared.map((f) => f.label.toLowerCase()).join(" and ")} will be cleared: it was for a different server.`);
			}
		}
	}
	const group = (config[kind] ?? {}) as Record<string, unknown>;
	for (const field of BACKEND_FIELDS[kind]) {
		const value = group[field.key];
		if (value === undefined || value === "") continue;
		const shown = field.secret ? "••••••" : field.toggle ? (value ? "on" : "off") : String(value);
		lines.push(`${field.label}: ${shown}`);
	}
	for (const key of SYNC_OPTION_KEYS) {
		const value = config[key];
		if (value === undefined) continue;
		let shown: string;
		if (typeof value === "boolean") shown = value ? "on" : "off";
		else if (key === "excludePatterns") {
			const patterns = String(value)
				.split("\n")
				.map((p) => p.trim())
				.filter(Boolean);
			shown = patterns.length ? patterns.join(", ") : "none";
		} else shown = String(value);
		lines.push(`${SYNC_OPTION_LABELS[key][0]}: ${shown}`);
	}
	return [...lines, ...setupWarnings(config)];
}
