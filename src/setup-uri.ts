// Setup links: obsidian://personal-vault-sync?c=<config> or ?e=<encrypted config>.
// Shared by the plugin (show / import) and the setup webapp (generate), so no Obsidian imports here.

import { BACKEND_FIELDS, BACKEND_LABELS, BackendKind, DEFAULT_SETTINGS, DeepPartial, Settings, SYNC_OPTION_KEYS } from "./config";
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

/** Keep only known settings with the right types; a scanned code is not trusted to shape the settings object. */
export function sanitize(input: unknown): SetupConfig {
	if (!input || typeof input !== "object") throw new Error("The setup link holds no settings");
	const src = input as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	if (typeof src.backend === "string" && src.backend in BACKEND_LABELS) out.backend = src.backend as BackendKind;
	for (const kind of Object.keys(BACKEND_LABELS) as BackendKind[]) {
		const given = src[kind];
		if (!given || typeof given !== "object") continue;
		const clean: Record<string, unknown> = {};
		for (const [field, def] of Object.entries(DEFAULT_SETTINGS[kind])) {
			const value = (given as Record<string, unknown>)[field];
			if (typeof value === typeof def) clean[field] = value;
		}
		if (Object.keys(clean).length) out[kind] = clean;
	}
	for (const key of SYNC_OPTION_KEYS) {
		if (typeof src[key] === typeof DEFAULT_SETTINGS[key]) out[key] = src[key];
	}
	if (!out.backend) throw new Error("The setup link does not say which storage to use");
	return out as SetupConfig;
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

/** Human-readable lines describing what a setup link would configure (secrets masked). */
export function describeSetup(config: SetupConfig): string[] {
	const kind = config.backend;
	if (!kind) return [];
	const lines = [`Storage: ${BACKEND_LABELS[kind]}`];
	const group = (config[kind] ?? {}) as Record<string, unknown>;
	for (const field of BACKEND_FIELDS[kind]) {
		const value = group[field.key];
		if (value === undefined || value === "") continue;
		const shown = field.secret ? "••••••" : field.toggle ? (value ? "on" : "off") : String(value);
		lines.push(`${field.label}: ${shown}`);
	}
	const options = SYNC_OPTION_KEYS.filter((k) => config[k] !== undefined);
	if (options.length) lines.push(`Also sets: ${options.join(", ")}`);
	return lines;
}
