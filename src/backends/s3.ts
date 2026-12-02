import type { S3Config } from "../config";
import { s3Location, trimSlashes } from "../config";
import { changedDuringSync, expectStatus, HttpClient, HttpRequest, HttpResponse, responseText, sameEtag } from "../http";
import { encodePath, encodeSegment, errorMessage, hasDotSegment, hmacSha256, normalizeKey, sha256Hex, toHex } from "../util";
import type { Backend, RemoteEntry, XmlParser } from "./types";
import { childElements, childText, documentRoot } from "./xml";

/** S3-compatible object storage (AWS, Garage, Cloudflare R2, Backblaze B2, MinIO, …) signed with SigV4. */
export class S3Backend implements Backend {
	readonly batching = false;
	private readonly prefix: string;
	/** Server clock minus local clock, learned from requests rejected for their date (phones drift). */
	private clockOffsetMs = 0;
	/** Cleared when the server mishandles If-Match / If-None-Match; writes then rely on expectRev alone. */
	private conditions = true;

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
		// Where to continue a cut-off listing whose server sent no continuation token.
		let startAfter: string | undefined;
		let more: boolean;
		do {
			// encoding-type=url keeps keys with characters XML 1.0 cannot carry (control characters) from
			// breaking the whole listing.
			const query: Record<string, string> = { "list-type": "2", "encoding-type": "url" };
			if (listPrefix) query.prefix = listPrefix;
			if (token) query["continuation-token"] = token;
			else if (startAfter) query["start-after"] = startAfter;
			const doc = this.listing(expectStatus(await this.request("GET", "", query), [200], "Listing bucket"));
			const decode = childText(doc, "EncodingType") === "url" ? decodeListedKey : (k: string) => k;
			let last: string | undefined;
			for (const item of childElements(doc, "Contents")) {
				const fullKey = (last = decode(childText(item, "Key") ?? ""));
				if (!fullKey.startsWith(listPrefix) || fullKey.endsWith("/")) continue;
				const rawKey = fullKey.slice(listPrefix.length);
				const key = normalizeKey(rawKey);
				out.set(key, {
					rev: childText(item, "ETag") ?? "",
					size: Number(childText(item, "Size") ?? NaN),
					...(key !== rawKey ? { raw: rawKey } : {}),
				});
			}
			more = childText(doc, "IsTruncated") === "true";
			token = more ? childText(doc, "NextContinuationToken") : undefined;
			if (more && !token) {
				// A partial listing would make every file past the cut look deleted, so never stop on one.
				if (last === undefined || last === startAfter) {
					throw new Error("Listing bucket failed: the server cut the listing short without saying where to continue");
				}
				startAfter = last;
			}
		} while (more);
		return out;
	}

	async get(key: string, entry: RemoteEntry): Promise<ArrayBuffer> {
		return expectStatus(await this.request("GET", this.objectKey(entry.raw ?? key)), [200], `Downloading ${key}`).body;
	}

	/**
	 * Writes only if the object is still at `prev` (or still absent without one); otherwise another device
	 * wrote it since the listing and this throws changedDuringSync. `site` options serve buckets that are
	 * also a website (scripts/publish-site.ts), which replaces whatever is there.
	 */
	async put(
		key: string,
		data: ArrayBuffer,
		prev?: RemoteEntry,
		site?: { contentType: string; overwrite: true },
	): Promise<string> {
		const objectKey = this.objectKey(prev?.raw ?? key);
		const headers = { "Content-Type": site?.contentType ?? "application/octet-stream" };
		// Gone since the listing: another device deleted it, so the next sync decides between edit and delete.
		if (prev && !site && (await this.expectRev(key, objectKey, prev.rev)) === null) throw changedDuringSync(key);
		const res = expectStatus(
			site
				? await this.request("PUT", objectKey, {}, data, headers)
				: await this.conditional("PUT", key, objectKey, prev?.rev ?? null, data, headers),
			[200, 201],
			`Uploading ${key}`,
		);
		if (res.headers["etag"]) return res.headers["etag"];
		const head = expectStatus(await this.request("HEAD", objectKey), [200], `Checking ${key}`);
		return head.headers["etag"] ?? "";
	}

	async delete(key: string, prev: RemoteEntry): Promise<void> {
		const objectKey = this.objectKey(prev.raw ?? key);
		if ((await this.expectRev(key, objectKey, prev.rev)) === null) return;
		expectStatus(await this.conditional("DELETE", key, objectKey, prev.rev), [200, 204, 404], `Deleting ${key}`);
	}

	async test(): Promise<string> {
		const query: Record<string, string> = { "list-type": "2", "max-keys": "1" };
		if (this.prefix) query.prefix = this.prefix + "/";
		const res = await this.request("GET", "", query);
		if (res.status === 404) throw new Error(`Bucket "${this.cfg.bucket}" not found`);
		this.listing(expectStatus(res, [200], "Listing bucket"));
		return `Connected to bucket "${this.cfg.bucket}"${this.prefix ? ` (folder ${this.prefix}/)` : ""}`;
	}

	/** The <ListBucketResult> of a listing response; anything else (a web page, say) is refused. */
	private listing(res: HttpResponse): Element {
		try {
			return documentRoot(this.parseXml(responseText(res)), "ListBucketResult", "Listing bucket");
		} catch (e) {
			const type = res.headers["content-type"];
			throw new Error(
				`${errorMessage(e)}. Check that the endpoint is the S3 API, not a web page${type ? ` (it sent ${type.split(";")[0]})` : ""}.`,
			);
		}
	}

	private objectKey(key: string): string {
		return this.prefix ? `${this.prefix}/${key}` : key;
	}

	/** The object's current ETag, or null if it does not exist. */
	private async currentRev(objectKey: string): Promise<string | null> {
		const res = await this.request("HEAD", objectKey);
		if (res.status === 404) return null;
		return expectStatus(res, [200], `Checking ${objectKey}`).headers["etag"] ?? "";
	}

	/**
	 * Check, right before overwriting or deleting, that the object is still the version the listing showed.
	 * Some servers (Garage) accept If-Match but ignore it, so this check is their only protection; on the
	 * others it saves a doomed upload. Resolves to null when the object is already gone.
	 */
	private async expectRev(key: string, objectKey: string, rev: string): Promise<string | null> {
		const current = await this.currentRev(objectKey);
		if (current !== null && rev && !sameEtag(current, rev)) throw changedDuringSync(key);
		return current;
	}

	/**
	 * Send a PUT or DELETE that applies only if the object is still at `expected` (still absent if null),
	 * so servers that enforce preconditions (AWS, MinIO, R2, Ceph) close the race atomically.
	 */
	private async conditional(
		method: string,
		key: string,
		objectKey: string,
		expected: string | null,
		body?: ArrayBuffer,
		headers: Record<string, string> = {},
	): Promise<HttpResponse> {
		const condition: Record<string, string> = !this.conditions
			? {}
			: expected === null
				? { "If-None-Match": "*" }
				: expected
					? { "If-Match": expected }
					: {};
		const res = await this.request(method, objectKey, {}, body, { ...headers, ...condition });
		if (res.status === 409 && /ConditionalRequestConflict/.test(responseText(res))) throw changedDuringSync(key, 409);
		if (res.status !== 412 && res.status !== 501) return res;
		if (res.status === 412) {
			const current = await this.currentRev(objectKey);
			const stillMet = expected === null ? current === null : current !== null && sameEtag(current, expected);
			if (!stillMet) throw changedDuringSync(key);
		}
		// The server rejects a condition the object meets, or does not implement it: stop sending them.
		if (!Object.keys(condition).length) return res;
		this.conditions = false;
		return this.request(method, objectKey, {}, body, headers);
	}

	private async request(
		method: string,
		objectKey: string,
		query: Record<string, string> = {},
		body?: ArrayBuffer,
		extraHeaders: Record<string, string> = {},
	): Promise<HttpResponse> {
		const res = await this.send(method, objectKey, query, body, extraHeaders);
		return this.learnClock(res) ? this.send(method, objectKey, query, body, extraHeaders) : res;
	}

	/** Takes the server's clock from a request rejected for its date; true when it is worth sending again. */
	private learnClock(res: HttpResponse): boolean {
		if (res.status !== 400 && res.status !== 403) return false;
		const offset = Date.parse(res.headers["date"] ?? "") - Date.now();
		if (!Number.isFinite(offset)) return false;
		// AWS and MinIO answer 403 RequestTimeTooSkewed, Garage 400 "Date is too old". Signatures are only
		// good for 15 minutes either way, so any rejection from a server that far off counts as well.
		const skewed = /RequestTimeTooSkewed|too old|skew/i.test(responseText(res)) || Math.abs(offset - this.clockOffsetMs) > 15 * 60_000;
		if (skewed) this.clockOffsetMs = offset;
		return skewed;
	}

	private async send(
		method: string,
		objectKey: string,
		query: Record<string, string>,
		body: ArrayBuffer | undefined,
		extraHeaders: Record<string, string>,
	): Promise<HttpResponse> {
		// The transport would resolve "." and ".." away after signing, and the server would refuse the signature.
		if (hasDotSegment(objectKey)) throw new Error(`"${objectKey}" has a folder named "." or "..", which S3 requests cannot carry`);
		const { protocol, host, path: bucketPath } = s3Location(this.cfg);
		const path = `${bucketPath}/${objectKey ? encodePath(objectKey) : ""}`;
		const queryString = Object.keys(query)
			.sort()
			.map((k) => `${encodeSegment(k)}=${encodeSegment(query[k])}`)
			.join("&");
		const url = `${protocol}//${host}${path}${queryString ? `?${queryString}` : ""}`;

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
