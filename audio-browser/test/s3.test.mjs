import test from "node:test";
import assert from "node:assert/strict";

import { S3Client } from "@aws-sdk/client-s3";

import {
  BudgetExhaustedError,
  MAX_PLAYLIST_BYTES,
  MissingStorageConfigError,
  PlaylistReadError,
  PlaylistTooLargeError,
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
import { baseEnv, createFakePresigner } from "./helpers.mjs";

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

/* ------------------------------------------------------- playlist reads -- */

const PLAYLIST_KEY = "albums/list.m3u";

function playlistAdapter(fetchImpl, options = {}) {
  return new S3Adapter(baseEnv(), {
    client: stubClient(() => {
      throw new Error("the SDK client must not be used for a playlist read");
    }),
    presigner: options.presigner ?? createFakePresigner(),
    fetchImpl,
  });
}

function bytesOf(text) {
  return new TextEncoder().encode(text);
}

function bodyResponse(bytes, init = {}) {
  return new Response(bytes, init);
}

test("a playlist read is a 60-second ranged presigned GET with a one-unit budget", async () => {
  const presigner = createFakePresigner();
  let seen;
  const text = "#EXTM3U\n01.mp3\n";
  const adapter = playlistAdapter(
    async (url, init) => {
      seen = { url, init };
      return bodyResponse(bytesOf(text), { status: 200 });
    },
    { presigner },
  );
  const budget = new SubrequestBudget(2);

  const result = await adapter.readPlaylistObject(PLAYLIST_KEY, budget);

  assert.equal(result.exists, true);
  assert.equal(new TextDecoder().decode(result.bytes), text);
  assert.equal(result.size, bytesOf(text).length);
  assert.equal(budget.used, 1);
  assert.equal(presigner.calls.length, 1);
  assert.equal(presigner.calls[0].key, PLAYLIST_KEY);
  assert.equal(presigner.calls[0].expiresIn, 60);
  assert.equal(seen.init.headers.Range, `bytes=0-${MAX_PLAYLIST_BYTES}`);
  assert.equal(seen.init.redirect, "manual");
  assert.match(seen.url, /^https:\/\//);
});

test("an ignored Range is accepted only when the whole object is small", async () => {
  const text = "#EXTM3U\n01.mp3\n";
  const adapter = playlistAdapter(async () => bodyResponse(bytesOf(text), { status: 200 }));
  const result = await adapter.readPlaylistObject(PLAYLIST_KEY);
  assert.equal(result.exists, true);
  assert.equal(result.bytes.length, bytesOf(text).length);
});

test("an ignored Range with an oversized body is rejected while streaming", async () => {
  let cancelled = false;
  let pulls = 0;
  const chunk = new Uint8Array(16384);
  const stream = new ReadableStream({
    pull(controller) {
      pulls += 1;
      controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  const adapter = playlistAdapter(async () => new Response(stream, { status: 200 }));

  await assert.rejects(() => adapter.readPlaylistObject(PLAYLIST_KEY), PlaylistTooLargeError);
  assert.equal(cancelled, true, "the reader is cancelled at the cap");
  assert.ok(pulls <= Math.ceil((MAX_PLAYLIST_BYTES + 1) / chunk.length) + 1);
});

test("a body of exactly the cap is accepted and one byte more is not", async () => {
  const exact = new Uint8Array(MAX_PLAYLIST_BYTES);
  const adapterExact = playlistAdapter(async () => bodyResponse(exact, { status: 200 }));
  const result = await adapterExact.readPlaylistObject(PLAYLIST_KEY);
  assert.equal(result.bytes.length, MAX_PLAYLIST_BYTES);

  const over = new Uint8Array(MAX_PLAYLIST_BYTES + 1);
  const adapterOver = playlistAdapter(async () => bodyResponse(over, { status: 200 }));
  await assert.rejects(() => adapterOver.readPlaylistObject(PLAYLIST_KEY), PlaylistTooLargeError);
});

test("a valid 206 carries its end and total through", async () => {
  const body = bytesOf("#EXTM3U\n01.mp3\n");
  const adapter = playlistAdapter(async () =>
    bodyResponse(body, {
      status: 206,
      headers: { "content-range": `bytes 0-${body.length - 1}/${body.length}`, "content-length": String(body.length) },
    }),
  );
  const result = await adapter.readPlaylistObject(PLAYLIST_KEY);
  assert.equal(result.bytes.length, body.length);
  assert.equal(result.size, body.length);
});

test("a 206 at the exact cap is accepted", async () => {
  const body = new Uint8Array(MAX_PLAYLIST_BYTES);
  const adapter = playlistAdapter(async () =>
    bodyResponse(body, {
      status: 206,
      headers: { "content-range": `bytes 0-${MAX_PLAYLIST_BYTES - 1}/${MAX_PLAYLIST_BYTES}`, "content-length": String(MAX_PLAYLIST_BYTES) },
    }),
  );
  const result = await adapter.readPlaylistObject(PLAYLIST_KEY);
  assert.equal(result.size, MAX_PLAYLIST_BYTES);
});

test("a 206 with a missing, malformed or misplaced Content-Range is rejected", async () => {
  for (const headers of [
    {},
    { "content-range": "bytes 0-12" },
    { "content-range": "bytes 0-12/*" },
    { "content-range": "bytes 1-12/13" },
    { "content-range": "items 0-12/13" },
    { "content-range": "bytes 12-0/13" },
  ]) {
    const adapter = playlistAdapter(async () => bodyResponse(new Uint8Array(13), { status: 206, headers }));
    await assert.rejects(() => adapter.readPlaylistObject(PLAYLIST_KEY), PlaylistReadError, JSON.stringify(headers));
  }
});

test("a 206 whose body length disagrees with Content-Range is rejected", async () => {
  const adapter = playlistAdapter(async () =>
    bodyResponse(new Uint8Array(12), {
      status: 206,
      headers: { "content-range": "bytes 0-12/13", "content-length": "12" },
    }),
  );
  await assert.rejects(() => adapter.readPlaylistObject(PLAYLIST_KEY), PlaylistReadError);
});

test("a 206 that stops short of the object total is rejected, not parsed as a shorter playlist", async () => {
  const adapter = playlistAdapter(async () =>
    bodyResponse(new Uint8Array(12), {
      status: 206,
      headers: { "content-range": "bytes 0-11/13", "content-length": "12" },
    }),
  );
  await assert.rejects(
    () => adapter.readPlaylistObject(PLAYLIST_KEY),
    (error) => error instanceof PlaylistReadError && /whole playlist/.test(error.message),
  );
});

test("a 206 that claims more than the cap is rejected", async () => {
  for (const range of [
    `bytes 0-${MAX_PLAYLIST_BYTES}/${MAX_PLAYLIST_BYTES}`,
    `bytes 0-${MAX_PLAYLIST_BYTES - 1}/${MAX_PLAYLIST_BYTES + 1}`,
  ]) {
    const adapter = playlistAdapter(async () =>
      bodyResponse(new Uint8Array(MAX_PLAYLIST_BYTES + 1), {
        status: 206,
        headers: { "content-range": range },
      }),
    );
    await assert.rejects(() => adapter.readPlaylistObject(PLAYLIST_KEY), PlaylistTooLargeError, range);
  }
});

test("a non-identity content encoding is rejected", async () => {
  for (const encoding of ["gzip", "br", "deflate"]) {
    const adapter = playlistAdapter(async () =>
      bodyResponse(bytesOf("#EXTM3U\n"), { status: 200, headers: { "content-encoding": encoding } }),
    );
    await assert.rejects(() => adapter.readPlaylistObject(PLAYLIST_KEY), PlaylistReadError, encoding);
  }

  for (const encoding of ["identity", "IDENTITY", ""]) {
    const adapter = playlistAdapter(async () =>
      bodyResponse(bytesOf("#EXTM3U\n"), { status: 200, headers: { "content-encoding": encoding } }),
    );
    const result = await adapter.readPlaylistObject(PLAYLIST_KEY);
    assert.equal(result.exists, true);
  }
});

test("a declared Content-Length over the cap is rejected", async () => {
  const adapter = playlistAdapter(async () =>
    new Response(new Uint8Array(1), { status: 200, headers: { "content-length": String(MAX_PLAYLIST_BYTES + 1) } }),
  );
  await assert.rejects(() => adapter.readPlaylistObject(PLAYLIST_KEY), PlaylistTooLargeError);
});

test("a missing playlist is reported and a denied one is thrown", async () => {
  const missing = playlistAdapter(async () => new Response("", { status: 404 }));
  assert.deepEqual(await missing.readPlaylistObject(PLAYLIST_KEY), {
    exists: false,
    bucket: "audio-browser-test",
    key: PLAYLIST_KEY,
  });

  const denied = playlistAdapter(async () =>
    new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }),
  );
  await assert.rejects(
    () => denied.readPlaylistObject(PLAYLIST_KEY),
    (error) => error.$metadata?.httpStatusCode === 403 && error.name === "AccessDenied",
  );
});

test("a playlist read refuses a non-.m3u key before presigning", async () => {
  let called = false;
  const adapter = playlistAdapter(async () => {
    called = true;
    return new Response("");
  });
  await assert.rejects(() => adapter.readPlaylistObject("albums/list.mp3"), PlaylistReadError);
  assert.equal(called, false);
});

test("a playlist read respects the subrequest budget before any network call", async () => {
  let called = false;
  const adapter = playlistAdapter(async () => {
    called = true;
    return new Response("");
  });
  await assert.rejects(() => adapter.readPlaylistObject(PLAYLIST_KEY, new SubrequestBudget(0)), BudgetExhaustedError);
  assert.equal(called, false);
});

test("a playlist body is returned as bytes, not decoded by the adapter", async () => {
  const raw = new Uint8Array([0xff, 0xfe, 0x00]);
  const adapter = playlistAdapter(async () => bodyResponse(raw, { status: 200 }));
  const result = await adapter.readPlaylistObject(PLAYLIST_KEY);
  assert.deepEqual(Array.from(result.bytes), [0xff, 0xfe, 0x00]);
});

test("a response body that is not a stream is refused rather than buffered", async () => {
  const adapter = playlistAdapter(async () => ({
    status: 200,
    headers: new Headers(),
    body: { notAStream: true },
  }));
  await assert.rejects(() => adapter.readPlaylistObject(PLAYLIST_KEY), PlaylistReadError);
});

test("a 416 for a zero-byte object is an existing empty playlist", async () => {
  const adapter = playlistAdapter(async () => ({
    status: 416,
    headers: new Headers({ "content-range": "bytes */0" }),
    body: null,
  }));
  const result = await adapter.readPlaylistObject(PLAYLIST_KEY);
  assert.equal(result.exists, true);
  assert.equal(result.size, 0);
  assert.equal(result.bytes.length, 0);
});

test("a 416 that is not the zero-byte shape is a clear read error", async () => {
  const adapter = playlistAdapter(async () => ({
    status: 416,
    headers: new Headers({ "content-range": "bytes */12" }),
    body: null,
  }));
  await assert.rejects(() => adapter.readPlaylistObject(PLAYLIST_KEY), PlaylistReadError);
});

test("a large S3 error body is capped before it is parsed", async () => {
  let pulled = 0;
  let cancelled = false;
  const adapter = playlistAdapter(async () => {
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
  });
  await assert.rejects(() => adapter.readPlaylistObject(PLAYLIST_KEY));
  // The reader keeps 8 KiB plus one overflow byte; a stream may prefetch a
  // little more before the cancel lands, but it can never reach the 64 KiB body.
  assert.ok(pulled <= 24 * 1024, `read ${pulled} bytes from an error body`);
  assert.equal(cancelled, true, "the body reader must be cancelled at the cap");
});
