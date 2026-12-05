// Read-only S3 adapter and its validators. The client is a fake: these tests
// prove what the adapter asks S3 for and how it maps responses, not that AWS
// answers.

import test from "node:test";
import assert from "node:assert/strict";

import {
  BudgetExhaustedError,
  LIST_PAGE_SIZE,
  MAX_SUBREQUESTS_PER_INVOCATION,
  S3Adapter,
  StorageNotConfiguredError,
  SubrequestBudget,
  createS3Client,
  getCredentials,
  normalizeKey,
  parseAllowedBuckets,
  resolveBucket,
  sanitizePrefix,
  validateBucketName,
  validateObjectKey,
} from "../src/s3.mjs";
import { BUCKET, baseEnv } from "./helpers.mjs";

class FakeClient {
  constructor(...responses) {
    this.responses = responses;
    this.commands = [];
  }

  async send(command) {
    this.commands.push(command);
    const next = this.responses.shift();
    if (next instanceof Error) throw next;
    return next ?? {};
  }
}

test("bucket and key validation rejects anything ambiguous", () => {
  assert.equal(validateBucketName("064592191516-docs"), "064592191516-docs");
  for (const value of [null, 42, "", " padded", "a/b", "a\\b", "UPPER"]) {
    assert.throws(() => validateBucketName(value), /Invalid bucket/);
  }

  assert.equal(normalizeKey("a\\b\\c.pdf"), "a/b/c.pdf");
  assert.equal(normalizeKey("/a.pdf"), "a.pdf");
  for (const value of [null, "", "..", "a/../b", "a\0b"]) {
    assert.throws(() => normalizeKey(value), /Invalid key/);
  }
  assert.equal(validateObjectKey("/a.pdf"), "a.pdf", "a leading slash is normalised, not rejected");
  assert.throws(() => validateObjectKey("a//b.pdf"), /Invalid key/);
  assert.equal(validateObjectKey("a/b.pdf"), "a/b.pdf");
});

test("prefixes are trimmed without losing the folder semantics", () => {
  assert.equal(sanitizePrefix("//School//"), "School/");
  assert.equal(sanitizePrefix("/"), "");
  assert.equal(sanitizePrefix(null), "");
  assert.equal(sanitizePrefix("."), "");
  assert.throws(() => sanitizePrefix("a/../b"), /Invalid key/);
});

test("the bucket allow-list is parsed and enforced", () => {
  assert.deepEqual(parseAllowedBuckets("064592191516-docs, other-bucket"), ["064592191516-docs", "other-bucket"]);
  assert.equal(parseAllowedBuckets(""), null);
  assert.throws(() => parseAllowedBuckets("ok, bad/name"), /Invalid bucket/);

  const env = baseEnv();
  assert.equal(resolveBucket(env), "064592191516-docs");
  assert.equal(resolveBucket(env, "064592191516-docs"), "064592191516-docs");
  assert.throws(() => resolveBucket(env, "other-bucket"), /not allowed/);
  assert.throws(() => resolveBucket({ ALLOWED_BUCKETS: "064592191516-docs" }), /Missing bucket/);
});

test("credentials are required and an endpoint switches to path style", () => {
  assert.deepEqual(getCredentials(baseEnv()), { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" });
  assert.throws(() => getCredentials({}), StorageNotConfiguredError);

  const client = createS3Client(baseEnv({ S3_ENDPOINT: "http://127.0.0.1:9000" }));
  assert.equal(client.config.forcePathStyle, true);
});

test("the subrequest budget refuses the call that would exceed it", () => {
  const budget = new SubrequestBudget(2);
  assert.equal(budget.take(), true);
  assert.equal(budget.take(), true);
  assert.equal(budget.remaining, 0);
  assert.equal(budget.take(), false);
  assert.equal(budget.used, 2);
  assert.equal(MAX_SUBREQUESTS_PER_INVOCATION, 20);
});

test("listPage asks for one page and drops folder markers", async () => {
  const client = new FakeClient({
    Contents: [
      { Key: "School/", Size: 0, ETag: '"d"', LastModified: new Date("2026-01-01T00:00:00Z") },
      { Key: "School/a.pdf", Size: 10, ETag: '"a"', LastModified: new Date("2026-01-02T00:00:00Z"), StorageClass: "STANDARD" },
      { Key: "School/b.pdf" },
      { Key: "" },
      null,
    ],
    IsTruncated: true,
    NextContinuationToken: "token-2",
  });
  const adapter = new S3Adapter(baseEnv(), { client });
  const page = await adapter.listPage({ prefix: "/School/", continuationToken: "token-1" });

  assert.equal(client.commands[0].input.Bucket, "064592191516-docs");
  assert.equal(client.commands[0].input.Prefix, "School/");
  assert.equal(client.commands[0].input.ContinuationToken, "token-1");
  assert.equal(client.commands[0].input.MaxKeys, LIST_PAGE_SIZE);

  assert.equal(page.objects.length, 2);
  assert.deepEqual(page.objects[0], {
    key: "School/a.pdf",
    size: 10,
    etag: '"a"',
    lastModified: "2026-01-02T00:00:00.000Z",
    storageClass: "STANDARD",
  });
  assert.equal(page.objects[1].size, 0, "a missing size becomes 0, not NaN");
  assert.equal(page.isTruncated, true);
  assert.equal(page.nextToken, "token-2");
});

test("listPage refuses a key-shaped prefix that escapes the bucket", async () => {
  const adapter = new S3Adapter(baseEnv(), { client: new FakeClient({}) });
  await assert.rejects(() => adapter.listPage({ prefix: "../secrets" }), /Invalid key/);
});

test("headObject distinguishes a missing object from a failure", async () => {
  const missing = Object.assign(new Error("NotFound"), { name: "NotFound", $metadata: { httpStatusCode: 404 } });
  const adapter = new S3Adapter(baseEnv(), { client: new FakeClient(missing) });
  assert.deepEqual(await adapter.headObject("a.pdf"), { exists: false, key: "a.pdf", size: null, contentType: null, etag: null, lastModified: null });

  const denied = Object.assign(new Error("AccessDenied"), { $metadata: { httpStatusCode: 403 } });
  const failing = new S3Adapter(baseEnv(), { client: new FakeClient(denied) });
  await assert.rejects(() => failing.headObject("a.pdf"), /AccessDenied/);

  const found = new S3Adapter(
    baseEnv(),
    { client: new FakeClient({ ContentLength: 10, ContentType: "application/pdf", ETag: '"e"', LastModified: new Date("2026-01-01T00:00:00Z") }) },
  );
  const head = await found.headObject("a.pdf");
  assert.equal(head.exists, true);
  assert.equal(head.size, 10);
  assert.equal(head.contentType, "application/pdf");
});

test("ranged reads use a short-lived presigned URL and keep the Range header", async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), range: init?.headers?.Range });
    return new Response(new Uint8Array(10), {
      status: 206,
      headers: { "content-range": "bytes 0-9/100", "content-length": "10", "content-type": "application/pdf", etag: '"e"' },
    });
  };
  try {
    const client = new FakeClient();
    const adapter = new S3Adapter(baseEnv(), { client });
    const object = await adapter.getObject("a/b.pdf", { range: "bytes=0-9" });

    assert.equal(client.commands.length, 0, "the SDK is not used for ranged reads: it signs Range and Cloudflare rewrites it");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].range, "bytes=0-9");
    assert.match(calls[0].url, new RegExp(`^https://${BUCKET}\\.s3\\.us-east-1\\.amazonaws\\.com/a/b\\.pdf\\?`));
    assert.match(calls[0].url, /X-Amz-Expires=60/);
    assert.match(calls[0].url, /X-Amz-Signature=/);
    assert.equal(object.status, 206);
    assert.equal(object.contentRange, "bytes 0-9/100");
    assert.equal(object.contentLength, 10);
    assert.equal(object.acceptRanges, "bytes");
    assert.ok(object.body instanceof ReadableStream);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("an unsatisfiable range returns a 416 result instead of throwing", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 416, headers: { "content-range": "bytes */100" } });
  try {
    const adapter = new S3Adapter(baseEnv(), { client: new FakeClient() });
    const object = await adapter.getObject("a.pdf", { range: "bytes=200-300" });
    assert.equal(object.status, 416);
    assert.equal(object.body, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a rejected presigned read surfaces the S3 status", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("<Error/>", { status: 403 });
  try {
    const adapter = new S3Adapter(baseEnv(), { client: new FakeClient() });
    await assert.rejects(() => adapter.getObject("a.pdf", { range: "bytes=0-9" }), /status 403/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("an exhausted budget stops the adapter before it calls S3", async () => {
  const client = new FakeClient({});
  const adapter = new S3Adapter(baseEnv(), { client, budget: new SubrequestBudget(0) });
  await assert.rejects(() => adapter.getObject("a.pdf"), BudgetExhaustedError);
  assert.equal(client.commands.length, 0);
});

test("adapter construction needs a configured bucket", () => {
  assert.throws(() => new S3Adapter({ ...baseEnv(), DOCUMENT_BROWSER_BUCKET: "" }, { client: new FakeClient({}) }), /Missing bucket/);
});
