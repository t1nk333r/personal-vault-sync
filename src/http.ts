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
	const text = responseText(res);
	const detail = text.replace(/\s+/g, " ").trim().slice(0, 300);
	const hint =
		res.status === 401 || res.status === 403 ? " (check the credentials)" : res.status === 404 ? " (not found)" : "";
	throw new HttpError(res.status, `${what} failed: HTTP ${res.status}${hint}${detail ? ` – ${detail}` : ""}`, text);
}

export function basicAuth(username: string, password: string): Record<string, string> {
	if (!username && !password) return {};
	const bytes = new TextEncoder().encode(`${username}:${password}`);
	let binary = "";
	bytes.forEach((b) => (binary += String.fromCharCode(b)));
	return { Authorization: `Basic ${btoa(binary)}` };
}
