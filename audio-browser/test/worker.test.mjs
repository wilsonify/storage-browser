import test from "node:test";
import assert from "node:assert/strict";

import { BudgetExhaustedError, MissingStorageConfigError } from "../src/s3.mjs";
import { parsePresignTtl } from "../src/tracks.mjs";
import { createHandler } from "../src/worker.mjs";
import { authenticate } from "../src/auth.mjs";
import { audioObject, authenticatedAs, baseEnv, call, createFakePresigner, createMemoryS3 } from "./helpers.mjs";

const OBJECTS = [
  audioObject("albums/alpha/01-intro.mp3", { size: 2048, modified: "2024-05-01T10:00:00.000Z", userMetadata: { artist: "Nina" } }),
  audioObject("albums/alpha/02-theme.mp3", { size: 4096, modified: "2024-05-02T10:00:00.000Z" }),
  audioObject("albums/alpha/notes.txt", { size: 12, contentType: "text/plain" }),
  audioObject("albums/beta/01-one.mp3", { size: 1024 }),
  audioObject("albums/beta/secret.mp3", { denied: true }),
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

test("/api/health is public and touches nothing", async () => {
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
  assert.equal(called, false, "health must not authenticate or reach storage");
});

test("an unknown path is a 404 page", async () => {
  const { worker, env } = build();
  const response = await call(worker, "/nope", { env });
  assert.equal(response.status, 404);
  assert.match(await response.text(), /There is no page at this address/);
});

test("a write method is refused with Allow", async () => {
  const { worker, env } = build();
  const response = await call(worker, "/browse", { env, method: "POST" });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET, HEAD");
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
  const response = await call(worker, "/styles.css", { env });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "/* asset */");

  const withoutAssets = await call(worker, "/player.js", { env: baseEnv({ ASSETS: undefined }) });
  assert.equal(withoutAssets.status, 500);
  assert.match(await withoutAssets.text(), /Static assets are not bound/);
});

test("the root page lists folders and states S3's ordering", async () => {
  const { worker, env, presigner } = build();
  const response = await call(worker, "/browse", { env });
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /All tracks/);
  assert.match(html, /href="\/browse\?prefix=albums%2F"/);
  assert.match(html, /S3 lists objects in ascending key order/);
  assert.match(html, /This folder has no MP3 tracks\./);
  assert.match(html, /id="folders-heading">Folders<\/h2>/);
  assert.equal(presigner.calls.length, 0, "browsing signs no URLs at all");
});

test("the root path renders the same browse page", async () => {
  const { worker, env } = build();
  const response = await call(worker, "/", { env });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Audio Browser/);
});

test("a folder page lists tracks, breadcrumbs and the skipped objects", async () => {
  const { worker, env } = build();
  const response = await call(worker, "/browse?prefix=albums%2Falpha%2F", { env });
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /<li aria-current="page">alpha<\/li>/);
  assert.match(html, /<a href="\/browse">All tracks<\/a>/);
  assert.match(html, /class="track" href="\/track\?key=albums%2Falpha%2F01-intro\.mp3&amp;prefix=albums%2Falpha%2F"/);
  assert.match(html, /<span class="track-title" title="01-intro\.mp3">01-intro<\/span>/);
  assert.match(html, /Not shown: 1 object that is not MP3 audio/);
  assert.match(html, /2024-05-01 10:00:00 UTC/, "the full timestamp is available from the row title");
  assert.match(html, /2.0 KB/);
  assert.match(html, /id="tracks-heading">Tracks<\/h2>/);
  assert.match(html, /End of this listing/);
});

test("pagination links carry a keyset cursor and a way back to page one", async () => {
  const objects = [];
  for (let index = 1; index <= 10; index += 1) {
    objects.push(audioObject(`mix/${String(index).padStart(2, "0")}.mp3`));
  }
  const { worker, env } = build({ objects, env: baseEnv({ PAGE_SIZE: "6" }) });

  const first = await call(worker, "/browse?prefix=mix%2F", { env });
  const firstHtml = await first.text();
  assert.match(firstHtml, /href="\/browse\?prefix=mix%2F&amp;after=mix%2F06\.mp3"/);
  assert.ok(!/class="first"/.test(firstHtml), "page one has no no-op First page link");

  const second = await call(worker, "/browse?prefix=mix%2F&after=mix%2F06.mp3", { env });
  const secondHtml = await second.text();
  assert.match(secondHtml, /<a class="first" href="\/browse\?prefix=mix%2F">First page<\/a>/);
  assert.match(secondHtml, /End of this listing/);
});

test("a filter reports matches out of what it examined, and offers to clear", async () => {
  const { worker, env } = build();
  const response = await call(worker, "/browse?prefix=albums%2Fbeta%2F&q=zzz", { env });
  const html = await response.text();

  assert.match(html, /Matched 0 of 2 examined objects for “zzz”/);
  assert.match(html, /No MP3 tracks matched this filter in the objects examined\./);
  assert.match(html, /<a class="button" href="\/browse\?prefix=albums%2Fbeta%2F">Clear filter<\/a>/);
  assert.match(html, /<a class="reset" href="\/browse\?prefix=albums%2Fbeta%2F">Reset<\/a>/);
});

test("an in-page sort is labelled as page-scoped", async () => {
  const { worker, env } = build();
  const response = await call(worker, "/browse?prefix=albums%2Falpha%2F&sort=size&order=desc", { env });
  const html = await response.text();

  assert.match(html, /Sorted by size \(descending\) — within this page \(2 tracks\) only, not across the folder/);
  const titles = [...html.matchAll(/class="track-title" title="[^"]*">([^<]+)</g)].map((match) => match[1]);
  assert.deepEqual(titles, ["02-theme", "01-intro"], "2 KB sorts after 4 KB in descending order");
});

test("an invalid cursor is a 400 before any storage call", async () => {
  const { worker, memory, env } = build();
  const response = await call(worker, "/browse?prefix=albums%2F&after=other%2Fa.mp3", { env });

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
  assert.match(html, /Set AUDIO_BROWSER_BUCKET, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY/);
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

test("a track page mints one stream URL and one download URL", async () => {
  const { worker, env, presigner } = build();
  const response = await call(worker, "/track?key=albums%2Falpha%2F01-intro.mp3&prefix=albums%2Falpha%2F", { env });
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /<audio class="player" controls preload="metadata" src="https:\/\/audio-browser-test\.s3\.us-east-1\.amazonaws\.com\/albums\/alpha\/01-intro\.mp3\?X-Amz-Signature=fake-1&amp;response-content-type=audio%2Fmpeg"/);
  assert.match(html, /Download the track<\/a>/);
  assert.match(html, /response-content-disposition/);
  assert.match(html, /Track 1 of 2 on this page/);
  assert.match(html, /<details class="panel disclosure">/);
  assert.match(html, /<dt>ETag<\/dt>/);
  assert.match(html, /<dt>User metadata · artist<\/dt><dd>Nina<\/dd>/);
  assert.match(html, /No previous track on this page/);
  assert.match(html, /<a rel="next" href="\/track\?key=albums%2Falpha%2F02-theme\.mp3/);
  assert.match(html, /data-next="\/track\?key=albums%2Falpha%2F02-theme\.mp3/);

  assert.equal(presigner.calls.length, 2);
  assert.deepEqual(presigner.calls[0], { key: "albums/alpha/01-intro.mp3", expiresIn: 3600, responseContentType: "audio/mpeg" });
  assert.match(presigner.calls[1].responseContentDisposition, /^attachment; filename="01-intro\.mp3"$/);
});

test("the last track of a page has no next link and no auto-advance target", async () => {
  const { worker, env } = build();
  const response = await call(worker, "/track?key=albums%2Falpha%2F02-theme.mp3&prefix=albums%2Falpha%2F", { env });
  const html = await response.text();

  assert.match(html, /Track 2 of 2 on this page/);
  assert.match(html, /<a rel="prev" href="\/track\?key=albums%2Falpha%2F01-intro\.mp3/);
  assert.match(html, /No next track on this page/);
  assert.match(html, /<audio class="player" controls preload="metadata" src="[^"]+" data-auto-advance>/);
  assert.ok(!/data-next=/.test(html));
});

test("a track outside the current page says so instead of inventing a position", async () => {
  const { worker, env } = build();
  const response = await call(worker, "/track?key=albums%2Fbeta%2F01-one.mp3&prefix=albums%2Falpha%2F", { env });
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /Not part of the current page listing/);
  assert.match(html, /No previous track on this page/);
  assert.match(html, /No next track on this page/);
});

test("a denied object gets a placeholder page with no player and no download", async () => {
  const { worker, env, presigner } = build();
  const response = await call(worker, "/track?key=albums%2Fbeta%2Fsecret.mp3&prefix=albums%2Fbeta%2F", { env });
  const html = await response.text();

  assert.equal(response.status, 403);
  assert.match(html, /could not be read from storage/);
  assert.ok(!/<audio/.test(html), "no player for an unreadable object");
  assert.ok(!/Download the track/.test(html));
  assert.match(html, /<dt>Size<\/dt><dd>unavailable<\/dd>/);
  assert.match(html, /<dt>ETag<\/dt><dd>unavailable<\/dd>/);
  assert.match(html, /its position on this page is unknown/);
  assert.equal(presigner.calls.length, 0, "nothing is signed for an object that cannot be read");
});

test("a non-MP3 object is inspectable and downloadable but not played", async () => {
  const { worker, env, presigner } = build();
  const response = await call(worker, "/track?key=albums%2Falpha%2Fnotes.txt&prefix=albums%2Falpha%2F", { env });
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /This file is not an MP3, so it cannot be played here/);
  assert.ok(!/<audio/.test(html));
  assert.match(html, /Download the track<\/a>/);
  assert.equal(presigner.calls.length, 1, "only the download is signed");
  assert.equal(presigner.calls[0].responseContentType, undefined);
});

test("a missing object is a 404 page", async () => {
  const { worker, env } = build();
  const response = await call(worker, "/track?key=albums%2Falpha%2Fgone.mp3", { env });
  assert.equal(response.status, 404);
  assert.match(await response.text(), /Track not found/);
});

test("a traversal attempt in the key never reaches storage", async () => {
  const { worker, memory, env } = build();
  const response = await call(worker, "/track?key=..%2F..%2Fetc%2Fpasswd", { env });

  assert.equal(response.status, 400);
  assert.match(await response.text(), /Invalid key/);
  assert.equal(memory.calls.length, 0);
});

test("a track page without a key is a 400", async () => {
  const { worker, env } = build();
  const response = await call(worker, "/track", { env });
  assert.equal(response.status, 400);
});

test("HEAD works for pages and assets", async () => {
  const { worker, env } = build();
  const page = await call(worker, "/browse", { env, method: "HEAD" });
  assert.equal(page.status, 200);
  const asset = await call(worker, "/styles.css", { env, method: "HEAD" });
  assert.equal(asset.status, 200);
});

test("the presign TTL is clamped to something S3 accepts", async () => {
  assert.equal(parsePresignTtl(undefined), 3600);
  assert.equal(parsePresignTtl("nonsense"), 3600);
  assert.equal(parsePresignTtl("1"), 60);
  assert.equal(parsePresignTtl("7200"), 7200);
  assert.equal(parsePresignTtl("999999999"), 604800);

  // The expiry shown on the page comes from the TTL actually minted and the
  // handler's clock, so it can be asserted exactly rather than pattern-matched.
  const presigner = createFakePresigner();
  const clock = () => Date.UTC(2026, 11, 2, 15, 0, 0);
  const env = baseEnv({ PRESIGN_TTL_SECONDS: "120" });
  const { worker } = build({ env, presigner, now: clock });
  const response = await call(worker, "/track?key=albums%2Falpha%2F01-intro.mp3", { env });
  const html = await response.text();

  assert.match(html, /signed until 2026-12-02 15:02:00 UTC \(2 minutes from now\)/);
  assert.match(html, /<p class="player-expired" id="player-expired" hidden>This link may have expired — it was signed until 2026-12-02 15:02:00 UTC\./);
  assert.equal(presigner.calls[0].expiresIn, 120);
});

test("the default expiry is stated as one hour from the handler clock", async () => {
  const clock = () => Date.UTC(2026, 11, 2, 15, 0, 0);
  const env = baseEnv();
  const { worker } = build({ env, now: clock });
  const html = await (await call(worker, "/track?key=albums%2Falpha%2F02-theme.mp3", { env })).text();

  assert.match(html, /signed until 2026-12-02 16:00:00 UTC \(60 minutes from now\)/);
});

test("a middle track links to both neighbours and auto-advances forward", async () => {
  const objects = [];
  for (let index = 1; index <= 5; index += 1) {
    objects.push(audioObject(`mix/${String(index).padStart(2, "0")}.mp3`));
  }
  const { worker, env } = build({ objects });
  const html = await (await call(worker, "/track?key=mix%2F03.mp3&prefix=mix%2F", { env })).text();

  assert.match(html, /Track 3 of 5 on this page/);
  assert.match(html, /<a rel="prev" href="\/track\?key=mix%2F02\.mp3&amp;prefix=mix%2F">Previous track<\/a>/);
  assert.match(html, /<a rel="next" href="\/track\?key=mix%2F04\.mp3&amp;prefix=mix%2F">Next track<\/a>/);
  assert.match(html, /data-next="\/track\?key=mix%2F04\.mp3&amp;prefix=mix%2F"/);
  assert.match(html, /<audio class="player" controls preload="metadata" src="/);
  assert.match(html, /<a class="button" href="[^"]*response-content-disposition[^"]*" rel="nofollow">Download the track<\/a>/);
  assert.match(html, /<li aria-current="page">mix<\/li>/);
});

test("a track page positions itself within the browse page it came from", async () => {
  const objects = [];
  for (let index = 1; index <= 15; index += 1) {
    objects.push(audioObject(`mix/${String(index).padStart(2, "0")}.mp3`));
  }
  const env = baseEnv({ PAGE_SIZE: "12" });
  const { worker } = build({ objects, env });
  const html = await (await call(worker, "/track?key=mix%2F05.mp3&prefix=mix%2F", { env })).text();

  // 15 tracks exist, but the browse page held 12, so the page must say 12.
  assert.match(html, /Track 5 of 12 on this page/);
});

test("a grid render makes no per-object call and a track page makes exactly one HEAD", async () => {
  const { worker, env, memory } = build();

  const gridStart = memory.calls.length;
  await call(worker, "/browse?prefix=albums%2Falpha%2F", { env });
  const gridCalls = memory.calls.slice(gridStart);
  assert.deepEqual(gridCalls.filter((entry) => entry.type === "headObject"), [], "a grid must not HEAD each track");
  assert.ok(gridCalls.every((entry) => entry.type === "listPage"), JSON.stringify(gridCalls));

  const trackStart = memory.calls.length;
  await call(worker, "/track?key=albums%2Falpha%2F01-intro.mp3&prefix=albums%2Falpha%2F", { env });
  const trackCalls = memory.calls.slice(trackStart);
  assert.equal(trackCalls.filter((entry) => entry.type === "headObject").length, 1, "exactly one HEAD per track page");
});

test("every HTML response carries the security headers a signed URL needs", async () => {
  const { worker, env } = build();
  const response = await call(worker, "/browse", { env });

  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
});

test("a listing with an unknown timestamp still renders", async () => {
  const objects = [audioObject("mix/01.mp3", { modified: null, size: 0 })];
  const { worker, env } = build({ objects });
  const html = await (await call(worker, "/browse?prefix=mix%2F", { env })).text();

  assert.match(html, /unavailable/, "a missing timestamp is labelled, not blank");
  assert.match(html, /0 B/);
});

test("an unreadable object page has no player but still links back", async () => {
  const { worker, env } = build();
  const html = await (await call(worker, "/track?key=albums%2Fbeta%2Fsecret.mp3&prefix=albums%2Fbeta%2F", { env })).text();
  assert.match(html, /Back to the folder/);
  assert.match(html, /<a href="\/browse">All tracks<\/a>/);
  assert.match(html, /<a href="\/browse\?prefix=albums%2F">albums<\/a>/);
});
