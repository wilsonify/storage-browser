import test from "node:test";
import assert from "node:assert/strict";

import { BudgetExhaustedError, MissingStorageConfigError } from "../src/s3.mjs";
import { createHandler } from "../src/worker.mjs";
import { authenticate } from "../src/auth.mjs";
import { authenticatedAs, baseEnv, call, createFakePresigner, createMemoryS3, videoObject } from "./helpers.mjs";

const OBJECTS = [
  videoObject("screen/act-1/01-intro.mp4", { size: 2048, modified: "2024-05-01T10:00:00.000Z", userMetadata: { director: "Nina" } }),
  videoObject("screen/act-1/02-theme.webm", { size: 4096, modified: "2024-05-02T10:00:00.000Z", contentType: "video/webm" }),
  videoObject("screen/act-1/notes.txt", { size: 12, contentType: "text/plain" }),
  videoObject("screen/act-2/01-one.mp4", { size: 1024 }),
  videoObject("screen/act-2/secret.mp4", { denied: true }),
];

function build({ objects = OBJECTS, createAdapter, env = baseEnv(), presigner = createFakePresigner(), authenticate: auth, now } = {}) {
  const memory = createMemoryS3({ objects });
  const worker = createHandler({
    createAdapter: createAdapter ?? (() => memory),
    authenticate: auth ?? authenticatedAs(),
    presignerFactory: () => presigner,
    now: now ?? Date.now,
  });
  return { worker, memory, presigner, env };
}

test("/api/health is public, exact, and touches nothing", async () => {
  let called = false;
  const worker = createHandler({
    createAdapter: () => {
      called = true;
      return createMemoryS3({});
    },
    authenticate: async () => {
      called = true;
      return { ok: true };
    },
  });

  const response = await call(worker, "/api/health");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(called, false, "health must not authenticate or reach storage");
});

test("a write method is refused with Allow", async () => {
  const { worker, env } = build();
  const page = await call(worker, "/browse", { env, method: "POST" });
  assert.equal(page.status, 405);
  assert.equal(page.headers.get("allow"), "GET, HEAD");

  const health = await call(worker, "/api/health", { env, method: "POST" });
  assert.equal(health.status, 405);
  assert.equal(health.headers.get("allow"), "GET, HEAD");
});

test("an unknown path is a 404 page", async () => {
  const { worker, env } = build();
  const response = await call(worker, "/nope", { env });
  assert.equal(response.status, 404);
  assert.match(await response.text(), /There is no page at this address/);
});

test("an unauthenticated request is refused before storage is touched", async () => {
  const { worker, memory, env } = build({ authenticate: async () => ({ ok: false, status: 401 }) });
  const response = await call(worker, "/browse", { env });

  assert.equal(response.status, 401);
  assert.equal(response.headers.get("www-authenticate"), "Bearer");
  assert.match(await response.text(), /Sign in through Cloudflare Access/);
  assert.equal(memory.calls.length, 0, "nothing may reach S3 before authentication");
});

test("an unconfigured deployment fails closed with 503", async () => {
  const { worker, env } = build({ authenticate: async () => ({ ok: false, status: 503 }) });
  const response = await call(worker, "/browse", { env });
  assert.equal(response.status, 503);
  assert.match(await response.text(), /Authentication is not configured/);
});

test("an authenticator that throws fails closed with 503", async () => {
  const { worker, env } = build({
    authenticate: async () => {
      throw new Error("JWKS unavailable");
    },
  });
  const response = await call(worker, "/browse", { env });
  assert.equal(response.status, 503);
  assert.match(await response.text(), /Authentication is not available/);
});

test("the real authenticator fails closed when Access is unset", async () => {
  // This is the shipped path: createHandler's default authenticate is auth.mjs.
  const worker = createHandler({
    createAdapter: () => createMemoryS3({ objects: OBJECTS }),
    presignerFactory: () => createFakePresigner(),
  });
  const response = await call(worker, "/browse", {
    env: baseEnv({ ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "" }),
    token: null,
  });
  assert.equal(response.status, 503);
  assert.match(await response.text(), /Authentication is not configured/);
  assert.equal(typeof authenticate, "function");
});

test("static assets are served through the ASSETS binding after authentication", async () => {
  const { worker, env } = build();
  for (const path of ["/styles.css", "/player.js", "/player-state.mjs"]) {
    const response = await call(worker, path, { env });
    assert.equal(response.status, 200, path);
    assert.equal(await response.text(), "/* asset */");
    assert.equal(response.headers.get("cache-control"), "no-store");
  }

  const withoutAssets = await call(worker, "/player.js", { env: baseEnv({ ASSETS: undefined }) });
  assert.equal(withoutAssets.status, 500);
  assert.match(await withoutAssets.text(), /Static assets are not bound/);
});

test("the root page leads with folders and never claims the folder is empty", async () => {
  const { worker, env, presigner } = build();
  const response = await call(worker, "/browse", { env });
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /All videos/);
  assert.match(html, /href="\/browse\?prefix=screen%2F"/);
  assert.match(html, /1 folder\. Open one to see its videos\./);
  assert.match(html, /id="folders-heading">Folders<\/h2>/);
  assert.ok(!/This folder has no videos/.test(html), "a folder list is not an empty folder");
  assert.ok(!/class="empty"/.test(html), "no empty-state box when folders are listed");
  assert.equal(presigner.calls.length, 0, "browsing signs no URLs at all");
});

test("the root path renders the same browse page", async () => {
  const { worker, env } = build();
  const response = await call(worker, "/", { env });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Video Browser/);
});

test("a folder page lists videos, breadcrumbs and the skipped objects", async () => {
  const { worker, env } = build();
  const response = await call(worker, "/browse?prefix=screen%2Fact-1%2F", { env });
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /<title>act-1 · Video Browser<\/title>/);
  assert.match(html, /<li aria-current="page">act-1<\/li>/);
  assert.match(html, /<a href="\/browse">All videos<\/a>/);
  assert.match(html, /class="video" href="\/video\?key=screen%2Fact-1%2F01-intro\.mp4&amp;prefix=screen%2Fact-1%2F"/);
  assert.match(html, /<span class="video-title" title="01-intro\.mp4">01-intro\.mp4<\/span>/);
  assert.match(html, /Not shown: 1 object that is not playable video/);
  assert.match(html, /2024-05-01 10:00:00 UTC/, "the full timestamp is available from the row title");
  assert.match(html, /2\.0 KB/);
  assert.match(html, /id="videos-heading">Videos<\/h2>/);
  assert.match(html, /End of this listing/);
  assert.ok(!/X-Amz-Signature/.test(html), "a browse page stores no signed URL");
  assert.ok(!/<video/.test(html), "a list row does not embed a player");
  assert.ok(!/data-play-key/.test(html), "there is no in-page list player");
});

test("pagination links carry a keyset cursor and a way back to page one", async () => {
  const objects = [];
  for (let index = 1; index <= 10; index += 1) {
    objects.push(videoObject(`mix/${String(index).padStart(2, "0")}.mp4`));
  }
  const { worker, env } = build({ objects, env: baseEnv({ PAGE_SIZE: "6" }) });

  const first = await call(worker, "/browse?prefix=mix%2F", { env });
  const firstHtml = await first.text();
  assert.match(firstHtml, /href="\/browse\?prefix=mix%2F&amp;after=mix%2F06\.mp4"/);
  assert.ok(!/class="first"/.test(firstHtml), "page one has no no-op First page link");

  const second = await call(worker, "/browse?prefix=mix%2F&after=mix%2F06.mp4", { env });
  const secondHtml = await second.text();
  assert.match(secondHtml, /<a class="first" href="\/browse\?prefix=mix%2F">First page<\/a>/);
  assert.match(secondHtml, /End of this listing/);
});

test("pager links keep the filter, sort and order across pages", async () => {
  const objects = [];
  for (let index = 1; index <= 10; index += 1) {
    objects.push(videoObject(`mix/${String(index).padStart(2, "0")}.mp4`));
  }
  const { worker, env } = build({ objects, env: baseEnv({ PAGE_SIZE: "6" }) });

  const firstHtml = await (await call(worker, "/browse?prefix=mix%2F&q=mp4&sort=size&order=desc", { env })).text();
  assert.match(firstHtml, /href="\/browse\?prefix=mix%2F&amp;after=mix%2F06\.mp4&amp;q=mp4&amp;sort=size&amp;order=desc"/);

  const secondHtml = await (
    await call(worker, "/browse?prefix=mix%2F&after=mix%2F06.mp4&q=mp4&sort=size&order=desc", { env })
  ).text();
  assert.match(secondHtml, /<a class="first" href="\/browse\?prefix=mix%2F&amp;q=mp4&amp;sort=size&amp;order=desc">First page<\/a>/);
});

test("the toolbar starts a new listing instead of carrying a cursor", async () => {
  const objects = [];
  for (let index = 1; index <= 10; index += 1) {
    objects.push(videoObject(`mix/${String(index).padStart(2, "0")}.mp4`));
  }
  const { worker, env } = build({ objects, env: baseEnv({ PAGE_SIZE: "6" }) });
  const html = await (await call(worker, "/browse?prefix=mix%2F&after=mix%2F06.mp4&q=mp4&sort=size&order=desc", { env })).text();

  const form = html.match(/<form class="toolbar"[\s\S]*?<\/form>/)?.[0] ?? "";
  assert.ok(form.length > 0, "the toolbar is rendered");
  assert.match(form, /method="get" action="\/browse"/);
  assert.match(form, /name="prefix" value="mix\/"/);
  assert.match(form, /name="q" type="search" value="mp4"/);
  assert.ok(!/name="after"/.test(form), "a new filter or sort must not reuse the old cursor");
  assert.ok(!/name="size"/.test(form), "the page size is not a user-editable field");
});

test("a filter reports matches out of what it examined, and offers to clear", async () => {
  const { worker, env } = build();
  const response = await call(worker, "/browse?prefix=screen%2Fact-2%2F&q=zzz", { env });
  const html = await response.text();

  assert.match(html, /Matched 0 of 2 examined objects for “zzz”/);
  assert.match(html, /No videos matched this filter in the objects examined\./);
  assert.match(html, /<a class="button" href="\/browse\?prefix=screen%2Fact-2%2F">Clear filter<\/a>/);
  // Reset must return to the plain listing of this folder. If this assertion
  // fails with `…&q=zzz`, src/worker.mjs is carrying the filter into resetHref.
  assert.match(html, /<a class="reset" href="\/browse\?prefix=screen%2Fact-2%2F">Reset<\/a>/);
});

test("an in-page sort is labelled as page-scoped", async () => {
  const { worker, env } = build();
  const response = await call(worker, "/browse?prefix=screen%2Fact-1%2F&sort=size&order=desc", { env });
  const html = await response.text();

  assert.match(html, /Sorted by size \(descending\) — within this page \(2 videos\) only, not across the folder/);
  const titles = [...html.matchAll(/class="video-title" title="[^"]*">([^<]+)</g)].map((match) => match[1]);
  assert.deepEqual(titles, ["02-theme.webm", "01-intro.mp4"], "2 KB sorts after 4 KB in descending order");
});

test("empty states name the level instead of a generic message", async () => {
  const folder = build({ objects: [videoObject("empty/notes.txt", { contentType: "text/plain" })] });
  const folderHtml = await (await call(folder.worker, "/browse?prefix=empty%2F", { env: folder.env })).text();
  assert.match(folderHtml, /No videos in this folder\./);
  assert.match(folderHtml, /class="empty"/);

  const bucket = build({ objects: [] });
  const bucketHtml = await (await call(bucket.worker, "/browse", { env: bucket.env })).text();
  assert.match(bucketHtml, /This bucket is empty\./);
});

test("an invalid cursor is a 400 before any storage call", async () => {
  const { worker, memory, env } = build();
  const response = await call(worker, "/browse?prefix=screen%2F&after=other%2Fa.mp4", { env });

  assert.equal(response.status, 400);
  assert.match(await response.text(), /Invalid cursor: outside the requested prefix/);
  assert.equal(memory.calls.length, 0);
});

test("a bucket outside the allow-list is a 400", async () => {
  const { worker, env } = build({
    createAdapter: () => ({
      async listPage() {
        throw new Error("Bucket other is not allowed for this deployment.");
      },
    }),
  });
  const response = await call(worker, "/browse", { env });
  assert.equal(response.status, 400);
});

test("missing storage configuration is a 503 that names what to set", async () => {
  const { worker, env } = build({
    createAdapter: () => ({
      async listPage() {
        throw new MissingStorageConfigError();
      },
    }),
  });
  const response = await call(worker, "/browse", { env });
  assert.equal(response.status, 503);

  const html = await response.text();
  assert.match(html, /Object storage is not configured/);
  assert.match(html, /Set BUCKETS, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY/);
});

test("an exhausted subrequest budget is a 503, not a half page", async () => {
  const { worker, env } = build({
    createAdapter: () => ({
      async listPage() {
        throw new BudgetExhaustedError();
      },
    }),
  });
  const response = await call(worker, "/browse", { env });
  assert.equal(response.status, 503);
  assert.match(await response.text(), /exceeded the per-invocation storage budget/);
});

test("an unexpected storage failure is a 500 that leaks no internals", async () => {
  const { worker, env } = build({
    createAdapter: () => ({
      async listPage() {
        throw new TypeError("something internal broke at /src/s3.mjs:12");
      },
    }),
  });
  const response = await call(worker, "/browse", { env });
  const html = await response.text();

  assert.equal(response.status, 500);
  assert.match(html, /The details are in the Worker log/);
  assert.ok(!html.includes("something internal"), "the error message must not reach the page");
  assert.ok(!html.includes("/src/s3.mjs"), "no stack or path may reach the page");
});

test("an S3 403 on a listing is reported as a denial", async () => {
  const { worker, env } = build({
    createAdapter: () => ({
      async listPage() {
        const error = new Error("AccessDenied");
        error.$metadata = { httpStatusCode: 403 };
        throw error;
      },
    }),
  });
  const response = await call(worker, "/browse", { env });
  assert.equal(response.status, 403);
  assert.match(await response.text(), /S3 denied the request/);
});

test("an S3 404 on a listing is reported as not found", async () => {
  const { worker, env } = build({
    createAdapter: () => ({
      async listPage() {
        const error = new Error("NoSuchBucket");
        error.$metadata = { httpStatusCode: 404 };
        throw error;
      },
    }),
  });
  const response = await call(worker, "/browse", { env });
  assert.equal(response.status, 404);
});

test("a video page mints one playback URL and one download URL", async () => {
  const clock = () => Date.UTC(2026, 11, 2, 15, 0, 0);
  const { worker, env, presigner } = build({ now: clock });
  const response = await call(worker, "/video?key=screen%2Fact-1%2F01-intro.mp4&prefix=screen%2Fact-1%2F", { env });
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /<title>01-intro · Video Browser<\/title>/);
  assert.match(
    html,
    /<video class="player" id="video-player" controls playsinline preload="metadata" aria-label="Player for 01-intro" src="https:\/\/video-browser-test\.s3\.us-east-1\.amazonaws\.com\/screen\/act-1\/01-intro\.mp4\?X-Amz-Signature=fake-1&amp;response-content-type=video%2Fmp4"/,
  );
  assert.match(html, /Download the video<\/a>/);
  assert.match(html, /Video 1 of 2 on this page/);
  assert.match(html, /<details class="panel disclosure">/);
  assert.match(html, /<dt>ETag<\/dt>/);
  assert.match(html, /<dt>User metadata · director<\/dt><dd>Nina<\/dd>/);
  assert.match(html, /No previous video on this page/);
  assert.match(html, /<a rel="next" href="\/video\?key=screen%2Fact-1%2F02-theme\.webm/);
  assert.match(html, /data-next="\/video\?key=screen%2Fact-1%2F02-theme\.webm/);
  assert.match(html, /signed until 2026-12-02 16:00:00 UTC \(60 minutes from now\)/);
  assert.match(html, /data-expires-at="2026-12-02T16:00:00\.000Z"/);
  assert.match(html, /data-expires-label="2026-12-02 16:00:00 UTC"/);

  assert.equal(presigner.calls.length, 2);
  assert.deepEqual(presigner.calls[0], { key: "screen/act-1/01-intro.mp4", expiresIn: 3600, responseContentType: "video/mp4" });
  assert.equal(presigner.calls[0].responseContentDisposition, undefined, "the playback URL is not an attachment");
  assert.deepEqual(presigner.calls[1], {
    key: "screen/act-1/01-intro.mp4",
    expiresIn: 3600,
    responseContentDisposition: 'attachment; filename="01-intro.mp4"',
  });
  assert.equal(presigner.calls[1].responseContentType, undefined, "the download URL does not override the type");
});

test("a WebM video is signed with its own container type", async () => {
  const { worker, env, presigner } = build();
  const html = await (await call(worker, "/video?key=screen%2Fact-1%2F02-theme.webm&prefix=screen%2Fact-1%2F", { env })).text();

  assert.match(html, /response-content-type=video%2Fwebm/);
  assert.equal(presigner.calls[0].responseContentType, "video/webm");
});

test("the last video of a page has no next link and no auto-advance target", async () => {
  const { worker, env } = build();
  const response = await call(worker, "/video?key=screen%2Fact-1%2F02-theme.webm&prefix=screen%2Fact-1%2F", { env });
  const html = await response.text();

  assert.match(html, /Video 2 of 2 on this page/);
  assert.match(html, /<a rel="prev" href="\/video\?key=screen%2Fact-1%2F01-intro\.mp4/);
  assert.match(html, /No next video on this page/);
  assert.match(html, /<video class="player"[^>]*data-auto-advance data-expires-at=/);
  assert.ok(!/data-next=/.test(html));
});

test("a video outside the current page says so instead of inventing a position", async () => {
  const { worker, env } = build();
  const response = await call(worker, "/video?key=screen%2Fact-2%2F01-one.mp4&prefix=screen%2Fact-1%2F", { env });
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /Not part of the current page listing/);
  assert.match(html, /No previous video on this page/);
  assert.match(html, /No next video on this page/);
});

test("a denied object gets a placeholder page with no player and no download", async () => {
  const { worker, env, presigner } = build();
  const response = await call(worker, "/video?key=screen%2Fact-2%2Fsecret.mp4&prefix=screen%2Fact-2%2F", { env });
  const html = await response.text();

  assert.equal(response.status, 403);
  assert.match(html, /could not be read from storage/);
  assert.ok(!/<video/.test(html), "no player for an unreadable object");
  assert.ok(!/Download the video/.test(html));
  assert.match(html, /<dt>Size<\/dt><dd>unavailable<\/dd>/);
  assert.match(html, /<dt>ETag<\/dt><dd>unavailable<\/dd>/);
  assert.match(html, /its position on this page is unknown/);
  assert.equal(presigner.calls.length, 0, "nothing is signed for an object that cannot be read");
});

test("a non-video object is inspectable and downloadable but not played", async () => {
  const { worker, env, presigner } = build();
  const response = await call(worker, "/video?key=screen%2Fact-1%2Fnotes.txt&prefix=screen%2Fact-1%2F", { env });
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /This file is not a video container this page can play/);
  assert.ok(!/<video/.test(html));
  assert.match(html, /Download the video<\/a>/);
  assert.ok(!/response-content-type/.test(html), "no playback URL is signed for a non-video key");
  assert.equal(presigner.calls.length, 1, "only the download is signed");
  assert.equal(presigner.calls[0].responseContentType, undefined);
});

test("a missing object is a 404 page", async () => {
  const { worker, env } = build();
  const response = await call(worker, "/video?key=screen%2Fact-1%2Fgone.mp4", { env });
  assert.equal(response.status, 404);
  assert.match(await response.text(), /Video not found/);
});

test("a traversal attempt in the key never reaches storage", async () => {
  const { worker, memory, env } = build();
  const response = await call(worker, "/video?key=..%2F..%2Fetc%2Fpasswd", { env });

  assert.equal(response.status, 400);
  assert.match(await response.text(), /Invalid key/);
  assert.equal(memory.calls.length, 0);
});

test("leading-slash, encoded-separator, NUL, over-long and bad-prefix keys are 400s before signing", async () => {
  const overlong = "a".repeat(1021) + ".mp4";
  const cases = [
    ["/video?key=%2Fscreen%2Fact-1%2F01-intro.mp4&prefix=screen%2Fact-1%2F", /Invalid key/],
    ["/video?key=screen%2F%2E%2E%2Fsecret.mp4&prefix=screen%2F", /Invalid key/],
    ["/video?key=screen%2Fact-1%2F01-intro.mp4%00&prefix=screen%2Fact-1%2F", /Invalid key/],
    [`/video?key=${encodeURIComponent(overlong)}&prefix=`, /too long/],
    ["/video?key=screen%2Fact-1%2F01-intro.mp4&prefix=..%2F", /Invalid key/],
  ];

  for (const [path, pattern] of cases) {
    const presigner = createFakePresigner();
    const { worker, env, memory } = build({ presigner });
    const response = await call(worker, path, { env });
    assert.equal(response.status, 400, `${path} must be a 400`);
    assert.match(await response.text(), pattern, path);
    assert.equal(presigner.calls.length, 0, `${path} must not sign`);
    assert.equal(memory.calls.length, 0, `${path} must not reach storage`);
  }
});

test("the real authenticator refuses a malformed token with 401 and WWW-Authenticate", async () => {
  let storageTouched = false;
  const worker = createHandler({
    createAdapter: () => {
      storageTouched = true;
      return createMemoryS3({ objects: OBJECTS });
    },
    presignerFactory: () => createFakePresigner(),
  });

  const response = await call(worker, "/browse", { env: baseEnv(), token: "not-a-jwt" });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("www-authenticate"), "Bearer");
  assert.match(await response.text(), /Sign in through Cloudflare Access/);
  assert.equal(storageTouched, false, "nothing may reach S3 before authentication");
});

test("an expired token is a 401 with WWW-Authenticate", async () => {
  const { worker, env, memory } = build({ authenticate: async () => ({ ok: false, status: 401, reason: "expired_token" }) });
  const response = await call(worker, "/browse", { env });

  assert.equal(response.status, 401);
  assert.equal(response.headers.get("www-authenticate"), "Bearer");
  assert.equal(memory.calls.length, 0);
});

test("previous and next follow the page's sorted order", async () => {
  const objects = [];
  for (let index = 1; index <= 5; index += 1) {
    objects.push(videoObject(`mix/${String(index).padStart(2, "0")}.mp4`, { size: index * 1024 }));
  }
  const { worker, env } = build({ objects });
  const html = await (await call(worker, "/video?key=mix%2F03.mp4&prefix=mix%2F&sort=size&order=desc", { env })).text();

  assert.match(html, /Video 3 of 5 on this page/);
  assert.match(html, /<a rel="prev" href="\/video\?key=mix%2F04\.mp4&amp;prefix=mix%2F&amp;sort=size&amp;order=desc">Previous video<\/a>/);
  assert.match(html, /<a rel="next" href="\/video\?key=mix%2F02\.mp4&amp;prefix=mix%2F&amp;sort=size&amp;order=desc">Next video<\/a>/);
  assert.match(html, /data-next="\/video\?key=mix%2F02\.mp4&amp;prefix=mix%2F&amp;sort=size&amp;order=desc"/);
});

test("a video page without a key is a 400", async () => {
  const { worker, env } = build();
  const response = await call(worker, "/video", { env });
  assert.equal(response.status, 400);
});

test("a page boundary offers the next page with the filter and sort preserved", async () => {
  const objects = [];
  for (let index = 1; index <= 15; index += 1) {
    objects.push(videoObject(`mix/${String(index).padStart(2, "0")}.mp4`));
  }
  const { worker, env } = build({ objects, env: baseEnv({ PAGE_SIZE: "12" }) });
  const html = await (
    await call(worker, "/video?key=mix%2F12.mp4&prefix=mix%2F&q=mp4&sort=size&order=desc", { env })
  ).text();

  assert.match(html, /Video 12 of 12 on this page/);
  const continueHref = html.match(/<a rel="next" href="([^"]+)">Continue to the next page<\/a>/)?.[1];
  assert.ok(continueHref, "the boundary video links to the next page");
  assert.match(continueHref, /^\/browse\?prefix=mix%2F&amp;after=mix%2F12\.mp4&amp;q=mp4&amp;sort=size&amp;order=desc&amp;size=12$/);
  assert.match(html, new RegExp(`data-next="${continueHref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`), "auto-advance uses the same link");

  const middle = await (await call(worker, "/video?key=mix%2F05.mp4&prefix=mix%2F", { env })).text();
  assert.ok(!/Continue to the next page/.test(middle), "a page with a next video does not need a boundary link");
});

test("the first video of a later page keeps its cursor and has no previous video", async () => {
  const objects = [];
  for (let index = 1; index <= 15; index += 1) {
    objects.push(videoObject(`mix/${String(index).padStart(2, "0")}.mp4`));
  }
  const { worker, env } = build({ objects, env: baseEnv({ PAGE_SIZE: "12" }) });
  const html = await (await call(worker, "/video?key=mix%2F13.mp4&prefix=mix%2F&after=mix%2F12.mp4", { env })).text();

  assert.match(html, /Video 1 of 3 on this page/);
  assert.match(html, /No previous video on this page/);
  assert.match(html, /<a rel="next" href="\/video\?key=mix%2F14\.mp4&amp;prefix=mix%2F&amp;after=mix%2F12\.mp4&amp;size=12">Next video<\/a>/);
  assert.match(html, /<a class="video-back" href="\/browse\?prefix=mix%2F&amp;after=mix%2F12\.mp4&amp;size=12">Back to the folder<\/a>/);
});

test("the last video of the last page has neither a next video nor a continue link", async () => {
  const objects = [];
  for (let index = 1; index <= 15; index += 1) {
    objects.push(videoObject(`mix/${String(index).padStart(2, "0")}.mp4`));
  }
  const { worker, env } = build({ objects, env: baseEnv({ PAGE_SIZE: "12" }) });
  const html = await (await call(worker, "/video?key=mix%2F15.mp4&prefix=mix%2F&after=mix%2F12.mp4", { env })).text();

  assert.match(html, /Video 3 of 3 on this page/);
  assert.match(html, /No next video on this page/);
  assert.ok(!/Continue to the next page/.test(html));
  assert.ok(!/data-next=/.test(html));
});

test("a video page makes exactly one HEAD and no object GET", async () => {
  const { worker, env, memory } = build();

  const start = memory.calls.length;
  await call(worker, "/video?key=screen%2Fact-1%2F01-intro.mp4&prefix=screen%2Fact-1%2F", { env });
  const calls = memory.calls.slice(start);

  assert.equal(calls.filter((entry) => entry.type === "headObject").length, 1, "exactly one HEAD per video page");
  assert.ok(calls.every((entry) => entry.type === "headObject" || entry.type === "listPage"), JSON.stringify(calls));
});

test("a browse page makes no per-object call", async () => {
  const { worker, env, memory } = build();
  const start = memory.calls.length;
  await call(worker, "/browse?prefix=screen%2Fact-1%2F", { env });
  const calls = memory.calls.slice(start);

  assert.deepEqual(calls.filter((entry) => entry.type === "headObject"), [], "a listing must not HEAD each video");
  assert.ok(calls.every((entry) => entry.type === "listPage"), JSON.stringify(calls));
});

test("the presign TTL is clamped and the page states the instant it minted", async () => {
  const presigner = createFakePresigner();
  const clock = () => Date.UTC(2026, 11, 2, 15, 0, 0);
  const env = baseEnv({ PRESIGN_TTL_SECONDS: "120" });
  const { worker } = build({ env, presigner, now: clock });
  const html = await (await call(worker, "/video?key=screen%2Fact-1%2F01-intro.mp4", { env })).text();

  assert.match(html, /signed until 2026-12-02 15:02:00 UTC \(2 minutes from now\)/);
  assert.match(html, /data-expires-at="2026-12-02T15:02:00\.000Z"/);
  assert.equal(presigner.calls[0].expiresIn, 120);
});

test("the default expiry is stated as one hour from the handler clock", async () => {
  const clock = () => Date.UTC(2026, 11, 2, 15, 0, 0);
  const env = baseEnv();
  const { worker } = build({ env, now: clock });
  const html = await (await call(worker, "/video?key=screen%2Fact-1%2F02-theme.webm", { env })).text();

  assert.match(html, /signed until 2026-12-02 16:00:00 UTC \(60 minutes from now\)/);
});

test("a logged failure carries no key, URL or signature", async () => {
  const secretKey = "screen/private/secret-cut.mp4";
  const { worker, env } = build({
    createAdapter: () => ({
      async listPage() {
        const error = new Error(`AccessDenied for ${secretKey}?X-Amz-Signature=deadbeef`);
        error.$metadata = { httpStatusCode: 403 };
        throw error;
      },
    }),
  });

  const original = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.map(String).join(" "));
  try {
    const response = await call(worker, "/browse", { env });
    assert.equal(response.status, 403);
  } finally {
    console.error = original;
  }

  assert.equal(logged.length, 1, "one failure is logged once");
  const payload = logged[0].replace(/^video-browser request failed: /, "");
  assert.deepEqual(JSON.parse(payload), { name: "Error", httpStatusCode: 403 });
  assert.ok(!logged[0].includes(secretKey), "the object key must not reach the log");
  assert.ok(!logged[0].includes("X-Amz-Signature"), "a signature must not reach the log");
});

test("every HTML response carries the security headers a signed URL needs", async () => {
  const { worker, env } = build();
  const response = await call(worker, "/browse", { env });

  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
});

test("HEAD works for pages and assets", async () => {
  const { worker, env } = build();
  const page = await call(worker, "/browse", { env, method: "HEAD" });
  assert.equal(page.status, 200);
  const asset = await call(worker, "/styles.css", { env, method: "HEAD" });
  assert.equal(asset.status, 200);
});

test("a listing with an unknown timestamp still renders", async () => {
  const objects = [videoObject("mix/01.mp4", { modified: null, size: 0 })];
  const { worker, env } = build({ objects });
  const html = await (await call(worker, "/browse?prefix=mix%2F", { env })).text();

  assert.match(html, /unavailable/, "a missing timestamp is labelled, not blank");
  assert.match(html, /0 B/);
});

test("an unreadable object page has no player but still links back", async () => {
  const { worker, env } = build();
  const html = await (await call(worker, "/video?key=screen%2Fact-2%2Fsecret.mp4&prefix=screen%2Fact-2%2F", { env })).text();
  assert.match(html, /Back to the folder/);
  assert.match(html, /<a href="\/browse">All videos<\/a>/);
  assert.match(html, /<a href="\/browse\?prefix=screen%2F">screen<\/a>/);
});

/* ------------------------------------------------ two buckets, one Worker --- */

const TELE_BUCKET = "tele-bucket";
const MOV_BUCKET = "mov-bucket";

const TELE_OBJECTS = [
  videoObject("screen/act-1/01-tele.mp4", { size: 2048 }),
  videoObject("screen/act-1/02-tele.webm", { size: 4096 }),
];
const MOV_OBJECTS = [
  videoObject("screen/act-1/01-mov.mp4", { size: 512 }),
  videoObject("films/only-in-mov.mp4", { size: 999 }),
];

function mergedEnv(overrides = {}) {
  return baseEnv({
    BUCKETS: `tele=${TELE_BUCKET},mov=${MOV_BUCKET}`,
    DEFAULT_BUCKET_ALIAS: "tele",
    ...overrides,
  });
}

/**
 * A two-bucket deployment: the adapter routes on the bucket name it is given and
 * the ledger records every call, so a test can prove which bucket was touched.
 */
function buildMerged({ now = Date.now, env = mergedEnv(), buckets } = {}) {
  const tele = createMemoryS3({ objects: TELE_OBJECTS });
  const mov = createMemoryS3({ objects: MOV_OBJECTS });
  const ledger = [];
  const presigners = new Map();

  const pick = (bucket) => (bucket === MOV_BUCKET ? mov : tele);
  const worker = createHandler({
    createAdapter: () => ({
      async listPage(args) {
        ledger.push({ type: "listPage", bucket: args.bucket });
        return pick(args.bucket).listPage(args);
      },
      async headObject(bucket, key, budget) {
        ledger.push({ type: "headObject", bucket });
        return pick(bucket).headObject(bucket, key, budget);
      },
    }),
    authenticate: authenticatedAs(),
    presignerFactory: (_env, bucket) => {
      if (!presigners.has(bucket)) presigners.set(bucket, createFakePresigner(bucket));
      return presigners.get(bucket);
    },
    now,
  });

  // `buckets` is accepted only so a caller can hand in a broken map to the same
  // harness; it is otherwise unused.
  void buckets;
  return { worker, env, ledger, presigners };
}

const signedBucket = (presigners, bucket) => presigners.get(bucket)?.bucket ?? null;

test("the bare URL lists only the default bucket", async () => {
  const { worker, env, ledger } = buildMerged();
  const html = await (await call(worker, "/browse?prefix=screen%2Fact-1%2F", { env })).text();

  assert.match(html, /01-tele\.mp4/);
  assert.match(html, /02-tele\.webm/);
  assert.ok(!/only-in-mov|01-mov\.mp4/.test(html), "the other bucket's objects must not appear");
  assert.deepEqual([...new Set(ledger.map((entry) => entry.bucket))], [TELE_BUCKET]);
  assert.match(html, /<p class="bucket-scope">Bucket: <strong>Tele<\/strong><\/p>/);
  assert.ok(!html.includes(TELE_BUCKET), "the bucket name itself is never rendered");
});

test("the switcher offers both buckets and marks the current one", async () => {
  const { worker, env } = buildMerged();
  const html = await (await call(worker, "/browse", { env })).text();

  assert.match(html, /<nav class="bucket-switch" aria-label="Buckets">/);
  assert.match(html, /<a class="bucket" href="\/browse" aria-current="page">Tele<\/a>/);
  assert.match(html, /<a class="bucket" href="\/browse\?b=mov">Mov<\/a>/);
});

test("a folder page switches bucket without losing the folder", async () => {
  const { worker, env } = buildMerged();
  const html = await (await call(worker, "/browse?prefix=screen%2Fact-1%2F&sort=size", { env })).text();

  assert.match(html, /<a class="bucket" href="\/browse\?prefix=screen%2Fact-1%2F&amp;sort=size" aria-current="page">Tele<\/a>/);
  assert.match(html, /<a class="bucket" href="\/browse\?b=mov&amp;prefix=screen%2Fact-1%2F&amp;sort=size">Mov<\/a>/);
});

test("switching bucket starts a new listing instead of reusing the cursor", async () => {
  const { worker, env } = buildMerged();
  const html = await (await call(worker, "/browse?b=mov&after=screen%2Fact-1%2F01-mov.mp4", { env })).text();

  const trim = html.match(/<a class="bucket" href="([^"]+)" aria-current="page">Mov<\/a>/)?.[1];
  assert.equal(trim, "/browse?b=mov", "the current bucket link drops the cursor too");
  assert.match(html, /<a class="bucket" href="\/browse">Tele<\/a>/, "the other bucket link carries no cursor at all");
});

test("?b=mov lists only the mov bucket and keeps the alias in every link", async () => {
  const { worker, env, ledger } = buildMerged();
  const html = await (await call(worker, "/browse?b=mov&prefix=screen%2Fact-1%2F", { env })).text();

  assert.match(html, /01-mov\.mp4/);
  assert.ok(!/01-tele|02-tele/.test(html), "the default bucket's objects must not appear");
  assert.deepEqual([...new Set(ledger.map((entry) => entry.bucket))], [MOV_BUCKET]);
  assert.match(html, /<p class="bucket-scope">Bucket: <strong>Mov<\/strong><\/p>/);
  assert.match(html, /name="b" value="mov"/, "the toolbar carries the alias forward");
  assert.match(html, /class="video" href="\/video\?key=screen%2Fact-1%2F01-mov\.mp4&amp;b=mov&amp;prefix=screen%2Fact-1%2F"/);
  assert.match(html, /<a class="bucket" href="\/browse\?b=mov&amp;prefix=screen%2Fact-1%2F" aria-current="page">Mov<\/a>/);
  assert.ok(!html.includes(MOV_BUCKET));
});

test("the toolbar carries no alias for the default bucket", async () => {
  const { worker, env } = buildMerged();
  const html = await (await call(worker, "/browse?prefix=screen%2Fact-1%2F", { env })).text();
  const form = html.match(/<form class="toolbar"[\s\S]*?<\/form>/)?.[0] ?? "";

  assert.ok(form.length > 0);
  assert.ok(!/name="b"/.test(form), "a default-bucket form writes no alias");
  assert.match(form, /name="prefix" value="screen\/act-1\/"/);
});

test("an unknown bucket alias is a 400 before storage is touched", async () => {
  const { worker, env, ledger, presigners } = buildMerged();

  for (const path of ["/browse?b=nope", "/video?key=screen%2Fact-1%2F01-tele.mp4&b=nope", "/browse?b=MOV", "/browse?b=mov/evil"]) {
    const response = await call(worker, path, { env });
    assert.equal(response.status, 400, path);
    assert.match(await response.text(), /Invalid bucket/, path);
  }

  assert.equal(ledger.length, 0, "no listing and no HEAD may run for an unknown alias");
  assert.equal(presigners.size, 0, "nothing may be signed for an unknown alias");
});

test("each broken bucket map fails closed with a 503 before any storage call", async () => {
  const cases = [
    ["an alias listed twice", { BUCKETS: `tele=${TELE_BUCKET},tele=${MOV_BUCKET}` }],
    ["a bucket listed twice", { BUCKETS: `tele=${TELE_BUCKET},mov=${TELE_BUCKET}` }],
    ["an empty alias", { BUCKETS: `=${TELE_BUCKET},mov=${MOV_BUCKET}` }],
    ["an empty bucket name", { BUCKETS: `tele=,mov=${MOV_BUCKET}` }],
    ["an empty entry", { BUCKETS: `tele=${TELE_BUCKET},,mov=${MOV_BUCKET}` }],
    ["an unparseable bucket name", { BUCKETS: `tele=Bad-Bucket,mov=${MOV_BUCKET}` }],
    ["a default alias that is not listed", { BUCKETS: `tele=${TELE_BUCKET}`, DEFAULT_BUCKET_ALIAS: "mov" }],
  ];

  for (const [label, overrides] of cases) {
    const { worker, ledger, presigners } = buildMerged();
    const page = await call(worker, "/browse", { env: mergedEnv(overrides) });
    const video = await call(worker, "/video?key=screen%2Fact-1%2F01-tele.mp4", { env: mergedEnv(overrides) });

    assert.equal(page.status, 503, label);
    assert.equal(video.status, 503, `${label}: the video route fails closed too`);

    const html = await page.text();
    assert.match(html, /The bucket configuration for this deployment is not valid/, label);
    assert.match(html, /Set BUCKETS to a list of alias=bucket pairs/, label);
    assert.ok(!html.includes(TELE_BUCKET), `${label}: the page must not echo a bucket name`);
    assert.ok(!html.includes(MOV_BUCKET), `${label}: the page must not echo a bucket name`);
    assert.equal(ledger.length, 0, `${label}: no S3 client call may run`);
    assert.equal(presigners.size, 0, `${label}: nothing may be signed`);
  }
});

test("a mov video page signs for the mov bucket only", async () => {
  const clock = () => Date.UTC(2026, 11, 2, 15, 0, 0);
  const { worker, env, ledger, presigners } = buildMerged({ now: clock });
  const response = await call(worker, "/video?key=screen%2Fact-1%2F01-mov.mp4&b=mov&prefix=screen%2Fact-1%2F", { env });
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /src="https:\/\/mov-bucket\.s3\.us-east-1\.amazonaws\.com\/screen\/act-1\/01-mov\.mp4\?X-Amz-Signature=fake-1/);
  assert.deepEqual([...new Set(ledger.map((entry) => entry.bucket))], [MOV_BUCKET]);
  assert.deepEqual([...presigners.keys()], [MOV_BUCKET]);
  assert.equal(signedBucket(presigners, MOV_BUCKET), MOV_BUCKET);
  assert.match(html, /<a class="video-back" href="\/browse\?b=mov&amp;prefix=screen%2Fact-1%2F">Back to the folder<\/a>/);
  assert.match(html, /Video 1 of 1 on this page/, "the mov folder holds one video, not the tele two");
  assert.ok(!/data-next=/.test(html), "the only video of the bucket folder has no next target");
});

test("a tele video page signs for the tele bucket and writes no alias", async () => {
  const { worker, env, presigners } = buildMerged();
  const html = await (await call(worker, "/video?key=screen%2Fact-1%2F01-tele.mp4&prefix=screen%2Fact-1%2F", { env })).text();

  assert.match(html, /src="https:\/\/tele-bucket\.s3\.us-east-1\.amazonaws\.com\//);
  assert.deepEqual([...presigners.keys()], [TELE_BUCKET]);
  assert.match(html, /<a class="video-back" href="\/browse\?prefix=screen%2Fact-1%2F">Back to the folder<\/a>/);
  assert.ok(!/b=tele/.test(html), "the default alias is never written into a link");
});

test("previous and next stay inside the selected bucket", async () => {
  const { worker, env } = buildMerged();
  const html = await (await call(worker, "/video?key=screen%2Fact-1%2F01-mov.mp4&b=mov&prefix=screen%2Fact-1%2F", { env })).text();

  assert.match(html, /Video 1 of 1 on this page/, "the sibling list is the mov folder, not the tele one");
  assert.ok(!/01-tele|02-tele/.test(html));
  assert.ok(!/data-next="\/video\?key=screen%2Fact-1%2F02-tele/.test(html));
});

test("a mov-only key on a tele page is 404 and never signed", async () => {
  const { worker, env, presigners } = buildMerged();
  const response = await call(worker, "/video?key=films%2Fonly-in-mov.mp4", { env });

  assert.equal(response.status, 404);
  assert.match(await response.text(), /Video not found/);
  assert.equal(presigners.size, 0, "a missing object is never signed");
});

test("/api/health never names a bucket, a region or a credential", async () => {
  const { worker, env } = buildMerged();
  const response = await call(worker, "/api/health", { env });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(body), { ok: true });
  for (const secret of [TELE_BUCKET, MOV_BUCKET, "us-east-1", env.AWS_ACCESS_KEY_ID, env.AWS_SECRET_ACCESS_KEY]) {
    assert.ok(!body.includes(secret), `health must not leak ${secret}`);
  }
});
