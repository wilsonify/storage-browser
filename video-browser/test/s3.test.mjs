import test from "node:test";
import assert from "node:assert/strict";

import { S3Client } from "@aws-sdk/client-s3";

import {
  BudgetExhaustedError,
  MissingStorageConfigError,
  S3Adapter,
  SubrequestBudget,
  getEndpoint,
  getS3Client,
  nextCursorOf,
  normalizeKey,
  sanitizePrefix,
  validateBucketName,
  validateCursor,
  validateObjectKey,
} from "../src/s3.mjs";
import { BucketConfigError } from "../src/buckets.mjs";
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
  assert.equal(validateBucketName("my-video-bucket"), "my-video-bucket");
  assert.equal(validateBucketName("a"), "a");
  assert.throws(() => validateBucketName("My-Bucket"), /Invalid bucket/);
  assert.throws(() => validateBucketName("with/slash"), /Invalid bucket/);
  assert.throws(() => validateBucketName(" padded"), /Invalid bucket/);
  assert.throws(() => validateBucketName(null), /Invalid bucket/);
});

test("prefixes normalise but keep their trailing slash", () => {
  assert.equal(sanitizePrefix("screen/act-1/"), "screen/act-1/");
  assert.equal(sanitizePrefix("/screen/act-1"), "screen/act-1");
  assert.equal(sanitizePrefix("screen\\act-1"), "screen/act-1");
  assert.equal(sanitizePrefix(""), "");
  assert.equal(sanitizePrefix(null), "");
  assert.equal(sanitizePrefix("."), "");
  assert.throws(() => sanitizePrefix("../secrets/"), /Invalid key/);
});

test("only an exact .. segment is traversal", () => {
  // A legal, listed key with two consecutive dots in a name must stay openable.
  assert.equal(normalizeKey("Live Sets/Set...Two.mp4"), "Live Sets/Set...Two.mp4");
  assert.equal(normalizeKey("/screen/a.mp4"), "screen/a.mp4");
  assert.throws(() => normalizeKey("../etc/passwd"), /Invalid key/);
  assert.throws(() => normalizeKey(""), /Invalid key/);
  assert.throws(() => normalizeKey(null), /Invalid key/);
  assert.throws(() => validateObjectKey("screen/./a.mp4/../b.mp4"), /Invalid key/);
  assert.throws(() => validateObjectKey("screen//a.mp4"), /Invalid key/);
});

test("a cursor cannot leave the prefix being browsed", () => {
  assert.equal(validateCursor("screen/b.mp4", "screen/"), "screen/b.mp4");
  assert.throws(() => validateCursor("other/b.mp4", "screen/"), /outside the requested prefix/);
  assert.throws(() => validateCursor("../screen/b.mp4", "screen/"), /rejected characters/);
  assert.throws(() => validateCursor("", ""), /missing value/);
  assert.throws(() => validateCursor(undefined, ""), /missing value/);
});

test("the adapter takes its buckets from the bucket map, not from a separate allow-list", () => {
  const two = baseEnv({ BUCKETS: "tele=one-bucket,mov=two-bucket", DEFAULT_BUCKET_ALIAS: "mov" });
  const adapter = new S3Adapter(two, { client: stubClient(() => ({})) });

  assert.equal(adapter.defaultBucket, "two-bucket", "the configured default is the bare-URL bucket");
  assert.deepEqual([...adapter.allowedBuckets].sort(), ["one-bucket", "two-bucket"]);
  assert.equal(adapter.buckets.byAlias.get("tele").bucket, "one-bucket");
});

test("a broken bucket map fails before a client is built or a request is sent", () => {
  for (const buckets of ["", "tele", "tele=", "tele=one,tele=two", "tele=BAD!"]) {
    assert.throws(() => new S3Adapter(baseEnv({ BUCKETS: buckets }), { client: stubClient(() => ({})) }), BucketConfigError, buckets);
  }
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
        CommonPrefixes: [{ Prefix: "screen/act-1/" }, { Prefix: "" }, {}],
        Contents: [
          { Key: "screen/act-2/01.mp4", Size: 10, LastModified: new Date("2024-01-02T03:04:05.000Z") },
          { Key: "" },
          { Size: 5 },
        ],
        IsTruncated: true,
      };
    }),
  });

  const page = await adapter.listPage({ prefix: "screen/", maxKeys: 7 });

  assert.equal(seen.Delimiter, "/");
  assert.equal(seen.Prefix, "screen/");
  assert.equal(seen.MaxKeys, 7);
  assert.equal(seen.StartAfter, undefined);
  assert.deepEqual(page.folders, [{ type: "folder", prefix: "screen/act-1/", name: "act-1" }]);
  assert.equal(page.files.length, 1);
  assert.deepEqual(page.files[0], {
    type: "file",
    key: "screen/act-2/01.mp4",
    name: "01.mp4",
    size: 10,
    modified: "2024-01-02T03:04:05.000Z",
  });
  assert.equal(page.isTruncated, true);
  assert.equal(page.nextCursor, "screen/act-2/01.mp4");
});

test("a listing reports no cursor when S3 says it is done", async () => {
  const adapter = new S3Adapter(baseEnv(), {
    client: stubClient(() => ({ CommonPrefixes: [], Contents: [], IsTruncated: false })),
  });
  const page = await adapter.listPage({ prefix: "" });
  assert.equal(page.isTruncated, false);
  assert.equal(page.nextCursor, null);
  assert.equal(page.bucket, "video-browser-test");
});

test("a bucket outside the map is refused before the client is called", async () => {
  let called = false;
  const adapter = new S3Adapter(baseEnv(), {
    client: stubClient(() => {
      called = true;
      return {};
    }),
  });

  await assert.rejects(() => adapter.listPage({ bucket: "someone-elses-bucket", prefix: "" }), /is not allowed for this deployment/);
  await assert.rejects(() => adapter.headObject("someone-elses-bucket", "screen/a.mp4"), /is not allowed for this deployment/);
  assert.equal(called, false, "no request may reach S3 for a refused bucket");
});

test("the listing bucket is the one the caller named", async () => {
  const seen = [];
  const adapter = new S3Adapter(baseEnv({ BUCKETS: "tele=one-bucket,mov=two-bucket", DEFAULT_BUCKET_ALIAS: "tele" }), {
    client: stubClient((command) => {
      seen.push(command.input.Bucket);
      return { CommonPrefixes: [], Contents: [], IsTruncated: false };
    }),
  });

  await adapter.listPage({ bucket: "two-bucket" });
  await adapter.listPage({});
  assert.deepEqual(seen, ["two-bucket", "one-bucket"], "no bucket means the configured default");
});

test("a missing credential is a configuration error, not an empty listing", () => {
  assert.throws(
    () => new S3Adapter(baseEnv({ AWS_ACCESS_KEY_ID: "", AWS_SECRET_ACCESS_KEY: "" })),
    MissingStorageConfigError,
  );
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
  await adapter.listPage({ prefix: "screen/", cursor: "screen/b.mp4" });
  assert.equal(seen.StartAfter, "screen/b.mp4");
});

test("an object HEAD reports size, type, etag and user metadata", async () => {
  const adapter = new S3Adapter(baseEnv(), {
    client: stubClient(() => ({
      ContentLength: 2048,
      ContentType: "application/octet-stream",
      ETag: '"etag-1"',
      LastModified: new Date("2024-05-01T10:00:00.000Z"),
      Metadata: { director: "Nina", empty: undefined },
    })),
  });

  const head = await adapter.headObject(null, "screen/a.mp4");
  assert.equal(head.exists, true);
  assert.equal(head.size, 2048);
  assert.equal(head.contentType, "application/octet-stream");
  assert.equal(head.etag, '"etag-1"');
  assert.equal(head.modified, "2024-05-01T10:00:00.000Z");
  assert.deepEqual(head.userMetadata, { director: "Nina" });
});

test("a missing object is reported, not thrown", async () => {
  const adapter = new S3Adapter(baseEnv(), {
    client: stubClient(() => {
      throw sdkError("NotFound", 404);
    }),
  });
  const head = await adapter.headObject(null, "screen/gone.mp4");
  assert.equal(head.exists, false);
  assert.equal(head.key, "screen/gone.mp4");
});

test("a denied HEAD is retried as a ranged GET so a signature quirk cannot hide a readable object", async () => {
  const adapter = new S3Adapter(baseEnv(), {
    client: stubClient(() => {
      throw sdkError("SignatureDoesNotMatch", 403);
    }),
    presigner: { presignGet: async () => "http://127.0.0.1:9000/bucket/screen/a.mp4?sig" },
    fetchImpl: async () =>
      new Response(null, {
        status: 200,
        headers: {
          "content-range": "bytes 0-0/2048",
          "content-type": "video/mp4",
          etag: '"etag-2"',
          "last-modified": "Tue, 01 Jan 2019 00:00:00 GMT",
          "x-amz-meta-director": "Nina Simone",
        },
      }),
  });

  const head = await adapter.headObject(null, "screen/a.mp4");
  assert.equal(head.exists, true);
  assert.equal(head.size, 2048, "size comes from the Content-Range total");
  assert.equal(head.contentType, "video/mp4");
  assert.equal(head.etag, '"etag-2"');
  assert.equal(head.modified, "2019-01-01T00:00:00.000Z");
  assert.deepEqual(head.userMetadata, { director: "Nina Simone" });
});

test("a HEAD denial that is really a 404 becomes a missing object", async () => {
  const adapter = new S3Adapter(baseEnv(), {
    client: stubClient(() => {
      throw sdkError("AccessDenied", 403);
    }),
    presigner: { presignGet: async () => "http://127.0.0.1:9000/bucket/screen/a.mp4?sig" },
    fetchImpl: async () => new Response("", { status: 404 }),
  });

  const head = await adapter.headObject(null, "screen/a.mp4");
  assert.equal(head.exists, false);
});

test("a denial that survives the retry is still reported as a denial", async () => {
  const adapter = new S3Adapter(baseEnv(), {
    client: stubClient(() => {
      throw sdkError("SignatureDoesNotMatch", 403);
    }),
    presigner: { presignGet: async () => "http://127.0.0.1:9000/bucket/screen/a.mp4?sig" },
    fetchImpl: async () =>
      new Response("<Error><Code>AccessDenied</Code><Message>no</Message></Error>", {
        status: 403,
        headers: { "content-type": "application/xml" },
      }),
  });

  // The original HEAD error is rethrown, so the page reports a real denial.
  await assert.rejects(() => adapter.headObject(null, "screen/a.mp4"), /SignatureDoesNotMatch/);
});

test("the fallback parses an S3 error body into a status when it has no XML code", async () => {
  const adapter = new S3Adapter(baseEnv(), {
    client: stubClient(() => {
      throw sdkError("AccessDenied", 403);
    }),
    presigner: { presignGet: async () => "http://127.0.0.1:9000/bucket/screen/a.mp4?sig" },
    fetchImpl: async () => new Response("", { status: 500 }),
  });

  await assert.rejects(() => adapter.headObject(null, "screen/a.mp4"), /AccessDenied/);
});

test("a ranged fallback respects the budget", async () => {
  const adapter = new S3Adapter(baseEnv(), {
    client: stubClient(() => {
      throw sdkError("AccessDenied", 403);
    }),
    presigner: { presignGet: async () => "http://127.0.0.1:9000/bucket/a.mp4?sig" },
    fetchImpl: async () => new Response(null, { status: 200 }),
  });

  const budget = new SubrequestBudget(1);
  budget.take(1);
  await assert.rejects(() => adapter.headObject(null, "screen/a.mp4", budget), BudgetExhaustedError);
});

test("a large S3 error body is capped before it is parsed", async () => {
  let pulled = 0;
  let cancelled = false;
  const adapter = new S3Adapter(baseEnv(), {
    client: stubClient(() => {
      throw sdkError("AccessDenied", 403);
    }),
    presigner: { presignGet: async () => "http://127.0.0.1:9000/bucket/a.mp4?sig" },
    fetchImpl: async () => {
      const body = new ReadableStream({
        pull(controller) {
          pulled += 4096;
          controller.enqueue(new Uint8Array(4096));
          if (pulled > 64 * 1024) controller.close();
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { status: 403 });
    },
  });

  await assert.rejects(() => adapter.headObject(null, "screen/a.mp4"));
  // The reader keeps 8 KiB plus one overflow byte; a stream may prefetch a
  // little more before the cancel lands, but it can never reach the 64 KiB body.
  assert.ok(pulled <= 24 * 1024, `read ${pulled} bytes from an error body`);
  assert.equal(cancelled, true, "the body reader must be cancelled at the cap");
});

test("the adapter has no object-body read at all", () => {
  const adapter = new S3Adapter(baseEnv(), { client: stubClient(() => ({})) });
  assert.equal(typeof adapter.readPlaylistObject, "undefined");
  assert.equal(typeof adapter.getObject, "undefined");
});

test("nextCursorOf takes the largest key or prefix", () => {
  assert.equal(nextCursorOf([], []), null);
  assert.equal(nextCursorOf([{ prefix: "screen/" }], []), "screen/");
  assert.equal(nextCursorOf([{ prefix: "screen/b/" }], [{ key: "screen/z.mp4" }]), "screen/z.mp4");
});
