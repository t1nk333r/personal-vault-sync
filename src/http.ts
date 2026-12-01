import { fromUtf8 } from "./util";

export interface HttpRequest {
	url: string;
	method: string;
	headers?: Record<string, string>;
	body?: ArrayBuffer | string;
}

export interface HttpResponse {
	status: number;
	/** Header names are lower-cased. */
	headers: Record<string, string>;
	body: ArrayBuffer;
}

/**
 * Transport used by every backend. The plugin plugs in Obsidian's requestUrl (which bypasses CORS on
 * iOS/Android); tests plug in fetch. Implementations must not throw on HTTP error statuses.
 */
export type HttpClient = (req: HttpRequest) => Promise<HttpResponse>;

export class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
		readonly responseText = "",
	) {
		super(message);
		this.name = "HttpError";
	}
}

/** The server is throttling this client. Sync stops at once instead of sending the remaining requests. */
export class RateLimited extends HttpError {
	constructor(
		status: number,
		/** How long the server asked to wait, when it said. */
		readonly retryAfterSeconds: number | undefined,
		responseText = "",
	) {
		const wait = retryAfterSeconds === undefined ? "later" : `in about ${Math.max(1, Math.ceil(retryAfterSeconds / 60))} min`;
		super(status, `The server is limiting requests (HTTP ${status}); sync stopped and resumes ${wait}`, responseText);
		this.name = "RateLimited";
	}
}

/** A RateLimited error if `res` is a throttling answer: 429, or 403 with a rate-limit sign (as GitHub sends). */
export function rateLimitOf(res: HttpResponse): RateLimited | null {
	if (res.status !== 429 && res.status !== 403) return null;
	const text = responseText(res);
	const limited =
		res.status === 429 ||
		res.headers["retry-after"] !== undefined ||
		res.headers["x-ratelimit-remaining"] === "0" ||
		/rate limit/i.test(text);
	return limited ? new RateLimited(res.status, retryAfterSeconds(res), text) : null;
}

/** Seconds from Retry-After (seconds or a date), else from GitHub's X-RateLimit-Reset once the budget is spent. */
function retryAfterSeconds(res: HttpResponse): number | undefined {
	const header = res.headers["retry-after"]?.trim();
	if (header) {
		const seconds = /^\d+$/.test(header) ? Number(header) : (Date.parse(header) - Date.now()) / 1000;
		if (Number.isFinite(seconds)) return Math.max(0, Math.ceil(seconds));
	}
	const reset = Number(res.headers["x-ratelimit-reset"]);
	if (res.headers["x-ratelimit-remaining"] === "0" && reset > 0) return Math.max(0, Math.ceil(reset - Date.now() / 1000));
	return undefined;
}

const TRANSIENT = [502, 503, 504];

/**
 * Retry gateway errors and "service unavailable" (S3's SlowDown) twice, after 1 s and 2 s or the server's
 * Retry-After when that is short. Every write is conditional or content-addressed, so repeating one that went
 * through after all ends in a reported conflict the next sync resolves, never in a lost change.
 */
export function withRetries(http: HttpClient, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): HttpClient {
	return async (req) => {
		for (let attempt = 0; ; attempt++) {
			const res = await http(req);
			if (!TRANSIENT.includes(res.status) || attempt === 2) return res;
			const asked = retryAfterSeconds(res);
			if (asked !== undefined && asked > 10) return res;
			await sleep((asked ?? 2 ** attempt) * 1000);
		}
	};
}

export function responseText(res: HttpResponse): string {
	return fromUtf8(res.body);
}

export function responseJson<T = any>(res: HttpResponse): T {
	return JSON.parse(responseText(res)) as T;
}

export function lowerCaseKeys(h: Record<string, string>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(h ?? {})) out[k.toLowerCase()] = v;
	return out;
}

/** Throw a readable HttpError unless the status is one of `ok`. */
export function expectStatus(res: HttpResponse, ok: number[], what: string): HttpResponse {
	if (ok.includes(res.status)) return res;
	const limited = rateLimitOf(res);
	if (limited) throw limited;
	const text = responseText(res);
	const detail = text.replace(/\s+/g, " ").trim().slice(0, 300);
	const hint =
		res.status === 401 || res.status === 403 ? " (check the credentials)" : res.status === 404 ? " (not found)" : "";
	throw new HttpError(res.status, `${what} failed: HTTP ${res.status}${hint}${detail ? ` – ${detail}` : ""}`, text);
}

/**
 * The error for a write that lost a race with another device (HTTP 412 or 409). Sync reports it and keeps
 * its history, so the next sync sees the other device's change and reconciles instead of overwriting it.
 */
export function changedDuringSync(key: string, status = 412): HttpError {
	return new HttpError(status, `${key} changed on the server during sync; it will retry next sync`);
}

/** Whether two ETags name the same version: listings and headers differ in quoting and the weak prefix. */
export function sameEtag(a: string, b: string): boolean {
	const bare = (tag: string) => tag.trim().replace(/^W\//, "").replace(/^"(.*)"$/, "$1");
	return bare(a) === bare(b);
}

export function basicAuth(username: string, password: string): Record<string, string> {
	if (!username && !password) return {};
	const bytes = new TextEncoder().encode(`${username}:${password}`);
	let binary = "";
	bytes.forEach((b) => (binary += String.fromCharCode(b)));
	return { Authorization: `Basic ${btoa(binary)}` };
}
