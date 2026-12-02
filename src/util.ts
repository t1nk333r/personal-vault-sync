// Byte, hashing and path helpers that only rely on Web APIs (WebCrypto, TextEncoder, btoa),
// so they behave the same on desktop, iOS, Android, in the setup webapp and under Node tests.

export type Bytes = ArrayBuffer | Uint8Array;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function utf8(s: string): Uint8Array {
	return encoder.encode(s);
}

export function fromUtf8(b: Bytes): string {
	return decoder.decode(b instanceof Uint8Array ? b : new Uint8Array(b));
}

/** A standalone ArrayBuffer holding exactly these bytes (requestUrl and WebCrypto want plain buffers). */
export function toArrayBuffer(b: Bytes | string): ArrayBuffer {
	if (typeof b === "string") b = utf8(b);
	if (b instanceof ArrayBuffer) return b;
	return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

export function toHex(b: Bytes): string {
	const u = b instanceof Uint8Array ? b : new Uint8Array(b);
	let s = "";
	for (let i = 0; i < u.length; i++) s += u[i].toString(16).padStart(2, "0");
	return s;
}

/** `bytes` random bytes as hex, for identifiers that must not collide across devices. */
export function randomHex(bytes: number): string {
	return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256Hex(data: Bytes | string): Promise<string> {
	return toHex(await crypto.subtle.digest("SHA-256", toArrayBuffer(data)));
}

export async function sha1Hex(data: Bytes | string): Promise<string> {
	return toHex(await crypto.subtle.digest("SHA-1", toArrayBuffer(data)));
}

export async function hmacSha256(key: Bytes | string, data: string): Promise<ArrayBuffer> {
	const k = await crypto.subtle.importKey("raw", toArrayBuffer(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return crypto.subtle.sign("HMAC", k, toArrayBuffer(data));
}

export function concatBytes(...parts: Bytes[]): Uint8Array {
	const arrays = parts.map((p) => (p instanceof Uint8Array ? p : new Uint8Array(p)));
	const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
	let offset = 0;
	for (const a of arrays) {
		out.set(a, offset);
		offset += a.length;
	}
	return out;
}

export function base64Encode(b: Bytes): string {
	const u = b instanceof Uint8Array ? b : new Uint8Array(b);
	// Encoded in pieces of a multiple of 3 bytes, so no binary string of a whole (possibly large) file is built.
	const parts: string[] = [];
	const chunk = 3 * 0x2000;
	for (let i = 0; i < u.length; i += chunk) {
		parts.push(btoa(String.fromCharCode.apply(null, u.subarray(i, i + chunk) as unknown as number[])));
	}
	return parts.join("");
}

export function base64Decode(s: string): Uint8Array {
	const binary = atob(s.replace(/\s+/g, ""));
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

export function base64UrlEncode(b: Bytes): string {
	return base64Encode(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecode(s: string): Uint8Array {
	const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
	return base64Decode(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
}

/** RFC 3986 encoding of one path segment (encodeURIComponent leaves !'()* alone). */
export function encodeSegment(s: string): string {
	return encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

export function encodePath(path: string): string {
	return path.split("/").map(encodeSegment).join("/");
}

/** True when a folder in the path is "." or "..", which URLs and file systems resolve rather than keep. */
export function hasDotSegment(path: string): boolean {
	return path.split("/").some((s) => s === "." || s === "..");
}

export function parentDir(path: string): string {
	const i = path.lastIndexOf("/");
	return i < 0 ? "" : path.slice(0, i);
}

/** All ancestor folders of a file path, outermost first: "a/b/c.md" -> ["a", "a/b"]. */
export function ancestorDirs(path: string): string[] {
	const parts = path.split("/").slice(0, -1);
	return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

/** The two DataAdapter calls removeEmptyDirs needs. */
export interface DirAdapter {
	list(dir: string): Promise<{ files: string[]; folders: string[] }>;
	rmdir(dir: string, recursive: boolean): Promise<void>;
}

/**
 * Remove `dir`, then its parents, while they are empty on disk. Only the disk listing counts: the vault
 * index never shows dot-entries (.git, .DS_Store), and on mobile rmdir is recursive whatever it is told.
 */
export async function removeEmptyDirs(adapter: DirAdapter, dir: string): Promise<void> {
	for (; dir; dir = parentDir(dir)) {
		const listing = await adapter.list(dir);
		if (listing.files.length > 0 || listing.folders.length > 0) return;
		await adapter.rmdir(dir, false);
	}
}

/**
 * Canonical form used to match the same file across devices and servers. Like Obsidian's normalizePath,
 * it turns no-break spaces into plain ones: the vault names a downloaded file that way, so a remote key
 * that kept them would look like a different file on the next sync.
 */
export function normalizeKey(path: string): string {
	return path
		.normalize("NFC")
		.replace(/[\u00A0\u202F]/g, " ")
		.replace(/\\/g, "/")
		.replace(/\/{2,}/g, "/")
		.replace(/^\/+|\/+$/g, "");
}

/**
 * Compile gitignore-style globs: `*`, `?` and `[...]` stay inside a path segment, `**` crosses them,
 * a trailing `/` means "this folder and everything in it", and a pattern without `/` matches
 * a file or folder name anywhere in the vault. Unlike .gitignore, `!` does not re-include and
 * a backslash separates folders instead of escaping; see unsupportedGlobs.
 */
export function compileGlobs(patterns: string[]): (path: string) => boolean {
	const regexes = patterns
		// Paths are compared in normalizeKey's form; a name typed on macOS may arrive decomposed.
		.map((p) => p.trim().normalize("NFC").replace(/[\u00A0\u202F]/g, " "))
		.filter((p) => p && !p.startsWith("#"))
		.map(globToRegExp);
	return (path) => regexes.some((r) => r.test(path));
}

/** Pattern lines whose .gitignore meaning these globs do not share: a leading `!`, or a backslash escape. */
export function unsupportedGlobs(patterns: string[]): string[] {
	return patterns.map((p) => p.trim()).filter((p) => !p.startsWith("#") && (p.startsWith("!") || p.includes("\\")));
}

function globToRegExp(pattern: string): RegExp {
	let p = pattern.replace(/\\/g, "/");
	const anchored = p.replace(/\/$/, "").includes("/");
	p = p.replace(/^\//, "");
	if (p.endsWith("/")) p += "**";
	let re = "";
	for (let i = 0; i < p.length; i++) {
		const c = p[i];
		if (c === "*" && p[i + 1] === "*") {
			const slashAfter = p[i + 2] === "/";
			re += slashAfter ? "(?:.*/)?" : ".*";
			i += slashAfter ? 2 : 1;
		} else if (c === "*") re += "[^/]*";
		else if (c === "?") re += "[^/]";
		else {
			const cls = c === "[" ? charClass(p, i) : null;
			if (cls) {
				re += cls[0];
				i = cls[1];
			} else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	// Matching a folder also matches everything inside it. The u flag lets ? and [...] take a whole emoji.
	return new RegExp((anchored ? "^" : "^(?:.*/)?") + re + "(?:/.*)?$", "u");
}

/**
 * The `[...]` class starting at p[start], as a regex that never matches `/`, and the index of its `]`.
 * `[!...]` and `[^...]` negate, and a `]` right after the opening is part of the set, as in .gitignore.
 * Null when there is no closing `]` or the set is invalid (a reversed range): then `[` is literal.
 */
function charClass(p: string, start: number): [string, number] | null {
	let i = start + 1;
	const negated = p[i] === "!" || p[i] === "^";
	if (negated) i++;
	const end = p.indexOf("]", p[i] === "]" ? i + 1 : i);
	if (end < 0) return null;
	const set = p.slice(i, end).replace(/[\\\]\[^]/g, "\\$&");
	const cls = negated ? `[^/${set}]` : `(?!/)[${set}]`;
	try {
		new RegExp(cls, "u");
	} catch {
		return null;
	}
	return [cls, end];
}

/** Longest file name, in UTF-8 bytes, on Android and Apple file systems (NTFS counts 255 UTF-16 units, never more). */
const MAX_NAME_BYTES = 255;

/** "Notes/Plan.md" -> "Notes/Plan (conflict 2026-12-01 153012).md" */
export function conflictPath(path: string, when: Date, attempt = 0): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	const stamp =
		`${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ` +
		`${pad(when.getHours())}${pad(when.getMinutes())}${pad(when.getSeconds())}`;
	const suffix = ` (conflict ${stamp}${attempt ? ` ${attempt + 1}` : ""})`;
	const dir = parentDir(path);
	const name = path.slice(dir ? dir.length + 1 : 0);
	const dot = name.lastIndexOf(".");
	let base = dot > 0 ? name.slice(0, dot) : name;
	let ext = dot > 0 ? name.slice(dot) : "";
	// Shorten the name rather than fail to write the copy: ext4 and APFS allow 255 bytes per name.
	if (utf8(suffix + ext).byteLength >= MAX_NAME_BYTES) [base, ext] = [name, ""];
	const renamed = fitBytes(base, MAX_NAME_BYTES - utf8(suffix + ext).byteLength) + suffix + ext;
	return dir ? `${dir}/${renamed}` : renamed;
}

/** The longest start of `s` that fits in `max` UTF-8 bytes, without splitting a character. */
function fitBytes(s: string, max: number): string {
	let out = "";
	let bytes = 0;
	for (const c of s) {
		bytes += utf8(c).byteLength;
		if (bytes > max) break;
		out += c;
	}
	return out;
}

/** Run tasks with at most `limit` in flight. */
export async function runPool<T>(items: T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) await task(items[next++]);
	});
	await Promise.all(workers);
}

export function errorMessage(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}
