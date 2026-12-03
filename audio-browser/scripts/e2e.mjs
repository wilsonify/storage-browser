// End-to-end check: the real Worker in workerd against a local mock S3.
//
//   node scripts/e2e.mjs        (npm run test:e2e)
//
// What is real here:
//   * wrangler dev runs the Worker bundle in workerd (same code path as a deploy)
//   * the Worker talks to S3 over HTTP with the AWS SDK, header-signed
//   * every presigned URL the Worker hands out (track page and /api/play) is
//     fetched and its SigV4 signature is verified by the mock, which recomputes
//     it with node:crypto
//   * a Range request against the playback URL must answer 206, which is the
//     mechanism the browser uses to seek
//
// What is substituted:
//   * S3 itself (scripts/mock-s3.mjs): ListObjectsV2 with a delimiter,
//     HeadObject, ranged GetObject, response overrides, and a denied object
//   * the Access JWT (`src/dev-entry.mjs` wraps the same `createHandler` as
//     `src/worker.mjs`; authentication is the only replaced seam, because
//     production verification requires a real Access tenant over HTTPS)
//
// The run is deterministic and needs no credentials, network or account.

import { spawn } from "node:child_process";
import { mkdirSync, openSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { MOCK_ACCESS_KEY_ID, MOCK_SECRET_ACCESS_KEY, startMockS3 } from "./mock-s3.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BUCKET = "audio-browser-e2e";
const PAGE_SIZE = 12;
const CONFIG_PATH = join(ROOT, "wrangler.e2e.jsonc");
const LOG_DIR = join(ROOT, ".wrangler", "e2e");

/* ------------------------------------------------------------- fixtures ---- */

/** MPEG-frame-shaped bytes; the mock only has to serve and slice them. */
function mp3Bytes(size, seed) {
  const bytes = new Uint8Array(size);
  bytes[0] = 0x49; // "ID3"
  bytes[1] = 0x44;
  bytes[2] = 0x33;
  for (let index = 3; index < size; index += 1) {
    bytes[index] = (index * 31 + seed * 7) & 0xff;
  }
  return bytes;
}

function fixtures() {
  const objects = [];
  let etagCounter = 0;
  const add = (key, size, options = {}) => {
    etagCounter += 1;
    objects.push({
      key,
      bytes: options.bytes ?? mp3Bytes(size, etagCounter),
      contentType: options.contentType ?? "audio/mpeg",
      modified: options.modified ?? Date.parse("2024-05-01T10:00:00.000Z"),
      userMetadata: options.userMetadata ?? {},
      denied: options.denied ?? false,
      etag: `"etag-${etagCounter}"`,
    });
  };

  // Stored as octet-stream on purpose: the playback URL has to override the type,
  // or a browser may refuse to play a perfectly good MP3.
  add("albums/alpha/01-intro.mp3", 2048, { contentType: "application/octet-stream", userMetadata: { artist: "Nina" } });
  add("albums/alpha/02-theme.mp3", 4096, { modified: Date.parse("2024-06-02T08:09:10.000Z") });
  add("albums/alpha/notes.txt", 20, { contentType: "text/plain" });
  add("albums/beta/01-one.mp3", 1024);

  for (let index = 1; index <= 30; index += 1) {
    add(`bulk/${String(index).padStart(2, "0")}.mp3`, 512);
  }

  add("misc/secret.mp3", 700, { denied: true });
  add("misc/not-a-track.wav", 300, { contentType: "audio/wav" });

  // A reference-shaped playlist: 14 valid nested entries (one duplicate), one
  // missing object, and each unsupported shape in a separate invalid entry.
  const playlistLines = ["#EXTM3U", "#PLAYLIST: E2E Greatest Hits"];
  for (let index = 1; index <= 13; index += 1) {
    const name = String(index).padStart(2, "0");
    playlistLines.push(`#EXTINF:${60 + index},Entry ${name}`);
    playlistLines.push(`${name} - Disc/${name} - Song.mp3`);
    if (index <= 12) {
      add(`albums/gamma/${name} - Disc/${name} - Song.mp3`, 2048);
    }
  }
  playlistLines.push("01 - Disc/01 - Song.mp3");
  playlistLines.push("notes.wav");
  playlistLines.push("https://example.com/a.mp3");
  playlistLines.push("/absolute.mp3");
  playlistLines.push("../escape.mp3");
  add("albums/gamma/list.m3u", 0, {
    bytes: Buffer.from(`${playlistLines.join("\r\n")}\r\n`, "utf8"),
    contentType: "audio/x-mpegurl",
  });

  // Playlists that must be refused whole, not half-parsed.
  add("albums/broken/hls.m3u", 0, {
    bytes: Buffer.from("#EXTM3U\n#EXT-X-VERSION:3\n01.mp3\n", "utf8"),
    contentType: "audio/x-mpegurl",
  });
  add("albums/broken/big.m3u", 0, {
    bytes: new Uint8Array(65536 + 1).fill(0x61),
    contentType: "audio/x-mpegurl",
  });
  add("albums/broken/utf8.m3u", 0, {
    bytes: new Uint8Array([0xff, 0xfe]),
    contentType: "audio/x-mpegurl",
  });
  add("albums/empty/list.m3u", 0, {
    bytes: Buffer.alloc(0),
    contentType: "audio/x-mpegurl",
  });

  // A literal percent is a key character, never an escape to decode.
  add("albums/percent/list.m3u", 0, {
    bytes: Buffer.from("#EXTM3U\n100% Pure.mp3\n", "utf8"),
    contentType: "audio/x-mpegurl",
  });
  add("albums/percent/100% Pure.mp3", 2048);

  // 1,200 non-MP3 objects so a filtered request hits the documented five-page /
  // 1,000-object scan bound. The only match sorts after the bound.
  for (let index = 1; index <= 1200; index += 1) {
    add(`scan/s${String(index).padStart(4, "0")}.wav`, 16, { contentType: "audio/wav" });
  }
  add("scan/z-needle.mp3", 100);

  return objects;
}

/* --------------------------------------------------------------- process ---- */

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitForHealth(base, child, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`wrangler dev exited early with code ${child.exitCode}`);
    try {
      const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return;
    } catch {
      /* not listening yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error("wrangler dev did not become ready");
}

function stopChild(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      spawn(join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
      }).once("exit", () => resolve());
    } else {
      child.once("exit", () => resolve());
      child.kill("SIGTERM");
    }
    setTimeout(resolve, 8000);
  });
}

/* -------------------------------------------------------------- assertions -- */

const failures = [];
let passes = 0;

function check(name, condition, detail = "") {
  if (condition) {
    passes += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failures.push({ name, detail });
    console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`);
  }
}

function unescapeAttribute(value) {
  return value.replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"');
}

function firstMatch(text, pattern) {
  const match = pattern.exec(text);
  return match ? match[1] : null;
}

const trackTitles = (html) => [...html.matchAll(/class="track-title" title="[^"]*">([^<]+)</g)].map((match) => match[1]);

/* -------------------------------------------------------------------- run --- */

const objects = fixtures();
const mock = await startMockS3({ bucket: BUCKET, objects, log: (line) => console.log(`        [mock] ${line}`) });
/** Request counters around a page render: the evidence for "how many S3 calls". */
const statsSnapshot = () => ({ head: mock.stats.head, get: mock.stats.get, list: mock.stats.list });
const port = await freePort();
const base = `http://127.0.0.1:${port}`;

mkdirSync(LOG_DIR, { recursive: true });
const config = {
  name: "audio-browser-e2e",
  main: "./src/dev-entry.mjs",
  compatibility_date: "2025-09-24",
  compatibility_flags: ["nodejs_compat"],
  alias: { "@aws-sdk/xml-builder": "@aws-sdk/xml-builder/dist-cjs/index.js" },
  assets: { directory: "./public", binding: "ASSETS", run_worker_first: true },
  vars: {
    AUDIO_BROWSER_BUCKET: BUCKET,
    ALLOWED_BUCKETS: BUCKET,
    AWS_REGION: "us-east-1",
    AWS_ACCESS_KEY_ID: MOCK_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: MOCK_SECRET_ACCESS_KEY,
    S3_ENDPOINT: mock.origin,
    PAGE_SIZE: String(PAGE_SIZE),
    PRESIGN_TTL_SECONDS: "3600",
  },
  dev: { port, ip: "127.0.0.1" },
  observability: { enabled: false },
};
writeFileSync(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`);

const logPath = join(LOG_DIR, "wrangler.log");
const logFd = openSync(logPath, "w");
const wrangler = spawn(
  process.execPath,
  [
    join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js"),
    "dev",
    "--local",
    "--config",
    CONFIG_PATH,
    "--port",
    String(port),
    "--ip",
    "127.0.0.1",
  ],
  { cwd: ROOT, stdio: ["ignore", logFd, logFd] },
);

const statuses = [];

async function page(path) {
  const response = await fetch(`${base}${path}`, { redirect: "manual" });
  statuses.push({ path, status: response.status });
  return { status: response.status, html: await response.text(), headers: response.headers };
}

/**
 * The second phase uses the *production* entry (`src/worker.mjs`): Access is
 * configured, no token is sent, so every page must be refused before the Worker
 * touches storage. Only the authentication seam differs from a real deployment.
 */
async function checkUnconfiguredEntry(prodPort) {
  const prodBase = `http://127.0.0.1:${prodPort}`;
  // Exactly the shipped entry, with neither Access value set: every page must be
  // refused, and storage must never be touched.
  const prodConfig = {
    ...config,
    name: "audio-browser-e2e-unconfigured",
    main: "./src/worker.mjs",
    vars: { ...config.vars },
    dev: { port: prodPort, ip: "127.0.0.1" },
  };
  writeFileSync(CONFIG_PATH, `${JSON.stringify(prodConfig, null, 2)}\n`);

  const prodLog = openSync(join(LOG_DIR, "wrangler-unconfigured.log"), "w");
  const before = { list: mock.stats.list, get: mock.stats.get, head: mock.stats.head };
  const child = spawn(
    process.execPath,
    [
      join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js"),
      "dev",
      "--local",
      "--config",
      CONFIG_PATH,
      "--port",
      String(prodPort),
      "--ip",
      "127.0.0.1",
    ],
    { cwd: ROOT, stdio: ["ignore", prodLog, prodLog] },
  );

  try {
    await waitForHealth(prodBase, child);
    const browse = await fetch(`${prodBase}/browse`, { redirect: "manual" });
    const body = await browse.text();
    const play = await fetch(`${prodBase}/api/play?key=albums%2Falpha%2F01-intro.mp3&prefix=albums%2Falpha%2F`, { redirect: "manual" });
    const playlist = await fetch(`${prodBase}/playlist?key=albums%2Fgamma%2Flist.m3u&prefix=albums%2Fgamma%2F`, { redirect: "manual" });

    console.log("\nunconfigured production entry");
    check("production without Access settings fails closed with 503", browse.status === 503, `status ${browse.status}`);
    check("the 503 says the deployment is not configured", /Authentication is not configured/.test(body));
    check("an unconfigured playback API fails closed too", play.status === 503, `status ${play.status}`);
    check("an unconfigured playlist page fails closed too", playlist.status === 503, `status ${playlist.status}`);
    check(
      "an unconfigured deployment never reaches storage",
      mock.stats.list === before.list && mock.stats.get === before.get && mock.stats.head === before.head,
      JSON.stringify({ before, after: { list: mock.stats.list, get: mock.stats.get, head: mock.stats.head } }),
    );
  } finally {
    await stopChild(child);
  }
}

async function checkProductionEntry(prodPort) {
  const prodBase = `http://127.0.0.1:${prodPort}`;
  const prodConfig = {
    ...config,
    name: "audio-browser-e2e-prod",
    main: "./src/worker.mjs",
    vars: {
      ...config.vars,
      ACCESS_TEAM_DOMAIN: "e2e.cloudflareaccess.com",
      ACCESS_AUD: "e2e-audience-tag",
    },
    dev: { port: prodPort, ip: "127.0.0.1" },
  };
  writeFileSync(CONFIG_PATH, `${JSON.stringify(prodConfig, null, 2)}\n`);

  const prodLog = openSync(join(LOG_DIR, "wrangler-production.log"), "w");
  const before = { list: mock.stats.list, get: mock.stats.get, head: mock.stats.head };
  const child = spawn(
    process.execPath,
    [
      join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js"),
      "dev",
      "--local",
      "--config",
      CONFIG_PATH,
      "--port",
      String(prodPort),
      "--ip",
      "127.0.0.1",
    ],
    { cwd: ROOT, stdio: ["ignore", prodLog, prodLog] },
  );

  try {
    await waitForHealth(prodBase, child);
    const health = await fetch(`${prodBase}/api/health`);
    const browse = await fetch(`${prodBase}/browse`, { redirect: "manual" });
    const body = await browse.text();
    const asset = await fetch(`${prodBase}/styles.css`, { redirect: "manual" });
    const play = await fetch(`${prodBase}/api/play?key=albums%2Falpha%2F01-intro.mp3&prefix=albums%2Falpha%2F`, { redirect: "manual" });
    const playlist = await fetch(`${prodBase}/playlist?key=albums%2Fgamma%2Flist.m3u&prefix=albums%2Fgamma%2F`, { redirect: "manual" });

    console.log("\nproduction entry");
    check("production /api/health stays public", health.status === 200, `status ${health.status}`);
    check("production playback API requires a token", play.status === 401, `status ${play.status}`);
    check("production playlist page requires a token", playlist.status === 401, `status ${playlist.status}`);
    check(
      "production /browse without a token is 401",
      browse.status === 401 && browse.headers.get("www-authenticate") === "Bearer",
      `status ${browse.status}, www-authenticate ${browse.headers.get("www-authenticate")}`,
    );
    check("production 401 renders the sign-in page", /Sign in through Cloudflare Access/.test(body));
    check("production static assets are gated too", asset.status === 401, `status ${asset.status}`);
    check(
      "production touches no storage before authentication",
      mock.stats.list === before.list && mock.stats.get === before.get && mock.stats.head === before.head,
      JSON.stringify({ before, after: { list: mock.stats.list, get: mock.stats.get, head: mock.stats.head } }),
    );
  } finally {
    await stopChild(child);
  }
}

try {
  await waitForHealth(base, wrangler);
  console.log(`\naudio-browser e2e: worker ${base} → mock S3 ${mock.origin}\n`);

  /* --- root listing ------------------------------------------------------ */
  console.log("browse");
  const root = await page("/browse");
  check("root /browse returns 200", root.status === 200, `status ${root.status}`);
  check("root lists the top-level folders", ["albums", "bulk", "misc", "scan"].every((name) => root.html.includes(`href="/browse?prefix=${name}%2F"`)));
  check("root counts its folders and points into them", /4 folders\. Open one to see its tracks\./.test(root.html), firstMatch(root.html, /<p class="notice" role="status">([^<]*)</) || "no notice");
  check("root does not claim an empty folder", !/This folder has no MP3 tracks/.test(root.html));
  check("root does not lecture about S3 ordering", !/ascending key order/.test(root.html));
  check("root renders no play control for nothing", (root.html.match(/data-play-key=/g) || []).length === 0);
  check("page shell has a skip link and landmarks", /class="skip-link" href="#main"/.test(root.html) && /<main id="main">/.test(root.html));

  const albums = await page("/browse?prefix=albums%2F");
  check("a sub-prefix returns 200", albums.status === 200, `status ${albums.status}`);
  check("breadcrumbs mark the current folder", /<li aria-current="page">albums<\/li>/.test(albums.html));
  check("breadcrumbs link back to the root", /<a href="\/browse">All tracks<\/a>/.test(albums.html));
  check("subfolders are listed", /href="\/browse\?prefix=albums%2Falpha%2F"/.test(albums.html) && /href="\/browse\?prefix=albums%2Fbeta%2F"/.test(albums.html));

  const beforeGrid = statsSnapshot();
  const alpha = await page("/browse?prefix=albums%2Falpha%2F");
  const afterGrid = statsSnapshot();
  check("a folder of tracks lists only MP3s", JSON.stringify(trackTitles(alpha.html)) === JSON.stringify(["01-intro", "02-theme"]), JSON.stringify(trackTitles(alpha.html)));
  check("tracks show size and a compact UTC date", /<span class="track-meta" title="2024-05-01 10:00:00 UTC">2\.0 KB · 1 May 2024<\/span>/.test(alpha.html));
  check("non-MP3 objects are counted, not hidden", /Not shown: 1 object that is not MP3 audio\./.test(alpha.html));
  check("no browsing request signs a URL", !/X-Amz-Signature/.test(alpha.html), "a listing page rendered a signed URL");
  check("every listed track has a hidden play control", (alpha.html.match(/class="track-play"/g) || []).length === 2 && !/class="track-play" type="button"(?! hidden)/.test(alpha.html));
  check("the list carries its folder context once", /id="now-playing" aria-label="Now playing" data-play-prefix="albums\/alpha\/"/.test(alpha.html) && !/<button class="track-play"[^>]*data-play-prefix/.test(alpha.html));
  check("the now-playing region is labelled and starts hidden", /<section class="now-playing" id="now-playing" aria-label="Now playing"[^>]* hidden>/.test(alpha.html));
  check("track changes are announced", /id="now-playing-title" role="status" aria-live="polite" aria-atomic="true"/.test(alpha.html));
  check(
    "a grid render makes no per-track object call",
    afterGrid.head === beforeGrid.head && afterGrid.get === beforeGrid.get,
    `head +${afterGrid.head - beforeGrid.head}, get +${afterGrid.get - beforeGrid.get}`,
  );

  /* --- pagination -------------------------------------------------------- */
  const page1 = await page("/browse?prefix=bulk%2F");
  check("page 1 shows a full page of tracks", (page1.html.match(/class="track"/g) || []).length === PAGE_SIZE, `${(page1.html.match(/class="track"/g) || []).length} tracks`);
  const nextHref = firstMatch(page1.html, /<a class="next" rel="next" href="([^"]+)"/);
  check("page 1 offers a keyset cursor for page 2", Boolean(nextHref) && /after=bulk%2F12\.mp3/.test(nextHref), nextHref || "no next link");
  check("page 1 has no no-op First page link", !/<a class="first"/.test(page1.html));

  check(
    "the list player can continue past the first page",
    /id="now-playing-continue" href="\/browse\?prefix=bulk%2F&amp;after=bulk%2F12\.mp3" hidden/.test(page1.html),
    "the now-playing bar has no boundary link",
  );

  const page2 = await page(unescapeAttribute(nextHref || "/browse?prefix=bulk%2F"));
  check("page 2 returns 200", page2.status === 200, `status ${page2.status}`);
  check("page 2 continues exactly after the cursor", JSON.stringify(trackTitles(page2.html).slice(0, 3)) === JSON.stringify(["13", "14", "15"]), JSON.stringify(trackTitles(page2.html).slice(0, 3)));

  const page2Next = firstMatch(page2.html, /<a class="next" rel="next" href="([^"]+)"/);
  const page3 = await page(unescapeAttribute(page2Next || "/browse?prefix=bulk%2F"));
  check("page 3 holds the remainder", (page3.html.match(/class="track"/g) || []).length === 6, `${(page3.html.match(/class="track"/g) || []).length} tracks`);
  check("page 3 says the listing ended", /End of this listing/.test(page3.html));
  check("page 3 offers a First page link", /<a class="first" href="\/browse\?prefix=bulk%2F">First page<\/a>/.test(page3.html));
  check("the last page has no continue link in the player", !/now-playing-continue/.test(page3.html));

  const exactFill = await page("/browse?prefix=bulk%2F&q=1");
  check("a filter that ends exactly on the page boundary has no next page", /End of this listing/.test(exactFill.html) && !/<a class="next"/.test(exactFill.html), firstMatch(exactFill.html, /<p class="notice" role="status">([^<]*)</) || "no notice");
  check("the exact-fill scan counts every object it inspected", /Matched 12 of 30 examined objects for “1”; this page shows 12 tracks\./.test(exactFill.html), firstMatch(exactFill.html, /Matched[^<]*/) || "no notice");
  const exactTrack = await page("/track?key=bulk%2F21.mp3&prefix=bulk%2F&q=1");
  check("a boundary track with no later match does not offer an empty page", /Track 12 of 12 on this page/.test(exactTrack.html) && !/Continue to the next page/.test(exactTrack.html), firstMatch(exactTrack.html, /Track \d+ of \d+ on this page/) || "no position");

  /* --- in-page sort ------------------------------------------------------ */
  const sorted = await page("/browse?prefix=albums%2Falpha%2F&sort=size&order=desc");
  check(
    "sort label states the page bound and track count",
    /Sorted by size \(descending\) — within this page \(2 tracks\) only, not across the folder/.test(sorted.html),
    "missing the page-scoped sort label",
  );
  check("sort offers a Reset link", /<a class="reset" href="\/browse\?prefix=albums%2Falpha%2F">Reset<\/a>/.test(sorted.html));

  /* --- filters and the scan bound --------------------------------------- */
  const unfilteredScan = await page("/browse?prefix=scan%2F");
  check(
    "an unfiltered page that stops scanning states its real bound",
    /The scan stopped after 5 listing pages \(60 objects examined\), so this folder may hold MP3 tracks that are not listed here\./.test(unfilteredScan.html),
    firstMatch(unfilteredScan.html, /The scan stopped after[^<]*/) || "no scan bound",
  );
  check(
    "the unfiltered bound never claims a fixed 1,000-object scan",
    !/scan stopped at the 1,000 object limit/.test(unfilteredScan.html),
    "the notice names a bound it did not apply",
  );

  const filtered = await page("/browse?prefix=albums%2Falpha%2F&q=theme");
  check("filter reports matched versus examined", /Matched 1 of 3 examined objects for “theme”; this page shows 1 track\./.test(filtered.html), firstMatch(filtered.html, /<p class="notice" role="status">([^<]*)</) || "no notice");

  const filteredPage1 = await page("/browse?prefix=bulk%2F&q=mp3&sort=size&order=desc");
  const filterNext = firstMatch(filteredPage1.html, /<a class="next" rel="next" href="([^"]+)"/);
  check(
    "the pager keeps the filter, sort and order",
    Boolean(filterNext) && /after=bulk%2F12\.mp3/.test(filterNext) && /q=mp3/.test(filterNext) && /sort=size/.test(filterNext) && /order=desc/.test(filterNext),
    filterNext || "no next link",
  );
  const filteredPage2 = filterNext ? await page(unescapeAttribute(filterNext)) : null;
  check(
    "page 2 still filters and sorts the same way",
    Boolean(filteredPage2) && /Matched 13 of 13 examined objects for “mp3”; this page shows 12 tracks\./.test(filteredPage2.html) && /Ordered by size \(descending\) within these 12 results only/.test(filteredPage2.html),
    filteredPage2 ? firstMatch(filteredPage2.html, /Matched[^<]*/) : "no page 2",
  );

  const bounded = await page("/browse?prefix=scan%2F&q=needle");
  check("filter stops at the 1,000-object bound", /Matched 0 of 1,000 examined objects for “needle”; this page shows 0 tracks\./.test(bounded.html), firstMatch(bounded.html, /<p class="notice" role="status">([^<]*)</) || "no notice");
  check("filter admits the bound hid possible matches", /The scan stopped at that limit, so a later object may also match/.test(bounded.html));
  check("filter states the scan never covers the folder", /never the whole folder/.test(bounded.html));
  check("filtered empty state offers Clear filter", /Clear filter<\/a>/.test(bounded.html));

  /* --- track page -------------------------------------------------------- */
  console.log("track");
  const beforeTrack = statsSnapshot();
  const intro = await page("/track?key=albums%2Falpha%2F01-intro.mp3&prefix=albums%2Falpha%2F");
  const afterTrack = statsSnapshot();
  check("track page returns 200", intro.status === 200, `status ${intro.status}`);
  check("track page renders a native player", /<audio class="player" controls preload="metadata" aria-label="Player for 01-intro" src="/.test(intro.html));
  check("track page states the position on the page", /Track 1 of 2 on this page/.test(intro.html));
  check("track page links to the next track", /<a rel="next" href="\/track\?key=albums%2Falpha%2F02-theme\.mp3/.test(intro.html));
  check("track page has no previous track", /No previous track on this page/.test(intro.html));
  check("stored object facts are a collapsed disclosure", /<details class="panel disclosure">/.test(intro.html) && /<dt>ETag<\/dt>/.test(intro.html));
  check("S3 user metadata is shown", /Nina/.test(intro.html));
  check(
    "the page states the instant the signed link expires",
    /signed until \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC \(60 minutes from now\)/.test(intro.html),
    firstMatch(intro.html, /signed until[^<]*/) || "no expiry statement",
  );
  check(
    "an expired link has a notice the player can reveal",
    /<p class="player-expired" id="player-expired" hidden>This link may have expired — it was signed until \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC\./.test(intro.html),
    "no expired-link notice",
  );
  check(
    "a track page makes exactly one HEAD request",
    afterTrack.head - beforeTrack.head === 1,
    `head +${afterTrack.head - beforeTrack.head}`,
  );
  check(
    "a track page fetches no object bytes itself",
    afterTrack.get === beforeTrack.get,
    `get +${afterTrack.get - beforeTrack.get}`,
  );

  const playUrl = unescapeAttribute(firstMatch(intro.html, /<audio class="player" controls preload="metadata" aria-label="[^"]+" src="([^"]+)"/) || "about:blank");
  check("the playback URL is presigned against the bucket", playUrl.startsWith(mock.origin) && playUrl.includes("X-Amz-Signature="), playUrl);
  check("the playback URL asks for an audio type", playUrl.includes("response-content-type=audio%2Fmpeg"), playUrl);

  const downloadUrl = unescapeAttribute(firstMatch(intro.html, /<a class="button" href="([^"]*response-content-disposition[^"]*)" rel="nofollow"[^>]*>Download the track</) || "about:blank");

  const theme = await page("/track?key=albums%2Falpha%2F02-theme.mp3&prefix=albums%2Falpha%2F");
  check("the last track has a previous link", /<a rel="prev" href="\/track\?key=albums%2Falpha%2F01-intro\.mp3/.test(theme.html));
  check("the last track says there is no next track", /No next track on this page/.test(theme.html));

  const boundary = await page("/track?key=bulk%2F12.mp3&prefix=bulk%2F&q=mp3&sort=size&order=desc");
  check("the last track of a page offers the next page", /Track 12 of 12 on this page/.test(boundary.html) && /Continue to the next page/.test(boundary.html), firstMatch(boundary.html, /Continue to the next page/) || "no boundary link");
  const boundaryHref = firstMatch(boundary.html, /<a rel="next" href="([^"]+)">Continue to the next page</);
  check(
    "the boundary link keeps folder, filter, sort and order",
    Boolean(boundaryHref) && /prefix=bulk%2F/.test(boundaryHref) && /after=bulk%2F12\.mp3/.test(boundaryHref) && /q=mp3/.test(boundaryHref) && /sort=size/.test(boundaryHref) && /order=desc/.test(boundaryHref),
    boundaryHref || "no boundary link",
  );
  check("a boundary link does not auto-advance into a listing", !/data-next=/.test(boundary.html));

  const boundaryNext = boundaryHref ? await page(unescapeAttribute(boundaryHref)) : null;
  check("the next page keeps the filter", Boolean(boundaryNext) && /Matched 13 of 13 examined objects for “mp3”; this page shows 12 tracks\./.test(boundaryNext.html), boundaryNext ? firstMatch(boundaryNext.html, /Matched[^<]*/) : "no page");
  check("the lookahead match is counted as matched, not merely examined", /Matched 13 of 13 examined objects for “mp3”/.test(boundaryNext.html), boundaryNext ? firstMatch(boundaryNext.html, /Matched[^<]*/) : "no page");
  check("the next page keeps the sort", Boolean(boundaryNext) && /Ordered by size \(descending\) within these 12 results only/.test(boundaryNext.html));

  const middle = await page("/track?key=bulk%2F05.mp3&prefix=bulk%2F");
  check("a middle track is positioned within its page", /Track 5 of 12 on this page/.test(middle.html), firstMatch(middle.html, /Track \d+ of \d+ on this page/) || "no position");
  check("a middle track links to the previous track", /<a rel="prev" href="\/track\?key=bulk%2F04\.mp3&amp;prefix=bulk%2F">Previous track<\/a>/.test(middle.html));
  check("a middle track links to the next track", /<a rel="next" href="\/track\?key=bulk%2F06\.mp3&amp;prefix=bulk%2F">Next track<\/a>/.test(middle.html));
  check("a middle track auto-advances to the next track", /data-next="\/track\?key=bulk%2F06\.mp3&amp;prefix=bulk%2F"/.test(middle.html));
  check("a middle track keeps its breadcrumbs", /<li aria-current="page">bulk<\/li>/.test(middle.html));

  /* --- streaming: full, ranged, download -------------------------------- */
  console.log("streaming");
  const whole = await fetch(playUrl);
  const wholeBytes = whole.ok ? new Uint8Array(await whole.arrayBuffer()) : new Uint8Array(0);
  check("the full object streams", whole.status === 200 && wholeBytes.length === 2048, `status ${whole.status}, ${wholeBytes.length} bytes`);

  const ranged = await fetch(playUrl, { headers: { Range: "bytes=0-1023" } });
  const rangedBytes = ranged.status === 206 ? new Uint8Array(await ranged.arrayBuffer()) : new Uint8Array(0);
  check("a ranged request is accepted", ranged.status === 206, `status ${ranged.status}`);
  check("the range covers exactly the requested bytes", rangedBytes.length === 1024 && ranged.headers.get("content-length") === "1024", `${rangedBytes.length} bytes, content-length ${ranged.headers.get("content-length")}`);
  check("the total size is exposed for seeking", ranged.headers.get("content-range") === "bytes 0-1023/2048", ranged.headers.get("content-range") || "no content-range");
  check(
    "the type override reaches the browser, not the stored octet-stream",
    ranged.headers.get("content-type") === "audio/mpeg",
    ranged.headers.get("content-type") || "no content-type",
  );

  // Seeking is a Range request at a non-zero offset. A 0- range proves nothing
  // about seeking, so the tail is requested and compared with the same slice of
  // the full body.
  const tail = await fetch(playUrl, { headers: { Range: "bytes=1024-" } });
  const tailBytes = tail.status === 206 ? new Uint8Array(await tail.arrayBuffer()) : new Uint8Array(0);
  check("a seek to a non-zero offset is accepted", tail.status === 206, `status ${tail.status}`);
  check(
    "the seek range starts where it was asked to",
    tail.headers.get("content-range") === "bytes 1024-2047/2048",
    tail.headers.get("content-range") || "no content-range",
  );
  check("the seek returns the remaining bytes", tailBytes.length === 1024 && tail.headers.get("content-length") === "1024", `${tailBytes.length} bytes, content-length ${tail.headers.get("content-length")}`);
  check(
    "the seek returns the right bytes, not the head of the file",
    wholeBytes.length === 2048 && Buffer.compare(Buffer.from(tailBytes), Buffer.from(wholeBytes.subarray(1024))) === 0,
    "the ranged body did not match the tail of the object",
  );

  const download = await fetch(downloadUrl);
  check("the download link is accepted", download.status === 200, `status ${download.status}`);
  check(
    "the download signs an attachment disposition",
    /attachment; filename="01-intro\.mp3"/.test(download.headers.get("content-disposition") || ""),
    download.headers.get("content-disposition") || "no disposition",
  );
  check(
    "the download keeps the stored type, so the play override is doing the work",
    download.headers.get("content-type") === "application/octet-stream",
    download.headers.get("content-type") || "no content-type",
  );

  /* --- signed URLs on demand -------------------------------------------- */
  console.log("/api/play");
  const beforeApi = statsSnapshot();
  const api = await fetch(`${base}/api/play?key=albums%2Falpha%2F01-intro.mp3&prefix=albums%2Falpha%2F`);
  const apiBody = api.status === 200 ? await api.json() : {};
  const afterApi = statsSnapshot();
  check("the playback API returns a signed URL", api.status === 200 && typeof apiBody.url === "string" && apiBody.url.includes("X-Amz-Signature="), `status ${api.status}`);
  check("the playback API is no-store", (api.headers.get("cache-control") || "").includes("no-store"), api.headers.get("cache-control") || "no cache-control");
  check("the playback API states its expiry", typeof apiBody.expiresAt === "string" && !Number.isNaN(Date.parse(apiBody.expiresAt)), apiBody.expiresAt || "no expiry");
  check(
    "minting a playback URL makes no S3 request",
    afterApi.head === beforeApi.head && afterApi.get === beforeApi.get && afterApi.list === beforeApi.list,
    JSON.stringify({ beforeApi, afterApi }),
  );

  const apiRange = await fetch(apiBody.url || "about:blank", { headers: { Range: "bytes=1024-" } });
  check(
    "a URL from the playback API streams a seek",
    apiRange.status === 206 && apiRange.headers.get("content-range") === "bytes 1024-2047/2048",
    `${apiRange.status} ${apiRange.headers.get("content-range")}`,
  );

  const beforeRejects = statsSnapshot();
  const rejectedRequests = [
    ["a missing key", "/api/play?prefix=albums%2Falpha%2F"],
    ["a missing prefix", "/api/play?key=albums%2Falpha%2F01-intro.mp3"],
    ["a key outside the folder", "/api/play?key=albums%2Fbeta%2F01-one.mp3&prefix=albums%2Falpha%2F"],
    ["a non-MP3 key", "/api/play?key=albums%2Falpha%2Fnotes.txt&prefix=albums%2Falpha%2F"],
    ["a traversal key", "/api/play?key=..%2Fsecret.mp3&prefix="],
    ["a leading slash", "/api/play?key=%2Falbums%2Falpha%2F01-intro.mp3&prefix=albums%2Falpha%2F"],
    ["a NUL byte", "/api/play?key=albums%2Falpha%2F%00.mp3&prefix=albums%2Falpha%2F"],
    ["a malformed percent escape", "/api/play?key=albums%2F%E0%A4%A.mp3&prefix=albums%2F"],
  ];
  for (const [name, path] of rejectedRequests) {
    const response = await fetch(`${base}${path}`);
    const body = response.status === 400 ? await response.json() : {};
    check(`/api/play rejects ${name} with JSON`, response.status === 400 && typeof body.error === "string", `${response.status} ${JSON.stringify(body)}`);
  }
  const afterRejects = statsSnapshot();
  check(
    "rejected playback requests never reach S3",
    afterRejects.head === beforeRejects.head && afterRejects.get === beforeRejects.get && afterRejects.list === beforeRejects.list,
    JSON.stringify({ beforeRejects, afterRejects }),
  );

  const apiHead = await fetch(`${base}/api/play?key=albums%2Falpha%2F01-intro.mp3&prefix=albums%2Falpha%2F`, { method: "HEAD" });
  check("the playback API refuses HEAD", apiHead.status === 405 && apiHead.headers.get("allow") === "GET", `${apiHead.status} allow=${apiHead.headers.get("allow")}`);

  /* --- playlists --------------------------------------------------------- */
  console.log("playlists");
  const beforePlaylistFolder = statsSnapshot();
  const gamma = await page("/browse?prefix=albums%2Fgamma%2F");
  const afterPlaylistFolder = statsSnapshot();
  check(
    "a folder can list a playlist beside its subfolders",
    gamma.status === 200 && /id="playlists-heading">Playlists<\/h2>/.test(gamma.html),
    `status ${gamma.status}`,
  );
  check("the playlist name comes from #PLAYLIST", /E2E Greatest Hits/.test(gamma.html));
  check(
    "the summary counts resolved entries, not objects",
    /list\.m3u · 14 entries · 4 not playable/.test(gamma.html),
    firstMatch(gamma.html, /list\.m3u · [^<]*/) || "no count",
  );
  check(
    "the playlist link keeps the folder it was validated against",
    /href="\/playlist\?key=albums%2Fgamma%2Flist\.m3u&amp;prefix=albums%2Fgamma%2F"/.test(gamma.html),
  );
  check("a playlist summary signs no URL", !/X-Amz-Signature/.test(gamma.html));
  check(
    "a playlist count costs one small read and no HEAD",
    afterPlaylistFolder.get - beforePlaylistFolder.get === 1 && afterPlaylistFolder.head === beforePlaylistFolder.head,
    `get +${afterPlaylistFolder.get - beforePlaylistFolder.get}, head +${afterPlaylistFolder.head - beforePlaylistFolder.head}`,
  );

  const beforePlaylist = statsSnapshot();
  const playlist = await page("/playlist?key=albums%2Fgamma%2Flist.m3u&prefix=albums%2Fgamma%2F");
  const afterPlaylist = statsSnapshot();
  check("the playlist page returns 200", playlist.status === 200, `status ${playlist.status}`);
  check(
    "the page states source, queued and invalid counts separately",
    /18 entries in the file · 14 queued for playback · 4 entries not playable/.test(playlist.html),
    firstMatch(playlist.html, /([0-9]{1,6} entries in the file[^<]{0,200})/) || "no counts",
  );
  check("the queue keeps all 14 valid entries", (playlist.html.match(/data-playlist-entry/g) || []).length === 14, `${(playlist.html.match(/data-playlist-entry/g) || []).length} rows`);
  const queuePositions = [...playlist.html.matchAll(/<span class="track-index" aria-hidden="true">(\d+)<\/span>/g)].map((match) => match[1]);
  check("the queue numbers every position", queuePositions.length === 14 && queuePositions[0] === "1" && queuePositions[13] === "14", queuePositions.join(","));
  check(
    "the queue preserves file order and a duplicate",
    playlist.html.indexOf('data-play-key="albums/gamma/01 - Disc/01 - Song.mp3"') <
      playlist.html.indexOf('data-play-key="albums/gamma/02 - Disc/02 - Song.mp3"') &&
      (playlist.html.match(/data-play-key="albums\/gamma\/01 - Disc\/01 - Song\.mp3"/g) || []).length === 2,
    "the duplicate entry or the order is missing",
  );
  check("an entry whose object is missing stays queued", /data-play-key="albums\/gamma\/13 - Disc\/13 - Song\.mp3"/.test(playlist.html));
  check(
    "invalid entries are separate from the queue",
    /notes\.wav/.test(playlist.html) &&
      /https:\/\/example\.com\/a\.mp3/.test(playlist.html) &&
      /\/absolute\.mp3/.test(playlist.html) &&
      /\.\.\/escape\.mp3/.test(playlist.html),
    "an invalid entry is missing from the disclosure",
  );
  check("the playlist bar carries its key and folder", /data-playlist-key="albums\/gamma\/list\.m3u"/.test(playlist.html) && /data-play-prefix="albums\/gamma\/"/.test(playlist.html));
  check(
    "Play playlist is a hidden enhancement, not the only path",
    /<button class="button-primary" type="button" data-play-playlist aria-controls="now-playing" hidden>Play playlist<\/button>/.test(playlist.html),
  );
  check(
    "the queue rows remain track links",
    /href="\/track\?key=albums%2Fgamma%2F01\+-\+Disc%2F01\+-\+Song\.mp3/.test(playlist.html),
    "a queue row lost its no-JS link",
  );
  check(
    "the playlist page has one audio element and no signed URL",
    (playlist.html.match(/<audio/g) || []).length === 1 && !/X-Amz-Signature/.test(playlist.html),
  );
  check(
    "a playlist page costs one read and no HEAD",
    afterPlaylist.get - beforePlaylist.get === 1 &&
      afterPlaylist.head === beforePlaylist.head &&
      afterPlaylist.list === beforePlaylist.list,
    `get +${afterPlaylist.get - beforePlaylist.get}, head +${afterPlaylist.head - beforePlaylist.head}, list +${afterPlaylist.list - beforePlaylist.list}`,
  );

  const nestedTrack = await page(
    "/track?key=albums%2Fgamma%2F01+-+Disc%2F01+-+Song.mp3&prefix=albums%2Fgamma%2F01+-+Disc%2F",
  );
  check("a nested queue entry has its own track page", nestedTrack.status === 200 && /<audio class="player"/.test(nestedTrack.html), `status ${nestedTrack.status}`);
  check("the nested track page positions it in its own folder", /Track 1 of 1 on this page/.test(nestedTrack.html), firstMatch(nestedTrack.html, /Track \d+ of \d+ on this page/) || "no position");

  const nestedKey = "albums/gamma/01 - Disc/01 - Song.mp3";
  const playlistKey = "albums/gamma/list.m3u";
  const beforePlaylistApi = statsSnapshot();
  const playlistApi = await fetch(`${base}/api/play?${new URLSearchParams({ key: nestedKey, prefix: "albums/gamma/", playlist: playlistKey })}`);
  const playlistApiBody = playlistApi.status === 200 ? await playlistApi.json() : {};
  const afterPlaylistApi = statsSnapshot();
  check(
    "playlist mode signs a nested entry",
    playlistApi.status === 200 && typeof playlistApiBody.url === "string" && playlistApiBody.url.includes("X-Amz-Signature="),
    `status ${playlistApi.status}`,
  );
  check(
    "playlist mode reads the playlist once and does no HEAD",
    afterPlaylistApi.get - beforePlaylistApi.get === 1 &&
      afterPlaylistApi.head === beforePlaylistApi.head &&
      afterPlaylistApi.list === beforePlaylistApi.list,
    `get +${afterPlaylistApi.get - beforePlaylistApi.get}, head +${afterPlaylistApi.head - beforePlaylistApi.head}, list +${afterPlaylistApi.list - beforePlaylistApi.list}`,
  );
  const nestedRange = await fetch(playlistApiBody.url || "about:blank", { headers: { Range: "bytes=0-1023" } });
  check(
    "the signed nested entry streams a range",
    nestedRange.status === 206 && nestedRange.headers.get("content-range") === "bytes 0-1023/2048",
    `${nestedRange.status} ${nestedRange.headers.get("content-range")}`,
  );

  const missingEntry = "albums/gamma/13 - Disc/13 - Song.mp3";
  const missingEntryApi = await fetch(`${base}/api/play?${new URLSearchParams({ key: missingEntry, prefix: "albums/gamma/", playlist: playlistKey })}`);
  const missingEntryBody = missingEntryApi.status === 200 ? await missingEntryApi.json() : {};
  check("a missing entry still gets a signed URL", missingEntryApi.status === 200 && typeof missingEntryBody.url === "string", `status ${missingEntryApi.status}`);
  const missingEntryFetch = await fetch(missingEntryBody.url || "about:blank", { headers: { Range: "bytes=0-" } });
  check("the missing entry's URL is a storage 404", missingEntryFetch.status === 404, `status ${missingEntryFetch.status}`);

  const nextEntryApi = await fetch(`${base}/api/play?${new URLSearchParams({ key: nestedKey, prefix: "albums/gamma/", playlist: playlistKey })}`);
  const nextEntryBody = nextEntryApi.status === 200 ? await nextEntryApi.json() : {};
  const nextEntryRange = await fetch(nextEntryBody.url || "about:blank", { headers: { Range: "bytes=0-1023" } });
  check("the next entry still streams after the missing one", nextEntryRange.status === 206, `status ${nextEntryRange.status}`);

  const beforeMembership = statsSnapshot();
  const notMember = await fetch(`${base}/api/play?${new URLSearchParams({ key: "albums/alpha/01-intro.mp3", prefix: "albums/gamma/", playlist: playlistKey })}`);
  const notMemberBody = notMember.status === 400 ? await notMember.json() : {};
  const afterMembership = statsSnapshot();
  check(
    "a track outside the playlist is refused with JSON 400",
    notMember.status === 400 && /not an entry in this playlist/.test(notMemberBody.error || ""),
    `${notMember.status} ${JSON.stringify(notMemberBody)}`,
  );
  check(
    "a refused membership reads the playlist but signs nothing",
    afterMembership.get - beforeMembership.get === 1 &&
      afterMembership.head === beforeMembership.head &&
      afterMembership.list === beforeMembership.list,
    `get +${afterMembership.get - beforeMembership.get}, head +${afterMembership.head - beforeMembership.head}, list +${afterMembership.list - beforeMembership.list}`,
  );

  const hlsPage = await page("/playlist?key=albums%2Fbroken%2Fhls.m3u&prefix=albums%2Fbroken%2F");
  check("an HLS playlist is refused as a whole", hlsPage.status === 400 && /HLS/.test(hlsPage.html), `status ${hlsPage.status}`);
  const bigPage = await page("/playlist?key=albums%2Fbroken%2Fbig.m3u&prefix=albums%2Fbroken%2F");
  check("an oversized playlist is refused", bigPage.status === 413 && /too large/.test(bigPage.html), `status ${bigPage.status}`);
  const utf8Page = await page("/playlist?key=albums%2Fbroken%2Futf8.m3u&prefix=albums%2Fbroken%2F");
  check("invalid UTF-8 is refused", utf8Page.status === 400 && /UTF-8/.test(utf8Page.html), `status ${utf8Page.status}`);

  const emptyPage = await page("/playlist?key=albums%2Fempty%2Flist.m3u&prefix=albums%2Fempty%2F");
  check(
    "a zero-byte playlist is an empty page, not a 500",
    emptyPage.status === 200 && /This playlist has no entries\./.test(emptyPage.html),
    `status ${emptyPage.status}`,
  );
  const emptyFolder = await page("/browse?prefix=albums%2Fempty%2F");
  check(
    "a zero-byte playlist shows an empty count in its folder",
    emptyFolder.status === 200 && /Empty playlist/.test(emptyFolder.html),
    `status ${emptyFolder.status}`,
  );

  const percentPage = await page("/playlist?key=albums%2Fpercent%2Flist.m3u&prefix=albums%2Fpercent%2F");
  check(
    "a literal percent survives into the queue",
    percentPage.status === 200 && /data-play-key="albums\/percent\/100% Pure\.mp3"/.test(percentPage.html),
    `status ${percentPage.status}`,
  );
  const percentApi = await fetch(`${base}/api/play?${new URLSearchParams({ key: "albums/percent/100% Pure.mp3", prefix: "albums/percent/", playlist: "albums/percent/list.m3u" })}`);
  const percentBody = percentApi.status === 200 ? await percentApi.json() : {};
  const percentRange = percentBody.url
    ? await fetch(percentBody.url, { headers: { Range: "bytes=0-1023" } })
    : { status: 0, headers: new Headers() };
  check(
    "the literal percent reaches S3 as a key, not an escape",
    percentApi.status === 200 && percentRange.status === 206 && percentRange.headers.get("content-range") === "bytes 0-1023/2048",
    `${percentApi.status} ${percentRange.status} ${percentRange.headers.get("content-range")}`,
  );

  /* --- the page is styled and scripted ---------------------------------- */
  console.log("assets");
  const css = await fetch(`${base}/styles.css`);
  const cssBody = await css.text();
  const script = await fetch(`${base}/player.js`);
  const scriptBody = await script.text();
  const stateModule = await fetch(`${base}/player-state.mjs`);
  const stateBody = await stateModule.text();
  const assetSecurity = [css, script, stateModule].every(
    (response) =>
      response.headers.get("cache-control") === "no-store" &&
      response.headers.get("referrer-policy") === "no-referrer" &&
      response.headers.get("x-content-type-options") === "nosniff",
  );
  check("static assets carry no-store, no-referrer and nosniff", assetSecurity, "one or more assets missed a header");
  check("the stylesheet is served as CSS", css.status === 200 && /^text\/css/.test(css.headers.get("content-type") || ""), `${css.status} ${css.headers.get("content-type")}`);
  check("the stylesheet is a real stylesheet", cssBody.includes("--paper") && cssBody.length > 2000, `${cssBody.length} bytes`);
  check("the player script is served as JavaScript", script.status === 200 && /javascript/.test(script.headers.get("content-type") || ""), `${script.status} ${script.headers.get("content-type")}`);
  check("the player script can reveal the expired-link notice", scriptBody.includes("player-expired") && scriptBody.includes("auto-advance"), "the script cannot explain an expired link");
  check("the player script drives the list player", scriptBody.includes("list-player") && scriptBody.includes("/api/play") && scriptBody.includes("AbortController"), "the script cannot play a list");
  check("the player imports its state module", scriptBody.includes("player-state.mjs") && stateBody.includes("shouldRetry"), "the state module is not wired");
  check(
    "the player state module is served as JavaScript",
    stateModule.status === 200 && /javascript/.test(stateModule.headers.get("content-type") || ""),
    `${stateModule.status} ${stateModule.headers.get("content-type")}`,
  );

  /* --- nothing is proxied ----------------------------------------------- */
  const proxied = await fetch(`${base}/albums/alpha/01-intro.mp3`);
  check("the Worker does not proxy object bytes", proxied.status === 404, `status ${proxied.status}`);

  /* --- object edge cases ------------------------------------------------- */
  console.log("edge cases");
  const denied = await page("/track?key=misc%2Fsecret.mp3&prefix=misc%2F");
  check("an inaccessible object returns 403", denied.status === 403, `status ${denied.status}`);
  check("an inaccessible object renders a placeholder", /could not be read from storage/.test(denied.html));
  check("an inaccessible object renders no player", !/<audio/.test(denied.html));
  check("an inaccessible object offers no failing download", !/Download the track/.test(denied.html));

  const missing = await page("/track?key=albums%2Falpha%2Fgone.mp3&prefix=albums%2Falpha%2F");
  check("a missing object returns 404", missing.status === 404, `status ${missing.status}`);
  check("a missing object explains itself", /Track not found/.test(missing.html));

  const nonAudio = await page("/track?key=misc%2Fnot-a-track.wav&prefix=misc%2F");
  check("a non-MP3 object still gets a page", nonAudio.status === 200, `status ${nonAudio.status}`);
  check("a non-MP3 object is not played", /cannot be played here/.test(nonAudio.html) && !/<audio/.test(nonAudio.html));
  check("a non-MP3 object is still downloadable", /Download the track<\/a>/.test(nonAudio.html));

  const traversal = await page("/track?key=..%2F..%2Fetc%2Fpasswd");
  check("a traversal attempt is refused", traversal.status === 400, `status ${traversal.status}`);

  /* --- signature accounting --------------------------------------------- */
  check("the mock accepted every presigned URL", mock.stats.presignedBad === 0, JSON.stringify(mock.stats.rejected.slice(0, 3)));
  check("the mock accepted SDK requests", mock.stats.headerAuthBad === 0, JSON.stringify(mock.stats.rejected.slice(0, 3)));
  check("the mock validated at least three presigned GETs", mock.stats.presignedOk >= 3, `presignedOk=${mock.stats.presignedOk}`);

  await checkProductionEntry(await freePort());
  await checkUnconfiguredEntry(await freePort());

  /* --- overall health ---------------------------------------------------- */
  const serverErrors = statuses.filter((entry) => entry.status >= 500);
  check("no request returned a 5xx", serverErrors.length === 0, JSON.stringify(serverErrors));
  const bodies = [
    root,
    albums,
    alpha,
    page1,
    page2,
    page3,
    sorted,
    filtered,
    filteredPage1,
    bounded,
    unfilteredScan,
    intro,
    theme,
    boundary,
    middle,
    denied,
    missing,
    nonAudio,
    gamma,
    playlist,
    hlsPage,
    bigPage,
    utf8Page,
    emptyPage,
    emptyFolder,
    percentPage,
  ].filter(Boolean);
  if (filteredPage2) bodies.push(filteredPage2);
  if (boundaryNext) bodies.push(boundaryNext);
  check("no page leaked an internal error message", bodies.every((entry) => !/Request failed|TypeError|at Object\.|stack trace/.test(entry.html)));
  check(
    "every HTML page is no-store",
    bodies.every((entry) => (entry.headers.get("cache-control") || "").includes("no-store")),
    JSON.stringify(bodies.map((entry) => entry.headers.get("cache-control"))),
  );
} catch (error) {
  failures.push({ name: "harness", detail: error.stack || String(error) });
  console.log(`\nHARNESS ERROR: ${error.message}`);
} finally {
  await stopChild(wrangler);
  await mock.close();
}

const total = passes + failures.length;
console.log(`\n${passes}/${total} checks passed`);
console.log(`mock S3: ${mock.stats.list} list, ${mock.stats.head} head, ${mock.stats.get} get, ${mock.stats.presignedOk} presigned ok, ${mock.stats.presignedBad} presigned rejected`);
if (failures.length) {
  console.log("\nFailures:");
  for (const failure of failures) console.log(` - ${failure.name}${failure.detail ? `: ${failure.detail}` : ""}`);
  console.log(`\nwrangler log: ${logPath}`);
  process.exitCode = 1;
}
