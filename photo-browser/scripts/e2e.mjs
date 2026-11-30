// End-to-end check: the real Worker in workerd against a local mock S3.
//
//   node scripts/e2e.mjs        (npm run test:e2e)
//
// What is real here:
//   * wrangler dev runs the Worker bundle in workerd (same code path as a deploy)
//   * the Worker talks to S3 over HTTP with the AWS SDK, header-signed
//   * every presigned URL in the rendered HTML is fetched and its SigV4 signature
//     is verified by the mock, which recomputes it with node:crypto
//
// What is substituted:
//   * S3 itself (scripts/mock-s3.mjs): ListObjectsV2 with a delimiter,
//     HeadObject, ranged GetObject, and a denied object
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
import { buildJpeg, buildTiff } from "../test/helpers.mjs";
import { MOCK_ACCESS_KEY_ID, MOCK_SECRET_ACCESS_KEY, startMockS3 } from "./mock-s3.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BUCKET = "photo-browser-e2e";
const PAGE_SIZE = 12;
const CONFIG_PATH = join(ROOT, "wrangler.e2e.jsonc");
const LOG_DIR = join(ROOT, ".wrangler", "e2e");

/* ------------------------------------------------------------- fixtures ---- */

function buildLateExifJpeg() {
  const bytes = [0xff, 0xd8];
  const segment = (marker, payload) => {
    const length = payload.length + 2;
    bytes.push(0xff, marker, (length >> 8) & 0xff, length & 0xff, ...payload);
  };
  const padding = new Array(60000).fill(0x41);
  // Three 60 KiB APP2 segments put the EXIF header past the 128 KiB inspection
  // window, which is the only honest way to produce a `truncated` result.
  segment(0xe2, padding);
  segment(0xe2, padding);
  segment(0xe2, padding);
  segment(0xe1, [0x45, 0x78, 0x69, 0x66, 0x00, 0x00, ...buildTiff({ make: "Nikon", model: "Z6" })]);
  segment(0xc0, [8, 0x0b, 0xb8, 0x0f, 0xa0, 1, 1, 0x11, 0]);
  segment(0xda, [1, 1, 0, 0, 63, 0]);
  bytes.push(0x00, 0x11, 0x22);
  return new Uint8Array(bytes);
}

function fixtures() {
  const objects = [];
  let etagCounter = 0;
  const add = (key, bytes, options = {}) => {
    etagCounter += 1;
    objects.push({
      key,
      bytes,
      contentType: options.contentType ?? "image/jpeg",
      modified: options.modified ?? Date.parse("2024-05-01T10:00:00.000Z"),
      userMetadata: options.userMetadata ?? {},
      denied: options.denied ?? false,
      etag: `"etag-${etagCounter}"`,
    });
  };

  const exif = buildTiff({
    make: "Canon",
    model: "EOS R6",
    capturedAt: "2024-05-01T10:11:12",
    exposure: [1, 250],
    aperture: [28, 10],
    iso: 200,
    focalLength: [50, 1],
    lens: "RF 50mm F1.8 STM",
    gps: {
      latitudeRef: "N",
      latitude: [[51, 1], [30, 1], [2520, 100]],
      longitudeRef: "W",
      longitude: [[0, 1], [7, 1], [2820, 100]],
      altitude: [3500, 100],
    },
  });

  add("photos/IMG_0001.JPG", buildJpeg({ tiff: exif, width: 4000, height: 3000 }), {
    modified: Date.parse("2024-05-01T10:11:12.000Z"),
    userMetadata: { album: "spring-trip" },
  });
  add("photos/IMG_0002.JPG", buildJpeg({ tiff: null, width: 1920, height: 1080 }), {
    modified: Date.parse("2024-06-02T08:09:10.000Z"),
  });
  add("photos/big-window.JPG", buildLateExifJpeg());
  add("photos/CLIP.HEIC", new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]), {
    contentType: "image/heic",
  });
  add("photos/note.txt", new TextEncoder().encode("not a photo"), { contentType: "text/plain" });
  add("photos/secret.jpg", buildJpeg({ tiff: null }), { denied: true });

  add("photos/2024/IMG_0100.JPG", buildJpeg({ tiff: buildTiff({ make: "Canon" }) }));
  add("photos/2025/IMG_0200.JPG", buildJpeg({ tiff: null }));

  for (let index = 1; index <= 20; index += 1) {
    add(`bulk/${String(index).padStart(2, "0")}.jpg`, buildJpeg({ tiff: null, width: 800, height: 600 }));
  }

  // 1,200 objects so a filtered request hits the documented five-page / 1,000
  // object scan bound. The only match sorts after the bound.
  for (let index = 1; index <= 1200; index += 1) {
    add(`scan/s${String(index).padStart(4, "0")}.jpg`, buildJpeg({ tiff: null, width: 8, height: 8 }));
  }
  add("scan/z-needle.jpg", buildJpeg({ tiff: null, width: 8, height: 8 }));

  // Enough late-sorting top-level folders to push some past the first PAGE_SIZE
  // entries. The FOLDERS section must still list all of them on page 1.
  for (let index = 0; index < 10; index += 1) {
    add(`z-archive-${String(index).padStart(2, "0")}/IMG.jpg`, buildJpeg({ tiff: null, width: 8, height: 8 }));
  }

  // Reserved metadata namespace: must never appear in a listing or be browsable.
  add(".photo-browser/folders/abc.json", new TextEncoder().encode("{}"), { contentType: "application/json" });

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
      spawn(join(process.env.SystemRoot || "C:\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], {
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

/* -------------------------------------------------------------------- run --- */

const objects = fixtures();
const mock = await startMockS3({ bucket: BUCKET, objects, log: (line) => console.log(`        [mock] ${line}`) });
const port = await freePort();
const base = `http://127.0.0.1:${port}`;

mkdirSync(LOG_DIR, { recursive: true });
const config = {
  name: "photo-browser-e2e",
  main: "./src/dev-entry.mjs",
  compatibility_date: "2025-09-24",
  compatibility_flags: ["nodejs_compat"],
  alias: { "@aws-sdk/xml-builder": "@aws-sdk/xml-builder/dist-cjs/index.js" },
  assets: { directory: "./public", binding: "ASSETS", run_worker_first: true },
  vars: {
    PHOTO_BROWSER_BUCKET: BUCKET,
    ALLOWED_BUCKETS: BUCKET,
    AWS_REGION: "us-east-1",
    AWS_ACCESS_KEY_ID: MOCK_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: MOCK_SECRET_ACCESS_KEY,
    S3_ENDPOINT: mock.origin,
    PAGE_SIZE: String(PAGE_SIZE),
    METADATA_PREFIX: ".photo-browser/",
    THUMB_PREFIX: "",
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

let statuses = [];

/**
 * The second phase uses the *production* entry (`src/worker.mjs`): Access is
 * configured, no token is sent, so every page must be refused before the Worker
 * touches storage. Only the authentication seam differs from a real deployment.
 */
async function checkProductionEntry(prodPort) {
  const prodBase = `http://127.0.0.1:${prodPort}`;
  const prodConfig = {
    ...config,
    name: "photo-browser-e2e-prod",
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
  const before = mock.stats.list;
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

    console.log("production entry");
    check("production /api/health stays public", health.status === 200, `status ${health.status}`);
    check(
      "production /browse without a token is 401",
      browse.status === 401 && browse.headers.get("www-authenticate") === "Bearer",
      `status ${browse.status}, www-authenticate ${browse.headers.get("www-authenticate")}`,
    );
    check("production 401 renders the sign-in page", /Sign in through Cloudflare Access/.test(body));
    check("production static assets are gated too", asset.status === 401, `status ${asset.status}`);
    check("production touches no storage before authentication", mock.stats.list === before, `list calls went from ${before} to ${mock.stats.list}`);
  } finally {
    await stopChild(child);
  }
}

async function page(path) {
  const response = await fetch(`${base}${path}`, { redirect: "manual" });
  statuses.push({ path, status: response.status });
  return { status: response.status, html: await response.text(), headers: response.headers };
}

try {
  await waitForHealth(base, wrangler);
  console.log(`\nphoto-browser e2e: worker ${base} → mock S3 ${mock.origin}\n`);

  /* --- root listing ------------------------------------------------------ */
  console.log("browse");
  const root = await page("/browse");
  check("root /browse returns 200", root.status === 200, `status ${root.status}`);
  check(
    "root lists folders",
    /href="\/browse\?prefix=bulk%2F"/.test(root.html) && /href="\/browse\?prefix=photos%2F"/.test(root.html) && /href="\/browse\?prefix=scan%2F"/.test(root.html),
  );
  check("reserved metadata prefix is hidden", !root.html.includes(".photo-browser"), "the reserved folder leaked into the listing");
  check("root notice states S3 order", /ascending key order/.test(root.html));
  check("page shell has a skip link and landmarks", /class="skip-link" href="#main"/.test(root.html) && /<main id="main">/.test(root.html));
  check("folders and photos have quiet section labels", /id="folders-heading">Folders<\/h2>/.test(root.html));
  check("the plain first page has no no-op Reset link", !/class="reset"/.test(root.html));

  const rootFolderList = firstMatch(root.html, /<ul class="folders">([\s\S]*?)<\/ul>/);
  const rootFolderLinks = (rootFolderList?.match(/<li><a /g) || []).length;
  check(
    "root FOLDERS lists every top-level folder, including ones past page 1",
    rootFolderLinks === 13 && /href="\/browse\?prefix=z-archive-09%2F"/.test(rootFolderList || ""),
    `${rootFolderLinks} folder links`,
  );

  const rootNextHref = firstMatch(root.html, /<a class="next" rel="next" href="([^"]+)"/);
  check(
    "root page 1 offers a cursor link for page 2",
    Boolean(rootNextHref) && /after=/.test(rootNextHref),
    rootNextHref || "no next link on the root page",
  );
  const rootPage2 = await page(unescapeAttribute(rootNextHref || "/browse"));
  const rootPage2FolderList = firstMatch(rootPage2.html, /<ul class="folders">([\s\S]*?)<\/ul>/);
  const rootPage2FolderLinks = (rootPage2FolderList?.match(/<li><a /g) || []).length;
  check("root page 2 returns 200", rootPage2.status === 200, `status ${rootPage2.status}`);
  check(
    "root page 2 still lists every top-level folder",
    rootPage2FolderLinks === 13 && /href="\/browse\?prefix=bulk%2F"/.test(rootPage2FolderList || ""),
    `${rootPage2FolderLinks} folder links`,
  );
  check("root page 2 keeps the reserved metadata prefix hidden", !rootPage2.html.includes(".photo-browser"));

  /* --- sub-prefix -------------------------------------------------------- */
  const photos = await page("/browse?prefix=photos%2F");
  check("sub-prefix returns 200", photos.status === 200, `status ${photos.status}`);
  check("breadcrumbs mark the current folder", /<li aria-current="page">photos<\/li>/.test(photos.html));
  check("breadcrumb links back to the root", /<a href="\/browse">All photos<\/a>/.test(photos.html));
  check("subfolders are listed", /href="\/browse\?prefix=photos%2F2024%2F"/.test(photos.html) && /2025\//.test(photos.html));
  check("tile images are lazy and no-referrer", /<img src="[^"]+" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">/.test(photos.html));
  check("grid has tiles for every file", (photos.html.match(/class="tile"/g) || []).length === 6, `${(photos.html.match(/class="tile"/g) || []).length} tiles`);
  check("non-previewable file gets a placeholder tile", /tile-placeholder/.test(photos.html), "note.txt has no placeholder");
  check(
    "tiles show a compact UTC date with the full value in a title",
    /<span class="tile-meta" title="2024-05-01 10:00:00 UTC">[^<]*1 May 2024<\/span>/.test(photos.html),
    "tile caption is missing the short date or full title",
  );
  check(
    "grid has a labelled Photos section",
    /id="photos-heading">Photos<\/h2>/.test(photos.html),
  );
  check(
    "lightbox has previous, next, a counter and a failure placeholder",
    /id="viewer-prev"/.test(photos.html) &&
      /id="viewer-next"/.test(photos.html) &&
      /id="viewer-counter"/.test(photos.html) &&
      /id="viewer-fallback"/.test(photos.html),
  );

  const tileUrl = firstMatch(photos.html, /<img src="([^"]*photos\/IMG_0001\.JPG[^"]*)"/);
  check("tile uses a presigned URL on the mock", Boolean(tileUrl) && tileUrl.includes("X-Amz-Signature=") && tileUrl.startsWith(mock.origin));

  /* --- pagination -------------------------------------------------------- */
  const page1 = await page("/browse?prefix=bulk%2F");
  check("page 1 shows a full page", (page1.html.match(/class="tile"/g) || []).length === PAGE_SIZE);
  const nextHref = firstMatch(page1.html, /<a class="next" rel="next" href="([^"]+)"/);
  check("page 1 offers a Next link with a keyset cursor", Boolean(nextHref) && /after=bulk%2F12\.jpg/.test(nextHref), nextHref || "no next link");
  check("page 1 has no no-op First page link", !/<a class="first"/.test(page1.html));

  const page2 = await page(unescapeAttribute(nextHref || "/browse?prefix=bulk%2F"));
  check("page 2 returns 200", page2.status === 200, `status ${page2.status}`);
  check("page 2 shows the remainder", (page2.html.match(/class="tile"/g) || []).length === 20 - PAGE_SIZE);
  check("page 2 says the listing ended", /End of this listing/.test(page2.html));
  check("page 2 has no Next link", !/class="next"/.test(page2.html));
  check("page 2 offers a First page link", /<a class="first" href="\/browse\?prefix=bulk%2F">First page<\/a>/.test(page2.html));

  /* --- in-page sort ------------------------------------------------------ */
  const sorted = await page("/browse?prefix=bulk%2F&sort=size&order=desc");
  check("sort label states the page bound and object count", /sorted within this page \(12 objects\)/.test(sorted.html), "missing 'sorted within this page (12 objects)'");
  check("sort label denies folder-wide coverage", /not across the folder/.test(sorted.html));
  check("sort offers a Reset link", /<a class="reset" href="\/browse\?prefix=bulk%2F">Reset<\/a>/.test(sorted.html));

  /* --- filters ----------------------------------------------------------- */
  const filtered = await page("/browse?prefix=photos%2F&q=IMG");
  if (process.env.E2E_DEBUG) console.log(`        notice: ${firstMatch(filtered.html, /<p class="notice" role="status">([^<]*)</)}`);
  check("filter reports matched versus examined", /Matched 2 of 6 examined objects/.test(filtered.html), "missing 'Matched 2 of 6 examined objects'");
  check("filter states the scan bound", /at most 1,000 objects/.test(filtered.html) && /never the whole folder/.test(filtered.html));
  check("filter skips subfolders and says so", /subfolders are skipped/.test(filtered.html));

  const bounded = await page("/browse?prefix=scan%2F&q=needle");
  if (process.env.E2E_DEBUG) console.log(`        notice: ${firstMatch(bounded.html, /<p class="notice" role="status">([^<]*)</)}`);
  check("filter stops at the 1,000 object bound", /Matched 0 of 1000 examined objects/.test(bounded.html), "scan bound not reported");
  check("filter admits the bound hid possible matches", /scan stopped at that limit/.test(bounded.html));
  check(
    "filtered empty state offers Clear filter without changing the folder",
    /<a class="button" href="\/browse\?prefix=scan%2F">Clear filter<\/a>/.test(bounded.html),
  );

  const fav = await page("/browse?prefix=photos%2F&fav=1");
  check("fav is reported as not applied", /Not applied: the favourite filter needs Phase 2/.test(fav.html), "fav was silently ignored");
  check("fav does not filter or empty the page", (fav.html.match(/class="tile"/g) || []).length === 6);

  /* --- photo: EXIF + GPS -------------------------------------------------- */
  console.log("photo");
  const withExif = await page("/photo?key=photos%2FIMG_0001.JPG&prefix=photos%2F");
  check("photo page returns 200", withExif.status === 200, `status ${withExif.status}`);
  check("photo page shows the image", /class="photo-image"/.test(withExif.html));
  check("photo page has the S3 panel", /Stored object/.test(withExif.html) && /Object key/.test(withExif.html));
  check("photo page has the image panel", /Image metadata/.test(withExif.html));
  check("photo page has the Phase 2 placeholder", /Application metadata/.test(withExif.html) && /Phase 2/.test(withExif.html));
  check("EXIF fields are read", /EOS R6/.test(withExif.html) && /RF 50mm F1\.8 STM/.test(withExif.html));
  check("image metadata comes before the stored-object panel", withExif.html.indexOf("Image metadata") < withExif.html.indexOf("Stored object"));
  check("stored object fields are in a collapsed disclosure", /<details class="panel disclosure">/.test(withExif.html));
  check(
    "photo page offers Open original in a new tab",
    /<a href="[^"]*photos\/IMG_0001\.JPG[^"]*" target="_blank" rel="noopener noreferrer">Open original<\/a>/.test(withExif.html),
    "missing the Open original action",
  );
  check("photo page has a JS-only keyboard hint", /class="photo-hint"/.test(withExif.html));
  check("GPS is rendered on the private page", /<dt>GPS<\/dt><dd>(?!unavailable)[^<]+<\/dd>/.test(withExif.html), "GPS row missing or unavailable");
  check("S3 user metadata is shown", /spring-trip/.test(withExif.html));
  // S3 lists by UTF-8 byte order, so CLIP.HEIC precedes IMG_0001.JPG.
  check("photo navigation shows position", /Photo 2 of 6 on this page/.test(withExif.html), firstMatch(withExif.html, /class="position muted">([^<]*)</) || "no position label");
  check("photo navigation has a next photo", /rel="next" href="\/photo\?key=photos%2FIMG_0002\.JPG/.test(withExif.html));

  const photoUrl = firstMatch(withExif.html, /<img class="photo-image" src="([^"]+)"/);
  const downloadHref = firstMatch(withExif.html, /<a href="([^"]*response-content-disposition[^"]*)" rel="nofollow">Download/);

  /* --- photo: absent EXIF ------------------------------------------------ */
  const noExif = await page("/photo?key=photos%2FIMG_0002.JPG&prefix=photos%2F");
  check("absent EXIF is stated, not faked", /carries no embedded EXIF metadata/.test(noExif.html));
  check("absent EXIF still reports dimensions", /<dt>Width<\/dt><dd>1920 px<\/dd>/.test(noExif.html));
  check("absent EXIF leaves GPS unavailable", /<dt>GPS<\/dt><dd>unavailable<\/dd>/.test(noExif.html));

  /* --- photo: truncated window ------------------------------------------ */
  const truncated = await page("/photo?key=photos%2Fbig-window.JPG&prefix=photos%2F");
  check("truncated inspection is stated", /Not fully inspected/.test(truncated.html), "no truncation message");
  check("truncated inspection names the limited read", /first 128 KiB/.test(truncated.html));
  check("truncated inspection does not fabricate EXIF", !/Nikon/.test(truncated.html));

  /* --- photo: unsupported type ------------------------------------------ */
  const unsupported = await page("/photo?key=photos%2FCLIP.HEIC&prefix=photos%2F");
  check("unsupported type renders no <img>", !/class="photo-image"/.test(unsupported.html));
  check("unsupported type explains itself", /no inline preview/.test(unsupported.html));
  check("unsupported type offers the download link", /Download the original/.test(unsupported.html));
  check("unsupported type says metadata was not inspected", /not inspected for this file type/.test(unsupported.html));

  /* --- photo: inaccessible object --------------------------------------- */
  const denied = await page("/photo?key=photos%2Fsecret.jpg&prefix=photos%2F");
  check("inaccessible object returns 403", denied.status === 403, `status ${denied.status}`);
  check("inaccessible object renders a placeholder", /could not be read from storage/.test(denied.html));
  check("inaccessible object renders no <img>", !/class="photo-image"/.test(denied.html));
  check("inaccessible object says unavailable", /<dt>Size<\/dt><dd>unavailable<\/dd>/.test(denied.html) && /<dt>ETag<\/dt><dd>unavailable<\/dd>/.test(denied.html));
  check("inaccessible object offers no failing download", !/Download the original/.test(denied.html));
  check("inaccessible object offers no failing original link", !/Open original/.test(denied.html));

  /* --- photo: missing object -------------------------------------------- */
  const missing = await page("/photo?key=photos%2Fmissing.jpg&prefix=photos%2F");
  check("missing object returns 404", missing.status === 404, `status ${missing.status}`);
  check("missing object explains itself", /Photo not found/.test(missing.html));

  /* --- reserved prefix --------------------------------------------------- */
  const reserved = await page("/browse?prefix=.photo-browser%2F");
  check("reserved prefix is refused", reserved.status === 400, `status ${reserved.status}`);

  /* --- presigned URLs are real ------------------------------------------ */
  console.log("presigned URLs");
  const tileResponse = await fetch(unescapeAttribute(tileUrl || "about:blank"));
  const tileBytes = tileResponse.ok ? new Uint8Array(await tileResponse.arrayBuffer()) : new Uint8Array(0);
  check("presigned thumbnail is accepted", tileResponse.status === 200, `status ${tileResponse.status}`);
  check("presigned thumbnail returns JPEG bytes", tileBytes.length > 100 && tileResponse.headers.get("content-type") === "image/jpeg", `${tileBytes.length} bytes, ${tileResponse.headers.get("content-type")}`);

  const photoResponse = await fetch(unescapeAttribute(photoUrl || "about:blank"));
  const photoBytes = photoResponse.ok ? new Uint8Array(await photoResponse.arrayBuffer()) : new Uint8Array(0);
  check("presigned full image is accepted", photoResponse.status === 200, `status ${photoResponse.status}`);
  check("presigned full image returns bytes", photoBytes.length > 100);

  const downloadResponse = await fetch(unescapeAttribute(downloadHref || "about:blank"));
  check("presigned download is accepted", downloadResponse.status === 200, `status ${downloadResponse.status}`);
  check(
    "download signs an attachment disposition",
    /attachment; filename="IMG_0001\.JPG"/.test(downloadResponse.headers.get("content-disposition") || ""),
    downloadResponse.headers.get("content-disposition") || "no disposition",
  );

  /* --- signature accounting -------------------------------------------- */
  check("mock accepted every presigned URL", mock.stats.presignedBad === 0, JSON.stringify(mock.stats.rejected.slice(0, 3)));
  check("mock accepted SDK requests", mock.stats.headerAuthBad === 0, JSON.stringify(mock.stats.rejected.slice(0, 3)));
  check("mock validated at least three presigned GETs", mock.stats.presignedOk >= 3, `presignedOk=${mock.stats.presignedOk}`);

  await checkProductionEntry(await freePort());

  /* --- overall health ---------------------------------------------------- */
  const serverErrors = statuses.filter((entry) => entry.status >= 500);
  check("no request returned a 5xx", serverErrors.length === 0, JSON.stringify(serverErrors));
  const bodies = [root, photos, page1, page2, sorted, filtered, bounded, fav, withExif, noExif, truncated, unsupported, denied, missing, reserved];
  check("no page leaked an internal error message", bodies.every((entry) => !/Request failed|TypeError|at Object\.|stack trace/.test(entry.html)));
  check(
    "every HTML page is no-store",
    bodies.every((entry) => (entry.headers.get("cache-control") || "").includes("no-store")),
    JSON.stringify(bodies.filter((entry) => !(entry.headers.get("cache-control") || "").includes("no-store")).map((entry) => entry.headers.get("cache-control"))),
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
