import test from "node:test";
import assert from "node:assert/strict";

import { S3Client } from "@aws-sdk/client-s3";

import {
  BudgetExhaustedError,
  MissingStorageConfigError,
  S3Adapter,
  SubrequestBudget,
  getDefaultBucket,
  getEndpoint,
  getS3Client,
  nextCursorOf,
  normalizeKey,
  parseAllowedBuckets,
  sanitizePrefix,
  validateBucketName,
  validateCursor,
  validateObjectKey,
} from "../src/s3.mjs";
import { baseEnv } from "./helpers.mjs";

function stubClient(handler) {
  return { send: async (command) => handler(command) };
}

function sdkError(name, status) {
  const error = new Error(name);
  error.name = name;
  error.$metadata = { httpStatusCode: status };
  return error;
}

test("bucket names are validated before any request is built", () => {
  assert.equal(validateBucketName("my-audio-bucket"), "my-audio-bucket");
  assert.equal(validateBucketName("a"), "a");
  assert.throws(() => validateBucketName("My-Bucket"), /Invalid bucket/);
  assert.throws(() => validateBucketName("with/slash"), /Invalid bucket/);
  assert.throws(() => validateBucketName(" padded"), /Invalid bucket/);
  assert.throws(() => validateBucketName(null), /Invalid bucket/);
});

test("prefixes normalise but keep their trailing slash", () => {
  assert.equal(sanitizePrefix("albums/alpha/"), "albums/alpha/");
  assert.equal(sanitizePrefix("/albums/alpha"), "albums/alpha");
  assert.equal(sanitizePrefix("albums\\alpha"), "albums/alpha");
  assert.equal(sanitizePrefix(""), "");
  assert.equal(sanitizePrefix(null), "");
  assert.equal(sanitizePrefix("."), "");
  assert.throws(() => sanitizePrefix("../secrets/"), /Invalid key/);
});

test("only an exact .. segment is traversal", () => {
  // A legal, listed key with two consecutive dots in a name must stay openable.
  assert.equal(normalizeKey("Live Sets/Set...Two.mp3"), "Live Sets/Set...Two.mp3");
  assert.equal(normalizeKey("/albums/a.mp3"), "albums/a.mp3");
  assert.throws(() => normalizeKey("../etc/passwd"), /Invalid key/);
  assert.throws(() => normalizeKey(""), /Invalid key/);
  assert.throws(() => normalizeKey(null), /Invalid key/);
  assert.throws(() => validateObjectKey("albums/./a.mp3/../b.mp3"), /Invalid key/);
  assert.throws(() => validateObjectKey("albums//a.mp3"), /Invalid key/);
});

test("a cursor cannot leave the prefix being browsed", () => {
  assert.equal(validateCursor("albums/b.mp3", "albums/"), "albums/b.mp3");
  assert.throws(() => validateCursor("other/b.mp3", "albums/"), /outside the requested prefix/);
  assert.throws(() => validateCursor("../albums/b.mp3", "albums/"), /rejected characters/);
  assert.throws(() => validateCursor("", ""), /missing value/);
  assert.throws(() => validateCursor(undefined, ""), /missing value/);
});

test("allowed buckets and the default bucket are parsed, not trusted", () => {
  assert.equal(parseAllowedBuckets(""), null);
  assert.equal(parseAllowedBuckets(undefined), null);
  assert.deepEqual(parseAllowedBuckets(" a , b "), ["a", "b"]);
  assert.throws(() => parseAllowedBuckets("BAD!"), /Invalid bucket/);

  assert.equal(getDefaultBucket(baseEnv()), "audio-browser-test");
  assert.equal(getDefaultBucket(baseEnv({ AUDIO_BROWSER_BUCKET: "", DEFAULT_BUCKET: "" })), null);
  assert.equal(getDefaultBucket(baseEnv({ AUDIO_BROWSER_BUCKET: "", DEFAULT_BUCKET: "legacy-bucket" })), "legacy-bucket");
  assert.throws(() => getDefaultBucket(baseEnv({ AUDIO_BROWSER_BUCKET: "NOPE" })), /Invalid bucket/);
});

test("the endpoint is optional, trimmed, and empty means AWS", () => {
  assert.equal(getEndpoint({}), null);
  assert.equal(getEndpoint({ S3_ENDPOINT: "   " }), null);
  assert.equal(getEndpoint({ S3_ENDPOINT: " http://127.0.0.1:9000 " }), "http://127.0.0.1:9000");
  assert.equal(getEndpoint({ S3_ENDPOINT: 7 }), null);
});

test("credentials are required before a client exists", () => {
  assert.throws(() => getS3Client(baseEnv({ AWS_ACCESS_KEY_ID: "" })), MissingStorageConfigError);
  assert.ok(getS3Client(baseEnv()) instanceof S3Client);
  assert.ok(getS3Client(baseEnv({ S3_ENDPOINT: "http://127.0.0.1:9000" })) instanceof S3Client);
});

test("a subrequest budget refuses to overdraw", () => {
  const budget = new SubrequestBudget(2);
  assert.equal(budget.remaining, 2);
  assert.equal(budget.take(), true);
  assert.equal(budget.take(), true);
  assert.equal(budget.take(), false);
  assert.equal(budget.remaining, 0);
});

test("a page of listing becomes folders and files with a keyset cursor", async () => {
  let seen;
  const adapter = new S3Adapter(baseEnv(), {
    client: stubClient((command) => {
      seen = command.input;
      return {
        CommonPrefixes: [{ Prefix: "albums/alpha/" }, { Prefix: "" }, {}],
        Contents: [
          { Key: "albums/beta/01.mp3", Size: 10, LastModified: new Date("2024-01-02T03:04:05.000Z") },
          { Key: "" },
          { Size: 5 },
        ],
        IsTruncated: true,
      };
    }),
  });

  const page = await adapter.listPage({ prefix: "albums/", maxKeys: 7 });

  assert.equal(seen.Delimiter, "/");
  assert.equal(seen.Prefix, "albums/");
  assert.equal(seen.MaxKeys, 7);
  assert.equal(seen.StartAfter, undefined);
  assert.deepEqual(page.folders, [{ type: "folder", prefix: "albums/alpha/", name: "alpha" }]);
  assert.equal(page.files.length, 1);
  assert.deepEqual(page.files[0], {
    type: "file",
    key: "albums/beta/01.mp3",
    name: "01.mp3",
    size: 10,
    modified: "2024-01-02T03:04:05.000Z",
  });
  assert.equal(page.isTruncated, true);
  assert.equal(page.nextCursor, "albums/beta/01.mp3");
});

test("a listing reports no cursor when S3 says it is done", async () => {
  const adapter = new S3Adapter(baseEnv(), {
    client: stubClient(() => ({ CommonPrefixes: [], Contents: [], IsTruncated: false })),
  });
  const page = await adapter.listPage({ prefix: "" });
  assert.equal(page.isTruncated, false);
  assert.equal(page.nextCursor, null);
  assert.equal(page.bucket, "audio-browser-test");
});

test("a bucket outside the allow-list is refused before the client is called", async () => {
  let called = false;
  const adapter = new S3Adapter(baseEnv({ ALLOWED_BUCKETS: "other-bucket" }), {
    client: stubClient(() => {
      called = true;
      return {};
    }),
  });

  await assert.rejects(() => adapter.listPage({ prefix: "" }), /is not allowed for this deployment/);
  assert.equal(called, false, "no request may reach S3 for a refused bucket");
});

test("a missing bucket setting is a configuration error, not an empty listing", async () => {
  const adapter = new S3Adapter(baseEnv({ AUDIO_BROWSER_BUCKET: "", ALLOWED_BUCKETS: "" }), {
    client: stubClient(() => ({})),
  });
  await assert.rejects(() => adapter.listPage({ prefix: "" }), MissingStorageConfigError);
});

test("the subrequest budget stops a listing", async () => {
  const adapter = new S3Adapter(baseEnv(), { client: stubClient(() => ({})) });
  await assert.rejects(() => adapter.listPage({ prefix: "", budget: new SubrequestBudget(0) }), BudgetExhaustedError);
});

test("a cursor is sent as StartAfter", async () => {
  let seen;
  const adapter = new S3Adapter(baseEnv(), {
    client: stubClient((command) => {
      seen = command.input;
      return { CommonPrefixes: [], Contents: [], IsTruncated: false };
    }),
  });
  await adapter.listPage({ prefix: "albums/", cursor: "albums/b.mp3" });
  assert.equal(seen.StartAfter, "albums/b.mp3");
});

test("an object HEAD reports size, type, etag and user metadata", async () => {
  const adapter = new S3Adapter(baseEnv(), {
    client: stubClient(() => ({
      ContentLength: 2048,
      ContentType: "application/octet-stream",
      ETag: '"etag-1"',
      LastModified: new Date("2024-05-01T10:00:00.000Z"),
      Metadata: { artist: "Nina", empty: undefined },
    })),
  });

  const head = await adapter.headObject(null, "albums/a.mp3");
  assert.equal(head.exists, true);
  assert.equal(head.size, 2048);
  assert.equal(head.contentType, "application/octet-stream");
  assert.equal(head.etag, '"etag-1"');
  assert.equal(head.modified, "2024-05-01T10:00:00.000Z");
  assert.deepEqual(head.userMetadata, { artist: "Nina" });
});

test("a missing object is reported, not thrown", async () => {
  const adapter = new S3Adapter(baseEnv(), {
    client: stubClient(() => {
      throw sdkError("NotFound", 404);
    }),
  });
  const head = await adapter.headObject(null, "albums/gone.mp3");
  assert.equal(head.exists, false);
  assert.equal(head.key, "albums/gone.mp3");
});

test("a denied HEAD is retried as a ranged GET so a signature quirk cannot hide a readable object", async () => {
  const adapter = new S3Adapter(baseEnv(), {
    client: stubClient(() => {
      throw sdkError("SignatureDoesNotMatch", 403);
    }),
    presigner: { presignGet: async () => "http://127.0.0.1:9000/bucket/albums/a.mp3?sig" },
    fetchImpl: async () =>
      new Response(null, {
        status: 200,
        headers: {
          "content-range": "bytes 0-0/2048",
          "content-type": "audio/mpeg",
          etag: '"etag-2"',
          "last-modified": "Tue, 01 Jan 2019 00:00:00 GMT",
          "x-amz-meta-artist": "Nina Simone",
        },
      }),
  });

  const head = await adapter.headObject(null, "albums/a.mp3");
  assert.equal(head.exists, true);
  assert.equal(head.size, 2048, "size comes from the Content-Range total");
  assert.equal(head.contentType, "audio/mpeg");
  assert.equal(head.etag, '"etag-2"');
  assert.equal(head.modified, "2019-01-01T00:00:00.000Z");
  assert.deepEqual(head.userMetadata, { artist: "Nina Simone" });
});

test("a HEAD denial that is really a 404 becomes a missing object", async () => {
  const adapter = new S3Adapter(baseEnv(), {
    client: stubClient(() => {
      throw sdkError("AccessDenied", 403);
    }),
    presigner: { presignGet: async () => "http://127.0.0.1:9000/bucket/albums/a.mp3?sig" },
    fetchImpl: async () => new Response("", { status: 404 }),
  });

  const head = await adapter.headObject(null, "albums/a.mp3");
  assert.equal(head.exists, false);
});

test("a denial that survives the retry is still reported as a denial", async () => {
  const adapter = new S3Adapter(baseEnv(), {
    client: stubClient(() => {
      throw sdkError("SignatureDoesNotMatch", 403);
    }),
    presigner: { presignGet: async () => "http://127.0.0.1:9000/bucket/albums/a.mp3?sig" },
    fetchImpl: async () =>
      new Response("<Error><Code>AccessDenied</Code><Message>no</Message></Error>", {
        status: 403,
        headers: { "content-type": "application/xml" },
      }),
  });

  // The original HEAD error is rethrown, so the page reports a real denial.
  await assert.rejects(() => adapter.headObject(null, "albums/a.mp3"), /SignatureDoesNotMatch/);
});

test("the fallback parses an S3 error body into a status when it has no XML code", async () => {
  const adapter = new S3Adapter(baseEnv(), {
    client: stubClient(() => {
      throw sdkError("AccessDenied", 403);
    }),
    presigner: { presignGet: async () => "http://127.0.0.1:9000/bucket/albums/a.mp3?sig" },
    fetchImpl: async () => new Response("", { status: 500 }),
  });

  await assert.rejects(() => adapter.headObject(null, "albums/a.mp3"), /AccessDenied/);
});

test("a ranged fallback respects the budget", async () => {
  const adapter = new S3Adapter(baseEnv(), {
    client: stubClient(() => {
      throw sdkError("AccessDenied", 403);
    }),
    presigner: { presignGet: async () => "http://127.0.0.1:9000/bucket/a.mp3?sig" },
    fetchImpl: async () => new Response(null, { status: 200 }),
  });

  const budget = new SubrequestBudget(1);
  budget.take(1);
  await assert.rejects(() => adapter.headObject(null, "albums/a.mp3", budget), BudgetExhaustedError);
});

test("nextCursorOf takes the largest key or prefix", () => {
  assert.equal(nextCursorOf([], []), null);
  assert.equal(nextCursorOf([{ prefix: "albums/" }], []), "albums/");
  assert.equal(
    nextCursorOf([{ prefix: "albums/beta/" }], [{ key: "albums/zeta.mp3" }]),
    "albums/zeta.mp3",
  );
});
