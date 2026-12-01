import type { S3Config } from "../config";
import { trimSlashes } from "../config";
import { expectStatus, HttpClient, HttpRequest, HttpResponse, responseText } from "../http";
import { encodePath, encodeSegment, hmacSha256, normalizeKey, sha256Hex, toHex } from "../util";
import type { Backend, RemoteEntry, XmlParser } from "./types";
import { childElements, childText, documentRoot } from "./xml";

/** S3-compatible object storage (AWS, Garage, Cloudflare R2, Backblaze B2, MinIO, …) signed with SigV4. */
export class S3Backend implements Backend {
	readonly batching = false;
	private readonly prefix: string;
	/** Server clock minus local clock, learned from RequestTimeTooSkewed errors (phones drift). */
	private clockOffsetMs = 0;

	constructor(
		private readonly cfg: S3Config,
		private readonly http: HttpClient,
		private readonly parseXml: XmlParser,
	) {
		this.prefix = trimSlashes(cfg.prefix);
	}

	async list(): Promise<Map<string, RemoteEntry>> {
		const out = new Map<string, RemoteEntry>();
		const listPrefix = this.prefix ? this.prefix + "/" : "";
		let token: string | undefined;
		do {
			// encoding-type=url keeps keys with characters XML 1.0 cannot carry (control characters) from
			// breaking the whole listing.
			const query: Record<string, string> = { "list-type": "2", "encoding-type": "url" };
			if (listPrefix) query.prefix = listPrefix;
			if (token) query["continuation-token"] = token;
			const res = expectStatus(await this.request("GET", "", query), [200], "Listing bucket");
			const doc = documentRoot(this.parseXml(responseText(res)), "ListBucketResult", "Listing bucket");
			const decode = childText(doc, "EncodingType") === "url" ? decodeListedKey : (k: string) => k;
			for (const item of childElements(doc, "Contents")) {
				const fullKey = decode(childText(item, "Key") ?? "");
				if (!fullKey.startsWith(listPrefix) || fullKey.endsWith("/")) continue;
				const rawKey = fullKey.slice(listPrefix.length);
				const key = normalizeKey(rawKey);
				out.set(key, {
					rev: childText(item, "ETag") ?? "",
					size: Number(childText(item, "Size") ?? NaN),
					...(key !== rawKey ? { raw: rawKey } : {}),
				});
			}
			token = childText(doc, "IsTruncated") === "true" ? childText(doc, "NextContinuationToken") : undefined;
		} while (token);
		return out;
	}

	async get(key: string, entry: RemoteEntry): Promise<ArrayBuffer> {
		return expectStatus(await this.request("GET", this.objectKey(entry.raw ?? key)), [200], `Downloading ${key}`).body;
	}

	/** `contentType` matters only for buckets that are also served as a website (scripts/publish-site.ts). */
	async put(key: string, data: ArrayBuffer, prev?: RemoteEntry, contentType = "application/octet-stream"): Promise<string> {
		const objectKey = this.objectKey(prev?.raw ?? key);
		const res = expectStatus(
			await this.request("PUT", objectKey, {}, data, { "Content-Type": contentType }),
			[200, 201],
			`Uploading ${key}`,
		);
		if (res.headers["etag"]) return res.headers["etag"];
		const head = expectStatus(await this.request("HEAD", objectKey), [200], `Checking ${key}`);
		return head.headers["etag"] ?? "";
	}

	async delete(key: string, prev: RemoteEntry): Promise<void> {
		const res = await this.request("DELETE", this.objectKey(prev.raw ?? key));
		expectStatus(res, [200, 204, 404], `Deleting ${key}`);
	}

	async test(): Promise<string> {
		const query: Record<string, string> = { "list-type": "2", "max-keys": "1" };
		if (this.prefix) query.prefix = this.prefix + "/";
		const res = await this.request("GET", "", query);
		if (res.status === 404) throw new Error(`Bucket "${this.cfg.bucket}" not found`);
		expectStatus(res, [200], "Listing bucket");
		return `Connected to bucket "${this.cfg.bucket}"${this.prefix ? ` (folder ${this.prefix}/)` : ""}`;
	}

	private objectKey(key: string): string {
		return this.prefix ? `${this.prefix}/${key}` : key;
	}

	private async request(
		method: string,
		objectKey: string,
		query: Record<string, string> = {},
		body?: ArrayBuffer,
		extraHeaders: Record<string, string> = {},
	): Promise<HttpResponse> {
		let res = await this.send(method, objectKey, query, body, extraHeaders);
		if (res.status === 403 && /RequestTimeTooSkewed/.test(responseText(res)) && res.headers["date"]) {
			this.clockOffsetMs = Date.parse(res.headers["date"]) - Date.now();
			res = await this.send(method, objectKey, query, body, extraHeaders);
		}
		return res;
	}

	private async send(
		method: string,
		objectKey: string,
		query: Record<string, string>,
		body: ArrayBuffer | undefined,
		extraHeaders: Record<string, string>,
	): Promise<HttpResponse> {
		const endpoint = new URL(this.cfg.endpoint.includes("://") ? this.cfg.endpoint : `https://${this.cfg.endpoint}`);
		const basePath = endpoint.pathname.replace(/\/+$/, "");
		const host = this.cfg.pathStyle ? endpoint.host : `${this.cfg.bucket}.${endpoint.host}`;
		const path =
			basePath +
			(this.cfg.pathStyle ? `/${encodeSegment(this.cfg.bucket)}` : "") +
			`/${objectKey ? encodePath(objectKey) : ""}`;
		const queryString = Object.keys(query)
			.sort()
			.map((k) => `${encodeSegment(k)}=${encodeSegment(query[k])}`)
			.join("&");
		const url = `${endpoint.protocol}//${host}${path}${queryString ? `?${queryString}` : ""}`;

		const headers = await signV4({
			method,
			host,
			path,
			queryString,
			body,
			region: this.cfg.region,
			accessKeyId: this.cfg.accessKeyId,
			secretAccessKey: this.cfg.secretAccessKey,
			now: new Date(Date.now() + this.clockOffsetMs),
		});
		const req: HttpRequest = { url, method, headers: { ...extraHeaders, ...headers } };
		if (body !== undefined) req.body = body;
		return this.http(req);
	}
}

/** AWS form-encodes listed keys (space as "+", "+" as "%2B"); Garage and MinIO percent-encode the space. */
function decodeListedKey(key: string): string {
	return decodeURIComponent(key.replace(/\+/g, " "));
}

interface SignInput {
	method: string;
	host: string;
	/** Already URI-encoded path, exactly as sent. */
	path: string;
	/** Already canonical (sorted, encoded) query string. */
	queryString: string;
	body?: ArrayBuffer;
	region: string;
	accessKeyId: string;
	secretAccessKey: string;
	now: Date;
}

/** AWS Signature Version 4 headers for an S3 request (host, x-amz-date, x-amz-content-sha256 signed). */
export async function signV4(i: SignInput): Promise<Record<string, string>> {
	const amzDate = i.now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
	const dateStamp = amzDate.slice(0, 8);
	const payloadHash = await sha256Hex(i.body ?? new ArrayBuffer(0));
	const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
	const canonicalRequest = [
		i.method,
		i.path || "/",
		i.queryString,
		`host:${i.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`,
		signedHeaders,
		payloadHash,
	].join("\n");
	const scope = `${dateStamp}/${i.region}/s3/aws4_request`;
	const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256Hex(canonicalRequest)].join("\n");
	const kDate = await hmacSha256(`AWS4${i.secretAccessKey}`, dateStamp);
	const kRegion = await hmacSha256(kDate, i.region);
	const kService = await hmacSha256(kRegion, "s3");
	const kSigning = await hmacSha256(kService, "aws4_request");
	const signature = toHex(await hmacSha256(kSigning, stringToSign));
	return {
		"x-amz-date": amzDate,
		"x-amz-content-sha256": payloadHash,
		Authorization: `AWS4-HMAC-SHA256 Credential=${i.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
	};
}
