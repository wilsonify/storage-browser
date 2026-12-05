// The vendored presigner must produce a URL AWS itself would accept.
//
// The comparison is against @smithy/signature-v4 — the SigV4 implementation the
// AWS SDK ships — applied to the identical canonical request. The SDK's S3
// presigner is not used directly because it adds an `x-id=GetObject` query
// parameter, which changes the canonical query and therefore the signature.

import test from "node:test";
import assert from "node:assert/strict";
import { SignatureV4 } from "@smithy/signature-v4";
import { HttpRequest } from "@smithy/protocol-http";
import { Sha256 } from "@aws-crypto/sha256-js";

import { createPresigner } from "../src/presign/index.mjs";
import { canonicalUriFor, formatAmzDate, resolveEndpoint } from "../src/presign/custom.mjs";

const credentials = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
const bucket = "064592191516-docs";
const region = "us-east-1";
const now = Date.UTC(2026, 11, 5, 10, 30, 0);

test("the custom presigner matches AWS's own signature for the same request", async () => {
  const key = "paperless/consume/mortgage/Mcrae Lane disclosure.pdf";
  const presigner = createPresigner({ bucket, region, credentials, now: () => now });
  const ours = new URL(await presigner.presignGet(key, { expiresIn: 900 })).searchParams;

  const signer = new SignatureV4({ credentials, region, service: "s3", sha256: Sha256, uriEscapePath: false });
  const signed = await signer.presign(
    new HttpRequest({
      method: "GET",
      protocol: "https:",
      hostname: `${bucket}.s3.${region}.amazonaws.com`,
      path: canonicalUriFor(key),
      query: {},
      // A streaming body makes Smithy use UNSIGNED-PAYLOAD, which is what S3
      // presigned URLs sign (and what our presigner emits). An undefined body
      // would instead sign the SHA-256 of the empty string.
      body: new Blob([""]).stream(),
      headers: { host: `${bucket}.s3.${region}.amazonaws.com` },
    }),
    { signingDate: new Date(now), expiresIn: 900 },
  );

  const theirs = new URL(`https://${signed.hostname}${signed.path}?${new URLSearchParams(signed.query).toString()}`).searchParams;

  assert.equal(ours.get("X-Amz-Signature"), theirs.get("X-Amz-Signature"));
  assert.equal(ours.get("X-Amz-Credential"), theirs.get("X-Amz-Credential"));
  assert.equal(ours.get("X-Amz-Date"), theirs.get("X-Amz-Date"));
  assert.equal(ours.get("X-Amz-Expires"), "900");
  assert.equal(ours.get("X-Amz-SignedHeaders"), "host");
});

test("a custom endpoint is path-style and keeps its scheme", async () => {
  const endpoint = resolveEndpoint({ bucket, region, endpoint: "http://127.0.0.1:9000" });
  assert.equal(endpoint.scheme, "http");
  assert.equal(endpoint.basePath, `/${bucket}`);

  const presigner = createPresigner({ bucket, region, credentials, endpoint: "http://127.0.0.1:9000", now: () => now });
  const url = await presigner.presignGet("a b/c.pdf", { expiresIn: 60 });
  assert.match(url, /^http:\/\/127\.0\.0\.1:9000\/064592191516-docs\/a%20b\/c\.pdf\?/);
});

test("canonical URIs escape each path segment but keep separators", () => {
  assert.equal(canonicalUriFor("a/b c/d+e.pdf"), "/a/b%20c/d%2Be.pdf");
  assert.equal(canonicalUriFor("/leading//slash"), "/leading//slash");
  assert.equal(formatAmzDate(now), "20261205T103000Z");
});

test("expiry is clamped and a response disposition is signed", async () => {
  const presigner = createPresigner({ bucket, region, credentials, now: () => now });
  const url = await presigner.presignGet("a.pdf", { expiresIn: 10_000_000, responseContentDisposition: 'attachment; filename="a.pdf"' });
  const params = new URL(url).searchParams;
  assert.equal(params.get("X-Amz-Expires"), "604800");
  assert.equal(params.get("response-content-disposition"), 'attachment; filename="a.pdf"');
  assert.equal(new URL(url).hostname, `${bucket}.s3.us-east-1.amazonaws.com`);
});

test("missing credentials or bucket are refused rather than signed with blanks", () => {
  assert.throws(() => createPresigner({ bucket: "", region, credentials }), /Missing bucket/);
  assert.throws(() => createPresigner({ bucket, region, credentials: { accessKeyId: "x" } }), /Missing AWS credentials/);
});
