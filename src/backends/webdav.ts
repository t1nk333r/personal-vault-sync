import { serverUrl, type WebDavConfig } from "../config";
import { basicAuth, changedDuringSync, expectStatus, HttpClient, HttpResponse, responseText, sameEtag } from "../http";
import { ancestorDirs, encodePath, normalizeKey, runPool } from "../util";
import type { Backend, RemoteEntry, XmlParser } from "./types";
import { childElements, childText, descendants, documentRoot } from "./xml";

const PROPFIND_BODY =
	'<?xml version="1.0" encoding="utf-8"?>' +
	'<d:propfind xmlns:d="DAV:"><d:prop>' +
	"<d:resourcetype/><d:getetag/><d:getcontentlength/><d:getlastmodified/>" +
	"</d:prop></d:propfind>";

interface DavItem {
	/** Path relative to the vault root folder, as the server spells it. */
	path: string;
	isDir: boolean;
	rev: string;
	size?: number;
}

/** Plain WebDAV: one file per vault path below the configured folder URL. */
export class WebDavBackend implements Backend {
	readonly batching = false;
	private readonly base: string;
	private readonly basePath: string;
	/** The folder's path as the server's hrefs spell it, learned from listing it. */
	private hrefBase: string | null = null;
	private readonly auth: Record<string, string>;
	private readonly createdDirs = new Map<string, Promise<void>>();
	/** Cleared when the server mishandles If-Match / If-None-Match; writes then rely on expectRev alone. */
	private conditions = true;

	constructor(
		cfg: WebDavConfig,
		private readonly http: HttpClient,
		private readonly parseXml: XmlParser,
	) {
		this.base = serverUrl(cfg.url).href.replace(/\/+$/, "") + "/";
		this.basePath = safeDecode(new URL(this.base).pathname).replace(/\/+$/, "");
		this.auth = basicAuth(cfg.username, cfg.password);
	}

	async list(): Promise<Map<string, RemoteEntry>> {
		const out = new Map<string, RemoteEntry>();
		const root = await this.propfind("", "1");
		if (root === null) {
			await this.createRoot();
			return out;
		}
		const visited = new Set<string>([""]);
		let pending = [root];
		while (pending.length) {
			const subdirs: string[] = [];
			for (const items of pending) {
				for (const item of items) {
					if (item.isDir) {
						if (!visited.has(item.path)) subdirs.push(item.path);
						visited.add(item.path);
					}
					else {
						const key = normalizeKey(item.path);
						out.set(key, { rev: item.rev, size: item.size, ...(key !== item.path ? { raw: item.path } : {}) });
					}
				}
			}
			const next: DavItem[][] = [];
			await runPool(subdirs, 4, async (dir) => {
				const items = await this.propfind(dir, "1");
				if (items) next.push(items);
			});
			pending = next;
		}
		return out;
	}

	async get(key: string, entry: RemoteEntry): Promise<ArrayBuffer> {
		const res = await this.http({ url: this.fileUrl(entry.raw ?? key), method: "GET", headers: this.auth });
		return expectStatus(res, [200], `Downloading ${key}`).body;
	}

	/** Writes only if the file is still at `prev` (or still absent without one), else throws changedDuringSync. */
	async put(key: string, data: ArrayBuffer, prev?: RemoteEntry): Promise<string> {
		const path = prev?.raw ?? key;
		// Gone since the listing: another device deleted it, so the next sync decides between edit and delete.
		if (prev && (await this.expectRev(key, path, prev.rev)) === null) throw changedDuringSync(key);
		for (const dir of ancestorDirs(path)) await this.ensureDir(dir);
		const res = await this.conditional("PUT", key, path, prev?.rev ?? null, data);
		expectStatus(res, [200, 201, 204], `Uploading ${key}`);
		// Read the rev back the same way list() does, so the next sync sees an identical value.
		const item = await this.stat(path);
		if (!item) throw new Error(`Uploaded ${key} but the server does not list it`);
		// A write by another device landing between the PUT and this read would hand over its rev, and
		// storing that would hide that this content was replaced. An unknown rev makes the next sync look.
		const putTag = res.headers["etag"];
		const replaced =
			(putTag && /^(W\/)?"/.test(item.rev) && !sameEtag(putTag, item.rev)) ||
			(item.size !== undefined && item.size !== data.byteLength);
		return replaced ? "" : item.rev;
	}

	async delete(key: string, prev: RemoteEntry): Promise<void> {
		const path = prev.raw ?? key;
		if ((await this.expectRev(key, path, prev.rev)) === null) return;
		expectStatus(await this.conditional("DELETE", key, path, prev.rev), [200, 204, 404], `Deleting ${key}`);
	}

	async test(): Promise<string> {
		const root = await this.propfind("", "0");
		if (root === null) {
			await this.createRoot();
			return `Connected; created folder ${this.base}`;
		}
		return `Connected to ${this.base}`;
	}

	private fileUrl(path: string): string {
		return this.base + encodePath(path);
	}

	private dirUrl(path: string): string {
		return path ? this.base + encodePath(path) + "/" : this.base;
	}

	private ensureDir(dir: string): Promise<void> {
		let p = this.createdDirs.get(dir);
		if (!p) {
			p = this.mkcol(dir).catch((e) => {
				this.createdDirs.delete(dir);
				throw e;
			});
			this.createdDirs.set(dir, p);
		}
		return p;
	}

	/** Create the vault folder itself, and any missing parents: MKCOL answers 409 when a parent is missing. */
	private async createRoot(url = this.base, createParents = true): Promise<void> {
		const res = await this.http({ url, method: "MKCOL", headers: this.auth });
		const parent = new URL("..", url).href;
		if (res.status === 409 && createParents && new URL(parent).pathname !== "/") {
			await this.createRoot(parent);
			return this.createRoot(url, false);
		}
		expectStatus(res, [200, 201, 204, 405], `Creating folder ${safeDecode(new URL(url).pathname)}`);
	}

	private async mkcol(dir: string): Promise<void> {
		const res = await this.http({ url: this.dirUrl(dir), method: "MKCOL", headers: this.auth });
		// 405 = already exists.
		expectStatus(res, [200, 201, 204, 405], `Creating folder ${dir || "/"}`);
	}

	/** One file as list() would report it, or null if it does not exist. */
	private async stat(path: string): Promise<DavItem | null> {
		return (await this.propfind(path, "0"))?.find((i) => !i.isDir) ?? null;
	}

	/**
	 * Check, right before overwriting or deleting, that the file is still the version the listing showed.
	 * This is the only protection where the rev is not an ETag (modified|length) or the server ignores
	 * If-Match. Resolves to null when the file is already gone.
	 */
	private async expectRev(key: string, path: string, rev: string): Promise<DavItem | null> {
		const current = await this.stat(path);
		if (current && current.rev !== rev) throw changedDuringSync(key);
		return current;
	}

	/**
	 * Send a PUT or DELETE that applies only if the file is still at `expected` (still absent if null).
	 * If-Match carries strong ETags only: the modified|length fallback is not one, and weak ones never match.
	 */
	private async conditional(method: string, key: string, path: string, expected: string | null, body?: ArrayBuffer): Promise<HttpResponse> {
		const condition: Record<string, string> = !this.conditions
			? {}
			: expected === null
				? { "If-None-Match": "*" }
				: expected.startsWith('"')
					? { "If-Match": expected }
					: {};
		const send = (extra: Record<string, string>) =>
			this.http({
				url: this.fileUrl(path),
				method,
				headers: { ...this.auth, ...(body ? { "Content-Type": "application/octet-stream" } : {}), ...extra },
				...(body ? { body } : {}),
			});
		const res = await send(condition);
		if (res.status !== 412 || !Object.keys(condition).length) return res;
		const current = await this.stat(path);
		const stillMet = expected === null ? current === null : current?.rev === expected;
		if (!stillMet) throw changedDuringSync(key);
		// The server rejects a condition the file meets: stop sending them.
		this.conditions = false;
		return send({});
	}

	/** Items in a folder (depth 1, excluding the folder itself) or one resource (depth 0); null if missing. */
	private async propfind(path: string, depth: "0" | "1"): Promise<DavItem[] | null> {
		const isRootOrDir = depth === "1";
		const url = isRootOrDir ? this.dirUrl(path) : this.fileUrl(path);
		const res: HttpResponse = await this.http({
			url,
			method: "PROPFIND",
			headers: { ...this.auth, Depth: depth, "Content-Type": "application/xml; charset=utf-8" },
			body: PROPFIND_BODY,
		});
		if (res.status === 404) return null;
		const what = `Listing ${path || "/"}`;
		expectStatus(res, [207], what);
		const doc = documentRoot(this.parseXml(responseText(res)), "multistatus", what);
		const responses = descendants(doc, "response");
		const hrefs = responses.map((response) => childText(response, "href"));
		if (path === "") {
			// A proxy may serve the folder under another path; then the folder's own entry is its shortest href.
			const own = hrefs.flatMap((href) => (href === undefined ? [] : [this.serverPath(href, url)]));
			const inside = (p: string) => p === this.basePath || p.startsWith(this.basePath + "/");
			if (own.length && !own.some(inside)) this.hrefBase = own.reduce((a, b) => (b.length < a.length ? b : a));
		}
		const items: DavItem[] = [];
		for (const [i, response] of responses.entries()) {
			const href = hrefs[i];
			if (href === undefined) continue;
			const rel = this.relativePath(href, url);
			if (rel === null || (isRootOrDir && rel === path) || (!isRootOrDir && rel !== path)) continue;
			const prop = okProp(response);
			if (!prop) continue;
			const isDir = descendants(prop, "collection").length > 0;
			const etag = childText(prop, "getetag")?.trim();
			const length = childText(prop, "getcontentlength")?.trim();
			const modified = childText(prop, "getlastmodified")?.trim();
			items.push({
				path: rel,
				isDir,
				rev: etag || `${modified ?? ""}|${length ?? ""}`,
				size: length ? Number(length) : undefined,
			});
		}
		return items;
	}

	/** An href's decoded path, resolved against the URL of the request that returned it. */
	private serverPath(href: string, requestUrl: string): string {
		return safeDecode(new URL(href, requestUrl).pathname).replace(/\/+$/, "");
	}

	private relativePath(href: string, requestUrl: string): string | null {
		const base = this.hrefBase ?? this.basePath;
		const path = this.serverPath(href, requestUrl);
		if (path !== base && !path.startsWith(base + "/")) return null;
		return path.slice(base.length).replace(/^\/+/, "");
	}
}

function okProp(response: Element): Element | undefined {
	for (const propstat of childElements(response, "propstat")) {
		if (/\s2\d\d\s/.test(` ${childText(propstat, "status") ?? ""} `)) return childElements(propstat, "prop")[0];
	}
	return undefined;
}

function safeDecode(s: string): string {
	try {
		return decodeURIComponent(s);
	} catch {
		return s;
	}
}
