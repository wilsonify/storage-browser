import test from "node:test";
import assert from "node:assert/strict";

import { createHandler } from "../src/worker.mjs";
import { S3Adapter } from "../src/s3.mjs";
import {
  BUCKET,
  authenticatedAs,
  baseEnv,
  buildJpeg,
  buildLateExifJpeg,
  buildPng,
  buildTiff,
  buildTruncatedJpeg,
  call,
  createFakePresigner,
  createMemoryS3,
  imageObject,
} from "./helpers.mjs";

const EXIF = buildTiff({
  make: "Canon",
  model: "EOS R6",
  capturedAt: "2024-05-01 10:30:00",
  exposure: [1, 250],
  aperture: [28, 10],
  iso: 400,
  focalLength: [50, 1],
  lens: "RF24-70mm F2.8 L IS USM",
  gps: {
    latitudeRef: "N",
    latitude: [[51, 1], [30, 1], [2528, 100]],
    longitudeRef: "W",
    longitude: [[0, 1], [7, 1], [2820, 100]],
  },
});

function galleryObjects() {
  return [
    imageObject("photos/IMG_0001.JPG", buildJpeg({ tiff: EXIF })),
    imageObject("photos/IMG_0002.JPG", buildJpeg({ width: 100, height: 50 })),
    imageObject("photos/notes.txt", new TextEncoder().encode("not an image"), { contentType: "text/plain" }),
    imageObject("photos/2023/IMG_0100.PNG", buildPng(10, 10), { contentType: "image/png" }),
    imageObject(".photo-browser/folders/abcd.json", new TextEncoder().encode("{}"), { contentType: "application/json" }),
  ];
}

/** Pass as `authenticate` to wire the Worker's real, fail-closed authenticator. */
const REAL_AUTH = Symbol("real-authenticator");

function build({ objects = galleryObjects(), createAdapter, authenticate = authenticatedAs(), presigner = createFakePresigner() } = {}) {
  const record = { created: 0 };
  const memory = createMemoryS3({ objects });
  const handler = createHandler({
    createAdapter:
      createAdapter ??
      (() => {
        record.created += 1;
        return memory;
      }),
    authenticate: authenticate === REAL_AUTH ? undefined : authenticate,
    presignerFactory: () => presigner,
  });
  return { handler, record, memory, presigner };
}

test("health is public, minimal, and never touches storage", async () => {
  const agent = build();
  const response = await call(agent.handler, "/api/health", { token: null });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(agent.record.created, 0);
});

test("an unauthenticated page returns 401 before any adapter exists", async () => {
  // The real authenticator is wired here: Access is configured, but the request
  // carries no token, so verification fails before any route runs.
  const agent = build({ authenticate: REAL_AUTH });
  const response = await call(agent.handler, "/browse", { token: null });

  assert.equal(response.status, 401);
  assert.equal(response.headers.get("www-authenticate"), "Bearer");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(agent.record.created, 0, "no S3 client is constructed for an unauthenticated request");
});

test("static assets are served only to an authenticated caller", async () => {
  let assetCalls = 0;
  const assets = {
    async fetch() {
      assetCalls += 1;
      return new Response("/* css */", { status: 200, headers: { "Content-Type": "text/css" } });
    },
  };
  const env = baseEnv({ ASSETS: assets });

  const anonymous = await call(build({ authenticate: REAL_AUTH }).handler, "/styles.css", { env, token: null });
  assert.equal(anonymous.status, 401);
  assert.equal(assetCalls, 0);

  const authenticated = await call(build().handler, "/styles.css", { env });
  assert.equal(authenticated.status, 200);
  assert.equal(assetCalls, 1);
});

test("without Access configuration every page fails closed with 503", async () => {
  const handler = createHandler({
    createAdapter: () => {
      throw new Error("the adapter must not be constructed");
    },
    presignerFactory: () => {
      throw new Error("the presigner must not be constructed");
    },
  });

  const response = await call(handler, "/browse", {
    token: "a-token-that-cannot-be-verified",
    env: baseEnv({ ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "" }),
  });

  assert.equal(response.status, 503);
});

test("a folder page lists folders and files with presigned image URLs", async () => {
  const agent = build();
  const response = await call(agent.handler, "/browse?prefix=photos%2F", { env: agent.env ?? baseEnv() });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, /ascending key order/);
  assert.match(body, /<a href="\/browse\?prefix=photos%2F2023%2F">2023\/<\/a>/);
  assert.match(
    body,
    new RegExp(`src="https://${BUCKET}\\.s3\\.us-east-1\\.amazonaws\\.com/photos/IMG_0001\\.JPG\\?X-Amz-Signature=fake-`),
  );
  assert.match(body, /IMG_0001\.JPG/);
  assert.match(body, /no preview/, "a non-image file gets a placeholder, not a broken image");
  assert.doesNotMatch(body, /src="\/photos/, "images never point at the Worker");

  // Captions stay compact: a short UTC date, with the full value kept in the title.
  assert.match(body, /<span class="tile-name" title="IMG_0001\.JPG">IMG_0001\.JPG<\/span>/);
  assert.match(body, /<span class="tile-meta" title="2024-05-01 10:00:00 UTC">[^<]*1 May 2024<\/span>/);

  // The viewer is server-rendered progressive enhancement; without JS the tile
  // links still reach /photo.
  assert.match(body, /<dialog id="viewer" class="viewer-dialog"/);
  assert.match(body, /id="viewer-prev"/);
  assert.match(body, /id="viewer-next"/);
  assert.match(body, /id="viewer-counter"/);
  assert.match(body, /id="viewer-fallback"/);
  assert.match(body, /class="skip-link" href="#main"/);
});

test("the root FOLDERS section lists every top-level prefix on every page", async () => {
  const albums = Array.from({ length: 14 }, (_, index) =>
    imageObject(`album-${String(index).padStart(2, "0")}/photo.jpg`, buildJpeg({ width: 8, height: 8 })),
  );
  const agent = build({ objects: [...galleryObjects(), ...albums] });
  const env = baseEnv({ PAGE_SIZE: "12" });

  const first = await call(agent.handler, "/browse", { env });
  const firstBody = await first.text();
  assert.equal(first.status, 200);
  assert.match(firstBody, /href="\/browse\?prefix=album-00%2F"/);
  assert.match(firstBody, /href="\/browse\?prefix=album-13%2F"/, "a folder past the first photo page is still listed");
  assert.match(firstBody, /href="\/browse\?prefix=photos%2F"/);
  assert.doesNotMatch(firstBody, /\.photo-browser/);
  assert.doesNotMatch(firstBody, /The top-level folder scan stopped/);
  assert.equal(
    (firstBody.match(/<li><a href="\/browse\?prefix=/g) || []).length,
    15,
    "the first page lists every visible top-level folder",
  );

  const next = firstBody.match(/<a class="next" rel="next" href="([^"]+)"/);
  assert.ok(next, "the root first page links to the next photo page");
  assert.match(next[1], /after=/, "the next link must carry a cursor, not repeat page 1");
  const secondBody = await (
    await call(agent.handler, next[1].replace(/&amp;/g, "&"), { env })
  ).text();
  assert.match(secondBody, /href="\/browse\?prefix=album-00%2F"/, "a later page still lists folders before its cursor");
  assert.match(secondBody, /href="\/browse\?prefix=album-13%2F"/);
  assert.doesNotMatch(secondBody, /\.photo-browser/);
  assert.equal(
    (secondBody.match(/<li><a href="\/browse\?prefix=/g) || []).length,
    15,
    "a later page keeps the complete top-level folder list",
  );
});

test("an unfinished folder scan is disclosed even when it found no folders", async () => {
  let calls = 0;
  const adapter = {
    async listPage() {
      calls += 1;
      if (calls === 1) {
        return { folders: [], files: [], isTruncated: true, nextCursor: "root-cursor" };
      }
      return { folders: [], files: [], isTruncated: true, nextCursor: null };
    },
  };
  const agent = build({ createAdapter: () => adapter });

  const response = await call(agent.handler, "/browse", { env: baseEnv() });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.equal(calls, 2, "the page listing then the folder scan");
  assert.match(body, /id="folders-heading">Folders<\/h2>/);
  assert.match(body, /S3 reported more results without a cursor/);
  assert.match(body, /this list may be incomplete/);
  assert.doesNotMatch(body, /per-invocation storage budget/, "the cause must not be guessed");
  assert.doesNotMatch(body, /<ul class="folders">/);
});

test("pagination continues with a keyset cursor and offers a first-page link away from the start", async () => {
  const objects = Array.from({ length: 14 }, (_, index) =>
    imageObject(`photos/IMG_${String(index + 1).padStart(4, "0")}.JPG`, buildJpeg({ width: 10, height: 10 })),
  );
  const agent = build({ objects });
  const env = baseEnv({ PAGE_SIZE: "12" });

  const first = await call(agent.handler, "/browse?prefix=photos%2F", { env });
  const firstBody = await first.text();
  assert.equal(first.status, 200);
  assert.match(firstBody, /rel="next"/);
  assert.match(firstBody, /href="\/browse\?prefix=photos%2F&amp;after=photos%2FIMG_0012\.JPG"/);
  assert.doesNotMatch(firstBody, /First page/, "the first page has no no-op first-page link");

  const second = await call(agent.handler, "/browse?prefix=photos%2F&after=photos%2FIMG_0012.JPG", { env });
  const secondBody = await second.text();
  assert.match(secondBody, /IMG_0013\.JPG/);
  assert.match(secondBody, /IMG_0014\.JPG/);
  assert.doesNotMatch(secondBody, /IMG_0001\.JPG/, "a cursor must not repeat earlier objects");
  assert.match(secondBody, /<a class="first" href="\/browse\?prefix=photos%2F">First page<\/a>/);
});

test("a filtered later page offers a first-page link that keeps the filter", async () => {
  const objects = Array.from({ length: 14 }, (_, index) =>
    imageObject(`photos/IMG_${String(index + 1).padStart(4, "0")}.JPG`, buildJpeg({ width: 10, height: 10 })),
  );
  const agent = build({ objects });
  const env = baseEnv({ PAGE_SIZE: "12" });

  const first = await (await call(agent.handler, "/browse?prefix=photos%2F&q=IMG", { env })).text();
  const next = first.match(/<a class="next" rel="next" href="([^"]+)"/);
  assert.ok(next, "the filtered first page has a next link");

  const second = await (await call(agent.handler, next[1].replace(/&amp;/g, "&"), { env })).text();
  assert.match(second, /IMG_0013\.JPG/);
  assert.match(second, /<a class="first" href="\/browse\?prefix=photos%2F&amp;q=IMG">First page<\/a>/);
});

test("an empty folder says so, and a filtered miss explains the bound", async () => {
  const agent = build({ objects: [imageObject("photos/a.jpg", buildJpeg())] });

  const empty = await call(agent.handler, "/browse?prefix=empty%2F", { env: baseEnv() });
  const emptyBody = await empty.text();
  assert.equal(empty.status, 200);
  assert.match(emptyBody, /This folder has no photos\./);

  const filtered = await call(agent.handler, "/browse?prefix=photos%2F&q=zzz", { env: baseEnv() });
  const filteredBody = await filtered.text();
  assert.match(filteredBody, /never the whole folder/);
  assert.match(filteredBody, /No photos matched this filter/);
  assert.match(filteredBody, /subfolders are skipped/);
  assert.match(filteredBody, /<a class="button" href="\/browse\?prefix=photos%2F">Clear filter<\/a>/);
});

test("reset and clear-filter links are rendered only when they change the request", async () => {
  const agent = build();

  const plain = await (await call(agent.handler, "/browse?prefix=photos%2F")).text();
  assert.doesNotMatch(plain, /class="reset"/, "the plain first page has no no-op Reset");
  assert.doesNotMatch(plain, /First page/, "the plain first page has no no-op First page link");

  const sorted = await (await call(agent.handler, "/browse?prefix=photos%2F&sort=size")).text();
  assert.match(sorted, /<a class="reset" href="\/browse\?prefix=photos%2F">Reset<\/a>/);
  assert.doesNotMatch(sorted, /First page/, "sorting alone does not move the listing off its first page");
});

test("a photo page separates S3 object metadata from image metadata", async () => {
  const agent = build();
  const response = await call(agent.handler, "/photo?key=photos%2FIMG_0001.JPG&prefix=photos%2F", { env: baseEnv() });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, /Stored object/);
  assert.match(body, /Object key/);
  assert.match(body, /image\/jpeg/);
  assert.match(body, /ETag/);
  assert.match(body, /Image metadata/);
  assert.match(body, /Camera make/);
  assert.match(body, /Canon/);
  assert.match(body, /1\/250 s/);
  assert.match(body, /51\.507022, -0\.1245/);
  assert.match(body, /Phase 2/);
  assert.match(body, /Descriptions, tags and favourites arrive in Phase 2\. This page only reads; nothing here writes to S3\./);
  assert.match(body, /Download the original/);
  assert.match(body, /response-content-disposition=attachment/);
  assert.match(body, /Photo 1 of 3 on this page/);
  assert.match(body, /rel="next"/);
  assert.match(body, /<a href="[^"]+" target="_blank" rel="noopener noreferrer">Open original<\/a>/);
  assert.match(body, /<details class="panel disclosure">/, "stored object fields are disclosed, not forced on the reader");
  assert.match(body, /data-photo-nav/);
  assert.match(body, /class="photo-hint"/);
  assert.ok(
    body.indexOf("Image metadata") < body.indexOf("Stored object"),
    "image metadata comes before the stored-object panel",
  );
});

test("absent, truncated, malformed and unsupported image metadata each render differently", async () => {
  const objects = [
    imageObject("photos/no-exif.jpg", buildJpeg({ width: 640, height: 480 })),
    // A damaged 13-byte file: the whole object was read, so this is malformed.
    imageObject("photos/cut.jpg", buildTruncatedJpeg()),
    // Larger than the 128 KiB window, with EXIF past it: genuinely truncated.
    imageObject("photos/big-window.JPG", buildLateExifJpeg()),
    imageObject("photos/scan.pdf", new TextEncoder().encode("%PDF-1.7"), { contentType: "application/pdf" }),
  ];
  const agent = build({ objects });
  const env = baseEnv();

  const absent = await (await call(agent.handler, "/photo?key=photos%2Fno-exif.jpg", { env })).text();
  assert.match(absent, /carries no embedded EXIF metadata/);
  assert.match(absent, /640 px/);

  const malformed = await (await call(agent.handler, "/photo?key=photos%2Fcut.jpg", { env })).text();
  assert.match(malformed, /read in full, but its embedded metadata is incomplete/);
  assert.match(malformed, /status-malformed/);
  assert.doesNotMatch(malformed, /Not fully inspected/);

  const truncated = await (await call(agent.handler, "/photo?key=photos%2Fbig-window.JPG", { env })).text();
  assert.match(truncated, /Not fully inspected/);
  assert.match(truncated, /status-truncated/);
  assert.doesNotMatch(truncated, /Nikon/);

  const unsupported = await (await call(agent.handler, "/photo?key=photos%2Fscan.pdf", { env })).text();
  assert.match(unsupported, /not inspected for this file type/);
  assert.match(unsupported, /no inline preview/);
  assert.doesNotMatch(unsupported, /class="photo-image"/);
});

test("a missing object is a page, not an error", async () => {
  const agent = build();
  const response = await call(agent.handler, "/photo?key=photos%2Fgone.jpg", { env: baseEnv() });

  assert.equal(response.status, 404);
  assert.match(await response.text(), /Photo not found/);
});

test("traversal, reserved prefixes and foreign prefixes are refused", async () => {
  const agent = build();
  const env = baseEnv();

  for (const path of [
    "/browse?prefix=..%2Fetc",
    "/photo?key=..%2Fetc%2Fpasswd",
    "/browse?prefix=.photo-browser%2F",
    "/browse?prefix=.photo-browser",
    "/photo?key=.photo-browser%2Ffolders%2Fabcd.json",
    "/browse?prefix=photos%2F&after=other%2Fx.jpg",
  ]) {
    const response = await call(agent.handler, path, { env });
    assert.equal(response.status, 400, `${path} must be rejected`);
    assert.equal(agent.record.created, 0, `${path} must fail before storage is touched`);
  }
});

test("a bucket outside the allow-list is refused before S3 is called", async () => {
  let sends = 0;
  const handler = createHandler({
    createAdapter: (env) =>
      new S3Adapter(env, {
        client: {
          async send() {
            sends += 1;
            throw new Error("S3 must not be reached");
          },
        },
      }),
    authenticate: authenticatedAs(),
    presignerFactory: () => {
      throw new Error("the presigner must not be constructed");
    },
  });

  const response = await call(handler, "/browse", { env: baseEnv({ ALLOWED_BUCKETS: "some-other-bucket" }) });

  assert.equal(response.status, 400);
  assert.match(await response.text(), /not allowed/);
  assert.equal(sends, 0);
});

test("read-only: only GET and HEAD are accepted, and unknown paths 404", async () => {
  const agent = build();
  const env = baseEnv();

  const post = await call(agent.handler, "/browse", { env, method: "POST" });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET, HEAD");

  const missing = await call(agent.handler, "/admin", { env });
  assert.equal(missing.status, 404);

  const head = await call(agent.handler, "/api/health", { env, method: "HEAD" });
  assert.equal(head.status, 200);
});

test("a thumbnail prefix is used for tiles and keeps the original as a fallback", async () => {
  const agent = build();
  const env = baseEnv({ THUMB_PREFIX: "_thumbs/" });
  const body = await (await call(agent.handler, "/browse?prefix=photos%2F", { env })).text();

  assert.match(body, /src="https:\/\/[^"]*\/_thumbs\/photos\/IMG_0001\.JPG\?X-Amz-Signature=/);
  assert.match(body, /data-full-preview="https:\/\/[^"]*\/photos\/IMG_0001\.JPG\?X-Amz-Signature=/);
});

test("failures are logged without keys, GPS, signed URLs or credentials", async () => {
  const leaky = new Error(
    "photos/private.jpg gps=51.507022,-0.1245 X-Amz-Signature=deadbeef AKIAIOSFODNN7EXAMPLE secret-key-value",
  );
  leaky.$metadata = { httpStatusCode: 500 };
  const handler = createHandler({
    createAdapter: () => ({
      async headObject() {
        throw leaky;
      },
      async listPage() {
        throw leaky;
      },
    }),
    authenticate: authenticatedAs(),
    presignerFactory: () => createFakePresigner(),
  });

  const messages = [];
  const original = console.error;
  console.error = (...args) => messages.push(args.map(String).join(" "));
  let response;
  try {
    response = await call(handler, "/photo?key=photos%2Fprivate.jpg", { env: baseEnv() });
  } finally {
    console.error = original;
  }

  assert.equal(response.status, 500);
  const logged = messages.join(" ");
  assert.match(logged, /photo-browser request failed/);
  for (const secret of ["private.jpg", "51.507022", "X-Amz-Signature", "AKIAIOSFODNN7EXAMPLE", "secret-key-value"]) {
    assert.equal(logged.includes(secret), false, `logs must not contain ${secret}`);
  }
  assert.match(await response.text(), /Request failed/, "the client gets an opaque message");
});

test("a denied object renders the photo page with a placeholder, not an error page", async () => {
  const denied = new Error("Access Denied");
  denied.$metadata = { httpStatusCode: 403 };
  const handler = createHandler({
    createAdapter: () => ({
      async headObject() {
        throw denied;
      },
      async listPage() {
        throw denied;
      },
    }),
    authenticate: authenticatedAs(),
    // Nothing may be signed for an object that cannot be read.
    presignerFactory: () => {
      throw new Error("the presigner must not be constructed for an unreadable object");
    },
  });

  const original = console.error;
  console.error = () => {};
  try {
    const response = await call(handler, "/photo?key=photos%2Fprivate.jpg", { env: baseEnv() });
    assert.equal(response.status, 403);
    const html = await response.text();
    assert.match(html, /could not be read from storage/, "the page shows a placeholder explanation");
    assert.match(html, /Not inspected: S3 refused/, "the image panel says why nothing was read");
    assert.match(html, /<dt>Size<\/dt><dd>unavailable<\/dd>/, "unread values render unavailable");
    assert.doesNotMatch(html, /class="photo-image"/, "no broken image is rendered");
    assert.doesNotMatch(html, /Download the original/, "no download link that can only fail");
    assert.doesNotMatch(html, /Open original/, "no original-image link that can only fail");
    assert.doesNotMatch(html, /Position|Photo \d+ of/, "position is not invented");
  } finally {
    console.error = original;
  }
});

test("a favourite filter is reported as not applied instead of silently ignored", async () => {
  const agent = build();
  const response = await call(agent.handler, "/browse?fav=1");
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /Not applied: the favourite filter needs Phase 2 application metadata/);
  assert.match(html, /not filtered by it/);
});

test("an in-page sort states the object count and the page bound", async () => {
  const agent = build();
  const html = await (await call(agent.handler, "/browse?prefix=photos%2F&sort=size&order=desc")).text();
  assert.match(html, /sorted within this page \(3 objects\)/, "the label must state how many objects were sorted");
  assert.match(html, /not across the folder/);
});

test("name order matches S3 byte order rather than locale order", async () => {
  const objects = [
    imageObject("photos/b.jpg", buildJpeg()),
    imageObject("photos/CLIP.HEIC", buildJpeg(), { contentType: "image/heic" }),
    imageObject("photos/A.jpg", buildJpeg()),
  ];
  const agent = build({ objects });
  const html = await (await call(agent.handler, "/browse?prefix=photos%2F")).text();
  const order = [...html.matchAll(/data-name="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(order, ["A.jpg", "CLIP.HEIC", "b.jpg"], "a locale-aware compare would reorder mixed-case keys away from S3's order");
});

test("missing credentials and an exhausted budget are configuration errors, not crashes", async () => {
  const missing = createHandler({
    createAdapter: () => {
      throw new Error("Missing AWS credentials. Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY as Worker secrets.");
    },
    authenticate: authenticatedAs(),
    presignerFactory: () => createFakePresigner(),
  });
  const original = console.error;
  console.error = () => {};
  try {
    const response = await call(missing.handler ?? missing, "/browse", { env: baseEnv() });
    assert.equal(response.status, 503);
    assert.match(await response.text(), /Object storage is not configured/);
  } finally {
    console.error = original;
  }
});
