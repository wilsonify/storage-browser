import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { S3Client } from "@aws-sdk/client-s3";
import { fromIni } from "@aws-sdk/credential-providers";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { getRawAsset, isSea } from "node:sea";
import { AwsS3Ops } from "./s3-ops.mjs";
import { OperationStore } from "./operations-store.mjs";
import { OperationsWorker } from "./operations-worker.mjs";
import {
  MAX_PLAYLIST_BYTES,
  configuredPlaylistRootPrefix,
  decodePlaylistText,
  isM3uKey,
  playlistWriteCondition,
} from "./playlist-root.mjs";
import { validateBucketName, validateObjectKey } from "./cloudflare/s3-adapter.mjs";

const PORT = Number.parseInt(process.env.S3_BROWSER_PORT || "3737", 10);
const HOST = process.env.S3_BROWSER_HOST || "127.0.0.1";

function appDirectory() {
  return isSea() ? process.cwd() : dirname(process.argv[1] || process.cwd());
}

export function resolveStateFilePath() {
  const baseDir = process.env.LOCALAPPDATA || process.env.APPDATA || join(homedir(), ".s3-browser");
  return join(baseDir, "s3-browser", "operations.json");
}

async function loadIndexHtml() {
  if (isSea()) {
    const bytes = getRawAsset("index.html");
    return Buffer.from(bytes).toString("utf-8");
  }

  return readFile(join(appDirectory(), "index.html"), "utf-8");
}

async function loadAssetBytes(name) {
  if (isSea()) {
    return Buffer.from(getRawAsset(name));
  }

  return readFile(join(appDirectory(), "assets", name));
}

function openBrowser(url) {
  if (process.env.S3_BROWSER_NO_OPEN === "1") return;

  const options = { detached: true, stdio: "ignore" };
  if (process.platform === "win32") {
    // Absolute path: launchers must never be resolved through PATH.
    const cmdExe = process.env.ComSpec || join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
    const child = spawn(cmdExe, ["/c", "start", "", url], options);
    child.unref();
    return;
  }

  if (process.platform === "darwin") {
    const child = spawn("/usr/bin/open", [url], options);
    child.unref();
    return;
  }

  const child = spawn("/usr/bin/xdg-open", [url], options);
  child.unref();
}

export function resolveS3ClientConfig(env = process.env) {
  const config = { region: env.AWS_REGION || "us-east-1" };

  if (env.S3_ENDPOINT) {
    config.endpoint = env.S3_ENDPOINT;
    config.forcePathStyle = true;
  }

  if (env.AWS_PROFILE) {
    config.credentials = fromIni({ profile: env.AWS_PROFILE });
  } else if (!env.KUBERNETES_SERVICE_HOST && !env.AWS_ACCESS_KEY_ID) {
    // Local desktop fallback keeps the previous hardcoded profile behavior.
    config.credentials = fromIni({ profile: "personal" });
  }

  return config;
}

export function createDependencies() {
  const s3 = new S3Client(resolveS3ClientConfig());
  const s3ops = new AwsS3Ops(s3);
  const operationStore = new OperationStore(resolveStateFilePath());
  const operationWorker = new OperationsWorker({ store: operationStore, s3ops });
  return { s3ops, operationStore, operationWorker };
}

function json(res, data, status = 200) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString()));
    req.on("error", rejectBody);
  });
}

async function readBodyBytes(req, maxBytes = Number.POSITIVE_INFINITY) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > maxBytes) {
        // Stop retaining bytes; keep draining so the response can be written.
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(tooLarge ? null : Buffer.concat(chunks)));
    req.on("error", rejectBody);
  });
}

/**
 * Builds the local HTTP request handler.
 *
 * Dependencies are injected so routes can be exercised without real S3, a real
 * operations file, or a background worker. Behaviour is unchanged: the CLI still
 * starts the same server with the same dependencies.
 */
export function createRequestHandler({
  s3ops,
  operationStore,
  operationWorker,
  loadIndex = loadIndexHtml,
  loadAsset = loadAssetBytes,
  env = process.env,
  host = HOST,
  port = PORT,
}) {
  async function handleBuckets(_req, res) {
    try {
      const buckets = await s3ops.listBuckets();
      json(res, buckets);
    } catch (err) {
      json(res, { error: err.message }, 500);
    }
  }

  async function handleListObjects(req, res, bucket, url) {
    const prefix = url.searchParams.get("prefix") || "";
    const continuationToken = url.searchParams.get("continuationToken") || undefined;
    const delimiter = url.searchParams.get("delimiter") || "/";

    try {
      const data = await s3ops.listObjects({
        bucket,
        prefix,
        continuationToken,
        delimiter,
        maxKeys: 1000,
      });
      json(res, data);
    } catch (err) {
      json(res, { error: err.message }, 500);
    }
  }

  async function handleDownload(_req, res, bucket, url) {
    const key = url.searchParams.get("key");
    if (!key) return json(res, { error: "Missing key" }, 400);

    try {
      const { head, body } = await s3ops.getDownloadStream(bucket, key);
      const ext = key.split(".").pop().toLowerCase();
      const contentTypes = {
        mp3: "audio/mpeg",
        mp4: "video/mp4",
        pdf: "application/pdf",
        png: "image/png",
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        gif: "image/gif",
        webp: "image/webp",
        json: "application/json",
        csv: "text/csv",
        txt: "text/plain",
        zip: "application/zip",
        gz: "application/gzip",
      };
      const contentType = head.ContentType || contentTypes[ext] || "application/octet-stream";
      const fileName = key.split("/").pop();

      res.writeHead(200, {
        "Content-Type": contentType,
        "Content-Length": head.ContentLength,
        "Content-Disposition": `inline; filename="${fileName}"`,
      });
      body.pipe(res);
    } catch (err) {
      json(res, { error: err.message }, 500);
    }
  }

  /**
   * Returns the canonical bucket/key the Worker adapter would use, or a 400.
   * The normalized values are forwarded, so a leading slash or backslash can
   * never make the local server write a different object than the Worker.
   */
  function playlistTarget(url) {
    const bucket = url.searchParams.get("bucket");
    const key = url.searchParams.get("key");
    if (!bucket || !key) return { status: 400, error: "Missing bucket or key" };
    try {
      return { bucket: validateBucketName(bucket), key: validateObjectKey(key) };
    } catch {
      return { status: 400, error: "Invalid bucket or key" };
    }
  }

  async function handleConfig(_req, res) {
    try {
      json(res, {
        bucket: env.S3_BROWSER_BUCKET || "",
        playlistRootPrefix: configuredPlaylistRootPrefix(env),
        maxPlaylistBytes: MAX_PLAYLIST_BYTES,
      });
    } catch (error) {
      json(res, { error: error.message }, 503);
    }
  }

  async function handleGetPlaylist(_req, res, url) {
    const target = playlistTarget(url);
    if (target.error) return json(res, { error: target.error }, target.status);
    const { bucket, key } = target;
    if (!isM3uKey(key)) return json(res, { error: "Only .m3u playlists can be edited." }, 415);

    try {
      const object = await s3ops.getPlaylistObject(bucket, key, MAX_PLAYLIST_BYTES);
      const text = decodePlaylistText(object.bytes);
      if (text === null) return json(res, { error: "That playlist is not valid UTF-8." }, 415);

      const headers = {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      };
      if (object.etag) headers.ETag = object.etag;
      res.writeHead(200, headers);
      res.end(text);
    } catch (error) {
      const status = error?.$metadata?.httpStatusCode;
      if (status === 404 || error?.name === "NoSuchKey" || error?.name === "NotFound") {
        return json(res, { error: "That playlist does not exist." }, 404);
      }
      if (error?.name === "PayloadTooLargeError") return json(res, { error: error.message }, 413);
      json(res, { error: error.message }, 500);
    }
  }

  async function handlePutPlaylist(req, res, url) {
    const target = playlistTarget(url);
    if (target.error) return json(res, { error: target.error }, target.status);
    const { bucket, key } = target;
    if (!isM3uKey(key)) return json(res, { error: "Only .m3u playlists can be edited." }, 415);

    const condition = playlistWriteCondition(req.headers["if-match"], req.headers["if-none-match"]);
    if (condition.error) return json(res, { error: condition.error }, condition.status);

    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_PLAYLIST_BYTES) {
      return json(res, { error: `Playlists are limited to ${MAX_PLAYLIST_BYTES} bytes.` }, 413);
    }

    const bytes = await readBodyBytes(req, MAX_PLAYLIST_BYTES);
    if (bytes === null) {
      return json(res, { error: `Playlists are limited to ${MAX_PLAYLIST_BYTES} bytes.` }, 413);
    }
    const text = decodePlaylistText(bytes);
    if (text === null) return json(res, { error: "That playlist is not valid UTF-8." }, 415);
    if (text === "") return json(res, { error: "A playlist cannot be empty." }, 400);

    try {
      const reply = await s3ops.putPlaylistObject({
        bucket,
        key,
        body: text,
        contentType: "text/plain; charset=utf-8",
        ifMatch: condition.ifMatch,
        ifNoneMatch: condition.ifNoneMatch,
      });
      json(res, { etag: reply.etag }, 200);
    } catch (error) {
      const status = error?.$metadata?.httpStatusCode;
      if (status === 412 || error?.name === "PreconditionFailed") {
        return json(res, { error: "conflict", message: "This playlist changed since it was loaded." }, 409);
      }
      if (status === 409 || error?.name === "ConditionalRequestConflict") {
        return json(res, { error: "conflict", message: "Another write to this playlist is in progress." }, 409);
      }
      if (status === 404 || error?.name === "NoSuchKey" || error?.name === "NotFound") {
        return json(res, { error: "That playlist does not exist." }, 404);
      }
      json(res, { error: error.message }, 500);
    }
  }

  async function handleEnqueueOperation(req, res) {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return json(res, { error: "Invalid JSON body" }, 400);
    }

    const { type, payload } = body || {};
    if (!["move", "copy", "delete", "rename", "syncLocalToS3"].includes(type)) {
      return json(res, { error: "Invalid operation type" }, 400);
    }
    if (!payload || typeof payload !== "object") {
      return json(res, { error: "Missing operation payload" }, 400);
    }

    const bucket = payload.bucket;
    if (!bucket || typeof bucket !== "string") {
      return json(res, { error: "Missing bucket in operation payload" }, 400);
    }

    function isNonEmptyStringArray(value) {
      return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string" && v.length > 0);
    }

    if ((type === "move" || type === "copy") && !isNonEmptyStringArray(payload.sources)) {
      return json(res, { error: "Missing or invalid sources" }, 400);
    }

    if ((type === "move" || type === "copy") && (typeof payload.destination !== "string" || !payload.destination)) {
      return json(res, { error: "Missing or invalid destination" }, 400);
    }

    if (type === "syncLocalToS3") {
      if (!isNonEmptyStringArray(payload.sources)) {
        return json(res, { error: "Missing or invalid local sources" }, 400);
      }
      if (typeof payload.destination !== "string") {
        return json(res, { error: "Missing or invalid destination" }, 400);
      }
    }

    if (type === "delete" && !isNonEmptyStringArray(payload.targets)) {
      return json(res, { error: "Missing or invalid targets" }, 400);
    }

    if (type === "rename") {
      if (typeof payload.source !== "string" || !payload.source) {
        return json(res, { error: "Missing or invalid source" }, 400);
      }
      if (typeof payload.newName !== "string" || !payload.newName) {
        return json(res, { error: "Missing or invalid newName" }, 400);
      }
    }

    try {
      const operation = await operationStore.enqueue(type, payload);
      operationWorker.kick();
      json(res, operation, 202);
    } catch (err) {
      json(res, { error: err.message }, 500);
    }
  }

  async function handleSyncFolderToS3(req, res) {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return json(res, { error: "Invalid JSON body" }, 400);
    }

    const { bucket, sources, destination = "", overwrite = false } = body || {};
    if (!bucket || typeof bucket !== "string") {
      return json(res, { error: "Missing bucket" }, 400);
    }
    if (!Array.isArray(sources) || sources.length === 0 || sources.some((s) => typeof s !== "string" || !s.trim())) {
      return json(res, { error: "Missing or invalid local sources" }, 400);
    }
    if (typeof destination !== "string") {
      return json(res, { error: "Missing or invalid destination" }, 400);
    }

    try {
      const operation = await operationStore.enqueue("syncLocalToS3", {
        bucket,
        sources,
        destination,
        overwrite: overwrite === true,
      });
      operationWorker.kick();
      return json(res, operation, 202);
    } catch (err) {
      return json(res, { error: err.message }, 500);
    }
  }

  async function handleLegacyMove(req, res) {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return json(res, { error: "Invalid JSON body" }, 400);
    }

    const { bucket, source, destination } = body || {};
    if (!bucket || typeof source !== "string" || !source || typeof destination !== "string" || !destination) {
      return json(res, { error: "Missing bucket, source, or destination" }, 400);
    }

    try {
      const operation = await operationStore.enqueue("move", {
        bucket,
        sources: [source],
        destination,
      });
      operationWorker.kick();
      json(res, { operationId: operation.id, status: operation.status }, 202);
    } catch (err) {
      json(res, { error: err.message }, 500);
    }
  }

  async function handleListOperations(_req, res) {
    json(res, { operations: operationStore.list() });
  }

  async function handleGetOperation(_req, res, id) {
    const operation = operationStore.getById(id);
    if (!operation) return json(res, { error: "Operation not found" }, 404);
    json(res, operation);
  }

  async function handleRetryOperation(_req, res, id) {
    const operation = operationStore.getById(id);
    if (!operation) return json(res, { error: "Operation not found" }, 404);
    if (operation.status !== "failed") return json(res, { error: "Only failed operations can be retried" }, 400);

    const retried = await operationStore.retry(id);
    operationWorker.kick();
    json(res, retried);
  }

  async function handleCancelOperation(_req, res, id) {
    const operation = operationStore.getById(id);
    if (!operation) return json(res, { error: "Operation not found" }, 404);

    const result = await operationStore.cancel(id);
    if (!result.changed) {
      return json(res, { error: result.reason }, 400);
    }

    json(res, result.op);
  }

  return async function handleRequest(req, res) {
    const url = new URL(req.url, `http://${host}:${port}`);
    const path = url.pathname;

    if (path === "/assets/s3_browser_icon.svg") {
      try {
        const bytes = await loadAsset("s3_browser_icon.svg");
        res.writeHead(200, {
          "Content-Type": "image/svg+xml",
          "Cache-Control": "public, max-age=86400",
        });
        res.end(bytes);
      } catch {
        res.writeHead(404);
        res.end("Not found");
      }
      return;
    }

    if (path === "/assets/s3_browser_icon.ico") {
      try {
        const bytes = await loadAsset("s3_browser_icon.ico");
        res.writeHead(200, {
          "Content-Type": "image/x-icon",
          "Cache-Control": "public, max-age=86400",
        });
        res.end(bytes);
      } catch {
        res.writeHead(404);
        res.end("Not found");
      }
      return;
    }

    // Serve index.html
    if (path === "/" || path === "/index.html") {
      try {
        const html = await loadIndex();
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(html);
      } catch {
        res.writeHead(500);
        res.end("index.html not found");
      }
      return;
    }

    // API: list buckets
    if (path === "/api/buckets" && req.method === "GET") {
      return handleBuckets(req, res);
    }

    // API: list objects in bucket
    const bucketMatch = path.match(/^\/api\/buckets\/([^/]+)\/objects$/);
    if (bucketMatch && req.method === "GET") {
      return handleListObjects(req, res, decodeURIComponent(bucketMatch[1]), url);
    }

    // API: public authoring configuration
    if (path === "/api/config" && req.method === "GET") {
      return handleConfig(req, res);
    }

    // API: playlist read/write (ETag from the same GET; conditional writes only)
    if (path === "/api/playlist" && req.method === "GET") {
      return handleGetPlaylist(req, res, url);
    }
    if (path === "/api/playlist" && req.method === "PUT") {
      return handlePutPlaylist(req, res, url);
    }

    // API: download object
    if (path === "/api/download" && req.method === "GET") {
      const bucket = url.searchParams.get("bucket");
      if (!bucket) return json(res, { error: "Missing bucket" }, 400);
      return handleDownload(req, res, bucket, url);
    }

    // API: operation queue
    if (path === "/api/operations" && req.method === "GET") {
      return handleListOperations(req, res);
    }

    if (path === "/api/operations" && req.method === "POST") {
      return handleEnqueueOperation(req, res);
    }

    // API: generic local-folder/file -> S3 transfer enqueue
    if (path === "/api/sync-folder-to-s3" && req.method === "POST") {
      return handleSyncFolderToS3(req, res);
    }

    const operationMatch = path.match(/^\/api\/operations\/([^/]+)$/);
    if (operationMatch && req.method === "GET") {
      return handleGetOperation(req, res, operationMatch[1]);
    }

    const retryMatch = path.match(/^\/api\/operations\/([^/]+)\/retry$/);
    if (retryMatch && req.method === "POST") {
      return handleRetryOperation(req, res, retryMatch[1]);
    }

    const cancelMatch = path.match(/^\/api\/operations\/([^/]+)\/cancel$/);
    if (cancelMatch && req.method === "POST") {
      return handleCancelOperation(req, res, cancelMatch[1]);
    }

    // API: legacy synchronous move now enqueues async move operation
    if (path === "/api/move" && req.method === "POST") {
      return handleLegacyMove(req, res);
    }

    res.writeHead(404);
    res.end("Not found");
  };
}

/**
 * Builds the HTTP server around the handler. Returns the raw server plus a
 * start/shutdown pair so tests can bind an ephemeral port and close it cleanly.
 */
export function createAppServer({
  s3ops,
  operationStore,
  operationWorker,
  loadIndex,
  loadAsset,
  env = process.env,
  host = HOST,
  port = PORT,
  openBrowserImpl = openBrowser,
  exit = (code) => process.exit(code),
} = {}) {
  const dependencies = s3ops && operationStore && operationWorker
    ? { s3ops, operationStore, operationWorker }
    : createDependencies();

  const handler = createRequestHandler({
    ...dependencies,
    loadIndex,
    loadAsset,
    env,
    host,
    port,
  });

  const server = createServer(handler);
  const activeSockets = new Set();
  let shutdownStarted = false;

  async function start() {
    await dependencies.operationStore.init();
    dependencies.operationWorker.start();

    server.on("connection", (socket) => {
      activeSockets.add(socket);
      socket.on("close", () => {
        activeSockets.delete(socket);
      });
    });

    await new Promise((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(port, host, () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });

    const address = server.address();
    const boundPort = address && typeof address === "object" ? address.port : port;
    const url = `http://${host}:${boundPort}`;
    console.log(`S3 Browser running at ${url}`);
    openBrowserImpl(url);
    return url;
  }

  function shutdown(signal) {
    if (shutdownStarted) return;
    shutdownStarted = true;
    console.log(`Shutting down (${signal})...`);
    dependencies.operationWorker.stop();

    // Ensure keep-alive sockets do not block server close.
    for (const socket of activeSockets) {
      socket.destroy();
    }

    server.close(() => {
      console.log("S3 Browser stopped.");
      exit(0);
    });

    setTimeout(() => {
      exit(0);
    }, 5000).unref();
  }

  return { server, start, shutdown, handler };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const entry = resolve(process.argv[1]);
    const self = resolve(fileURLToPath(import.meta.url));
    return process.platform === "win32"
      ? entry.toLowerCase() === self.toLowerCase()
      : entry === self;
  } catch {
    return false;
  }
}

async function main() {
  const app = createAppServer();

  process.on("SIGINT", () => app.shutdown("SIGINT"));
  process.on("SIGTERM", () => app.shutdown("SIGTERM"));

  await app.start();
}

// A packaged single-file build always runs as the application entry point.
if (isSea() || isMainModule()) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
