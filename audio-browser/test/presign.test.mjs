import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";

import { SignatureV4 } from "@smithy/signature-v4";

import {
  canonicalUriFor,
  createCustomPresigner,
  formatAmzDate,
  resolveEndpoint,
} from "../src/presign/custom.mjs";

import { createPresigner } from "../src/presign/index.mjs";

const CREDENTIALS = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
};
const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);
const AMZ_DATE = "20261129T120000Z";
const DATE_STAMP = "20261129";
const BUCKET = "examplebucket";
const HOST = `${BUCKET}.s3.us-east-1.amazonaws.com`;
const EMPTY_PAYLOAD_HASH = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const CREDENTIAL_PARAM = encodeURIComponent(`${CREDENTIALS.accessKeyId}/${DATE_STAMP}/us-east-1/s3/aws4_request`);

function custom(options = {}) {
  return createCustomPresigner({ bucket: BUCKET, region: "us-east-1", credentials: CREDENTIALS, now: () => NOW, ...options });
}

function recordingSha256(recorder) {
  return class {
    constructor() {
      this.hash = createHash("sha256");
    }

    update(bytes) {
      recorder.push(Buffer.from(bytes).toString("utf8"));
      this.hash.update(bytes);
      return this;
    }

    async digest() {
      return new Uint8Array(this.hash.digest());
    }
  };
}

async function referencePresign({ path, hostname = HOST, region = "us-east-1", expiresIn = 900 }) {
  const recorder = [];
  const signer = new SignatureV4({
    service: "s3",
    region,
    credentials: CREDENTIALS,
    sha256: recordingSha256(recorder),
    uriEscapePath: false,
  });

  const presigned = await signer.presign(
    { method: "GET", protocol: "https:", hostname, path, headers: { host: hostname }, query: {} },
    { expiresIn, signingDate: new Date(NOW) },
  );

  const canonicalRequest = recorder.find((entry) => entry.startsWith("GET\n"));
  assert.ok(canonicalRequest, "the reference signer hashed a canonical request");
  return { presigned, canonicalRequest };
}

function nodeSignature(canonicalRequest, { region = "us-east-1" } = {}) {
  const hmac = (key, data) => createHmac("sha256", key).update(data).digest();
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${CREDENTIALS.secretAccessKey}`, DATE_STAMP), region), "s3"), "aws4_request");
  const hashedRequest = createHash("sha256").update(canonicalRequest).digest("hex");
  const stringToSign = ["AWS4-HMAC-SHA256", AMZ_DATE, `${DATE_STAMP}/${region}/s3/aws4_request`, hashedRequest].join("\n");
  return createHmac("sha256", signingKey).update(stringToSign).digest("hex");
}

test("formatAmzDate produces the basic ISO form AWS expects", () => {
  assert.equal(formatAmzDate(NOW), "20261129T120000Z");
});

test("canonical URIs encode segments but keep separators", () => {
  assert.equal(canonicalUriFor("albums/2024/01 Intro.MP3"), "/albums/2024/01%20Intro.MP3");
  assert.equal(canonicalUriFor("/leading/slash.mp3"), "/leading/slash.mp3");
  assert.equal(canonicalUriFor("a b/c+d.mp3"), "/a%20b/c%2Bd.mp3");
  assert.equal(canonicalUriFor("parens(1).mp3"), "/parens%281%29.mp3");
});

test("custom endpoints use path style", () => {
  assert.equal(resolveEndpoint({ bucket: BUCKET, region: "us-east-1" }).host, HOST);
  const pathStyle = resolveEndpoint({ bucket: BUCKET, region: "eu-west-2", endpoint: "http://127.0.0.1:9000/" });
  assert.equal(pathStyle.host, "127.0.0.1:9000");
  assert.equal(pathStyle.basePath, `/${BUCKET}`);
});

test("a presigned URL is scoped to one object and one operation", async () => {
  const url = new URL(await custom().presignGet("albums/01.mp3"));

  assert.equal(url.protocol, "https:");
  assert.equal(url.host, HOST);
  assert.equal(url.pathname, "/albums/01.mp3");
  assert.equal(url.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
  assert.equal(url.searchParams.get("X-Amz-Expires"), "900");
  assert.equal(url.searchParams.get("X-Amz-SignedHeaders"), "host");
  assert.equal(url.searchParams.get("X-Amz-Date"), AMZ_DATE);
  assert.equal(
    url.searchParams.get("X-Amz-Credential"),
    `${CREDENTIALS.accessKeyId}/${DATE_STAMP}/us-east-1/s3/aws4_request`,
  );
  assert.match(url.searchParams.get("X-Amz-Signature") || "", /^[0-9a-f]{64}$/);
});

test("the canonical request matches AWS's signer byte for byte, apart from the payload token", async () => {
  const keys = [
    "albums/01 Intro.MP3",
    "albums/with space/naive (1).mp3",
    "albums/a+b/c&d.mp3",
    "top-level.mp3",
    "albums/Ünïcode/naïve.mp3",
  ];

  for (const key of keys) {
    const path = canonicalUriFor(key);
    const { canonicalRequest } = await referencePresign({ path });
    const oursUrl = new URL(await custom().presignGet(key));

    const expectedCanonical = [
      "GET",
      path,
      `X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=${CREDENTIAL_PARAM}&X-Amz-Date=${AMZ_DATE}&X-Amz-Expires=900&X-Amz-SignedHeaders=host`,
      `host:${HOST}\n`,
      "host",
      "UNSIGNED-PAYLOAD",
    ].join("\n");

    assert.equal(
      canonicalRequest.replace(EMPTY_PAYLOAD_HASH, "UNSIGNED-PAYLOAD"),
      expectedCanonical,
      `canonical request for ${key}`,
    );
    assert.equal(oursUrl.pathname, path, `signed path for ${key}`);
    assert.equal(
      oursUrl.searchParams.get("X-Amz-Signature"),
      nodeSignature(expectedCanonical),
      `signature for ${key}`,
    );
  }
});

test("a custom endpoint signs the path-style canonical request", async () => {
  const options = { endpoint: "http://127.0.0.1:9000", region: "eu-west-2" };
  const url = new URL(await custom(options).presignGet("albums/a.mp3"));

  assert.equal(url.host, "127.0.0.1:9000");
  assert.equal(url.pathname, `/examplebucket/albums/a.mp3`);

  const { canonicalRequest } = await referencePresign({
    path: "/examplebucket/albums/a.mp3",
    hostname: "127.0.0.1:9000",
    region: "eu-west-2",
  });
  const expected = canonicalRequest.replace(EMPTY_PAYLOAD_HASH, "UNSIGNED-PAYLOAD");
  assert.match(expected, /^GET\n\/examplebucket\/albums\/a\.mp3\n/);
  assert.equal(url.searchParams.get("X-Amz-Signature"), nodeSignature(expected, { region: "eu-west-2" }));
});

test("response-content-disposition is signed, not appended afterwards", async () => {
  const plain = new URL(await custom().presignGet("albums/a.mp3"));
  const attachment = new URL(
    await custom().presignGet("albums/a.mp3", { responseContentDisposition: 'attachment; filename="a.mp3"' }),
  );

  assert.equal(attachment.searchParams.get("response-content-disposition"), 'attachment; filename="a.mp3"');
  assert.notEqual(attachment.searchParams.get("X-Amz-Signature"), plain.searchParams.get("X-Amz-Signature"));
});

test("response-content-type is signed as part of the canonical query", async () => {
  const url = new URL(await custom().presignGet("albums/a.mp3", { responseContentType: "audio/mpeg" }));

  assert.equal(url.searchParams.get("response-content-type"), "audio/mpeg");

  // `response-content-type` sorts after `X-Amz-*` in the canonical query, and it
  // is part of what the signature covers — S3 rejects a mismatch, and the whole
  // point of the override is that a bucket storing octet-stream still plays.
  const expected = [
    "GET",
    "/albums/a.mp3",
    `X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=${CREDENTIAL_PARAM}&X-Amz-Date=${AMZ_DATE}&X-Amz-Expires=900&X-Amz-SignedHeaders=host&response-content-type=audio%2Fmpeg`,
    `host:${HOST}\n`,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  assert.equal(url.searchParams.get("X-Amz-Signature"), nodeSignature(expected));
});

test("a type override and a disposition together are both signed, in canonical order", async () => {
  const url = await custom().presignGet("albums/a.mp3", {
    responseContentType: "audio/mpeg",
    responseContentDisposition: 'attachment; filename="a.mp3"',
  });

  assert.ok(
    url.indexOf("response-content-disposition=") < url.indexOf("response-content-type="),
    "canonical query order is by parameter name",
  );
  assert.match(url, /X-Amz-Signature=[0-9a-f]{64}$/);
});

test("the override changes the signature, so a caller cannot bolt it on", async () => {
  const plain = new URL(await custom().presignGet("albums/a.mp3"));
  const typed = new URL(await custom().presignGet("albums/a.mp3", { responseContentType: "audio/mpeg" }));
  assert.notEqual(typed.searchParams.get("X-Amz-Signature"), plain.searchParams.get("X-Amz-Signature"));
});

test("the same instant and key produce the same URL; a different key does not", async () => {
  const first = await custom().presignGet("albums/a.mp3");
  const second = await custom().presignGet("albums/a.mp3");
  const other = await custom().presignGet("albums/b.mp3");

  assert.equal(first, second);
  assert.notEqual(first, other);
});

test("expiry is clamped to the S3 maximum", async () => {
  const url = new URL(await custom().presignGet("albums/a.mp3", { expiresIn: 99_999_999 }));
  assert.equal(url.searchParams.get("X-Amz-Expires"), "604800");
});

test("expiry falls back to the default when unset", async () => {
  const url = new URL(await custom().presignGet("albums/a.mp3", { expiresIn: 0 }));
  assert.equal(url.searchParams.get("X-Amz-Expires"), "900");
});

test("a presigner refuses to start without a bucket or credentials", () => {
  assert.throws(() => createCustomPresigner({ bucket: "", credentials: CREDENTIALS }), /Missing bucket/);
  assert.throws(() => createCustomPresigner({ bucket: BUCKET, credentials: {} }), /Missing AWS credentials/);
});

test("createPresigner exposes the shipped implementation", () => {
  assert.equal(typeof createPresigner({ bucket: BUCKET, credentials: CREDENTIALS }).presignGet, "function");
});

test("a custom endpoint presigns with its own scheme and path style", async () => {
  const presigner = custom({ endpoint: "http://127.0.0.1:9000" });
  const url = new URL(await presigner.presignGet("albums/a b.MP3"));

  // A plain-HTTP endpoint must produce a plain-HTTP URL: signing an https URL the
  // browser cannot reach is a defect a mock S3 exposes immediately.
  assert.equal(url.protocol, "http:");
  assert.equal(url.host, "127.0.0.1:9000");
  assert.equal(url.pathname, `/examplebucket${canonicalUriFor("albums/a b.MP3")}`);
  assert.match(url.searchParams.get("X-Amz-Signature"), /^[0-9a-f]{64}$/);
});

test("an endpoint with a base path keeps the bucket path-style beneath it", async () => {
  const url = new URL(await custom({ endpoint: "https://s3.example.com/api/" }).presignGet("a.mp3"));
  assert.equal(url.origin, "https://s3.example.com");
  assert.equal(url.pathname, "/api/examplebucket/a.mp3");

  assert.deepEqual(resolveEndpoint({ bucket: BUCKET, region: "us-east-1", endpoint: "http://127.0.0.1:9000" }), {
    scheme: "http",
    host: "127.0.0.1:9000",
    basePath: "/examplebucket",
  });
  assert.deepEqual(resolveEndpoint({ bucket: BUCKET, region: "us-east-1", endpoint: null }), {
    scheme: "https",
    host: HOST,
    basePath: "",
  });
});
