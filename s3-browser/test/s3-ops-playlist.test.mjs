import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";

import { AwsS3Ops } from "../s3-ops.mjs";

class FakeClient {
  constructor(handlers = {}) {
    this.handlers = handlers;
    this.calls = [];
  }

  async send(command) {
    const type = command.constructor.name;
    this.calls.push({ type, input: command.input });
    const handler = this.handlers[type];
    return handler ? handler(command.input, this.calls.length - 1) : {};
  }
}

test("the local adapter reads playlist bytes and ETag from one GetObject", async () => {
  const client = new FakeClient({
    GetObjectCommand: () => ({
      Body: Readable.from([Buffer.from("#EXTM3U\n"), Buffer.from("/music/a.mp3\n")]),
      ETag: '"v1"',
      LastModified: new Date("2026-01-02T03:04:05Z"),
    }),
  });

  const object = await new AwsS3Ops(client).getPlaylistObject("b1", "music/list.m3u", 65536);

  assert.equal(object.bytes.toString(), "#EXTM3U\n/music/a.mp3\n");
  assert.equal(object.etag, '"v1"');
  assert.equal(object.lastModified, "2026-01-02T03:04:05.000Z");
  assert.deepEqual(client.calls.map((call) => call.type), ["GetObjectCommand"]);
});

test("the local adapter refuses oversized playlists by declared length and streamed bytes", async () => {
  const declared = new AwsS3Ops(new FakeClient({
    GetObjectCommand: () => ({ Body: Readable.from([Buffer.from("x")]), ContentLength: 70000 }),
  }));
  await assert.rejects(
    () => declared.getPlaylistObject("b1", "music/list.m3u", 65536),
    (error) => error.name === "PayloadTooLargeError",
  );

  const streamed = new AwsS3Ops(new FakeClient({
    GetObjectCommand: () => ({ Body: Readable.from([Buffer.alloc(65537, 0x61)]) }),
  }));
  await assert.rejects(
    () => streamed.getPlaylistObject("b1", "music/list.m3u", 65536),
    /limited to 65536 bytes/,
  );
});

test("the local adapter passes conditional write headers through", async () => {
  const client = new FakeClient({ PutObjectCommand: () => ({ ETag: '"v2"' }) });
  const ops = new AwsS3Ops(client);

  const saved = await ops.putPlaylistObject({
    bucket: "b1",
    key: "music/list.m3u",
    body: "#EXTM3U\n",
    ifMatch: '"v1"',
  });
  assert.equal(saved.etag, '"v2"');
  assert.equal(client.calls[0].input.IfMatch, '"v1"');
  assert.equal(client.calls[0].input.IfNoneMatch, undefined);

  await ops.putPlaylistObject({ bucket: "b1", key: "music/new.m3u", body: "#EXTM3U\n", ifNoneMatch: "*" });
  assert.equal(client.calls[1].input.IfMatch, undefined);
  assert.equal(client.calls[1].input.IfNoneMatch, "*");
});
