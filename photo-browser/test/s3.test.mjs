import test from "node:test";
import assert from "node:assert/strict";

import {
  BudgetExhaustedError,
  MAX_SUBREQUESTS_PER_INVOCATION,
  MissingStorageConfigError,
  S3Adapter,
  SubrequestBudget,
  getDefaultBucket,
  getEndpoint,
  nextCursorOf,
  normalizeKey,
  parseAllowedBuckets,
  sanitizePrefix,
  validateBucketName,
  validateCursor,
  validateObjectKey,
} from "../src/s3.mjs";
import { BUCKET, baseEnv } from "./helpers.mjs";

function fakeClient({ list = [], head = null, headError = null, body = new Uint8Array([1, 2, 3]), record = [] } = {}) {
  return {
    async send(command) {
      record.push(command);
      switch (command.constructor.name) {
        case "ListObjectsV2Command":
          return list.shift() ?? { Contents: [], CommonPrefixes: [], IsTruncated: false };
        case "HeadObjectCommand":
          if (headError) throw headError;
          return head;
        case "GetObjectCommand":
          return {
            Body: { transformToByteArray: async () => body },
            ContentType: "image/jpeg",
            ContentRange: "bytes 0-2/100",
          };
        default:
          throw new Error(`unexpected command ${command.constructor.name}`);
      }
    },
  };
}

test("bucket names are validated", () => {
  assert.equal(validateBucketName(BUCKET), BUCKET);
  assert.equal(validateBucketName("abc"), "abc");
  for (const invalid of [null, 42, "", " padded ", "ab", "a/b", "a\\b", "AB", "-leading", "trailing-", "UPPER"]) {
    assert.throws(() => validateBucketName(invalid), /Invalid bucket/, String(invalid));
  }
});

test("prefixes are normalised and traversal is refused", () => {
  assert.equal(sanitizePrefix(""), "");
  assert.equal(sanitizePrefix(null), "");
  assert.equal(sanitizePrefix("/photos/2024/"), "photos/2024/");
  assert.equal(sanitizePrefix("photos\\2024"), "photos/2024");
  assert.equal(sanitizePrefix("."), "");
  assert.throws(() => sanitizePrefix("photos/../../etc"), /Invalid key/);
});

test("object keys are normalised and traversal is refused", () => {
  assert.equal(validateObjectKey("/photos/a.jpg"), "photos/a.jpg");
  assert.equal(normalizeKey("photos\\a.jpg"), "photos/a.jpg");
  for (const invalid of [null, "", "/", "..", "a/../b", "a\u0000b", "a//b"]) {
    assert.throws(() => validateObjectKey(invalid), /Invalid key/, String(invalid));
  }
});

test("a pagination cursor must stay inside the requested prefix", () => {
  assert.equal(validateCursor("photos/b.jpg", "photos/"), "photos/b.jpg");
  assert.throws(() => validateCursor("", "photos/"), /Invalid cursor/);
  assert.throws(() => validateCursor("photos/../../x", "photos/"), /Invalid cursor/);
  assert.throws(() => validateCursor("other/b.jpg", "photos/"), /outside the requested prefix/);
});

test("the next cursor is the greatest key or folder on the page", () => {
  assert.equal(nextCursorOf([], []), null);
  assert.equal(
    nextCursorOf([{ prefix: "photos/2024/" }], [{ key: "photos/IMG_1.JPG" }]),
    "photos/IMG_1.JPG",
  );
  assert.equal(nextCursorOf([{ prefix: "photos/zzz/" }], [{ key: "photos/IMG_1.JPG" }]), "photos/zzz/");
});

test("the bucket allow-list is parsed, and absent means no allow-list", () => {
  assert.equal(parseAllowedBuckets(""), null);
  assert.equal(parseAllowedBuckets(undefined), null);
  assert.deepEqual(parseAllowedBuckets(" a-b , c-d "), ["a-b", "c-d"]);
  assert.throws(() => parseAllowedBuckets("a-b,/bad"), /Invalid bucket/);
});

test("configuration reads bucket, endpoint and credentials", () => {
  assert.equal(getDefaultBucket(baseEnv()), BUCKET);
  assert.equal(getDefaultBucket({}), null);
  assert.equal(getEndpoint(baseEnv()), null);
  assert.equal(getEndpoint({ S3_ENDPOINT: " http://127.0.0.1:9000 " }), "http://127.0.0.1:9000");
  assert.throws(() => new S3Adapter({ PHOTO_BROWSER_BUCKET: BUCKET }), MissingStorageConfigError);
});

test("resolveBucket applies the default and the allow-list", () => {
  const adapter = new S3Adapter(baseEnv(), { client: fakeClient() });
  assert.equal(adapter.resolveBucket(), BUCKET);
  assert.throws(() => new S3Adapter(baseEnv({ ALLOWED_BUCKETS: "other-bucket" }), { client: fakeClient() }).resolveBucket(), /not allowed/);
  assert.throws(() => new S3Adapter(baseEnv({ PHOTO_BROWSER_BUCKET: "" }), { client: fakeClient() }).resolveBucket(), MissingStorageConfigError);
});

test("listPage maps folders and files and keeps the cursor keyset-based", async () => {
  const record = [];
  const adapter = new S3Adapter(baseEnv(), {
    client: fakeClient({
      record,
      list: [
        {
          IsTruncated: true,
          CommonPrefixes: [{ Prefix: "photos/2024/" }],
          Contents: [
            { Key: "photos/", Size: 0 },
            { Key: "photos/IMG_0002.JPG", Size: 2048, LastModified: new Date("2024-05-02T10:00:00Z") },
          ],
        },
      ],
    }),
  });

  const page = await adapter.listPage({ prefix: "photos/", maxKeys: 2 });

  assert.deepEqual(page.folders, [{ type: "folder", prefix: "photos/2024/", name: "2024" }]);
  assert.equal(page.files.length, 1, "the prefix placeholder object is not a file");
  assert.deepEqual(page.files[0], {
    type: "file",
    key: "photos/IMG_0002.JPG",
    name: "IMG_0002.JPG",
    size: 2048,
    modified: "2024-05-02T10:00:00.000Z",
  });
  assert.equal(page.isTruncated, true);
  assert.equal(page.nextCursor, "photos/IMG_0002.JPG");

  const command = record.at(-1);
  assert.equal(command.input.Bucket, BUCKET);
  assert.equal(command.input.Prefix, "photos/");
  assert.equal(command.input.Delimiter, "/");
  assert.equal(command.input.MaxKeys, 2);
});

test("listPage passes the cursor as StartAfter and reports no cursor at the end", async () => {
  const record = [];
  const adapter = new S3Adapter(baseEnv(), { client: fakeClient({ record, list: [{ Contents: [], IsTruncated: false }] }) });

  const page = await adapter.listPage({ prefix: "", cursor: "photos/IMG_0002.JPG" });

  assert.equal(record.at(-1).input.StartAfter, "photos/IMG_0002.JPG");
  assert.equal(page.nextCursor, null);
  assert.equal(page.isTruncated, false);
});

test("headObject reports a missing object and rethrows a denied one", async () => {
  const adapter = new S3Adapter(baseEnv(), {
    client: fakeClient({ head: { ContentLength: 12, ContentType: "image/jpeg", ETag: '"abc"', LastModified: new Date("2024-05-01T00:00:00Z"), Metadata: { camera: "canon", ignored: 5 } } }),
  });
  const head = await adapter.headObject(BUCKET, "photos/a.jpg");
  assert.equal(head.exists, true);
  assert.equal(head.size, 12);
  assert.equal(head.etag, '"abc"');
  assert.equal(head.modified, "2024-05-01T00:00:00.000Z");
  assert.deepEqual(head.userMetadata, { camera: "canon" }, "non-string metadata values are dropped");

  const notFound = { name: "NotFound", $metadata: { httpStatusCode: 404 } };
  const missing = await new S3Adapter(baseEnv(), { client: fakeClient({ headError: notFound }) }).headObject(BUCKET, "gone.jpg");
  assert.equal(missing.exists, false);

  const denied = new Error("Access denied");
  denied.$metadata = { httpStatusCode: 403 };
  await assert.rejects(
    () => new S3Adapter(baseEnv(), { client: fakeClient({ headError: denied }) }).headObject(BUCKET, "private.jpg"),
    /Access denied/,
  );
});

test("readHeadBytes asks for a bounded range and returns the bytes", async () => {
  const record = [];
  const adapter = new S3Adapter(baseEnv(), { client: fakeClient({ record, body: new Uint8Array([0xff, 0xd8, 0xff]) }) });

  const result = await adapter.readHeadBytes(BUCKET, "photos/a.jpg", 128);

  assert.deepEqual([...result.bytes], [0xff, 0xd8, 0xff]);
  assert.equal(record.at(-1).input.Range, "bytes=0-127");
  assert.equal(result.contentType, "image/jpeg");
});

test("the subrequest budget bounds a request and throws before overspending", async () => {
  const budget = new SubrequestBudget(2);
  assert.equal(budget.take(), true);
  assert.equal(budget.take(), true);
  assert.equal(budget.remaining, 0);
  assert.equal(budget.take(), false);

  const adapter = new S3Adapter(baseEnv(), { client: fakeClient() });
  await adapter.listPage({ prefix: "", budget: new SubrequestBudget(1) });
  await assert.rejects(() => adapter.listPage({ prefix: "", budget: new SubrequestBudget(0) }), BudgetExhaustedError);
  assert.equal(MAX_SUBREQUESTS_PER_INVOCATION, 30);
});
