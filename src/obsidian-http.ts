import { requestUrl } from "obsidian";
import { HttpClient, lowerCaseKeys } from "./http";

/** requestUrl goes through the native layer, so CORS does not apply on desktop, iOS or Android. */
export const obsidianHttp: HttpClient = async (req) => {
	const res = await requestUrl({
		url: req.url,
		method: req.method,
		headers: req.headers,
		body: req.body,
		throw: false,
	});
	return { status: res.status, headers: lowerCaseKeys(res.headers), body: res.arrayBuffer };
};

export function parseXml(xml: string): Document {
	return new DOMParser().parseFromString(xml, "application/xml");
}
