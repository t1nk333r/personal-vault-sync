// Backends against scripted servers: the responses real servers (and browser parsers) give in the awkward cases.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CouchDbBackend } from "../../src/backends/couchdb";
import { S3Backend } from "../../src/backends/s3";
import type { XmlParser } from "../../src/backends/types";
import { WebDavBackend } from "../../src/backends/webdav";
import { DEFAULT_SETTINGS } from "../../src/config";
import type { HttpClient, HttpRequest, HttpResponse } from "../../src/http";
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

	test("leaves keys alone when the server ignores encoding-type", async () => {
		const { http } = server(() => reply(200, listing(contents("a+b%20c.md"))));
		assert.deepEqual([...(await new S3Backend(S3, http, nodeParseXml).list()).keys()], ["a+b%20c.md"]);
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
});

describe("WebDAV listing", () => {
	const DAV = { url: "https://dav.example.com/remote.php/dav/files/me/Vault", username: "me", password: "not-a-secret" };
	const multistatus = (responses: string) => `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${responses}</d:multistatus>`;
	const file = (name: string) =>
		`<d:response><d:href>/remote.php/dav/files/me/Vault/${name}</d:href><d:propstat><d:prop><d:resourcetype/>` +
		`<d:getetag>"e-${name}"</d:getetag><d:getcontentlength>1</d:getcontentlength></d:prop>` +
		"<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>";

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
