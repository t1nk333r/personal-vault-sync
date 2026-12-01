import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { expectStatus, HttpError, rateLimitOf, RateLimited, withRetries, type HttpResponse } from "../../src/http";

function reply(status: number, body = "", headers: Record<string, string> = {}): HttpResponse {
	return { status, headers, body: new TextEncoder().encode(body).buffer as ArrayBuffer };
}

describe("rate limits", () => {
	test("429 and GitHub's 403 rate limits are recognised, with how long to wait", () => {
		assert.equal(rateLimitOf(reply(429, "", { "retry-after": "30" }))?.retryAfterSeconds, 30);
		assert.equal(rateLimitOf(reply(429))?.retryAfterSeconds, undefined);
		const secondary = rateLimitOf(reply(403, '{"message":"You have exceeded a secondary rate limit."}', { "retry-after": "60" }));
		assert.equal(secondary?.retryAfterSeconds, 60);
		const reset = String(Math.floor(Date.now() / 1000) + 300);
		const primary = rateLimitOf(reply(403, '{"message":"API rate limit exceeded"}', { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }));
		assert.ok(primary!.retryAfterSeconds! > 290 && primary!.retryAfterSeconds! <= 300);
		const date = new Date(Date.now() + 120_000).toUTCString();
		assert.ok(rateLimitOf(reply(429, "", { "retry-after": date }))!.retryAfterSeconds! > 100);
	});

	test("a 403 without a rate-limit sign is a permissions problem", () => {
		assert.equal(rateLimitOf(reply(403, '{"message":"Resource not accessible by personal access token"}')), null);
		assert.throws(() => expectStatus(reply(403, "denied"), [200], "Listing"), (e: Error) => {
			assert.ok(e instanceof HttpError && !(e instanceof RateLimited));
			assert.match(e.message, /check the credentials/);
			return true;
		});
	});

	test("expectStatus reports a rate limit without blaming the credentials", () => {
		assert.throws(() => expectStatus(reply(403, "API rate limit exceeded", { "x-ratelimit-remaining": "0" }), [200], "Listing"), (e: Error) => {
			assert.ok(e instanceof RateLimited);
			assert.doesNotMatch(e.message, /credentials/);
			assert.match(e.message, /limiting requests \(HTTP 403\); sync stopped and resumes later/);
			return true;
		});
	});
});

describe("withRetries", () => {
	function flaky(statuses: number[], headers: Record<string, string> = {}) {
		const sent: string[] = [];
		const slept: number[] = [];
		const http = withRetries(
			async (req) => {
				sent.push(req.method);
				return reply(statuses[sent.length - 1] ?? 200, "", headers);
			},
			async (ms) => void slept.push(ms),
		);
		return { http, sent, slept };
	}

	test("retries gateway errors and 503 twice, backing off", async () => {
		const { http, sent, slept } = flaky([503, 502]);
		assert.equal((await http({ url: "https://example.com/a", method: "PUT" })).status, 200);
		assert.deepEqual([sent.length, slept], [3, [1000, 2000]]);

		const down = flaky([504, 504, 504, 504]);
		assert.equal((await down.http({ url: "https://example.com/a", method: "GET" })).status, 504);
		assert.equal(down.sent.length, 3);
	});

	test("waits as long as a short Retry-After asks, and gives up on a long one", async () => {
		const short = flaky([503], { "retry-after": "5" });
		await short.http({ url: "https://example.com/a", method: "GET" });
		assert.deepEqual(short.slept, [5000]);

		const long = flaky([503], { "retry-after": "600" });
		assert.equal((await long.http({ url: "https://example.com/a", method: "GET" })).status, 503);
		assert.deepEqual([long.sent.length, long.slept], [1, []]);
	});

	test("does not retry rate limits or other errors", async () => {
		for (const status of [429, 403, 500, 412]) {
			const { http, sent } = flaky([status]);
			assert.equal((await http({ url: "https://example.com/a", method: "GET" })).status, status);
			assert.equal(sent.length, 1);
		}
	});
});
