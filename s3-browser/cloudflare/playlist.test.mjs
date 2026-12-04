import test from "node:test";
import assert from "node:assert/strict";

import { AwsS3WorkerAdapter } from "./s3-adapter.mjs";
import { createHandler } from "./worker.mjs";

const env = {
  S3_BROWSER_BUCKET: "test-bucket",
  AWS_ACCESS_KEY_ID: "key-id",
  AWS_SECRET_ACCESS_KEY: "secret",
  PLAYLIST_ROOT_PREFIX: "music/",
};

function makeClient(handler = () => ({})) {
  const calls = [];
  return {
    calls,
    async send(command) {
      calls.push({ type: command.constructor.name, input: command.input });
      return handler(command, calls.length - 1);
    },
  };
}

function streamOf(bytes) {
  return {
    transformToWebStream: () => new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
  };
}

test("adapter reads playlist bytes and ETag from one GetObject", async () => {
  const bytes = new TextEncoder().encode("#EXTM3U\r\n/music/a.mp3\r\n");
  const lastModified = new Date("2026-01-02T03:04:05.000Z");
  const client = makeClient(() => ({ Body: streamOf(bytes), ETag: '"v1"', ContentLength: bytes.length, LastModified: lastModified }));
  const adapter = new AwsS3WorkerAdapter(env, { client });

  const object = await adapter.getPlaylistObject("test-bucket", "music/list.m3u", 65536);

  assert.equal(new TextDecoder().decode(object.bytes), "#EXTM3U\r\n/music/a.mp3\r\n");
  assert.equal(object.etag, '"v1"');
  assert.equal(object.lastModified, lastModified.toISOString());
  assert.deepEqual(client.calls.map((call) => call.type), ["GetObjectCommand"]);
});

test("adapter refuses oversized playlists without buffering them", async () => {
  const declared = new AwsS3WorkerAdapter(env, {
    client: makeClient(() => ({ Body: streamOf(new Uint8Array(1)), ContentLength: 70000 })),
  });
  await assert.rejects(
    () => declared.getPlaylistObject("test-bucket", "music/list.m3u", 65536),
    /limited to 65536 bytes/,
  );

  let cancelled = false;
  const streaming = new AwsS3WorkerAdapter(env, {
    client: makeClient(() => ({
      // Deliberately left open so cancelling the reader is observable.
      Body: {
        transformToWebStream: () => new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(65537));
          },
          cancel() {
            cancelled = true;
          },
        }),
      },
    })),
  });
  await assert.rejects(
    () => streaming.getPlaylistObject("test-bucket", "music/list.m3u", 65536),
    (error) => error.name === "PayloadTooLargeError",
  );
  assert.equal(cancelled, true, "the body is cancelled once the ceiling is passed");
});

test("adapter passes conditional write headers to PutObject", async () => {
  const client = makeClient(() => ({ ETag: '"v2"' }));
  const adapter = new AwsS3WorkerAdapter(env, { client });

  const saved = await adapter.putPlaylistObject({
    bucket: "test-bucket",
    key: "music/list.m3u",
    body: "#EXTM3U\n",
    contentType: "text/plain; charset=utf-8",
    ifMatch: '"v1"',
  });

  assert.equal(saved.etag, '"v2"');
  assert.equal(client.calls[0].type, "PutObjectCommand");
  assert.equal(client.calls[0].input.IfMatch, '"v1"');
  assert.equal(client.calls[0].input.IfNoneMatch, undefined);

  await adapter.putPlaylistObject({ bucket: "test-bucket", key: "music/new.m3u", body: "#EXTM3U\n", ifNoneMatch: "*" });
  assert.equal(client.calls[1].input.IfMatch, undefined);
  assert.equal(client.calls[1].input.IfNoneMatch, "*");
});

function baseEnv(overrides = {}) {
  return {
    S3_BROWSER_BUCKET: "test-bucket",
    ALLOWED_BUCKETS: "test-bucket",
    PLAYLIST_ROOT_PREFIX: "music/",
    ...overrides,
  };
}

function stubAdapter(overrides = {}) {
  const record = { gets: [], puts: [] };
  const adapter = {
    async getPlaylistObject(bucket, key, maxBytes) {
      record.gets.push({ bucket, key, maxBytes });
      return { bytes: new TextEncoder().encode("#EXTM3U\n/music/a.mp3\n"), etag: '"etag-1"' };
    },
    async putPlaylistObject(input) {
      record.puts.push(input);
      return { etag: '"etag-2"' };
    },
    ...overrides,
  };
  return { adapter, record };
}

function buildWorker({ adapter = stubAdapter().adapter, authenticate } = {}) {
  const created = { count: 0 };
  const handler = createHandler({
    createAdapter: () => {
      created.count += 1;
      return adapter;
    },
    authenticate: authenticate || (async () => ({ ok: true, claims: { sub: "user-1" } })),
  });
  return { handler, created };
}

function call(handler, path, { method = "GET", env: requestEnv = baseEnv(), headers = {}, body } = {}) {
  return handler.fetch(
    new Request(`https://app.example.com${path}`, { method, headers, body }),
    requestEnv,
    { waitUntil: () => {} },
  );
}

test("GET /api/config serves the configured authoring prefix", async () => {
  const { handler } = buildWorker();

  const response = await call(handler, "/api/config");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    bucket: "test-bucket",
    playlistRootPrefix: "music/",
    maxPlaylistBytes: 65536,
  });

  const empty = await call(handler, "/api/config", { env: baseEnv({ PLAYLIST_ROOT_PREFIX: "" }) });
  assert.equal((await empty.json()).playlistRootPrefix, "");

  const defaults = await call(handler, "/api/config", { env: baseEnv({ PLAYLIST_ROOT_PREFIX: undefined }) });
  assert.equal((await defaults.json()).playlistRootPrefix, "music/");
});

test("GET /api/config fails closed on a malformed prefix", async () => {
  const { handler } = buildWorker();

  for (const value of ["music", "/music/", "music//", "music/../", "music\\"]) {
    const response = await call(handler, "/api/config", { env: baseEnv({ PLAYLIST_ROOT_PREFIX: value }) });
    assert.equal(response.status, 503, value);
    assert.match((await response.json()).error, /Invalid PLAYLIST_ROOT_PREFIX/);
  }
});

test("playlist endpoints require authentication before the adapter is built", async () => {
  const { handler, created } = buildWorker({
    authenticate: async () => ({ ok: false, status: 401, reason: "missing_token" }),
  });

  for (const path of ["/api/config", "/api/playlist?bucket=test-bucket&key=music%2Fa.m3u"]) {
    const response = await call(handler, path);
    assert.equal(response.status, 401, path);
  }
  assert.equal(created.count, 0);
});

test("GET /api/playlist returns the exact bytes with the same-response ETag", async () => {
  const { handler } = buildWorker();

  const response = await call(handler, "/api/playlist?bucket=test-bucket&key=music%2Flist.m3u");

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^text\/plain; charset=utf-8/);
  assert.equal(response.headers.get("etag"), '"etag-1"');
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(await response.text(), "#EXTM3U\n/music/a.mp3\n");
});

test("GET /api/playlist refuses non-playlists and oversized or non-UTF-8 objects", async () => {
  const denied = buildWorker();
  const notPlaylist = await call(denied.handler, "/api/playlist?bucket=test-bucket&key=music%2Fa.mp3");
  assert.equal(notPlaylist.status, 415);

  const oversized = buildWorker({
    adapter: stubAdapter({
      async getPlaylistObject() {
        throw Object.assign(new Error("Playlists are limited to 65536 bytes."), { name: "PayloadTooLargeError" });
      },
    }).adapter,
  });
  const tooLarge = await call(oversized.handler, "/api/playlist?bucket=test-bucket&key=music%2Flist.m3u");
  assert.equal(tooLarge.status, 413);

  const invalid = buildWorker({
    adapter: stubAdapter({
      async getPlaylistObject() {
        return { bytes: new Uint8Array([0xff, 0xfe]), etag: '"x"' };
      },
    }).adapter,
  });
  const badUtf8 = await call(invalid.handler, "/api/playlist?bucket=test-bucket&key=music%2Flist.m3u");
  assert.equal(badUtf8.status, 415);

  const missing = buildWorker({
    adapter: stubAdapter({
      async getPlaylistObject() {
        throw Object.assign(new Error("gone"), { $metadata: { httpStatusCode: 404 } });
      },
    }).adapter,
  });
  const notFound = await call(missing.handler, "/api/playlist?bucket=test-bucket&key=music%2Flist.m3u");
  assert.equal(notFound.status, 404);
});

test("PUT /api/playlist forwards the condition and never retries a conflict", async () => {
  let attempts = 0;
  const stale = buildWorker({
    adapter: stubAdapter({
      async putPlaylistObject(input) {
        attempts += 1;
        throw Object.assign(new Error("precondition"), {
          $metadata: { httpStatusCode: 412 },
          input,
        });
      },
    }).adapter,
  });
  const conflict = await call(stale.handler, "/api/playlist?bucket=test-bucket&key=music%2Flist.m3u", {
    method: "PUT",
    headers: { "If-Match": '"etag-1"', "Content-Type": "text/plain; charset=utf-8" },
    body: "#EXTM3U\n",
  });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error, "conflict");
  assert.equal(attempts, 1, "a conflict is not retried with a new ETag");

  const race = buildWorker({
    adapter: stubAdapter({
      async putPlaylistObject() {
        throw Object.assign(new Error("conflict"), {
          $metadata: { httpStatusCode: 409 },
          name: "ConditionalRequestConflict",
        });
      },
    }).adapter,
  });
  const raced = await call(race.handler, "/api/playlist?bucket=test-bucket&key=music%2Flist.m3u", {
    method: "PUT",
    headers: { "If-Match": '"etag-1"' },
    body: "#EXTM3U\n",
  });
  assert.equal(raced.status, 409);
  assert.equal((await raced.json()).error, "conflict");

  const savedRun = stubAdapter();
  const { handler } = buildWorker({ adapter: savedRun.adapter });
  const saved = await call(handler, "/api/playlist?bucket=test-bucket&key=music%2Flist.m3u", {
    method: "PUT",
    headers: { "If-Match": '"etag-1"' },
    body: "#EXTM3U\n/music/a.mp3\n",
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { etag: '"etag-2"' });
  assert.equal(savedRun.record.puts[0].ifMatch, '"etag-1"');
});

test("PUT /api/playlist enforces the conditional header, size and UTF-8 rules", async () => {
  const { handler, created } = buildWorker();

  const unconditional = await call(handler, "/api/playlist?bucket=test-bucket&key=music%2Flist.m3u", {
    method: "PUT",
    body: "#EXTM3U\n",
  });
  assert.equal(unconditional.status, 428);

  const both = await call(handler, "/api/playlist?bucket=test-bucket&key=music%2Flist.m3u", {
    method: "PUT",
    headers: { "If-Match": '"a"', "If-None-Match": "*" },
    body: "#EXTM3U\n",
  });
  assert.equal(both.status, 400);

  for (const headers of [
    { "If-Match": "*" },
    { "If-Match": "etag-without-quotes" },
    { "If-Match": '"a" "b"' },
    { "If-None-Match": "anything-else" },
  ]) {
    const rejected = await call(handler, "/api/playlist?bucket=test-bucket&key=music%2Flist.m3u", {
      method: "PUT",
      headers,
      body: "#EXTM3U\n",
    });
    assert.equal(rejected.status, 400, JSON.stringify(headers));
  }

  const oversized = await call(handler, "/api/playlist?bucket=test-bucket&key=music%2Flist.m3u", {
    method: "PUT",
    headers: { "If-Match": '"a"' },
    body: new Uint8Array(65537),
  });
  assert.equal(oversized.status, 413);

  // A chunked body has no Content-Length to check, so the reader itself must
  // stop at the ceiling instead of buffering the whole request.
  const chunked = await handler.fetch(
    new Request("https://app.example.com/api/playlist?bucket=test-bucket&key=music%2Flist.m3u", {
      method: "PUT",
      headers: { "If-Match": '"a"' },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(65537));
          controller.close();
        },
      }),
      duplex: "half",
    }),
    baseEnv(),
    { waitUntil: () => {} },
  );
  assert.equal(chunked.status, 413);

  const invalid = await call(handler, "/api/playlist?bucket=test-bucket&key=music%2Flist.m3u", {
    method: "PUT",
    headers: { "If-Match": '"a"' },
    body: new Uint8Array([0xff]),
  });
  assert.equal(invalid.status, 415);

  const empty = await call(handler, "/api/playlist?bucket=test-bucket&key=music%2Flist.m3u", {
    method: "PUT",
    headers: { "If-Match": '"a"' },
    body: "",
  });
  assert.equal(empty.status, 400, "a save must not erase a playlist");

  const nonPlaylist = await call(handler, "/api/playlist?bucket=test-bucket&key=music%2Fa.mp3", {
    method: "PUT",
    headers: { "If-Match": '"a"' },
    body: "#EXTM3U\n",
  });
  assert.equal(nonPlaylist.status, 415);

  assert.equal(created.count, 0, "validation rejects before any adapter is built");
});

test("a concurrent create with If-None-Match maps 412 to a conflict without a retry", async () => {
  let attempts = 0;
  const { handler } = buildWorker({
    adapter: stubAdapter({
      async putPlaylistObject() {
        attempts += 1;
        throw Object.assign(new Error("precondition"), { $metadata: { httpStatusCode: 412 } });
      },
    }).adapter,
  });

  const response = await call(handler, "/api/playlist?bucket=test-bucket&key=music%2Fnew.m3u", {
    method: "PUT",
    headers: { "If-None-Match": "*" },
    body: "#EXTM3U\n",
  });

  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "conflict");
  assert.equal(attempts, 1);
});

test("PUT /api/playlist passes If-None-Match through for a create", async () => {
  const { adapter, record } = stubAdapter();
  const { handler } = buildWorker({ adapter });

  const response = await call(handler, "/api/playlist?bucket=test-bucket&key=music%2Fnew.m3u", {
    method: "PUT",
    headers: { "If-None-Match": "*" },
    body: "#EXTM3U\n",
  });

  assert.equal(response.status, 200);
  assert.equal(record.puts.length, 1);
  assert.equal(record.puts[0].ifNoneMatch, "*");
  assert.equal(record.puts[0].body, "#EXTM3U\n");
  assert.equal(record.puts[0].contentType, "text/plain; charset=utf-8");
});
