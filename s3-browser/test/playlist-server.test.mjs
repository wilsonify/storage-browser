import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAppServer } from "../server.mjs";
import { OperationStore } from "../operations-store.mjs";

process.env.S3_BROWSER_NO_OPEN = "1";

function makeOps() {
  const record = { gets: [], puts: [] };
  const ops = {
    record,
    playlist: { bytes: Buffer.from("#EXTM3U\r\n/music/a.mp3\r\n"), etag: '"etag-1"' },
    playlistError: null,
    async listBuckets() {
      return [{ name: "bucket-1" }];
    },
    async listObjects() {
      return { folders: [], files: [], isTruncated: false };
    },
    async getPlaylistObject(bucket, key, maxBytes) {
      record.gets.push({ bucket, key, maxBytes });
      if (this.playlistError) throw this.playlistError;
      return this.playlist;
    },
    async putPlaylistObject(input) {
      record.puts.push(input);
      if (this.putError) throw this.putError;
      return { etag: '"etag-2"' };
    },
  };
  return ops;
}

async function startApp({ ops = makeOps(), env = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "s3-browser-playlist-"));
  const store = new OperationStore(join(dir, "operations.json"));
  const worker = {
    kick() {},
    start() {},
    stop() {},
  };

  const app = createAppServer({
    s3ops: ops,
    operationStore: store,
    operationWorker: worker,
    loadIndex: async () => "<html></html>",
    loadAsset: async () => Buffer.from(""),
    env,
    host: "127.0.0.1",
    port: 0,
    exit: () => {},
  });

  const baseUrl = await app.start();
  const close = () => new Promise((resolve) => app.server.close(resolve));
  return { baseUrl, close, ops };
}

test("local /api/config serves the same prefix as the Worker", async (t) => {
  const defaults = await startApp();
  t.after(defaults.close);
  const config = await fetch(`${defaults.baseUrl}/api/config`);
  assert.equal(config.status, 200);
  assert.deepEqual(await config.json(), {
    bucket: "",
    playlistRootPrefix: "music/",
    maxPlaylistBytes: 65536,
  });

  const custom = await startApp({ env: { S3_BROWSER_BUCKET: "bucket-1", PLAYLIST_ROOT_PREFIX: "albums/" } });
  t.after(custom.close);
  assert.deepEqual(await (await fetch(`${custom.baseUrl}/api/config`)).json(), {
    bucket: "bucket-1",
    playlistRootPrefix: "albums/",
    maxPlaylistBytes: 65536,
  });

  const malformed = await startApp({ env: { PLAYLIST_ROOT_PREFIX: "music" } });
  t.after(malformed.close);
  const broken = await fetch(`${malformed.baseUrl}/api/config`);
  assert.equal(broken.status, 503);
  assert.match((await broken.json()).error, /Invalid PLAYLIST_ROOT_PREFIX/);
});

test("local GET /api/playlist returns the bytes and ETag from one read", async (t) => {
  const { baseUrl, close, ops } = await startApp({ env: { PLAYLIST_ROOT_PREFIX: "music/" } });
  t.after(close);

  const response = await fetch(`${baseUrl}/api/playlist?bucket=bucket-1&key=music%2Flist.m3u`);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("etag"), '"etag-1"');
  assert.match(response.headers.get("content-type"), /^text\/plain; charset=utf-8/);
  assert.equal(await response.text(), "#EXTM3U\r\n/music/a.mp3\r\n");
  assert.deepEqual(ops.record.gets, [{ bucket: "bucket-1", key: "music/list.m3u", maxBytes: 65536 }]);

  // Leading slash and backslash are normalized exactly as the Worker adapter
  // normalizes them, so both backends read and write the same object.
  ops.record.gets.length = 0;
  await fetch(`${baseUrl}/api/playlist?bucket=bucket-1&key=%2Fplaylists%2Fslash.m3u`);
  assert.equal(ops.record.gets[0].key, "playlists/slash.m3u");
  ops.record.gets.length = 0;
  await fetch(`${baseUrl}/api/playlist?bucket=bucket-1&key=music%5Clist.m3u`);
  assert.equal(ops.record.gets[0].key, "music/list.m3u");
});

test("local playlist reads reject non-playlists, invalid UTF-8 and oversized objects", async (t) => {
  const { baseUrl, close, ops } = await startApp();
  t.after(close);

  assert.equal((await fetch(`${baseUrl}/api/playlist?bucket=bucket-1&key=music%2Fa.mp3`)).status, 415);
  assert.equal((await fetch(`${baseUrl}/api/playlist?bucket=bucket-1&key=music%2F..%2Fevil.m3u`)).status, 400);
  assert.equal((await fetch(`${baseUrl}/api/playlist?bucket=..&key=music%2Flist.m3u`)).status, 400);

  ops.playlist = { bytes: Buffer.from([0xff]), etag: '"x"' };
  assert.equal((await fetch(`${baseUrl}/api/playlist?bucket=bucket-1&key=music%2Flist.m3u`)).status, 415);

  ops.playlistError = Object.assign(new Error("Playlists are limited to 65536 bytes."), {
    name: "PayloadTooLargeError",
  });
  assert.equal((await fetch(`${baseUrl}/api/playlist?bucket=bucket-1&key=music%2Flist.m3u`)).status, 413);
});

test("local PUT /api/playlist forwards the condition and maps stale writes to 409", async (t) => {
  const { baseUrl, close, ops } = await startApp();
  t.after(close);

  const missing = await fetch(`${baseUrl}/api/playlist?bucket=bucket-1&key=music%2Flist.m3u`, {
    method: "PUT",
    body: "#EXTM3U\n",
  });
  assert.equal(missing.status, 428);

  const traversal = await fetch(`${baseUrl}/api/playlist?bucket=bucket-1&key=music%2F..%2Fevil.m3u`, {
    method: "PUT",
    headers: { "If-Match": '"etag-1"' },
    body: "#EXTM3U\n",
  });
  assert.equal(traversal.status, 400);

  const wildcard = await fetch(`${baseUrl}/api/playlist?bucket=bucket-1&key=music%2Flist.m3u`, {
    method: "PUT",
    headers: { "If-Match": "*" },
    body: "#EXTM3U\n",
  });
  assert.equal(wildcard.status, 400, "If-Match * must not bypass optimistic concurrency");

  const empty = await fetch(`${baseUrl}/api/playlist?bucket=bucket-1&key=music%2Flist.m3u`, {
    method: "PUT",
    headers: { "If-Match": '"etag-1"' },
    body: "",
  });
  assert.equal(empty.status, 400, "a save must not erase a playlist");

  const saved = await fetch(`${baseUrl}/api/playlist?bucket=bucket-1&key=music%2Flist.m3u`, {
    method: "PUT",
    headers: { "If-Match": '"etag-1"' },
    body: "#EXTM3U\n/music/b.mp3\n",
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { etag: '"etag-2"' });
  assert.equal(ops.record.puts[0].ifMatch, '"etag-1"');
  assert.equal(ops.record.puts[0].body, "#EXTM3U\n/music/b.mp3\n");

  ops.putError = Object.assign(new Error("precondition"), { $metadata: { httpStatusCode: 412 } });
  ops.record.puts.length = 0;
  const stale = await fetch(`${baseUrl}/api/playlist?bucket=bucket-1&key=music%2Flist.m3u`, {
    method: "PUT",
    headers: { "If-Match": '"etag-1"' },
    body: "#EXTM3U\n",
  });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error, "conflict");
  assert.equal(ops.record.puts.length, 1, "a stale write is not retried");

  ops.putError = Object.assign(new Error("conflict"), {
    $metadata: { httpStatusCode: 409 },
    name: "ConditionalRequestConflict",
  });
  const raced = await fetch(`${baseUrl}/api/playlist?bucket=bucket-1&key=music%2Flist.m3u`, {
    method: "PUT",
    headers: { "If-Match": '"etag-1"' },
    body: "#EXTM3U\n",
  });
  assert.equal(raced.status, 409);
});

test("local PUT /api/playlist creates with If-None-Match and enforces the size ceiling", async (t) => {
  const { baseUrl, close, ops } = await startApp();
  t.after(close);

  const created = await fetch(`${baseUrl}/api/playlist?bucket=bucket-1&key=music%2Fnew.m3u`, {
    method: "PUT",
    headers: { "If-None-Match": "*" },
    body: "#EXTM3U\n",
  });
  assert.equal(created.status, 200);
  assert.equal(ops.record.puts[0].ifNoneMatch, "*");

  ops.putError = Object.assign(new Error("precondition"), { $metadata: { httpStatusCode: 412 } });
  ops.record.puts.length = 0;
  const duplicate = await fetch(`${baseUrl}/api/playlist?bucket=bucket-1&key=music%2Fnew.m3u`, {
    method: "PUT",
    headers: { "If-None-Match": "*" },
    body: "#EXTM3U\n",
  });
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).error, "conflict");
  assert.equal(ops.record.puts.length, 1, "a concurrent create is not retried");

  const oversized = await fetch(`${baseUrl}/api/playlist?bucket=bucket-1&key=music%2Fbig.m3u`, {
    method: "PUT",
    headers: { "If-Match": '"a"' },
    body: new Uint8Array(65537),
  });
  assert.equal(oversized.status, 413);
});
