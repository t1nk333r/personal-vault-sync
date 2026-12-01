// Throwaway server containers for the backend integration tests. Ports bind to 127.0.0.1 only.

import { execFileSync } from "node:child_process";

export const LABEL = "personal-vault-sync-test";

export function dockerAvailable(): boolean {
	try {
		execFileSync("docker", ["info", "--format", "{{.ServerVersion}}"], { stdio: "ignore", timeout: 10_000 });
		return true;
	} catch {
		return false;
	}
}

export function docker(...args: string[]): string {
	// stderr is captured (and shown in the error if the command fails) so CLI logging stays out of the test output.
	return execFileSync("docker", args, { encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export class Container {
	private constructor(readonly id: string) {}

	/** `docker run` detached with the given container port published on a random local port. */
	static run(image: string, port: number, runArgs: string[] = [], command: string[] = []): Container {
		const id = docker("run", "-d", "--rm", "--label", LABEL, "-p", `127.0.0.1::${port}`, ...runArgs, image, ...command);
		const container = new Container(id);
		container.port = Number(docker("port", id, `${port}/tcp`).split("\n")[0].split(":").pop());
		return container;
	}

	port = 0;

	get url(): string {
		return `http://127.0.0.1:${this.port}`;
	}

	exec(...command: string[]): string {
		return docker("exec", this.id, ...command);
	}

	stop(): void {
		try {
			docker("rm", "-f", this.id);
		} catch {
			// Already gone.
		}
	}

	logs(): string {
		try {
			return execFileSync("docker", ["logs", "--tail", "40", this.id], { encoding: "utf8" });
		} catch {
			return "";
		}
	}
}

/** Poll until `ready` resolves true, or fail with the container's log tail. */
export async function waitUntil(what: string, ready: () => Promise<boolean>, container?: Container, timeoutMs = 60_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			if (await ready()) return;
		} catch {
			// Not listening yet.
		}
		if (Date.now() > deadline) throw new Error(`${what} did not become ready\n${container?.logs() ?? ""}`);
		await new Promise((r) => setTimeout(r, 300));
	}
}
