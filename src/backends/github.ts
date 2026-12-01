import type { GitHubConfig } from "../config";
import { trimSlashes } from "../config";
import { expectStatus, HttpClient, HttpError, HttpResponse, responseJson, responseText } from "../http";
import { base64Encode, concatBytes, normalizeKey, sha1Hex, utf8 } from "../util";
import type { Backend, RemoteEntry } from "./types";

interface TreeChange {
	path: string;
	mode: string;
	type: "blob";
	sha: string | null;
}

/**
 * A GitHub repository branch, driven through the Git Data API (no git binary needed on mobile).
 * Revs are git blob SHAs. Each sync pass becomes one commit, applied in flush().
 */
export class GitHubBackend implements Backend {
	readonly batching = true;
	private readonly api: string;
	private readonly prefix: string;
	private headCommit: string | null = null;
	private baseTree: string | null = null;
	private repoEmpty = false;
	/** First upload into an empty repository; the other uploads of that sync wait for it. */
	private bootstrap: Promise<string> | null = null;
	private modes = new Map<string, string>();
	private staged: TreeChange[] = [];

	constructor(
		private readonly cfg: GitHubConfig,
		private readonly http: HttpClient,
		private readonly commitLabel = "Obsidian",
	) {
		this.api = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`;
		this.prefix = trimSlashes(cfg.prefix);
	}

	async list(): Promise<Map<string, RemoteEntry>> {
		this.staged = [];
		this.modes.clear();
		this.bootstrap = null;
		const out = new Map<string, RemoteEntry>();
		const ref = await this.call("GET", `/git/ref/heads/${encodeBranch(this.cfg.branch)}`);
		this.repoEmpty = ref.status === 409;
		if (ref.status === 404) await this.test();
		if (ref.status === 404 || ref.status === 409) {
			// Branch (or the whole repo) has no commits yet; the first upload or flush creates it.
			this.headCommit = this.baseTree = null;
			return out;
		}
		this.headCommit = responseJson(expectStatus(ref, [200], "Reading branch")).object.sha;
		const commit = responseJson(expectStatus(await this.call("GET", `/git/commits/${this.headCommit}`), [200], "Reading commit"));
		this.baseTree = commit.tree.sha;
		const tree = responseJson(
			expectStatus(await this.call("GET", `/git/trees/${this.baseTree}?recursive=1`), [200], "Listing repository"),
		);
		if (tree.truncated) throw new Error("Repository tree is too large for GitHub's listing API");
		const listPrefix = this.prefix ? this.prefix + "/" : "";
		for (const item of tree.tree as { path: string; mode: string; type: string; sha: string; size?: number }[]) {
			// Skip folders, submodules and symlinks.
			if (item.type !== "blob" || item.mode === "120000" || !item.path.startsWith(listPrefix)) continue;
			const rawKey = item.path.slice(listPrefix.length);
			const key = normalizeKey(rawKey);
			this.modes.set(key, item.mode);
			out.set(key, { rev: item.sha, size: item.size, ...(key !== rawKey ? { raw: rawKey } : {}) });
		}
		return out;
	}

	async get(key: string, entry: RemoteEntry): Promise<ArrayBuffer> {
		const res = await this.call("GET", `/git/blobs/${entry.rev}`, undefined, { Accept: "application/vnd.github.raw+json" });
		return expectStatus(res, [200], `Downloading ${key}`).body;
	}

	async put(key: string, data: ArrayBuffer, prev?: RemoteEntry): Promise<string> {
		if (this.repoEmpty) {
			if (!this.bootstrap) {
				this.bootstrap = this.createFirstCommit(key, data);
				return this.bootstrap;
			}
			await this.bootstrap;
		}
		const res = await this.call("POST", "/git/blobs", { content: base64Encode(data), encoding: "base64" });
		const sha: string = responseJson(expectStatus(res, [201], `Uploading ${key}`)).sha;
		this.staged.push({ path: this.repoPath(prev?.raw ?? key), mode: this.modes.get(key) ?? "100644", type: "blob", sha });
		return sha;
	}

	async delete(key: string, prev: RemoteEntry): Promise<void> {
		this.staged.push({ path: this.repoPath(prev.raw ?? key), mode: this.modes.get(key) ?? "100644", type: "blob", sha: null });
	}

	async flush(): Promise<void> {
		if (!this.staged.length) return;
		const changes = this.staged;
		this.staged = [];
		const added = changes.filter((c) => c.sha).length;
		const removed = changes.length - added;

		const treeBody: Record<string, unknown> = { tree: changes };
		if (this.baseTree) treeBody.base_tree = this.baseTree;
		const tree = responseJson(expectStatus(await this.call("POST", "/git/trees", treeBody), [201], "Creating tree"));

		const message = `${this.commitLabel}: vault sync (${added} updated, ${removed} deleted)`;
		const commitRes = await this.call("POST", "/git/commits", {
			message,
			tree: tree.sha,
			parents: this.headCommit ? [this.headCommit] : [],
		});
		const commit = responseJson(expectStatus(commitRes, [201], "Creating commit"));

		const refRes = this.headCommit
			? await this.call("PATCH", `/git/refs/heads/${encodeBranch(this.cfg.branch)}`, { sha: commit.sha, force: false })
			: await this.call("POST", "/git/refs", { ref: `refs/heads/${this.cfg.branch}`, sha: commit.sha });
		if (refRes.status === 422) {
			throw new HttpError(422, "The branch changed on GitHub during sync (another device pushed); it will retry next sync");
		}
		expectStatus(refRes, [200, 201], "Updating branch");
		this.headCommit = commit.sha;
		this.baseTree = tree.sha;
	}

	async revFor(data: ArrayBuffer): Promise<string> {
		return sha1Hex(concatBytes(utf8(`blob ${data.byteLength}\0`), data));
	}

	async test(): Promise<string> {
		const res = await this.call("GET", "");
		if (res.status === 404) throw new Error(`Repository ${this.cfg.owner}/${this.cfg.repo} not found (or the token cannot see it)`);
		const repo = responseJson(expectStatus(res, [200], "Reading repository"));
		if (repo.permissions && !repo.permissions.push) throw new Error("The token can read but not write this repository");
		return `Connected to ${repo.full_name}${repo.private ? " (private)" : ""}, branch ${this.cfg.branch}`;
	}

	/** The Git Data API refuses to work on an empty repository; the contents API can create the first commit. */
	private async createFirstCommit(key: string, data: ArrayBuffer): Promise<string> {
		const path = this.repoPath(key).split("/").map(encodeURIComponent).join("/");
		const res = await this.call("PUT", `/contents/${path}`, {
			message: `${this.commitLabel}: initial vault sync`,
			content: base64Encode(data),
			branch: this.cfg.branch,
		});
		const body = responseJson(expectStatus(res, [200, 201], `Uploading ${key}`));
		this.repoEmpty = false;
		this.headCommit = body.commit.sha;
		this.baseTree = body.commit.tree.sha;
		return body.content.sha;
	}

	private repoPath(key: string): string {
		return this.prefix ? `${this.prefix}/${key}` : key;
	}

	private async call(method: string, path: string, json?: unknown, headers: Record<string, string> = {}): Promise<HttpResponse> {
		const res = await this.http({
			url: this.api + path,
			method,
			headers: {
				Authorization: `Bearer ${this.cfg.token}`,
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2022-11-28",
				...(json !== undefined ? { "Content-Type": "application/json" } : {}),
				...headers,
			},
			...(json !== undefined ? { body: JSON.stringify(json) } : {}),
		});
		if (res.status === 403 && res.headers["x-ratelimit-remaining"] === "0") {
			throw new HttpError(403, "GitHub API rate limit reached; sync will resume later", responseText(res));
		}
		return res;
	}
}

function encodeBranch(branch: string): string {
	return branch.split("/").map(encodeURIComponent).join("/");
}
