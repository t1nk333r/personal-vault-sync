import type { WebDavConfig } from "../config";
import { basicAuth, expectStatus, HttpClient, HttpResponse, responseText } from "../http";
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
	private readonly auth: Record<string, string>;
	private readonly createdDirs = new Map<string, Promise<void>>();

	constructor(
		cfg: WebDavConfig,
		private readonly http: HttpClient,
		private readonly parseXml: XmlParser,
	) {
		this.base = cfg.url.replace(/\/+$/, "") + "/";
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
		let pending = [root];
		while (pending.length) {
			const subdirs: string[] = [];
			for (const items of pending) {
				for (const item of items) {
					if (item.isDir) subdirs.push(item.path);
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

	async put(key: string, data: ArrayBuffer, prev?: RemoteEntry): Promise<string> {
		const path = prev?.raw ?? key;
		for (const dir of ancestorDirs(path)) await this.ensureDir(dir);
		const res = await this.http({
			url: this.fileUrl(path),
			method: "PUT",
			headers: { ...this.auth, "Content-Type": "application/octet-stream" },
			body: data,
		});
		expectStatus(res, [200, 201, 204], `Uploading ${key}`);
		// Read the rev back the same way list() does, so the next sync sees an identical value.
		const items = await this.propfind(path, "0");
		const item = items?.find((i) => !i.isDir);
		if (!item) throw new Error(`Uploaded ${key} but the server does not list it`);
		return item.rev;
	}

	async delete(key: string, prev: RemoteEntry): Promise<void> {
		const res = await this.http({ url: this.fileUrl(prev.raw ?? key), method: "DELETE", headers: this.auth });
		expectStatus(res, [200, 204, 404], `Deleting ${key}`);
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

	/** Items in a folder (depth 1, excluding the folder itself) or one resource (depth 0); null if missing. */
	private async propfind(path: string, depth: "0" | "1"): Promise<DavItem[] | null> {
		const isRootOrDir = depth === "1";
		const res: HttpResponse = await this.http({
			url: isRootOrDir ? this.dirUrl(path) : this.fileUrl(path),
			method: "PROPFIND",
			headers: { ...this.auth, Depth: depth, "Content-Type": "application/xml; charset=utf-8" },
			body: PROPFIND_BODY,
		});
		if (res.status === 404) return null;
		const what = `Listing ${path || "/"}`;
		expectStatus(res, [207], what);
		const doc = documentRoot(this.parseXml(responseText(res)), "multistatus", what);
		const items: DavItem[] = [];
		for (const response of descendants(doc, "response")) {
			const href = childText(response, "href");
			if (href === undefined) continue;
			const rel = this.relativePath(href);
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

	private relativePath(href: string): string | null {
		const path = safeDecode(new URL(href, this.base).pathname).replace(/\/+$/, "");
		if (path !== this.basePath && !path.startsWith(this.basePath + "/")) return null;
		return path.slice(this.basePath.length).replace(/^\/+/, "");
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
