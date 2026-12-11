// End-to-end check: the real Worker in workerd against a local mock S3.
//
//   node scripts/e2e.mjs        (npm run test:e2e)
//
// What is real here:
//   * wrangler dev runs the Worker bundle in workerd (same code path as a deploy)
//   * the Worker talks to S3 over HTTP with the AWS SDK, header-signed
//   * every presigned URL the Worker renders into a page is fetched, and its
//     SigV4 signature is verified by the mock, which recomputes it with
//     node:crypto
//   * the whole range matrix a browser uses to seek is exercised: full GET,
//     closed range, open-ended range, suffix range, a middle range on a 64 MB
//     object, and an unsatisfiable range
//
// What is substituted:
//   * S3 itself (scripts/mock-s3.mjs): two buckets served by one endpoint,
//     ListObjectsV2 with a delimiter, HeadObject, ranged GetObject, response
//     overrides, a denied object, and signature expiry. Every answer names the
//     bucket that was read, so a cross-bucket read cannot pass unnoticed.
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
import { createCustomPresigner } from "../src/presign/custom.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const TELE_BUCKET = "video-browser-e2e-tele";
const MOV_BUCKET = "video-browser-e2e-mov";
const API_BUCKETS = `tele=${TELE_BUCKET},mov=${MOV_BUCKET}`;
const PAGE_SIZE = 12;
const BIG_SIZE = 64 * 1024 * 1024;
const CONFIG_PATH = join(ROOT, "wrangler.e2e.jsonc");
const LOG_DIR = join(ROOT, ".wrangler", "e2e");

/* ------------------------------------------------------------- fixtures ---- */

/** MP4-container-shaped bytes; the mock only has to serve and slice them. */
function mp4Bytes(size, seed, { sparse = false } = {}) {
  const bytes = new Uint8Array(size);
  bytes.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  if (sparse) return bytes;
  for (let index = 12; index < size; index += 1) {
    bytes[index] = (index * 31 + seed * 7) & 0xff;
  }
  return bytes;
}

/** WebM/EBML-shaped bytes. */
function webmBytes(size, seed) {
  const bytes = new Uint8Array(size);
  bytes.set([0x1a, 0x45, 0xdf, 0xa3]);
  for (let index = 4; index < size; index += 1) {
    bytes[index] = (index * 17 + seed * 5) & 0xff;
  }
  return bytes;
}

function teleFixtures() {
  const objects = [];
  let etagCounter = 0;
  const add = (key, size, options = {}) => {
    etagCounter += 1;
    objects.push({
      key,
      bytes: options.bytes ?? (key.endsWith(".webm") ? webmBytes(size, etagCounter) : mp4Bytes(size, etagCounter, options)),
      contentType: options.contentType ?? "video/mp4",
      modified: options.modified ?? Date.parse("2024-05-01T10:00:00.000Z"),
      userMetadata: options.userMetadata ?? {},
      denied: options.denied ?? false,
      etag: `"etag-${etagCounter}"`,
    });
  };

  // Stored as octet-stream on purpose: the playback URL has to override the type,
  // or a browser may refuse to play a perfectly good MP4.
  add("screen/act-1/01-intro.mp4", 2048, { contentType: "application/octet-stream", userMetadata: { director: "Nina" } });
  add("screen/act-1/02-theme.webm", 4096, { contentType: "video/webm", modified: Date.parse("2024-06-02T08:09:10.000Z") });
  add("screen/act-1/notes.txt", 20, { contentType: "text/plain" });
  add("screen/act-2/01-one.mp4", 1024);
  add("screen/act-2/old.mkv", 300, { contentType: "video/x-matroska" });

  for (let index = 1; index <= 30; index += 1) {
    add(`bulk/${String(index).padStart(2, "0")}.mp4`, 512);
  }

  add("big/movie.mp4", BIG_SIZE, { sparse: true });

  add("misc/secret.mp4", 700, { denied: true });
  add("misc/not-a-video.wav", 300, { contentType: "audio/wav" });

  // 1,200 non-video objects so a filtered request hits the documented five-page /
  // 1,000-object scan bound. The only match sorts after the bound.
  for (let index = 1; index <= 1200; index += 1) {
    add(`scan/s${String(index).padStart(4, "0")}.wav`, 16, { contentType: "audio/wav" });
  }
  add("scan/z-needle.mp4", 100);

  return objects;
}

/**
 * The second bucket. It deliberately repeats folder names (`screen/`, and the
 * exact key `screen/act-2/01-one.mp4`) and holds one key that exists nowhere
 * else, so a page that reads the wrong bucket is visible rather than plausible.
 */
function movFixtures() {
  const make = (key, size, options = {}) => ({
    key,
    bytes: options.bytes ?? (key.endsWith(".webm") ? webmBytes(size, 3) : mp4Bytes(size, 5)),
    contentType: options.contentType ?? "video/mp4",
    modified: options.modified ?? Date.parse("2024-07-01T00:00:00.000Z"),
    userMetadata: options.userMetadata ?? {},
    denied: false,
    etag: `"etag-mov-${size}"`,
  });

  return [
    make("films/only-in-mov.mp4", 1500),
    make("films/second-mov.mp4", 800),
    make("screen/act-1/09-mov-only.mp4", 900),
    make("screen/act-1/notes.txt", 20, { contentType: "text/plain" }),
    // Same key as the tele bucket, different size: a leaked listing would show
    // the wrong number of bytes.
    make("screen/act-2/01-one.mp4", 4321),
  ];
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

const videoTitles = (html) => [...html.matchAll(/class="video-title" title="[^"]*">([^<]+)</g)].map((match) => match[1]);

/* -------------------------------------------------------------------- run --- */

const mock = await startMockS3({
  buckets: { [TELE_BUCKET]: teleFixtures(), [MOV_BUCKET]: movFixtures() },
  log: (line) => console.log(`        [mock] ${line}`),
});
const statsSnapshot = () => ({
  head: mock.stats.head,
  get: mock.stats.get,
  list: mock.stats.list,
  bytesServed: mock.stats.bytesServed,
});
const port = await freePort();
const base = `http://127.0.0.1:${port}`;

mkdirSync(LOG_DIR, { recursive: true });
const config = {
  name: "video-browser-e2e",
  main: "./src/dev-entry.mjs",
  compatibility_date: "2025-09-24",
  compatibility_flags: ["nodejs_compat"],
  alias: { "@aws-sdk/xml-builder": "@aws-sdk/xml-builder/dist-cjs/index.js" },
  assets: { directory: "./public", binding: "ASSETS", run_worker_first: true },
  vars: {
    BUCKETS: API_BUCKETS,
    DEFAULT_BUCKET_ALIAS: "tele",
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

async function page(path) {
  const response = await fetch(`${base}${path}`, { redirect: "manual" });
  return { status: response.status, html: await response.text(), headers: response.headers };
}

async function ranged(url, range) {
  const response = await fetch(url, { headers: range ? { Range: range } : {} });
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, bytes };
}

/**
 * The second phase uses the *production* entry (`src/worker.mjs`): Access is
 * configured, no token is sent, so every page must be refused before the Worker
 * touches storage. Only the authentication seam differs from a real deployment.
 */
async function checkProductionEntry(prodPort, { configured }) {
  const prodBase = `http://127.0.0.1:${prodPort}`;
  const prodConfig = {
    ...config,
    name: configured ? "video-browser-e2e-prod" : "video-browser-e2e-unconfigured",
    main: "./src/worker.mjs",
    vars: {
      ...config.vars,
      ...(configured ? { ACCESS_TEAM_DOMAIN: "e2e.cloudflareaccess.com", ACCESS_AUD: "e2e-audience-tag" } : {}),
    },
    dev: { port: prodPort, ip: "127.0.0.1" },
  };
  writeFileSync(CONFIG_PATH, `${JSON.stringify(prodConfig, null, 2)}\n`);

  const prodLog = openSync(join(LOG_DIR, configured ? "wrangler-production.log" : "wrangler-unconfigured.log"), "w");
  const before = statsSnapshot();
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
    const video = await fetch(`${prodBase}/video?key=screen%2Fact-1%2F01-intro.mp4&prefix=screen%2Fact-1%2F`, { redirect: "manual" });
    const asset = await fetch(`${prodBase}/styles.css`, { redirect: "manual" });
    const expected = configured ? 401 : 503;

    console.log(configured ? "\nproduction entry" : "\nunconfigured production entry");
    check("production /api/health stays public", health.status === 200, `status ${health.status}`);
    check(
      configured ? "production /browse without a token is 401" : "production without Access settings fails closed with 503",
      browse.status === expected,
      `status ${browse.status}`,
    );
    check(
      configured ? "production /video without a token is 401" : "an unconfigured video page fails closed too",
      video.status === expected,
      `status ${video.status}`,
    );
    check(
      configured ? "production static assets are gated too" : "an unconfigured asset request fails closed too",
      asset.status === expected,
      `status ${asset.status}`,
    );
    if (configured) {
      check("production 401 carries WWW-Authenticate", browse.headers.get("www-authenticate") === "Bearer", String(browse.headers.get("www-authenticate")));
      check("production 401 renders the sign-in page", /Sign in through Cloudflare Access/.test(body));
    } else {
      check("the 503 says the deployment is not configured", /Authentication is not configured/.test(body));
    }
    check(
      "production touches no storage before authentication",
      JSON.stringify(statsSnapshot()) === JSON.stringify(before),
      JSON.stringify({ before, after: statsSnapshot() }),
    );
  } finally {
    await stopChild(child);
  }
}

try {
  await waitForHealth(base, wrangler);
  console.log(`\nvideo-browser e2e: worker ${base} → mock S3 ${mock.origin}\n`);

  /* --- root listing ------------------------------------------------------ */
  console.log("browse");
  const root = await page("/browse");
  check("root /browse returns 200", root.status === 200, `status ${root.status}`);
  check(
    "root lists the top-level folders",
    ["screen", "bulk", "big", "misc", "scan"].every((name) => root.html.includes(`href="/browse?prefix=${name}%2F"`)),
  );
  check("root counts its folders and points into them", /5 folders\. Open one to see its videos\./.test(root.html), firstMatch(root.html, /<p class="notice" role="status">([^<]*)</) || "no notice");
  check("root does not claim an empty folder", !/This folder has no videos/.test(root.html));
  check("root does not lecture about S3 ordering", !/ascending key order/.test(root.html));
  check("the development entry marks its responses", root.headers.get("x-video-browser-auth") === "disabled-local-development");
  check("page shell has a skip link and landmarks", /class="skip-link" href="#main"/.test(root.html) && /<main id="main">/.test(root.html));

  const screen = await page("/browse?prefix=screen%2F");
  check("a sub-prefix returns 200", screen.status === 200, `status ${screen.status}`);
  check("breadcrumbs mark the current folder", /<li aria-current="page">screen<\/li>/.test(screen.html));
  check("breadcrumbs link back to the root", /<a href="\/browse">All videos<\/a>/.test(screen.html));
  check("subfolders are listed", /href="\/browse\?prefix=screen%2Fact-1%2F"/.test(screen.html) && /href="\/browse\?prefix=screen%2Fact-2%2F"/.test(screen.html));

  const beforeGrid = statsSnapshot();
  const alpha = await page("/browse?prefix=screen%2Fact-1%2F");
  const afterGrid = statsSnapshot();
  check("a folder of videos lists only playable containers", JSON.stringify(videoTitles(alpha.html)) === JSON.stringify(["01-intro.mp4", "02-theme.webm"]), JSON.stringify(videoTitles(alpha.html)));
  check("videos show size and a compact UTC date", /<span class="video-meta" title="2024-05-01 10:00:00 UTC">2\.0 KB · 1 May 2024<\/span>/.test(alpha.html));
  check("non-video objects are counted, not hidden", /Not shown: 1 object that is not playable video\./.test(alpha.html));
  check("no browsing request signs a URL", !/X-Amz-Signature/.test(alpha.html), "a listing page rendered a signed URL");
  check("a listing embeds no player and no list player", !/<video/.test(alpha.html) && !/data-play-key/.test(alpha.html));
  check(
    "a listing makes no per-object call",
    afterGrid.head === beforeGrid.head && afterGrid.get === beforeGrid.get,
    `head +${afterGrid.head - beforeGrid.head}, get +${afterGrid.get - beforeGrid.get}`,
  );

  /* --- pagination -------------------------------------------------------- */
  const page1 = await page("/browse?prefix=bulk%2F");
  check("page 1 shows a full page of videos", (page1.html.match(/class="video"/g) || []).length === PAGE_SIZE, `${(page1.html.match(/class="video"/g) || []).length} videos`);
  const nextHref = firstMatch(page1.html, /<a class="next" rel="next" href="([^"]+)"/);
  check("page 1 offers a keyset cursor for page 2", Boolean(nextHref) && /after=bulk%2F12\.mp4/.test(nextHref), nextHref || "no next link");
  check("page 1 has no no-op First page link", !/<a class="first"/.test(page1.html));

  const page2 = await page(unescapeAttribute(nextHref || "/browse?prefix=bulk%2F"));
  check("page 2 returns 200", page2.status === 200, `status ${page2.status}`);
  check("page 2 continues exactly after the cursor", JSON.stringify(videoTitles(page2.html).slice(0, 3)) === JSON.stringify(["13.mp4", "14.mp4", "15.mp4"]), JSON.stringify(videoTitles(page2.html).slice(0, 3)));

  const page2Next = firstMatch(page2.html, /<a class="next" rel="next" href="([^"]+)"/);
  const page3 = await page(unescapeAttribute(page2Next || "/browse?prefix=bulk%2F"));
  check("page 3 holds the remainder", (page3.html.match(/class="video"/g) || []).length === 6, `${(page3.html.match(/class="video"/g) || []).length} videos`);
  check("page 3 says the listing ended", /End of this listing/.test(page3.html));
  check("page 3 offers a First page link", /<a class="first" href="\/browse\?prefix=bulk%2F">First page<\/a>/.test(page3.html));

  /* --- in-page sort ------------------------------------------------------ */
  const sorted = await page("/browse?prefix=screen%2Fact-1%2F&sort=size&order=desc");
  check(
    "sort label states the page bound and video count",
    /Sorted by size \(descending\) — within this page \(2 videos\) only, not across the folder/.test(sorted.html),
    "missing the page-scoped sort label",
  );
  check("sort offers a Reset link", /<a class="reset" href="\/browse\?prefix=screen%2Fact-1%2F">Reset<\/a>/.test(sorted.html));

  /* --- filters and the scan bound --------------------------------------- */
  const unfilteredScan = await page("/browse?prefix=scan%2F");
  check(
    "an unfiltered page that stops scanning states its real bound",
    /The scan stopped after 5 listing pages \(60 objects examined\), so this folder may hold videos that are not listed here\./.test(unfilteredScan.html),
    firstMatch(unfilteredScan.html, /The scan stopped after[^<]*/) || "no scan bound",
  );
  check("the unfiltered bound never claims a fixed 1,000-object scan", !/scan stopped at the 1,000 object limit/.test(unfilteredScan.html));

  const filtered = await page("/browse?prefix=screen%2Fact-1%2F&q=theme");
  check("filter reports matched versus examined", /Matched 1 of 3 examined objects for “theme”; this page shows 1 video\./.test(filtered.html), firstMatch(filtered.html, /<p class="notice" role="status">([^<]*)</) || "no notice");

  const bounded = await page("/browse?prefix=scan%2F&q=needle");
  check("filter stops at the 1,000-object bound", /Matched 0 of 1,000 examined objects for “needle”; this page shows 0 videos\./.test(bounded.html), firstMatch(bounded.html, /<p class="notice" role="status">([^<]*)</) || "no notice");
  check("filter admits the bound hid possible matches", /The scan stopped at that limit, so a later object may also match/.test(bounded.html));
  check("filter states the scan never covers the folder", /never the whole folder/.test(bounded.html));
  check("filtered empty state offers Clear filter", /Clear filter<\/a>/.test(bounded.html));

  /* --- video page -------------------------------------------------------- */
  console.log("video");
  const beforeVideo = statsSnapshot();
  const intro = await page("/video?key=screen%2Fact-1%2F01-intro.mp4&prefix=screen%2Fact-1%2F");
  const afterVideo = statsSnapshot();
  check("video page returns 200", intro.status === 200, `status ${intro.status}`);
  check(
    "video page renders a native player",
    /<video class="player" id="video-player" controls playsinline preload="metadata" aria-label="Player for 01-intro" src="/.test(intro.html),
  );
  check("video page states the position on the page", /Video 1 of 2 on this page/.test(intro.html));
  check("video page links to the next video", /<a rel="next" href="\/video\?key=screen%2Fact-1%2F02-theme\.webm/.test(intro.html));
  check("video page has no previous video", /No previous video on this page/.test(intro.html));
  check("stored object facts are a collapsed disclosure", /<details class="panel disclosure">/.test(intro.html) && /<dt>ETag<\/dt>/.test(intro.html));
  check("S3 user metadata is shown", /Nina/.test(intro.html));
  check(
    "the page states the instant the signed link expires",
    /signed until \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC \(60 minutes from now\)/.test(intro.html),
    firstMatch(intro.html, /signed until[^<]*/) || "no expiry statement",
  );
  check(
    "the player carries the expiry for its failure message",
    /data-expires-at="\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z"/.test(intro.html) && /id="player-expired" hidden/.test(intro.html) && /id="player-reload"/.test(intro.html),
    "no expiry data or recovery control",
  );
  check("a video page makes exactly one HEAD request", afterVideo.head - beforeVideo.head === 1, `head +${afterVideo.head - beforeVideo.head}`);
  check("a video page fetches no object bytes itself", afterVideo.get === beforeVideo.get, `get +${afterVideo.get - beforeVideo.get}`);

  const playUrl = unescapeAttribute(firstMatch(intro.html, /<video class="player"[^>]*\ssrc="([^"]+)"/) || "");
  const downloadUrl = unescapeAttribute(firstMatch(intro.html, /<a class="button" href="([^"]+)" rel="nofollow" aria-label="Download 01-intro\.mp4">/) || "");
  const play = new URL(playUrl);
  const download = new URL(downloadUrl);

  check("the playback URL is presigned", (play.searchParams.get("X-Amz-Signature") || "").length === 64, playUrl);
  check("the playback URL asks for the container type", play.searchParams.get("response-content-type") === "video/mp4", String(play.searchParams.get("response-content-type")));
  check("the playback URL is not an attachment", play.searchParams.get("response-content-disposition") === null);
  check("the playback URL names the page's key", play.pathname === `/${TELE_BUCKET}/screen/act-1/01-intro.mp4`, play.pathname);
  check(
    "the download URL is an attachment",
    /^attachment; filename="01-intro\.mp4"$/.test(download.searchParams.get("response-content-disposition") || ""),
    String(download.searchParams.get("response-content-disposition")),
  );
  check("the download URL has no type override", download.searchParams.get("response-content-type") === null);
  check("the download URL names the same key", download.pathname === play.pathname, download.pathname);
  check("the two URLs are signed independently", download.searchParams.get("X-Amz-Signature") !== play.searchParams.get("X-Amz-Signature"));

  /* --- range matrix ------------------------------------------------------ */
  console.log("range");
  const full = await ranged(playUrl);
  check("a full GET answers 200", full.status === 200, `status ${full.status}`);
  check("a full GET advertises byte ranges", full.headers.get("accept-ranges") === "bytes", String(full.headers.get("accept-ranges")));
  check("a full GET carries the whole length", full.headers.get("content-length") === "2048" && full.bytes.length === 2048, `${full.headers.get("content-length")} / ${full.bytes.length}`);
  check("the signed type override reaches the response", full.headers.get("content-type") === "video/mp4", String(full.headers.get("content-type")));

  const headRange = await ranged(playUrl, "bytes=0-1023");
  check("a closed range answers 206", headRange.status === 206, `status ${headRange.status}`);
  check("a closed range carries its Content-Range", headRange.headers.get("content-range") === "bytes 0-1023/2048", String(headRange.headers.get("content-range")));
  check("a closed range returns exactly the asked bytes", headRange.bytes.length === 1024, `${headRange.bytes.length} bytes`);

  const openRange = await ranged(playUrl, "bytes=1024-");
  check("an open-ended range answers 206", openRange.status === 206, `status ${openRange.status}`);
  check("an open-ended range runs to the end", openRange.headers.get("content-range") === "bytes 1024-2047/2048" && openRange.bytes.length === 1024, String(openRange.headers.get("content-range")));

  const suffixRange = await ranged(playUrl, "bytes=-1024");
  check("a suffix range answers 206", suffixRange.status === 206, `status ${suffixRange.status}`);
  check("a suffix range is the last bytes", suffixRange.headers.get("content-range") === "bytes 1024-2047/2048" && suffixRange.bytes.length === 1024, String(suffixRange.headers.get("content-range")));
  check("a ranged request keeps the signed type override", suffixRange.headers.get("content-type") === "video/mp4", String(suffixRange.headers.get("content-type")));

  const unsatisfiable = await ranged(playUrl, "bytes=2048-");
  check("an unsatisfiable range answers 416", unsatisfiable.status === 416, `status ${unsatisfiable.status}`);
  check("a 416 states the object size", unsatisfiable.headers.get("content-range") === "bytes */2048", String(unsatisfiable.headers.get("content-range")));

  const bigPage = await page("/video?key=big%2Fmovie.mp4&prefix=big%2F");
  const bigUrl = unescapeAttribute(firstMatch(bigPage.html, /<video class="player"[^>]*\ssrc="([^"]+)"/) || "");
  const beforeSeek = mock.stats.bytesServed;
  const middle = await ranged(bigUrl, "bytes=33554432-33555455");
  const servedForSeek = mock.stats.bytesServed - beforeSeek;
  check("a middle range on a 64 MB object answers 206", middle.status === 206, `status ${middle.status}`);
  check("a middle range returns exactly 1,024 bytes", middle.bytes.length === 1024, `${middle.bytes.length} bytes`);
  check("a middle range carries the full size", middle.headers.get("content-range") === `bytes 33554432-33555455/${BIG_SIZE}`, String(middle.headers.get("content-range")));
  check("a seek does not download the object", servedForSeek <= 64 * 1024, `${servedForSeek} bytes served for a 1,024-byte seek`);

  /* --- expired link ------------------------------------------------------ */
  const expiredPresigner = createCustomPresigner({
    bucket: TELE_BUCKET,
    region: "us-east-1",
    credentials: { accessKeyId: MOCK_ACCESS_KEY_ID, secretAccessKey: MOCK_SECRET_ACCESS_KEY },
    endpoint: mock.origin,
    now: () => Date.now() - 2 * 60 * 60 * 1000,
  });
  const expiredUrl = await expiredPresigner.presignGet("screen/act-1/01-intro.mp4", { expiresIn: 60, responseContentType: "video/mp4" });
  const expired = await fetch(expiredUrl);
  const expiredBody = await expired.text();
  check("an expired signed URL is refused by storage", expired.status === 403, `status ${expired.status}`);
  check("the refusal names the expiry", /expired signature/.test(expiredBody), expiredBody.slice(0, 120));

  /* --- navigation contract ---------------------------------------------- */
  console.log("navigation");
  const boundary = await page("/video?key=bulk%2F12.mp4&prefix=bulk%2F");
  const continueHref = firstMatch(boundary.html, /<a rel="next" href="([^"]+)">Continue to the next page<\/a>/);
  const boundaryNext = firstMatch(boundary.html, /data-next="([^"]+)"/);
  check("the last video of a page offers the next page", /Video 12 of 12 on this page/.test(boundary.html) && Boolean(continueHref), continueHref || "no continue link");
  check("auto-advance uses exactly the continue link", Boolean(continueHref) && boundaryNext === continueHref, `data-next ${boundaryNext} vs link ${continueHref}`);

  const page2First = await page("/video?key=bulk%2F13.mp4&prefix=bulk%2F&after=bulk%2F12.mp4");
  check("the first video of page 2 is positioned on that page", /Video 1 of 12 on this page/.test(page2First.html));
  check("the first video of page 2 has no previous video", /No previous video on this page/.test(page2First.html));
  check("the first video of page 2 links forward", /<a rel="next" href="\/video\?key=bulk%2F14\.mp4&amp;prefix=bulk%2F&amp;after=bulk%2F12\.mp4&amp;size=12">Next video<\/a>/.test(page2First.html));
  check("back to the folder keeps the cursor", /<a class="video-back" href="\/browse\?prefix=bulk%2F&amp;after=bulk%2F12\.mp4&amp;size=12">Back to the folder<\/a>/.test(page2First.html));

  const lastVideo = await page("/video?key=bulk%2F30.mp4&prefix=bulk%2F&after=bulk%2F24.mp4");
  check("the last video of the last page has no next video", /Video 6 of 6 on this page/.test(lastVideo.html) && /No next video on this page/.test(lastVideo.html));
  check("the last video of the last page has no continue link", !/Continue to the next page/.test(lastVideo.html));
  check("the last video of the last page has no auto-advance target", !/data-next=/.test(lastVideo.html));

  /* --- non-video and denied pages --------------------------------------- */
  const notes = await page("/video?key=screen%2Fact-1%2Fnotes.txt&prefix=screen%2Fact-1%2F");
  check("a non-video object gets no player", notes.status === 200 && !/<video/.test(notes.html), `status ${notes.status}`);
  check("a non-video object says why it cannot play", /This file is not a video container this page can play/.test(notes.html));
  check("a non-video object is still downloadable", /Download the video<\/a>/.test(notes.html) && !/response-content-type/.test(notes.html));

  const denied = await page("/video?key=misc%2Fsecret.mp4&prefix=misc%2F");
  check("a denied object is a 403 placeholder", denied.status === 403, `status ${denied.status}`);
  check("a denied object has no player and no download", !/<video/.test(denied.html) && !/Download the video/.test(denied.html));
  check("a denied object says it could not be read", /could not be read from storage/.test(denied.html));

  const missing = await page("/video?key=screen%2Fact-1%2Fgone.mp4&prefix=screen%2Fact-1%2F");
  check("a missing object is a 404 page", missing.status === 404, `status ${missing.status}`);

  const beforeTraversal = statsSnapshot();
  const traversal = await page("/video?key=..%2F..%2Fetc%2Fpasswd");
  check("a traversal key is a 400", traversal.status === 400, `status ${traversal.status}`);
  check("a traversal key never reaches storage", JSON.stringify(statsSnapshot()) === JSON.stringify(beforeTraversal));

  /* --- two buckets ------------------------------------------------------- */
  console.log("buckets");
  const requestsSince = (index) => mock.stats.requests.slice(index);

  const defaultRoot = await page("/browse");
  check(
    "the default page lists the default bucket only",
    /prefix=bulk%2F/.test(defaultRoot.html) && !/prefix=films%2F/.test(defaultRoot.html),
    "the other bucket's folder appeared on the default page",
  );
  check(
    "the switcher marks the current bucket and links the other one",
    /<a class="bucket" href="\/browse" aria-current="page">Tele<\/a>/.test(defaultRoot.html) &&
      /<a class="bucket" href="\/browse\?b=mov">Mov<\/a>/.test(defaultRoot.html),
    firstMatch(defaultRoot.html, /<nav class="bucket-switch"[\s\S]*?<\/nav>/) || "no switcher",
  );

  const movRoot = await page("/browse?b=mov");
  check(
    "the mov page lists the mov bucket only",
    movRoot.status === 200 && /prefix=films%2F/.test(movRoot.html) && !/prefix=bulk%2F/.test(movRoot.html),
    `status ${movRoot.status}`,
  );

  const movAlpha = await page("/browse?b=mov&prefix=screen%2Fact-1%2F");
  check(
    "the same folder shows that bucket's own files",
    JSON.stringify(videoTitles(movAlpha.html)) === JSON.stringify(["09-mov-only.mp4"]),
    JSON.stringify(videoTitles(movAlpha.html)),
  );

  const teleAlpha = await page("/browse?prefix=screen%2Fact-1%2F");
  check("the default bucket folder does not show the mov file", !/09-mov-only\.mp4/.test(teleAlpha.html));

  const bucketPrefix = await page("/browse?prefix=screen%2F");
  check(
    "a folder page carries the bucket into the switch link and keeps the folder",
    /<a class="bucket" href="\/browse\?b=mov&amp;prefix=screen%2F">Mov<\/a>/.test(bucketPrefix.html),
    firstMatch(bucketPrefix.html, /<nav class="bucket-switch"[\s\S]*?<\/nav>/) || "no switcher",
  );

  const beforeMovVideo = mock.stats.requests.length;
  const movVideo = await page("/video?key=films%2Fonly-in-mov.mp4&prefix=films%2F&b=mov");
  const movUrl = unescapeAttribute(firstMatch(movVideo.html, /<video class="player"[^>]*\ssrc="([^"]+)"/) || "");
  const movPlay = new URL(movUrl);
  check(
    "a mov video page signs a mov URL",
    movVideo.status === 200 && movPlay.pathname === `/${MOV_BUCKET}/films/only-in-mov.mp4`,
    movPlay.pathname,
  );
  check(
    "a mov video page reads only the mov bucket",
    requestsSince(beforeMovVideo).every((entry) => entry.bucket === MOV_BUCKET),
    JSON.stringify(requestsSince(beforeMovVideo).map((entry) => entry.bucket)),
  );
  check(
    "a mov video page keeps prev/next inside the mov bucket",
    /<a rel="next" href="\/video\?key=films%2Fsecond-mov\.mp4&amp;b=mov&amp;prefix=films%2F&amp;size=12">Next video<\/a>/.test(movVideo.html),
    firstMatch(movVideo.html, /<a rel="next"[^>]*>/) || "no next link",
  );

  const beforeCross = mock.stats.requests.length;
  const cross = await page("/video?key=films%2Fonly-in-mov.mp4");
  check("a mov-only key on the default bucket is a 404", cross.status === 404, `status ${cross.status}`);
  check("a mov-only key signs nothing", !/X-Amz-Signature/.test(cross.html));
  check(
    "a mov-only key never reaches the mov bucket",
    requestsSince(beforeCross).every((entry) => entry.bucket === TELE_BUCKET),
    JSON.stringify(requestsSince(beforeCross).map((entry) => entry.bucket)),
  );

  const beforeBadAlias = mock.stats.requests.length;
  const unknownAlias = await page("/browse?b=nope");
  const uppercaseAlias = await page("/browse?b=MOV");
  check("an unknown bucket alias is a 400", unknownAlias.status === 400, `status ${unknownAlias.status}`);
  check("an uppercase alias is a 400", uppercaseAlias.status === 400, `status ${uppercaseAlias.status}`);
  check(
    "a bad alias reaches no storage at all",
    mock.stats.requests.length === beforeBadAlias,
    `${mock.stats.requests.length - beforeBadAlias} storage requests`,
  );

  const paged = await page("/browse?prefix=bulk%2F&after=bulk%2F12.mp4");
  check(
    "switching bucket keeps the folder and drops the cursor",
    /<a class="bucket" href="\/browse\?b=mov&amp;prefix=bulk%2F">Mov<\/a>/.test(paged.html),
    firstMatch(paged.html, /<nav class="bucket-switch"[\s\S]*?<\/nav>/) || "no switcher",
  );

  const beforeMovRange = mock.stats.requests.length;
  const movRange = await ranged(movUrl, "bytes=100-199");
  check("a ranged read of a mov URL answers 206", movRange.status === 206, `status ${movRange.status}`);
  check("a mov range returns the asked bytes", movRange.bytes.length === 100, `${movRange.bytes.length} bytes`);
  check(
    "a mov range reads the mov bucket",
    requestsSince(beforeMovRange).length === 1 && requestsSince(beforeMovRange)[0].bucket === MOV_BUCKET,
    JSON.stringify(requestsSince(beforeMovRange)),
  );
  check(
    "both buckets were read during the run",
    mock.stats.buckets[TELE_BUCKET] > 0 && mock.stats.buckets[MOV_BUCKET] > 0,
    JSON.stringify(mock.stats.buckets),
  );

  /* --- signature verification ------------------------------------------- */
  check(
    "every request was SigV4-verified",
    mock.stats.headerAuthBad === 0 && mock.stats.presignedBad === 1,
    JSON.stringify({ headerAuthBad: mock.stats.headerAuthBad, presignedBad: mock.stats.presignedBad }),
  );
  check(
    "the only rejected signature was the deliberately expired one",
    mock.stats.rejected.length === 1 && /expired signature/.test(mock.stats.rejected[0].reason),
    JSON.stringify(mock.stats.rejected),
  );
  check(
    "both signing paths were exercised",
    mock.stats.presignedOk > 0 && mock.stats.headerAuthOk > 0,
    JSON.stringify({ presignedOk: mock.stats.presignedOk, headerAuthOk: mock.stats.headerAuthOk }),
  );

  /* --- production entry -------------------------------------------------- */
  await checkProductionEntry(await freePort(), { configured: false });
  await checkProductionEntry(await freePort(), { configured: true });
} finally {
  await stopChild(wrangler);
  await mock.close();
}

console.log(`\n${passes} passed, ${failures.length} failed`);
if (failures.length) {
  for (const failure of failures) console.log(`  FAILED: ${failure.name}${failure.detail ? ` — ${failure.detail}` : ""}`);
  process.exitCode = 1;
}
