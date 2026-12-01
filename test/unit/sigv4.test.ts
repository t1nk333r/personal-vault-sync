import assert from "node:assert/strict";
import { test } from "node:test";
import { signV4 } from "../../src/backends/s3";

// "GET Bucket (List Objects)" from the AWS SigV4 S3 documentation, which signs exactly these three headers.
test("matches the AWS documentation example", async () => {
	const headers = await signV4({
		method: "GET",
		host: "examplebucket.s3.amazonaws.com",
		path: "/",
		queryString: "max-keys=2&prefix=J",
		region: "us-east-1",
		accessKeyId: "AKIAIOSFODNN7EXAMPLE",
		secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
		now: new Date("2013-05-24T00:00:00Z"),
	});
	assert.equal(headers["x-amz-date"], "20130524T000000Z");
	assert.equal(headers["x-amz-content-sha256"], "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
	assert.equal(
		headers.Authorization,
		"AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
			"SignedHeaders=host;x-amz-content-sha256;x-amz-date, " +
			"Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7",
	);
});

test("signs the body hash", async () => {
	const base = {
		method: "PUT",
		host: "garage.example.com",
		path: "/vault/a.md",
		queryString: "",
		region: "garage",
		accessKeyId: "GK1",
		secretAccessKey: "secret",
		now: new Date("2026-12-01T12:00:00Z"),
	};
	const a = await signV4({ ...base, body: new TextEncoder().encode("one").buffer });
	const b = await signV4({ ...base, body: new TextEncoder().encode("two").buffer });
	assert.notEqual(a["x-amz-content-sha256"], b["x-amz-content-sha256"]);
	assert.notEqual(a.Authorization, b.Authorization);
});
