import type { Settings } from "../config";
import { HttpClient, withRetries } from "../http";
import { CouchDbBackend } from "./couchdb";
import { GitHubBackend } from "./github";
import { S3Backend } from "./s3";
import type { Backend, XmlParser } from "./types";
import { WebDavBackend } from "./webdav";

export type { Backend, RemoteEntry, XmlParser } from "./types";

/** Build the backend selected in settings. `deviceLabel` ends up in GitHub commit messages. */
export function createBackend(settings: Settings, plainHttp: HttpClient, parseXml: XmlParser, deviceLabel = "Obsidian"): Backend {
	const http = withRetries(plainHttp);
	switch (settings.backend) {
		case "webdav":
			return new WebDavBackend(settings.webdav, http, parseXml);
		case "s3":
			return new S3Backend(settings.s3, http, parseXml);
		case "github":
			return new GitHubBackend(settings.github, http, deviceLabel);
		case "couchdb":
			return new CouchDbBackend(settings.couchdb, http);
	}
}
