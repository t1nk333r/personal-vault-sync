// Backend integration tests against real servers in Docker. Run with `npm run test:backends`.
// GitHub is opt-in because it writes to a real repository: set TEST_GITHUB_TOKEN and TEST_GITHUB_REPO=owner/repo.

import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Container, dockerAvailable, waitUntil } from "../helpers/docker";
import { describeBackend } from "./scenario";

const noDocker = dockerAvailable() ? false : "Docker is not running";
const tmpRoot = join(__dirname, "..", ".tmp");

async function listening(url: string, init?: RequestInit, ok = (status: number) => status < 500): Promise<boolean> {
	return ok((await fetch(url, init)).status);
}

describeBackend(
	"WebDAV (rclone serve webdav)",
	async () => {
		const c = Container.run("rclone/rclone:latest", 8080, [], ["serve", "webdav", "/data", "--addr", ":8080", "--user", "me", "--pass", "pw"]);
		await waitUntil("rclone webdav", () => listening(c.url), c);
		return {
			settings: { backend: "webdav", webdav: { url: `${c.url}/Obsidian/My Vault`, username: "me", password: "pw" } },
			stop: () => c.stop(),
		};
	},
	noDocker,
);

describeBackend(
	"S3 (rclone serve s3)",
	async () => {
		const c = Container.run("rclone/rclone:latest", 8080, [], ["serve", "s3", "/data", "--addr", ":8080", "--auth-key", "AKTEST,secret-test"]);
		await waitUntil("rclone s3", () => listening(c.url), c);
		c.exec("mkdir", "-p", "/data/vault");
		return {
			settings: {
				backend: "s3",
				s3: { endpoint: c.url, region: "us-east-1", bucket: "vault", accessKeyId: "AKTEST", secretAccessKey: "secret-test", prefix: "phone/", pathStyle: true },
			},
			stop: () => c.stop(),
		};
	},
	noDocker,
);

describeBackend(
	"S3 (Garage v2.1.0)",
	async () => {
		const dir = join(tmpRoot, `garage-${process.pid}`);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "garage.toml"),
			[
				'metadata_dir = "/var/lib/garage/meta"',
				'data_dir = "/var/lib/garage/data"',
				'db_engine = "sqlite"',
				"replication_factor = 1",
				'rpc_bind_addr = "[::]:3901"',
				'rpc_public_addr = "127.0.0.1:3901"',
				`rpc_secret = "${randomBytes(32).toString("hex")}"`,
				"[s3_api]",
				's3_region = "garage"',
				'api_bind_addr = "[::]:3900"',
				'root_domain = ".s3.garage.localhost"',
			].join("\n"),
		);
		const c = Container.run("dxflrs/garage:v2.1.0", 3900, ["-v", `${join(dir, "garage.toml")}:/etc/garage.toml:ro`]);
		const garage = (...args: string[]) => c.exec("/garage", ...args);
		await waitUntil("garage", async () => /@/.test(garage("node", "id", "-q")), c);
		const nodeId = garage("node", "id", "-q").split("@")[0];
		garage("layout", "assign", "-z", "dc1", "-c", "1G", nodeId);
		garage("layout", "apply", "--version", "1");
		garage("bucket", "create", "obsidian-vault");
		const key = garage("key", "create", "phone-key");
		const accessKeyId = /Key ID:\s*(GK[0-9a-f]+)/.exec(key)?.[1];
		const secretAccessKey = /Secret key:\s*([0-9a-f]+)/.exec(key)?.[1];
		if (!accessKeyId || !secretAccessKey) throw new Error(`could not read the key from:\n${key}`);
		garage("bucket", "allow", "--read", "--write", "obsidian-vault", "--key", "phone-key");
		// Same settings shape as the S3_PRESETS Garage entry, pointed at the container.
		const settings = {
			backend: "s3" as const,
			s3: { endpoint: c.url, region: "garage", bucket: "obsidian-vault", accessKeyId, secretAccessKey, prefix: "", pathStyle: true },
		};
		await waitUntil("garage bucket", () => listening(`${c.url}/obsidian-vault`, undefined, (s) => s === 403), c);
		return {
			settings,
			stop: () => {
				c.stop();
				rmSync(dir, { recursive: true, force: true });
			},
		};
	},
	noDocker,
);

describeBackend(
	"CouchDB 3",
	async () => {
		const c = Container.run("couchdb:3", 5984, ["-e", "COUCHDB_USER=admin", "-e", "COUCHDB_PASSWORD=pw"]);
		await waitUntil("couchdb", () => listening(`${c.url}/_up`, undefined, (s) => s === 200), c);
		return {
			settings: { backend: "couchdb", couchdb: { url: c.url, database: "obsidian-vault-sync", username: "admin", password: "pw" } },
			stop: () => c.stop(),
		};
	},
	noDocker,
);

const [owner, repo] = (process.env.TEST_GITHUB_REPO ?? "").split("/");
describeBackend(
	"GitHub (live repository)",
	async () => ({
		settings: {
			backend: "github",
			github: { token: process.env.TEST_GITHUB_TOKEN ?? "", owner, repo, branch: process.env.TEST_GITHUB_BRANCH ?? "main", prefix: `integration-${Date.now()}` },
		},
		stop: () => {},
	}),
	process.env.TEST_GITHUB_TOKEN && owner && repo ? false : "set TEST_GITHUB_TOKEN and TEST_GITHUB_REPO=owner/repo to run",
);
