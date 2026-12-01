import type { CouchDbConfig } from "../config";
import { basicAuth, expectStatus, HttpClient, HttpError, HttpResponse, responseJson } from "../http";
import { normalizeKey } from "../util";
import type { Backend, RemoteEntry } from "./types";

const ID_PREFIX = "f:";
/**
 * _all_docs sorts ids by raw UTF-8 bytes, so a sentinel like "f:\ufff0" sorts before ids that start
 * with an emoji ("f:🗂️ …"). The byte after ':' is ';', so [ "f:", "f;" ) is exactly the "f:" ids.
 */
const ID_END = "f;";
const PAGE = 1000;

/**
 * CouchDB: one document per vault file ("f:" + path), content stored as the attachment "data".
 * Revs are document _revs. This layout is its own; it is not compatible with Self-hosted LiveSync.
 */
export class CouchDbBackend implements Backend {
	readonly batching = false;
	private readonly db: string;
	private readonly auth: Record<string, string>;

	constructor(
		private readonly cfg: CouchDbConfig,
		private readonly http: HttpClient,
	) {
		this.db = `${cfg.url.replace(/\/+$/, "")}/${encodeURIComponent(cfg.database)}`;
		this.auth = basicAuth(cfg.username, cfg.password);
	}

	async list(): Promise<Map<string, RemoteEntry>> {
		const out = new Map<string, RemoteEntry>();
		let startkey = ID_PREFIX;
		for (;;) {
			const query =
				`include_docs=true&limit=${PAGE + 1}` +
				`&startkey=${encodeURIComponent(JSON.stringify(startkey))}` +
				`&endkey=${encodeURIComponent(JSON.stringify(ID_END))}&inclusive_end=false`;
			const res = await this.call("GET", `/_all_docs?${query}`);
			if (res.status === 404) {
				await this.createDatabase();
				return out;
			}
			const rows = responseJson(expectStatus(res, [200], "Listing database")).rows as {
				id: string;
				value: { rev: string };
				doc?: { _attachments?: { data?: { length?: number } } };
			}[];
			for (const row of rows.slice(0, PAGE)) {
				const rawKey = row.id.slice(ID_PREFIX.length);
				const key = normalizeKey(rawKey);
				out.set(key, {
					rev: row.value.rev,
					size: row.doc?._attachments?.data?.length,
					...(key !== rawKey ? { raw: rawKey } : {}),
				});
			}
			if (rows.length <= PAGE) return out;
			startkey = rows[PAGE].id;
		}
	}

	async get(key: string, entry: RemoteEntry): Promise<ArrayBuffer> {
		return expectStatus(await this.call("GET", `${this.docPath(entry.raw ?? key)}/data`), [200], `Downloading ${key}`).body;
	}

	async put(key: string, data: ArrayBuffer, prev?: RemoteEntry): Promise<string> {
		const rev = prev ? `?rev=${encodeURIComponent(prev.rev)}` : "";
		const res = await this.call("PUT", `${this.docPath(prev?.raw ?? key)}/data${rev}`, data, {
			"Content-Type": "application/octet-stream",
		});
		if (res.status === 409) throw new HttpError(409, `${key} changed on the server during sync; it will retry next sync`);
		return responseJson(expectStatus(res, [201, 202], `Uploading ${key}`)).rev;
	}

	async delete(key: string, prev: RemoteEntry): Promise<void> {
		const res = await this.call("DELETE", `${this.docPath(prev.raw ?? key)}?rev=${encodeURIComponent(prev.rev)}`);
		if (res.status === 409) throw new HttpError(409, `${key} changed on the server during sync; it will retry next sync`);
		expectStatus(res, [200, 202, 404], `Deleting ${key}`);
	}

	async test(): Promise<string> {
		let res = await this.call("GET", "");
		if (res.status === 404) {
			await this.createDatabase();
			res = await this.call("GET", "");
		}
		const info = responseJson(expectStatus(res, [200], "Opening database"));
		return `Connected to database "${info.db_name}" (${info.doc_count} files)`;
	}

	private docPath(key: string): string {
		return "/" + encodeURIComponent(ID_PREFIX + key);
	}

	private async createDatabase(): Promise<void> {
		// 412 = it already exists (created concurrently by another device).
		expectStatus(await this.call("PUT", ""), [201, 202, 412], `Creating database "${this.cfg.database}"`);
	}

	private call(method: string, path: string, body?: ArrayBuffer, headers: Record<string, string> = {}): Promise<HttpResponse> {
		return this.http({
			url: this.db + path,
			method,
			headers: { Accept: "application/json", ...this.auth, ...headers },
			...(body !== undefined ? { body } : {}),
		});
	}
}
