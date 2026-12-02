// Backends against scripted servers: the responses real servers (and browser parsers) give in the awkward cases.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CouchDbBackend } from "../../src/backends/couchdb";
import { GitHubBackend } from "../../src/backends/github";
import { S3Backend } from "../../src/backends/s3";
import type { XmlParser } from "../../src/backends/types";
import { WebDavBackend } from "../../src/backends/webdav";
import { DEFAULT_SETTINGS } from "../../src/config";
import { RateLimited, type HttpClient, type HttpRequest, type HttpResponse } from "../../src/http";
import { nodeParseXml } from "../helpers/node-http";

function reply(status: number, body: string, headers: Record<string, string> = {}): HttpResponse {
	return { status, headers, body: new TextEncoder().encode(body).buffer as ArrayBuffer };
}

/** An HttpClient that answers every request with `respond` and remembers what it was asked. */
function server(respond: (req: HttpRequest) => HttpResponse): { http: HttpClient; requests: HttpRequest[] } {
	const requests: HttpRequest[] = [];
	return {
		requests,
		http: async (req) => {
			requests.push(req);
			return respond(req);
		},
	};
}

/**
 * What WebKit and Blink hand back for XML cut off mid-stream: no exception, just the tree up to the error
 * with an XHTML <parsererror> as the root's first child. xmldom throws instead, so the partial tree is given.
 */
function browserParser(partial: string): XmlParser {
	return () => nodeParseXml(partial);
}
const PARSER_ERROR =
	'<parsererror xmlns="http://www.w3.org/1999/xhtml" style="display: block"><h3>This page contains the following errors:</h3>' +
	"<div>error on line 1 at column 210: Premature end of data</div></parsererror>";

const S3 = { ...DEFAULT_SETTINGS.s3, endpoint: "https://s3.example.com", bucket: "vault", accessKeyId: "AKIDEXAMPLE", secretAccessKey: "not-a-secret" };
const S3_NS = 'xmlns="http://s3.amazonaws.com/doc/2006-03-01/"';

function listing(body: string): string {
	return `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult ${S3_NS}><Name>vault</Name>${body}<IsTruncated>false</IsTruncated></ListBucketResult>`;
}

function contents(key: string): string {
	return `<Contents><Key>${key}</Key><ETag>"e-${key}"</ETag><Size>1</Size></Contents>`;
}

describe("S3 listing", () => {
	test("asks for url-encoded keys and decodes them, form-encoded or percent-encoded", async () => {
		const { http, requests } = server(() =>
			reply(
				200,
				listing(
					"<EncodingType>url</EncodingType>" +
						contents("Notes/bell%07.md") +
						contents("Notes/aws+style.md") +
						contents("Notes/garage%20style.md") +
						contents("Notes/one%2Bone.md") +
						contents("Notes/Caf%C3%A9.md"),
				),
			),
		);
		const keys = [...(await new S3Backend({ ...S3, prefix: "Notes" }, http, nodeParseXml).list()).keys()];
		assert.deepEqual(keys, ["bell\u0007.md", "aws style.md", "garage style.md", "one+one.md", "Café.md"]);
		assert.match(requests[0].url, /[?&]encoding-type=url(&|$)/);
	});

	test("continues after the last key when a cut-off listing has no continuation token", async () => {
		const page = (keys: string[], truncated: boolean) =>
			`<ListBucketResult ${S3_NS}>${keys.map(contents).join("")}<IsTruncated>${truncated}</IsTruncated></ListBucketResult>`;
		const { http, requests } = server((req) =>
			new URL(req.url).searchParams.get("start-after") === "b.md" ? reply(200, page(["c.md"], false)) : reply(200, page(["a.md", "b.md"], true)),
		);
		assert.deepEqual([...(await new S3Backend(S3, http, nodeParseXml).list()).keys()], ["a.md", "b.md", "c.md"]);
		assert.equal(requests.length, 2);

		// A server that ignores start-after too would send the first page forever.
		const stuck = server(() => reply(200, page(["a.md", "b.md"], true)));
		await assert.rejects(new S3Backend(S3, stuck.http, nodeParseXml).list(), /cut the listing short/);
		assert.equal(stuck.requests.length, 2);
	});

	test("a web page at the endpoint is not taken for an empty bucket", async () => {
		const page = () => reply(200, "<!doctype html><html><body>Garage</body></html>", { "content-type": "text/html; charset=utf-8" });
		const s3 = new S3Backend(S3, server(page).http, nodeParseXml);
		await assert.rejects(s3.test(), /not a web page \(it sent text\/html\)/);
		await assert.rejects(s3.list(), /S3 API/);
	});

	test("leaves keys alone when the server ignores encoding-type", async () => {
		const { http } = server(() => reply(200, listing(contents("a+b%20c.md"))));
		assert.deepEqual([...(await new S3Backend(S3, http, nodeParseXml).list()).keys()], ["a+b%20c.md"]);
	});

	test("lists a key with a no-break space under the vault's name for it and fetches it by the stored one", async () => {
		const stored = "Shot at 10.00.00\u202FAM.png";
		const { http, requests } = server((req) => (req.method === "GET" && !req.url.includes("list-type") ? reply(200, "png") : reply(200, listing(contents(stored)))));
		const s3 = new S3Backend(S3, http, nodeParseXml);
		const entries = await s3.list();
		assert.deepEqual([...entries.keys()], ["Shot at 10.00.00 AM.png"]);
		await s3.get("Shot at 10.00.00 AM.png", entries.get("Shot at 10.00.00 AM.png")!);
		assert.match(requests[1].url, /10\.00\.00%E2%80%AFAM\.png$/);
	});

	test("a truncated response is an error, not a shorter listing", async () => {
		const body = listing(contents("kept.md") + contents("lost.md")).slice(0, 210);
		const partial = `<ListBucketResult ${S3_NS}>${PARSER_ERROR}<Name>vault</Name>${contents("kept.md")}</ListBucketResult>`;
		const { http } = server(() => reply(200, body));
		await assert.rejects(new S3Backend(S3, http, browserParser(partial)).list(), /not valid XML/);
	});

	test("a page that is not a bucket listing is an error, not an empty bucket", async () => {
		const portal = "<html><head><title>Sign in</title></head><body><form/></body></html>";
		const { http } = server(() => reply(200, portal));
		await assert.rejects(new S3Backend(S3, http, nodeParseXml).list(), /<html> instead of <ListBucketResult>/);
	});

	test("learns the server's clock from Garage's 400 'Date is too old' and signs again", async () => {
		// The phone's clock is two days behind; Garage refuses dates more than a day old.
		const serverNow = () => Date.now() + 2 * 86_400_000;
		const signedAt = (req: HttpRequest) => Date.parse(req.headers!["x-amz-date"].replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"));
		const { http, requests } = server((req) =>
			serverNow() - signedAt(req) > 86_400_000
				? reply(400, "<Error><Code>InvalidRequest</Code><Message>Bad request: Date is too old</Message></Error>", { date: new Date(serverNow()).toUTCString() })
				: reply(200, listing(contents("a.md"))),
		);
		const s3 = new S3Backend(S3, http, nodeParseXml);
		assert.deepEqual([...(await s3.list()).keys()], ["a.md"]);
		assert.equal(requests.length, 2);
		assert.ok(Math.abs(signedAt(requests[1]) - serverNow()) < 60_000, "signed with the server's time");
		await s3.list();
		assert.equal(requests.length, 3, "the offset is kept for later requests");

		// Wrong credentials on a server whose clock agrees: no second try.
		const denied = server(() => reply(403, "<Error><Code>SignatureDoesNotMatch</Code></Error>", { date: new Date().toUTCString() }));
		await assert.rejects(new S3Backend(S3, denied.http, nodeParseXml).list());
		assert.equal(denied.requests.length, 1);
	});

	test("refuses keys with . or .. folders before signing them", async () => {
		const { http, requests } = server(() => reply(200, listing(contents("a.md"))));
		const dotPrefix = new S3Backend({ ...S3, prefix: "./" }, http, nodeParseXml);
		await assert.rejects(dotPrefix.get("a.md", { rev: "x" }), /"\.\/a\.md" has a folder named "\." or "\.\."/);
		await assert.rejects(new S3Backend(S3, http, nodeParseXml).put("a/../b.md", new ArrayBuffer(1)), /folder named/);
		assert.equal(requests.length, 0);
	});

	test("puts the bucket in the host name only when it is a plain host label", async () => {
		const { http, requests } = server(() => reply(200, listing("")));
		await new S3Backend({ ...S3, endpoint: "s3.example.com", pathStyle: false }, http, nodeParseXml).list();
		assert.match(requests[0].url, /^https:\/\/vault\.s3\.example\.com\/\?/);
		const evil = new S3Backend({ ...S3, bucket: "evil.example/", pathStyle: false }, http, nodeParseXml);
		await assert.rejects(evil.list(), /cannot be part of a host name/);
		assert.equal(requests.length, 1);
	});
});

const DAV = { url: "https://dav.example.com/remote.php/dav/files/me/Vault", username: "me", password: "not-a-secret" };
const DAV_ROOT = "/remote.php/dav/files/me/Vault/";
const MODIFIED = "Tue, 01 Dec 2026 10:00:00 GMT";

function multistatus(responses: string): string {
	return `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${responses}</d:multistatus>`;
}

/** One file in a multistatus; an empty etag leaves it out, as servers without ETags do. */
function file(name: string, etag = `"e-${name}"`): string {
	const version = etag ? `<d:getetag>${etag}</d:getetag>` : `<d:getlastmodified>${MODIFIED}</d:getlastmodified>`;
	return (
		`<d:response><d:href>${DAV_ROOT}${name}</d:href><d:propstat><d:prop><d:resourcetype/>` +
		`${version}<d:getcontentlength>1</d:getcontentlength></d:prop>` +
		"<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
	);
}

describe("WebDAV listing", () => {
	test("relative hrefs are read against the folder that was listed, without listing it again", async () => {
		const dir = (href: string) =>
			`<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>` +
			"<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>";
		const rel = (href: string) => file("x").replace(`${DAV_ROOT}x`, href);
		const { http, requests } = server((req) =>
			req.url.endsWith("/Vault/")
				? reply(207, multistatus(dir("./") + dir("sub/") + rel("a.md")))
				: reply(207, multistatus(dir("./") + rel("b.md"))),
		);
		const keys = [...(await new WebDavBackend(DAV, http, nodeParseXml).list()).keys()].sort();
		assert.deepEqual(keys, ["a.md", "sub/b.md"]);
		assert.equal(requests.length, 2);
	});

	test("a proxy serving the folder under another path still lists its files", async () => {
		const { http } = server(() => reply(207, multistatus(
			file("x").replace(`${DAV_ROOT}x`, "/vault/").replace("<d:resourcetype/>", "<d:resourcetype><d:collection/></d:resourcetype>") +
			file("x").replace(`${DAV_ROOT}x`, "/vault/note.md"),
		)));
		assert.deepEqual([...(await new WebDavBackend(DAV, http, nodeParseXml).list()).keys()], ["note.md"]);
	});

	test("reads a multistatus listing", async () => {
		const { http } = server(() => reply(207, multistatus(file("a.md") + file("b.md"))));
		assert.deepEqual([...(await new WebDavBackend(DAV, http, nodeParseXml).list()).keys()], ["a.md", "b.md"]);
	});

	test("a truncated response is an error, not a shorter listing", async () => {
		const partial = `<d:multistatus xmlns:d="DAV:">${PARSER_ERROR}${file("a.md")}</d:multistatus>`;
		const { http } = server(() => reply(207, multistatus(file("a.md") + file("b.md")).slice(0, 300)));
		await assert.rejects(new WebDavBackend(DAV, http, browserParser(partial)).list(), /not valid XML/);
	});

	test("a 207 that is not a multistatus is an error, not an empty folder", async () => {
		const { http } = server(() => reply(207, "<html><body>Maintenance</body></html>"));
		await assert.rejects(new WebDavBackend(DAV, http, nodeParseXml).list(), /<html> instead of <multistatus>/);
	});
});

describe("CouchDB listing", () => {
	/** _all_docs over `ids`, collated by raw UTF-8 bytes the way CouchDB does it. */
	function allDocs(ids: string[]): HttpClient {
		const bytes = (s: string) => Buffer.from(s, "utf8");
		const sorted = [...ids].sort((a, b) => Buffer.compare(bytes(a), bytes(b)));
		return server((req) => {
			const q = new URL(req.url).searchParams;
			const start = bytes(JSON.parse(q.get("startkey") ?? '""'));
			const end = q.has("endkey") ? bytes(JSON.parse(q.get("endkey")!)) : null;
			const inclusive = q.get("inclusive_end") !== "false";
			const rows = sorted
				.filter((id) => Buffer.compare(bytes(id), start) >= 0)
				.filter((id) => !end || Buffer.compare(bytes(id), end) < (inclusive ? 1 : 0))
				.slice(0, Number(q.get("limit") ?? Infinity))
				.map((id) => ({ id, key: id, value: { rev: `1-${id.length}` } }));
			return reply(200, JSON.stringify({ total_rows: ids.length, offset: 0, rows }));
		}).http;
	}
	const COUCH = { url: "https://couch.example.com", database: "vault", username: "me", password: "not-a-secret" };

	test("lists every file document, including names that sort after U+FFF0", async () => {
		const http = allDocs(["_design/app", "e:other", "f:Notes/a.md", "f:Ω.md", "f:\uffff.md", "f:🗂️ Archive/x.md", "g:other"]);
		const keys = [...(await new CouchDbBackend(COUCH, http).list()).keys()];
		assert.deepEqual(keys, ["Notes/a.md", "Ω.md", "\uffff.md", "🗂️ Archive/x.md"]);
	});

	test("pages through large databases without repeating or skipping", async () => {
		const names = Array.from({ length: 2500 }, (_, i) => `f:${String(i).padStart(4, "0")}.md`);
		const keys = [...(await new CouchDbBackend(COUCH, allDocs([...names, "f:🗂️ last.md"])).list()).keys()];
		assert.equal(keys.length, 2501);
		assert.equal(new Set(keys).size, 2501);
		assert.equal(keys[keys.length - 1], "🗂️ last.md");
	});
});

/** How a scripted server treats If-Match / If-None-Match: Garage accepts and ignores them. */
type Conditions = "enforce" | "ignore" | "reject" | "unsupported";

/** Whether a write may go ahead under `conditions`; otherwise the error status the server answers with. */
function precondition(conditions: Conditions, req: HttpRequest, current: string | undefined): number | null {
	const ifMatch = req.headers?.["If-Match"];
	const ifNoneMatch = req.headers?.["If-None-Match"];
	if (ifMatch === undefined && ifNoneMatch === undefined) return null;
	if (conditions === "unsupported") return 501;
	const met = ifNoneMatch !== undefined ? current === undefined : current === ifMatch;
	return conditions === "reject" || (conditions === "enforce" && !met) ? 412 : null;
}

const conditionHeaders = (req: HttpRequest) =>
	Object.fromEntries(Object.entries(req.headers ?? {}).filter(([name]) => /^If-/.test(name)));

/** A one-bucket S3 server that keeps only ETags. `afterHead` runs after each HEAD, to land a race. */
function s3Store(conditions: Conditions, objects: Record<string, string> = {}) {
	const store = new Map(Object.entries(objects));
	let version = 0;
	const s = {
		store,
		afterHead: undefined as (() => void) | undefined,
		...server((req) => {
			const key = decodeURIComponent(new URL(req.url).pathname.replace(/^\/vault\//, ""));
			const current = store.get(key);
			if (req.method === "HEAD") {
				const res = current === undefined ? reply(404, "") : reply(200, "", { etag: current });
				s.afterHead?.();
				return res;
			}
			const refused = precondition(conditions, req, current);
			if (refused) return reply(refused, `<Error><Code>${refused === 412 ? "PreconditionFailed" : "NotImplemented"}</Code></Error>`);
			if (req.method === "DELETE") {
				store.delete(key);
				return reply(204, "");
			}
			const etag = `"v${++version}"`;
			store.set(key, etag);
			return reply(200, "", { etag });
		}),
	};
	return s;
}

describe("S3 conditional writes", () => {
	const data = new Uint8Array([1]).buffer;
	const listed = (rev: string) => ({ rev, size: 1 });

	test("a new file is written only if the key is still free", async () => {
		const { http, requests, store } = s3Store("enforce");
		assert.equal(await new S3Backend(S3, http, nodeParseXml).put("a.md", data), '"v1"');
		assert.deepEqual(requests.map((r) => r.method), ["PUT"]);
		assert.deepEqual(conditionHeaders(requests[0]), { "If-None-Match": "*" });

		store.set("b.md", '"other"');
		await assert.rejects(new S3Backend(S3, http, nodeParseXml).put("b.md", data), /changed on the server during sync/);
		assert.equal(store.get("b.md"), '"other"');
	});

	test("an overwrite checks the listed ETag, then writes with If-Match", async () => {
		const { http, requests } = s3Store("enforce", { "a.md": '"e1"' });
		assert.equal(await new S3Backend(S3, http, nodeParseXml).put("a.md", data, listed('"e1"')), '"v1"');
		assert.deepEqual(requests.map((r) => r.method), ["HEAD", "PUT"]);
		assert.deepEqual(conditionHeaders(requests[1]), { "If-Match": '"e1"' });
	});

	test("does not overwrite or delete a changed object where the server ignores If-Match", async () => {
		const { http, requests, store } = s3Store("ignore", { "a.md": '"e2"' });
		const s3 = new S3Backend(S3, http, nodeParseXml);
		await assert.rejects(s3.put("a.md", data, listed('"e1"')), /changed on the server during sync/);
		await assert.rejects(s3.delete("a.md", listed('"e1"')), /changed on the server during sync/);
		assert.deepEqual(requests.map((r) => r.method), ["HEAD", "HEAD"]);
		assert.equal(store.get("a.md"), '"e2"');
	});

	test("matches the listed ETag however the server quotes it", async () => {
		const { http, requests } = s3Store("ignore", { "a.md": "e1" });
		await new S3Backend(S3, http, nodeParseXml).put("a.md", data, listed('"e1"'));
		assert.deepEqual(requests.map((r) => r.method), ["HEAD", "PUT"]);
	});

	test("a write landing between the check and the upload is caught by If-Match", async () => {
		const s = s3Store("enforce", { "a.md": '"e1"' });
		s.afterHead = () => {
			s.store.set("a.md", '"other"');
			s.afterHead = undefined;
		};
		await assert.rejects(new S3Backend(S3, s.http, nodeParseXml).put("a.md", data, listed('"e1"')), /changed on the server during sync/);
		assert.equal(s.store.get("a.md"), '"other"');
	});

	test("a server that refuses conditions the object meets is written without them from then on", async () => {
		for (const conditions of ["reject", "unsupported"] as const) {
			const { http, requests } = s3Store(conditions, { "a.md": '"e1"' });
			const s3 = new S3Backend(S3, http, nodeParseXml);
			assert.equal(await s3.put("a.md", data, listed('"e1"')), '"v1"');
			await s3.put("b.md", data);
			const puts = requests.filter((r) => r.method === "PUT").map(conditionHeaders);
			assert.deepEqual(puts, [{ "If-Match": '"e1"' }, {}, {}], conditions);
		}
	});

	test("AWS's conflict for concurrent conditional writes is reported as a change", async () => {
		const { http } = server(() => reply(409, "<Error><Code>ConditionalRequestConflict</Code></Error>"));
		await assert.rejects(new S3Backend(S3, http, nodeParseXml).put("a.md", data), /changed on the server during sync/);
	});

	test("an object deleted since the listing is not deleted again or recreated by an edit", async () => {
		const { http, requests, store } = s3Store("enforce");
		const s3 = new S3Backend(S3, http, nodeParseXml);
		await s3.delete("a.md", listed('"e1"'));
		await assert.rejects(s3.put("a.md", data, listed('"e1"')), /changed on the server during sync/);
		assert.deepEqual(requests.map((r) => r.method), ["HEAD", "HEAD"]);
		assert.equal(store.size, 0);
	});

	test("publishing a website replaces objects without conditions", async () => {
		const { http, requests } = s3Store("enforce", { "index.html": '"old"' });
		await new S3Backend(S3, http, nodeParseXml).put("index.html", data, undefined, { contentType: "text/html", overwrite: true });
		assert.deepEqual(requests.map((r) => r.method), ["PUT"]);
		assert.deepEqual(conditionHeaders(requests[0]), {});
		assert.equal(requests[0].headers?.["Content-Type"], "text/html");
	});
});

/** A WebDAV folder that keeps ETags only ("" = the server reports none). `afterPut` runs after each PUT. */
function davStore(conditions: Conditions, files: Record<string, string> = {}) {
	const store = new Map(Object.entries(files));
	let version = 0;
	const s = {
		store,
		afterPut: undefined as (() => void) | undefined,
		putEtag: true,
		...server((req) => {
			const name = decodeURIComponent(new URL(req.url).pathname.slice(DAV_ROOT.length));
			const current = store.get(name);
			if (req.method === "MKCOL") return reply(405, "");
			if (req.method === "PROPFIND") return current === undefined ? reply(404, "") : reply(207, multistatus(file(name, current)));
			const refused = precondition(conditions, req, current);
			if (refused) return reply(refused, "");
			if (req.method === "DELETE") {
				store.delete(name);
				return reply(204, "");
			}
			const etag = current === "" ? "" : `"v${++version}"`;
			store.set(name, etag);
			const res = reply(201, "", etag && s.putEtag ? { etag } : {});
			s.afterPut?.();
			return res;
		}),
	};
	return s;
}

describe("WebDAV conditional writes", () => {
	const data = new Uint8Array([1]).buffer;
	const listed = (rev: string) => ({ rev, size: 1 });
	const methods = (requests: HttpRequest[]) => requests.map((r) => `${r.method}${r.headers?.Depth ? ` ${r.headers.Depth}` : ""}`);

	test("a new file is written only if the name is still free, an overwrite only if it is unchanged", async () => {
		const { http, requests } = davStore("enforce", { "a.md": '"e1"' });
		const dav = new WebDavBackend(DAV, http, nodeParseXml);
		assert.equal(await dav.put("b.md", data), '"v1"');
		assert.equal(await dav.put("a.md", data, listed('"e1"')), '"v2"');
		assert.deepEqual(methods(requests), ["PUT", "PROPFIND 0", "PROPFIND 0", "PUT", "PROPFIND 0"]);
		assert.deepEqual(conditionHeaders(requests[0]), { "If-None-Match": "*" });
		assert.deepEqual(conditionHeaders(requests[3]), { "If-Match": '"e1"' });
	});

	test("does not overwrite or delete a changed file where the server ignores If-Match", async () => {
		const { http, requests, store } = davStore("ignore", { "a.md": '"e2"' });
		const dav = new WebDavBackend(DAV, http, nodeParseXml);
		await assert.rejects(dav.put("a.md", data, listed('"e1"')), /changed on the server during sync/);
		await assert.rejects(dav.delete("a.md", listed('"e1"')), /changed on the server during sync/);
		assert.deepEqual(methods(requests), ["PROPFIND 0", "PROPFIND 0"]);
		assert.equal(store.get("a.md"), '"e2"');
	});

	test("files without an ETag are checked by date and size, and written without If-Match", async () => {
		const { http, requests } = davStore("enforce", { "a.md": "" });
		const dav = new WebDavBackend(DAV, http, nodeParseXml);
		await assert.rejects(dav.put("a.md", data, listed("Mon, 30 Nov 2026 09:00:00 GMT|1")), /changed on the server/);
		assert.equal(await dav.put("a.md", data, listed(`${MODIFIED}|1`)), `${MODIFIED}|1`);
		assert.deepEqual(conditionHeaders(requests.find((r) => r.method === "PUT")!), {});
	});

	test("a server that refuses conditions the file meets is written without them from then on", async () => {
		const { http, requests } = davStore("reject", { "a.md": '"e1"' });
		const dav = new WebDavBackend(DAV, http, nodeParseXml);
		assert.equal(await dav.put("a.md", data, listed('"e1"')), '"v1"');
		await dav.put("b.md", data);
		const puts = requests.filter((r) => r.method === "PUT").map(conditionHeaders);
		assert.deepEqual(puts, [{ "If-Match": '"e1"' }, {}, {}]);
	});

	test("a 412 for a file that did change is reported, not retried", async () => {
		const { http, requests, store } = davStore("enforce", { "a.md": '"other"' });
		await assert.rejects(new WebDavBackend(DAV, http, nodeParseXml).put("a.md", data), /changed on the server during sync/);
		assert.deepEqual(methods(requests), ["PUT", "PROPFIND 0"]);
		assert.equal(store.get("a.md"), '"other"');
	});

	test("does not take on the rev of another device's write that lands right after the upload", async () => {
		const s = davStore("enforce", { "a.md": '"e1"' });
		s.afterPut = () => s.store.set("a.md", '"other"');
		assert.equal(await new WebDavBackend(DAV, s.http, nodeParseXml).put("a.md", data, listed('"e1"')), "");
	});

	test("without a PUT ETag, a size other than what was written means another write landed", async () => {
		const s = davStore("enforce", { "a.md": '"e1"' });
		s.putEtag = false;
		s.afterPut = () => s.store.set("a.md", '"other"');
		const written = new Uint8Array([1, 2, 3]).buffer;
		assert.equal(await new WebDavBackend(DAV, s.http, nodeParseXml).put("a.md", written, listed('"e1"')), "");
	});
});

/**
 * A repository on GitHub's Git Data API: one branch whose tree starts with `files` (path -> content).
 * `refStatus` answers the branch update, to stand in for another device's push or branch protection.
 * A tree listing longer than `maxListed` entries comes back truncated, as GitHub's does past 100,000.
 */
function gitHubRepo(files: Record<string, string>, maxListed = Infinity) {
	const repo = { refStatus: 200, refMessage: "" };
	const requests: HttpRequest[] = [];
	let ids = 0;
	// Folder trees: "t0" is the root, the others are numbered in the order they are first seen.
	const folders = [""];
	for (const p of Object.keys(files)) {
		const parts = p.split("/");
		for (let i = 1; i < parts.length; i++) {
			const folder = parts.slice(0, i).join("/");
			if (!folders.includes(folder)) folders.push(folder);
		}
	}
	const entries = async (folder: string, recursive: boolean) => {
		const below = folder ? folder + "/" : "";
		const inside = (p: string) => p.startsWith(below) && (recursive || !p.slice(below.length).includes("/"));
		const trees = folders
			.filter((f) => f && inside(f))
			.map((f) => ({ path: f.slice(below.length), mode: "040000", type: "tree", sha: `t${folders.indexOf(f)}` }));
		const blobs = await Promise.all(
			Object.entries(files)
				.filter(([p]) => inside(p))
				.map(async ([p, text]) => ({ path: p.slice(below.length), mode: "100644", type: "blob", sha: await blobSha(text) })),
		);
		return [...trees, ...blobs];
	};
	const http: HttpClient = async (req) => {
		requests.push(req);
		const url = new URL(req.url);
		const path = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, "");
		const route = `${req.method} ${path}`;
		if (route === "GET /git/ref/heads/main") return reply(200, JSON.stringify({ object: { sha: "c0" } }));
		if (route === "GET /git/commits/c0") return reply(200, JSON.stringify({ tree: { sha: "t0" } }));
		const listed = /^GET \/git\/trees\/t(\d+)$/.exec(route);
		if (listed && folders[Number(listed[1])] !== undefined) {
			const tree = await entries(folders[Number(listed[1])], url.searchParams.get("recursive") === "1");
			return reply(200, JSON.stringify({ tree: tree.slice(0, maxListed), truncated: tree.length > maxListed }));
		}
		if (route === "POST /git/blobs") return reply(201, JSON.stringify({ sha: await blobSha(atob(JSON.parse(String(req.body)).content)) }));
		if (route === "POST /git/trees" || route === "POST /git/commits") return reply(201, JSON.stringify({ sha: `n${++ids}` }));
		if (route === "PATCH /git/refs/heads/main") return reply(repo.refStatus, JSON.stringify({ message: repo.refMessage }));
		return reply(404, "{}");
	};
	return { repo, requests, http };
}

const blobSha = (text: string) => new GitHubBackend(GH, server(() => reply(500, "")).http).revFor(utf8Buffer(text));
const utf8Buffer = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
const GH = { ...DEFAULT_SETTINGS.github, token: "not-a-token", owner: "someone", repo: "vault" };
const blobUploads = (requests: HttpRequest[]) => requests.filter((r) => r.method === "POST" && r.url.endsWith("/git/blobs")).length;

describe("GitHub", () => {
	test("uploads only blobs the repository does not have, and not again after a failed commit", async () => {
		const cfg = { ...GH, repo: "blob-reuse" };
		const { http, requests, repo } = gitHubRepo({ "old.md": "same" });
		const first = new GitHubBackend(cfg, http);
		await first.list();
		await first.put("copy.md", utf8Buffer("same"));
		assert.equal(blobUploads(requests), 0, "the tree already holds this content");
		await first.put("new.md", utf8Buffer("fresh"));
		assert.equal(blobUploads(requests), 1);

		repo.refStatus = 422;
		repo.refMessage = "Update is not a fast forward";
		await assert.rejects(first.flush(), /branch changed on GitHub during sync/);

		const retry = new GitHubBackend({ ...cfg, repo: "Blob-Reuse" }, http);
		await retry.list();
		await retry.put("new.md", utf8Buffer("fresh"));
		assert.equal(blobUploads(requests), 1, "uploaded earlier in this session");
	});

	test("lists only the vault's folder of a larger repository and commits into it", async () => {
		const { http, requests } = gitHubRepo(
			{ "README.md": "r", "notes/other.md": "o", "notes/vault/a.md": "a", "notes/vault/sub/b.md": "b", "code/x.ts": "x" },
			3,
		);
		const gh = new GitHubBackend({ ...GH, repo: "prefixed", prefix: "notes/vault" }, http);
		const listing = await gh.list();
		assert.deepEqual([...listing.keys()].sort(), ["a.md", "sub/b.md"]);
		assert.equal(listing.get("a.md")!.rev, await blobSha("a"));
		const recursive = requests.filter((r) => r.url.includes("recursive=1")).map((r) => new URL(r.url).pathname.split("/").pop());
		assert.ok(!recursive.includes("t0"), "the whole repository is never listed");

		await gh.put("c.md", utf8Buffer("c"));
		await gh.flush();
		const tree = JSON.parse(String(requests.find((r) => r.method === "POST" && r.url.endsWith("/git/trees"))!.body));
		assert.equal(tree.base_tree, "t0", "the commit keeps the rest of the repository");
		assert.deepEqual(
			tree.tree.map((c: { path: string }) => c.path),
			["notes/vault/c.md"],
		);
	});

	test("a vault folder that does not exist yet lists as empty", async () => {
		const { http } = gitHubRepo({ "notes/other.md": "o" });
		assert.equal((await new GitHubBackend({ ...GH, prefix: "notes/vault" }, http).list()).size, 0);
	});

	test("a listing GitHub truncated is read again one folder at a time", async () => {
		const files = { "a.md": "a", "b.md": "b", "d1/x.md": "x", "d1/y.md": "y", "d2/z.md": "z" };
		const { http } = gitHubRepo(files, 4);
		const listing = await new GitHubBackend(GH, http).list();
		assert.deepEqual([...listing.keys()].sort(), Object.keys(files));
		assert.equal(listing.get("d1/y.md")!.rev, await blobSha("y"));

		const { http: crowded } = gitHubRepo(files, 1);
		await assert.rejects(new GitHubBackend(GH, crowded).list(), /folder \/ holds too many files/);
	});

	test("a protected branch keeps GitHub's own reason", async () => {
		const { http, repo } = gitHubRepo({});
		const gh = new GitHubBackend({ ...GH, repo: "protected" }, http);
		await gh.list();
		await gh.put("a.md", utf8Buffer("a"));
		repo.refStatus = 422;
		repo.refMessage = "Changes must be made through a pull request.";
		await assert.rejects(gh.flush(), /Updating branch failed: HTTP 422 .*Changes must be made through a pull request/);
	});

	test("a rate limit stops with RateLimited, not a credentials error", async () => {
		const secondary = server(() =>
			reply(403, JSON.stringify({ message: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again." }), { "retry-after": "90" }),
		);
		await assert.rejects(new GitHubBackend(GH, secondary.http).list(), (e: Error) => {
			assert.ok(e instanceof RateLimited);
			assert.equal(e.retryAfterSeconds, 90);
			assert.doesNotMatch(e.message, /credentials|token/);
			return true;
		});
		await assert.rejects(new GitHubBackend(GH, server(() => reply(429, "")).http).list(), RateLimited);
		await assert.rejects(new GitHubBackend(GH, server(() => reply(401, '{"message":"Bad credentials"}')).http).list(), /check the credentials/);
	});
});
