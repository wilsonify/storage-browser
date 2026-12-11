// Browser acceptance check: the real pages, in a real Chromium, actually play.
//
//   node scripts/browser-e2e.mjs        (npm run test:browser)
//
// scripts/e2e.mjs proves the HTTP contract with fetch. This proves the part a
// fetch cannot: that the native <video> element decodes the bytes, seeks inside
// them with range requests, and that public/player.js explains a failure.
//
// What is real:
//   * the Worker bundle in workerd (`wrangler dev`), two buckets, real SigV4 —
//     only the Access JWT is replaced (src/dev-entry.mjs, the same seam as e2e)
//   * a real MP4, downloaded once into the system temp folder (no ffmpeg here)
//   * a real Chrome, driven over the DevTools Protocol. No browser package is
//     installed, so this speaks CDP directly over Node's built-in WebSocket.
//
// What is substituted:
//   * S3 (scripts/mock-s3.mjs), which verifies every signature and serves ranges
//   * the page clock, for the expired-link case only, shifted past the signed
//     expiry through Page.addScriptToEvaluateOnNewDocument
//
// One environment variable: CHROME_PATH overrides the browser binary.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MOCK_ACCESS_KEY_ID, MOCK_SECRET_ACCESS_KEY, startMockS3 } from "./mock-s3.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CONFIG_PATH = join(ROOT, "wrangler.e2e.jsonc");
const LOG_DIR = join(ROOT, ".wrangler", "browser-e2e");
const WORK_DIR = join(tmpdir(), "video-browser-browser-e2e");

const TELE_BUCKET = "video-browser-browser-tele";
const MOV_BUCKET = "video-browser-browser-mov";
const PAGE_SIZE = 6;

// A larger file is deliberate: a 5-second 1 MB clip is buffered whole before the
// first seek, so it cannot show that seeking uses byte ranges. The first entry
// that downloads and parses as an MP4 wins; the small one is the last resort.
const SAMPLE_URLS = [
  "https://test-videos.co.uk/vids/bigbuckbunny/mp4/h264/720/Big_Buck_Bunny_720_10s_10MB.mp4",
  "https://download.samplelib.com/mp4/sample-30s.mp4",
  "https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4",
];

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter(Boolean);

/* ------------------------------------------------------------- reporting --- */

const failures = [];
let passes = 0;

function check(name, condition, detail = "") {
  if (condition) {
    passes += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failures.push({ name, detail: String(detail) });
    console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* --------------------------------------------------------------- fixtures -- */

/** A real MP4, cached in the temp folder so a re-run needs no network. */
async function sampleMp4() {
  const cachePath = join(WORK_DIR, "sample.mp4");
  if (existsSync(cachePath)) {
    const cached = new Uint8Array(readFileSync(cachePath));
    if (cached.length > 10_000) return { bytes: cached, source: `cache ${cachePath}` };
  }

  mkdirSync(WORK_DIR, { recursive: true });
  const problems = [];
  for (const url of SAMPLE_URLS) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      if (!response.ok) {
        problems.push(`${url} -> HTTP ${response.status}`);
        continue;
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      const isMp4 = bytes.length > 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
      if (!isMp4) {
        problems.push(`${url} -> not an MP4 (${bytes.length} bytes)`);
        continue;
      }
      writeFileSync(cachePath, bytes);
      return { bytes, source: url };
    } catch (error) {
      problems.push(`${url} -> ${error.message}`);
    }
  }

  throw new Error(`could not download a real MP4: ${problems.join("; ")}`);
}

/** Bytes that claim to be an MP4 and are not one. */
function brokenBytes() {
  const bytes = new Uint8Array(4096);
  const text = new TextEncoder().encode("this file is not a video, only a name that ends in .mp4\n");
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = text[index % text.length];
  return bytes;
}

function object(key, bytes, { contentType = "video/mp4", modified = Date.parse("2024-05-01T10:00:00Z") } = {}) {
  return { key, bytes, contentType, modified, userMetadata: {}, denied: false, etag: `"etag-${key}"` };
}

/* --------------------------------------------------------------- processes -- */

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
    await sleep(400);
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

/* ------------------------------------------------------------------ Chrome -- */

function findChrome() {
  for (const candidate of CHROME_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`no Chrome binary found (tried ${CHROME_CANDIDATES.join(", ")}); set CHROME_PATH`);
}

async function launchChrome() {
  const binary = findChrome();
  const profile = mkdtempSync(join(tmpdir(), "video-browser-chrome-"));
  const child = spawn(
    binary,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-extensions",
      "--mute-audio",
      "--autoplay-policy=no-user-gesture-required",
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  const portFile = join(profile, "DevToolsActivePort");
  const deadline = Date.now() + 30_000;
  while (!existsSync(portFile)) {
    if (child.exitCode !== null) throw new Error(`Chrome exited with code ${child.exitCode}`);
    if (Date.now() > deadline) throw new Error("Chrome did not open its DevTools port");
    await sleep(150);
  }
  const port = Number(readFileSync(portFile, "utf8").split("\n")[0].trim());

  const version = await fetch(`http://127.0.0.1:${port}/json/version`).then((response) => response.json());
  const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json());
  const page = targets.find((target) => target.type === "page");
  if (!page) throw new Error("Chrome opened no page target");

  return { child, profile, port, version: version.Browser || "unknown", websocketUrl: page.webSocketDebuggerUrl };
}

/** A tiny CDP client: one page target, request/response by id. */
class Devtools {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = null;
  }

  async open() {
    this.socket = new WebSocket(this.url);
    this.socket.addEventListener("message", (event) => this.#handle(event.data));
    this.socket.addEventListener("close", () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new Error("DevTools connection closed"));
      this.pending.clear();
    });
    await new Promise((resolve, reject) => {
      this.socket.addEventListener("open", resolve, { once: true });
      this.socket.addEventListener("error", () => reject(new Error("DevTools connection failed")), { once: true });
    });
  }

  #handle(raw) {
    let message;
    try {
      message = JSON.parse(typeof raw === "string" ? raw : raw.toString());
    } catch {
      return;
    }
    if (message.id === undefined) return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`));
    else pending.resolve(message.result);
  }

  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error("DevTools connection closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.      pending.set(id, { resolve, reject, method });
      this.socket.send(JSON.stringify({ id, method, params }));
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`${method}: timed out`));
      }, 30_000);
      timer.unref?.();
    });
  }

  /** Evaluates an expression in the page and returns its value. */
  async evaluate(expression) {
    const { result, exceptionDetails } = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (exceptionDetails) {
      const text = exceptionDetails.exception?.description || exceptionDetails.text || "page threw";
      throw new Error(text.split("\n")[0]);
    }
    return result?.value;
  }

  /** Polls an expression until it is truthy, then returns that value. */
  async waitFor(expression, { timeout = 15_000, interval = 150, label = "condition" } = {}) {
    const deadline = Date.now() + timeout;
    let last = null;
    while (Date.now() < deadline) {
      try {
        const value = await this.evaluate(expression);
        if (value) return value;
        last = value;
      } catch (error) {
        last = error.message;
      }
      await sleep(interval);
    }
    throw new Error(`${label} did not become true: ${JSON.stringify(last)}`);
  }

  /** Navigates and waits for the new document, hash included. */
  async goto(url, { timeout = 20_000 } = {}) {
    const wanted = new URL(url);
    const wantedPath = `${wanted.pathname}${wanted.search}${wanted.hash}`;
    await this.send("Page.navigate", { url });
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      try {
        const state = await this.evaluate("document.readyState");
        const here = await this.evaluate("`${location.pathname}${location.search}${location.hash}`");
        if (state === "complete" && here === wantedPath) return;
      } catch {
        /* the old document is being replaced */
      }
      await sleep(150);
    }
    throw new Error(`page did not reach ${wantedPath}`);
  }

  close() {
    try {
      this.socket.close();
    } catch {
      /* already closed */
    }
  }
}

/* --------------------------------------------------------------- page bits -- */

const VIDEO_STATE = `(() => {
  const v = document.querySelector("video");
  if (!v) return null;
  return {
    readyState: v.readyState,
    width: v.videoWidth,
    duration: v.duration,
    controls: v.controls,
    src: v.currentSrc || v.getAttribute("src") || "",
    errorCode: v.error ? v.error.code : 0,
  };
})()`;

const decoded = (state) =>
  Boolean(state) && state.readyState >= 2 && state.width > 0 && Number.isFinite(state.duration) && state.duration > 0;

/** A wait that reports a miss instead of throwing, so the failure keeps its evidence. */
async function settle(devtools, expression, options) {
  try {
    return await devtools.waitFor(expression, options);
  } catch {
    return null;
  }
}

const failureState = `(() => {
  const v = document.querySelector("video");
  const note = document.getElementById("player-expired");
  const reload = document.getElementById("player-reload");
  const recovery = document.getElementById("player-recovery");
  if (!v || !note) return { missing: true, hasVideo: Boolean(v), hasNote: Boolean(note) };
  return {
    errorCode: v.error ? v.error.code : 0,
    readyState: v.readyState,
    hidden: note.hidden,
    text: note.textContent.trim(),
    reloadText: reload ? reload.textContent.trim() : null,
    recoveryHidden: recovery ? recovery.hidden : null,
  };
})()`;

/* -------------------------------------------------------------------- run --- */

const media = await sampleMp4();
// PAGE_SIZE has a floor of 6, so a page that can still point at a next page
// needs seven videos in the folder. Only the first two are real media.
const teleObjects = [
  object("films/01-flower.mp4", media.bytes),
  object("films/02-second.mp4", media.bytes, { modified: Date.parse("2024-06-02T09:00:00Z") }),
  object("films/03-broken.mp4", brokenBytes()),
];
for (let index = 4; index <= 7; index += 1) {
  teleObjects.push(object(`films/0${index}-filler.mp4`, brokenBytes(), { modified: Date.parse(`2024-07-0${index - 3}T09:00:00Z`) }));
}

const objects = {
  [TELE_BUCKET]: teleObjects,
  [MOV_BUCKET]: [
    object("films/only-in-mov.mp4", media.bytes),
    object("films/flower.mp4", media.bytes, { modified: Date.parse("2025-01-02T09:00:00Z") }),
  ],
};

const mock = await startMockS3({ buckets: objects, log: (line) => console.log(`        [mock] ${line}`) });
const port = await freePort();
const base = `http://127.0.0.1:${port}`;

mkdirSync(LOG_DIR, { recursive: true });
writeFileSync(
  CONFIG_PATH,
  `${JSON.stringify(
    {
      name: "video-browser-browser-e2e",
      main: "./src/dev-entry.mjs",
      compatibility_date: "2025-09-24",
      compatibility_flags: ["nodejs_compat"],
      alias: { "@aws-sdk/xml-builder": "@aws-sdk/xml-builder/dist-cjs/index.js" },
      assets: { directory: "./public", binding: "ASSETS", run_worker_first: true },
      vars: {
        BUCKETS: `tele=${TELE_BUCKET},mov=${MOV_BUCKET}`,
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
    },
    null,
    2,
  )}\n`,
);

const wranglerLog = openSync(join(LOG_DIR, "wrangler.log"), "w");
const wrangler = spawn(
  process.execPath,
  [join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js"), "dev", "--local", "--config", CONFIG_PATH, "--port", String(port), "--ip", "127.0.0.1"],
  { cwd: ROOT, stdio: ["ignore", wranglerLog, wranglerLog] },
);

let chrome = null;
let devtools = null;

try {
  await waitForHealth(base, wrangler);
  chrome = await launchChrome();
  devtools = new Devtools(chrome.websocketUrl);
  await devtools.open();
  await devtools.send("Page.enable");
  await devtools.send("Runtime.enable");

  console.log(`\nvideo-browser browser e2e: ${base} → mock S3 ${mock.origin}`);
  console.log(`Chrome: ${chrome.version} | media: ${media.source} (${media.bytes.length} bytes)\n`);

  const teleVideo = `${base}/video?key=films%2F01-flower.mp4&prefix=films%2F`;

  /* --- decode ------------------------------------------------------------ */
  console.log("playback");
  await devtools.goto(teleVideo);
  const firstState = await devtools.waitFor(
    `(() => { const s = ${VIDEO_STATE}; return s && s.readyState >= 2 && s.width > 0 && s.duration > 0 ? s : null; })()`,
    { label: "the video to decode", timeout: 20_000 },
  );
  check(
    "the browser decodes the video (readyState, width, duration)",
    decoded(firstState),
    JSON.stringify(firstState),
  );
  check("the element carries native controls", firstState.controls === true, String(firstState.controls));

  const played = await devtools.evaluate(`(async () => {
    const v = document.querySelector("video");
    v.muted = true;
    const before = v.currentTime;
    try {
      await v.play();
    } catch (error) {
      return { error: String(error) };
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const after = v.currentTime;
    v.pause();
    return { before, after, paused: v.paused };
  })()`);
  check(
    "play() advances currentTime",
    !played.error && played.after - played.before > 0.3,
    JSON.stringify(played),
  );

  /* --- seeking ----------------------------------------------------------- */
  const seekTo = (fraction) =>
    devtools.evaluate(`(async () => {
      const v = document.querySelector("video");
      const target = ${fraction} * v.duration;
      await new Promise((resolve) => {
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          resolve();
        };
        v.addEventListener("seeked", finish, { once: true });
        setTimeout(finish, 8000);
        v.currentTime = target;
      });
      return { duration: v.duration, target, time: v.currentTime, errorCode: v.error ? v.error.code : 0 };
    })()`);

  const beforeSeek = { ranges: mock.stats.rangeRequests, bytes: mock.stats.bytesServed };
  const middle = await seekTo(0.5);
  check(
    "a seek to the middle lands on the requested time",
    Math.abs(middle.time - middle.target) <= 0.5,
    JSON.stringify(middle),
  );

  const nearEnd = await seekTo(0.85);
  check(
    "a seek near the end lands on the requested time",
    Math.abs(nearEnd.time - nearEnd.target) <= 0.5,
    JSON.stringify(nearEnd),
  );
  const afterSeek = { ranges: mock.stats.rangeRequests, bytes: mock.stats.bytesServed };
  const servedForSeeks = afterSeek.bytes - beforeSeek.bytes;
  check(
    "seeking did not download the object again, and every object request was a range request",
    servedForSeeks < media.bytes.length && mock.stats.fullGets === 0 && mock.stats.rangeRequests > 0,
    JSON.stringify({
      rangeRequestsTotal: afterSeek.ranges,
      rangeRequestsDuringSeeks: afterSeek.ranges - beforeSeek.ranges,
      bytesServedDuringSeeks: servedForSeeks,
      fullGets: mock.stats.fullGets,
      objectBytes: media.bytes.length,
    }),
  );

  /* --- resume from #t= --------------------------------------------------- */
  await devtools.goto(`${teleVideo}#t=2`);
  const resumed = await devtools
    .waitFor(`(() => { const v = document.querySelector("video"); return v && v.currentTime >= 1.5 ? v.currentTime : null; })()`, {
      label: "the saved position to be restored",
      timeout: 15_000,
    })
    .catch((error) => ({ error: error.message }));
  check("a #t=2 fragment resumes near 2 seconds", typeof resumed === "number" && resumed >= 1.5, JSON.stringify(resumed));

  /* --- next video -------------------------------------------------------- */
  console.log("navigation");
  await devtools.goto(teleVideo);
  const nextLink = await devtools.waitFor(
    `(() => { const a = document.querySelector('a[rel="next"]'); return a && a.getAttribute("href"); })()`,
    { label: "a next link", timeout: 10_000 },
  );
  check(
    "the next link stays in the default bucket",
    nextLink.includes("key=films%2F02-second.mp4") && !nextLink.includes("b="),
    nextLink,
  );

  await devtools.goto(`${base}${nextLink.replace(/&amp;/g, "&")}`);
  const secondState = await devtools.waitFor(
    `(() => { const s = ${VIDEO_STATE}; return s && s.readyState >= 1 ? s : null; })()`,
    { label: "the next video's source", timeout: 20_000 },
  );
  const secondPath = new URL(secondState.src).pathname;
  check(
    "navigating to it plays the next key from the same bucket",
    secondPath === `/${TELE_BUCKET}/films/02-second.mp4`,
    secondPath,
  );

  /* --- auto-advance target ---------------------------------------------- */
  await devtools.goto(`${base}/video?key=films%2F06-filler.mp4&prefix=films%2F`);
  await devtools.waitFor(`(() => Boolean(document.querySelector("video[data-auto-advance]")))()`, { label: "the player" });
  const autoAdvance = await devtools.evaluate(`(() => {
    const v = document.querySelector("video");
    const link = [...document.querySelectorAll('a[rel="next"]')].find((a) => /next page/i.test(a.textContent));
    return { dataNext: v.getAttribute("data-next"), continueHref: link ? link.getAttribute("href") : null, hasAttribute: v.hasAttribute("data-auto-advance") };
  })()`);
  check(
    "the last video of the page points auto-advance at the next page",
    autoAdvance.hasAttribute &&
      Boolean(autoAdvance.dataNext) &&
      autoAdvance.dataNext === autoAdvance.continueHref &&
      autoAdvance.dataNext.includes("after="),
    JSON.stringify(autoAdvance),
  );

  /* --- bucket switch ---------------------------------------------------- */
  await devtools.goto(`${base}/browse?b=mov`);
  const switcher = await devtools.evaluate(`(() => [...document.querySelectorAll(".bucket-switch a")].map((a) => ({
    label: a.textContent.trim(),
    href: a.getAttribute("href"),
    current: a.getAttribute("aria-current") === "page",
  })))()`);
  check("the switcher lists both buckets", switcher.length === 2 && switcher[0].label === "Tele" && switcher[1].label === "Mov", JSON.stringify(switcher));
  check(
    "the mov page marks Mov current and links Tele back to /browse",
    switcher[1]?.current === true && switcher[0]?.current === false && switcher[0]?.href === "/browse",
    JSON.stringify(switcher),
  );

  await devtools.goto(`${base}/browse?b=mov&prefix=films%2F`);
  const movListing = await devtools.evaluate(`(() => [...document.querySelectorAll(".video-title")].map((n) => n.textContent))()`);
  check("the mov bucket lists only its own objects", movListing.includes("only-in-mov.mp4") && !movListing.includes("01-flower.mp4"), JSON.stringify(movListing));

  await devtools.goto(`${base}/video?key=films%2Fonly-in-mov.mp4&b=mov&prefix=films%2F`);
  const movState = await devtools.waitFor(`(() => { const s = ${VIDEO_STATE}; return s && s.src ? s : null; })()`, {
    label: "the mov player source",
    timeout: 20_000,
  });
  const movPath = new URL(movState.src).pathname;
  check("a mov video page signs a mov-bucket URL", movPath === `/${MOV_BUCKET}/films/only-in-mov.mp4`, movPath);

  /* --- bad codec -------------------------------------------------------- */
  console.log("failures");
  await devtools.goto(`${base}/video?key=films%2F03-broken.mp4&prefix=films%2F`);
  const browserFailure = await settle(
    devtools,
    `(() => {
      const state = ${failureState};
      return state.hidden === false ? state : null;
    })()`,
    { label: "the media-failure message", timeout: 15_000 },
  );
  const ownFailure = browserFailure ?? (await devtools.evaluate(failureState));
  check(
    "the browser rejects the bytes that are not a video",
    ownFailure.errorCode === 4 || ownFailure.errorCode === 3,
    JSON.stringify(ownFailure),
  );

  // The same page, with the error raised after the page's script has attached.
  // This proves the explanation path itself; the check above stays the evidence
  // for whether the page explains a failure the element raises on its own.
  const lateFailure = await devtools.evaluate(`(() => {
    const v = document.querySelector("video");
    v.dispatchEvent(new Event("error"));
    return ${failureState};
  })()`);
  check(
    "an error raised after load explains the codec, not the expiry",
    lateFailure.hidden === false && /codec/i.test(lateFailure.text) && !/expired at/i.test(lateFailure.text),
    JSON.stringify(lateFailure),
  );
  check(
    "a media failure offers a reload control",
    lateFailure.recoveryHidden === false && /reload/i.test(lateFailure.reloadText || ""),
    JSON.stringify(lateFailure),
  );
  check(
    "a decode failure the element raises by itself is explained without a synthetic event",
    Boolean(browserFailure) && /codec/i.test(browserFailure.text),
    JSON.stringify(ownFailure),
  );

  /* --- expired link ------------------------------------------------------ */
  // player.js reads the expiry once, at load. Shifting the page clock past the
  // signed expiry is the only honest way to reach that branch without waiting
  // an hour for a real link to expire.
  const shift = await devtools.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "(() => { const original = Date.now; const offset = 2 * 60 * 60 * 1000; Date.now = () => original() + offset; })();",
  });
  await devtools.goto(teleVideo);
  await devtools.waitFor(`(() => { const s = ${VIDEO_STATE}; return s && s.readyState >= 2 ? true : null; })()`, {
    label: "the video to decode with the shifted clock",
    timeout: 20_000,
  });
  const expired = await devtools.evaluate(`(() => {
    const v = document.querySelector("video");
    v.pause();
    v.dispatchEvent(new Event("error"));
    return ${failureState};
  })()`);
  check(
    "an error past the signed expiry is explained as an expired link",
    expired.hidden === false && /expired at/i.test(expired.text) && /reload and resume/i.test(expired.text),
    JSON.stringify(expired),
  );
  check(
    "the expired link offers Reload and resume",
    expired.recoveryHidden === false && /reload and resume/i.test(expired.reloadText || ""),
    JSON.stringify(expired),
  );
  await devtools.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: shift.identifier });
} finally {
  devtools?.close();
  if (chrome) {
    await stopChild(chrome.child);
    try {
      rmSync(chrome.profile, { recursive: true, force: true });
    } catch {
      /* a locked profile is not a test failure */
    }
  }
  await stopChild(wrangler);
  await mock.close();
}

console.log(
  `\nmock S3 evidence: ${JSON.stringify({
    rangeRequests: mock.stats.rangeRequests,
    fullGets: mock.stats.fullGets,
    bytesServed: mock.stats.bytesServed,
    objectBytes: media.bytes.length,
    perBucket: mock.stats.buckets,
  })}`,
);
console.log(`\n${passes} passed, ${failures.length} failed`);
if (failures.length) {
  for (const failure of failures) console.log(`  FAILED: ${failure.name}${failure.detail ? ` — ${failure.detail}` : ""}`);
  process.exitCode = 1;
}
