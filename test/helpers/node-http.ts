// Node stand-ins for the two platform pieces the backends need: Obsidian's requestUrl and the browser DOMParser.

import { DOMParser } from "@xmldom/xmldom";
import type { XmlParser } from "../../src/backends/types";
import { HttpClient, lowerCaseKeys } from "../../src/http";

export const nodeHttp: HttpClient = async (req) => {
	const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
	const headers: Record<string, string> = {};
	res.headers.forEach((value, name) => (headers[name] = value));
	return { status: res.status, headers: lowerCaseKeys(headers), body: await res.arrayBuffer() };
};

export const nodeParseXml: XmlParser = (xml) => new DOMParser().parseFromString(xml, "application/xml") as unknown as Document;
