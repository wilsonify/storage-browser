// S3 access for audio-browser: credential handling, input validation, one page
// of listing, one object HEAD and one bounded playlist text read.
//
// Read-only by construction: this module has no PutObject, CopyObject or Delete
// call anywhere, and no route could reach one.
//
// The bucket/key/prefix validators and the HEAD-with-ranged-GET fallback are
// adapted from photo-browser/src/s3.mjs, which took its validators from
// s3-browser (cloudflare/s3-adapter.mjs), so all three applications reject the
// same traversal shapes.

import { HeadObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { isPlaylistName } from "./names.mjs";
import { createPresigner } from "./presign/index.mjs";

// Workers Free allows 50 subrequests per invocation. Requests here never need
// more than 30, and keeping a lower ceiling makes the bound explicit in tests.
export const MAX_SUBREQUESTS_PER_INVOCATION = 30;

// S3's maximum object key is 1,024 bytes. The same ceiling is applied to keys
// named by a playlist, so a resolved entry can never exceed what S3 accepts.
export const MAX_KEY_BYTES = 1024;

// A playlist is a small text file. The read is bounded before it is parsed, and
// the extra byte is what proves an object is over the limit even when S3
// ignores the Range header.
export const MAX_PLAYLIST_BYTES = 65536;

export class PlaylistReadError extends Error {
  constructor(message = "That playlist could not be read.") {
    super(message);
    this.name = "PlaylistReadError";
  }
}

export class PlaylistTooLargeError extends Error {
  constructor() {
    super(`Playlists are limited to ${MAX_PLAYLIST_BYTES} bytes.`);
    this.name = "PlaylistTooLargeError";
  }
}

export class BudgetExhaustedError extends Error {
  constructor() {
    super("Subrequest budget exhausted");
    this.name = "BudgetExhaustedError";
  }
}

export class MissingStorageConfigError extends Error {
  constructor(message = "Object storage is not configured") {
    super(message);
    this.name = "MissingStorageConfigError";
  }
}

export class SubrequestBudget {
  constructor(limit = MAX_SUBREQUESTS_PER_INVOCATION) {
    this.limit = limit;
    this.used = 0;
  }

  get remaining() {
    return Math.max(0, this.limit - this.used);
  }

  take(count = 1) {
    if (this.used + count > this.limit) return false;
    this.used += count;
    return true;
  }
}

export function validateBucketName(value) {
  if (typeof value !== "string") {
    throw new Error("Invalid bucket: bucket must be a string");
  }

  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || trimmed.includes("/") || trimmed.includes("\\")) {
    throw new Error(`Invalid bucket: ${value}`);
  }

  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(trimmed) && !/^[a-z0-9]$/.test(trimmed)) {
    throw new Error(`Invalid bucket: ${value}`);
  }

  return trimmed;
}

/**
 * Traversal is a property of a path segment, not of any two consecutive dots.
 * S3 keys such as `Live Sets/Chicago 8-12-06/Set...Two.MP3` are legal, are
 * listed by the bucket, and must stay openable, so only a segment that is
 * exactly `..` is refused.
 */
function hasTraversalSegment(value) {
  return value.split("/").some((segment) => segment === "..");
}

export function sanitizePrefix(value) {
  if (value == null || value === "") return "";
  const raw = String(value).replace(/\\/g, "/");

  let start = 0;
  while (start < raw.length && raw.charCodeAt(start) === 47) start += 1;

  let end = raw.length;
  while (end > start && raw.charCodeAt(end - 1) === 47) end -= 1;

  const hadTrailingSlash = end < raw.length;
  const trimmed = raw.slice(start, end);
  const stripped = hadTrailingSlash && trimmed ? `${trimmed}/` : trimmed;
  if (hasTraversalSegment(stripped)) {
    throw new Error(`Invalid key: ${value}`);
  }
  if (stripped === ".") return "";
  return stripped;
}

export function normalizeKey(value) {
  if (value == null) {
    throw new Error("Invalid key: missing value");
  }

  const normalized = String(value).replace(/\\/g, "/");
  if (hasTraversalSegment(normalized)) {
    throw new Error(`Invalid key: ${value}`);
  }

  const withoutLeadingSlash = normalized.replace(/^\/+/, "");
  if (!withoutLeadingSlash || withoutLeadingSlash.includes("\0")) {
    throw new Error(`Invalid key: ${value}`);
  }

  return withoutLeadingSlash;
}

export function validateObjectKey(value) {
  const key = normalizeKey(value);
  if (key.startsWith("/") || key.includes("//")) {
    throw new Error(`Invalid key: ${value}`);
  }
  return key;
}

/** The folder a key lives in, with its trailing slash; `""` at the bucket root. */
export function folderOf(key) {
  const text = String(key ?? "");
  const slash = text.lastIndexOf("/");
  return slash === -1 ? "" : text.slice(0, slash + 1);
}

/** True when `key` is a file directly inside `prefix`, not in a subfolder. */
export function isDirectChildOf(key, prefix = "") {
  const folder = prefix && !prefix.endsWith("/") ? `${prefix}/` : prefix;
  return folderOf(key) === folder;
}

/**
 * Validates a keyset pagination cursor. A cursor is a full object key (or a
 * common prefix) from the previous page, so it must live inside the prefix the
 * request is allowed to list; otherwise a caller could jump elsewhere.
 */
export function validateCursor(value, prefix = "") {
  if (typeof value !== "string" || !value) {
    throw new Error("Invalid cursor: missing value");
  }
  const normalized = value.replace(/\\/g, "/");
  if (hasTraversalSegment(normalized) || normalized.includes("\0")) {
    throw new Error("Invalid cursor: rejected characters");
  }
  const cursor = normalized.replace(/^\/+/, "");
  if (!cursor) throw new Error("Invalid cursor: missing value");
  if (prefix && !cursor.startsWith(prefix)) {
    throw new Error("Invalid cursor: outside the requested prefix");
  }
  return cursor;
}

export function parseAllowedBuckets(envValue) {
  if (!envValue) return null;
  return envValue
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((name) => validateBucketName(name));
}

export function getDefaultBucket(env) {
  const configured = env.AUDIO_BROWSER_BUCKET || env.DEFAULT_BUCKET || "";
  return configured ? validateBucketName(configured) : null;
}

export function getEndpoint(env) {
  const endpoint = typeof env.S3_ENDPOINT === "string" ? env.S3_ENDPOINT.trim() : "";
  return endpoint || null;
}

export function getS3Client(env) {
  const accessKeyId = env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY;
  const region = env.AWS_REGION || "us-east-1";

  if (!accessKeyId || !secretAccessKey) {
    throw new MissingStorageConfigError(
      "Missing AWS credentials. Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY as Worker secrets.",
    );
  }

  const endpoint = getEndpoint(env);

  return new S3Client({
    region,
    credentials: { accessKeyId, secretAccessKey },
    ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
  });
}

function isoOrNull(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function nameFromKey(key) {
  return key.split("/").pop();
}

function stringMetadata(metadata) {
  const values = {};
  for (const [name, value] of Object.entries(metadata || {})) {
    if (typeof value === "string") values[name] = value;
  }
  return values;
}

function isMissingObject(error, status) {
  return status === 404 || error?.name === "NotFound" || error?.name === "NoSuchKey";
}

/** `bytes 0-0/575068` carries the object's full size even for a ranged read. */
function totalFromContentRange(value) {
  const match = /^bytes \d+-\d+\/(\d+|\*)$/.exec(String(value || ""));
  return match && match[1] !== "*" ? Number(match[1]) : null;
}

/**
 * Reads at most 8 KiB of an error body. Error XML is tiny; a hostile or broken
 * endpoint must not be able to make an error path buffer an unbounded body.
 * Reuses the same streamed cap and cancellation as the playlist body reader.
 */
async function readBoundedErrorText(response, maxBytes = 8 * 1024) {
  try {
    const bytes = await readBoundedBody(response, maxBytes);
    return new TextDecoder().decode(bytes.subarray(0, maxBytes));
  } catch {
    // A bodyless or non-stream error still carries its status.
    return "";
  }
}

/** Turns a failed presigned fetch into the same shape the SDK's errors have. */
async function storageErrorFromResponse(response) {
  let name = `HTTP${response.status}`;
  try {
    const text = await readBoundedErrorText(response);
    const match = /<Code>([^<]+)<\/Code>/.exec(text);
    if (match) name = match[1];
  } catch {
    // A bodyless error still carries its status.
  }
  const error = new Error(name);
  error.name = name;
  error.$metadata = { httpStatusCode: response.status };
  return error;
}

/**
 * Reads a streamed body but never keeps more than `maxBytes + 1` bytes.
 * That single extra byte is the overflow signal; the reader is cancelled at
 * once, so an ignored Range header or a misleading Content-Length cannot make
 * this allocate the whole object.
 */
async function readBoundedBody(response, maxBytes) {
  const stream = response.body;
  if (!stream) return new Uint8Array(0);
  if (typeof stream.getReader !== "function") {
    throw new PlaylistReadError("The response body is not a readable stream.");
  }

  const reader = stream.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      const room = maxBytes + 1 - total;
      if (chunk.length >= room) {
        chunks.push(chunk.subarray(0, room));
        total += room;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(chunk);
      total += chunk.length;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // A cancelled reader may already be released.
    }
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

/** The largest key or common prefix on a page; the keyset cursor for the next one. */
export function nextCursorOf(folders, files) {
  const candidates = [];
  if (folders.length) candidates.push(folders[folders.length - 1].prefix);
  if (files.length) candidates.push(files[files.length - 1].key);
  if (!candidates.length) return null;
  return candidates.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))[candidates.length - 1];
}

export class S3Adapter {
  constructor(env, options = {}) {
    this.client = options.client || getS3Client(env);
    this.region = env.AWS_REGION || "us-east-1";
    this.endpoint = getEndpoint(env);
    this.defaultBucket = getDefaultBucket(env);
    this.allowedBuckets = parseAllowedBuckets(env.ALLOWED_BUCKETS);
    this.credentials = {
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    };
    this.presignerOverride = options.presigner || null;
    this.fetchImpl = options.fetchImpl || ((url, init) => fetch(url, init));
    this.presigners = new Map();
  }

  /**
   * The WebCrypto presigner, one per bucket. Its signatures are the ones S3
   * consistently accepts here, so an object HEAD rejected with a signature
   * mismatch is retried through it.
   */
  presignerFor(bucket) {
    if (this.presignerOverride) return this.presignerOverride;
    if (!this.presigners.has(bucket)) {
      this.presigners.set(
        bucket,
        createPresigner({
          bucket,
          region: this.region,
          credentials: this.credentials,
          endpoint: this.endpoint,
        }),
      );
    }
    return this.presigners.get(bucket);
  }

  async send(command, budget) {
    if (budget && !budget.take(1)) throw new BudgetExhaustedError();
    return this.client.send(command);
  }

  resolveBucket(bucket) {
    const requested = bucket || this.defaultBucket;
    if (!requested) {
      throw new MissingStorageConfigError("No bucket is configured. Set AUDIO_BROWSER_BUCKET.");
    }

    const safeBucket = validateBucketName(requested);
    if (this.allowedBuckets && !this.allowedBuckets.includes(safeBucket)) {
      throw new Error(`Bucket ${safeBucket} is not allowed for this deployment.`);
    }

    return safeBucket;
  }

  /**
   * One page of a folder. `Delimiter: "/"` returns subfolders as common
   * prefixes; `StartAfter` makes pagination stateless (the cursor is a key, not
   * an opaque token), so a page URL is bookmarkable and needs no server state.
   */
  async listPage({ bucket, prefix = "", cursor, maxKeys = 24, budget } = {}) {
    const safeBucket = this.resolveBucket(bucket);
    const safePrefix = sanitizePrefix(prefix || "");
    const safeCursor = cursor ? validateCursor(cursor, safePrefix) : undefined;

    const response = await this.send(
      new ListObjectsV2Command({
        Bucket: safeBucket,
        Prefix: safePrefix,
        Delimiter: "/",
        StartAfter: safeCursor,
        MaxKeys: maxKeys,
      }),
      budget,
    );

    const folders = (response.CommonPrefixes || [])
      // Only a prefix strictly beneath the requested one is a folder of this
      // level; an empty or equal prefix is not a child and must not become a
      // link that browses to the page you are already on.
      .filter(
        (item) =>
          typeof item.Prefix === "string" &&
          item.Prefix.length > safePrefix.length &&
          item.Prefix.startsWith(safePrefix),
      )
      .map((item) => ({
        type: "folder",
        prefix: item.Prefix,
        name: item.Prefix.slice(safePrefix.length).replace(/\/$/, ""),
      }));

    const files = (response.Contents || [])
      .filter((object) => object.Key && object.Key !== safePrefix)
      .map((object) => ({
        type: "file",
        key: object.Key,
        name: nameFromKey(object.Key),
        size: object.Size ?? null,
        modified: isoOrNull(object.LastModified),
      }));

    return {
      bucket: safeBucket,
      prefix: safePrefix,
      folders,
      files,
      isTruncated: Boolean(response.IsTruncated),
      nextCursor: response.IsTruncated ? nextCursorOf(folders, files) : null,
    };
  }

  /**
   * Returns `{ exists: false }` for a missing object and throws for a denied one.
   *
   * S3 intermittently answers `HeadObject` with `403 SignatureDoesNotMatch` for
   * objects the same credentials read through `GetObject`. A one-byte ranged GET
   * carries the same metadata, so a denied HEAD is retried that way before the
   * page reports the object as unreadable.
   */
  async headObject(bucket, key, budget) {
    const safeBucket = this.resolveBucket(bucket);
    const safeKey = validateObjectKey(key);

    try {
      return await this.headViaHead(safeBucket, safeKey, budget);
    } catch (error) {
      const status = error?.$metadata?.httpStatusCode;
      if (isMissingObject(error, status)) return { exists: false, bucket: safeBucket, key: safeKey };
      if (status !== 403 && status !== 401) throw error;
      // The S3 error name is what distinguishes a signature problem from a
      // permission one, so keep it in the log (name and status only; never the
      // key, URL or message).
      console.error(
        "audio-browser head denied, retrying as ranged GET:",
        JSON.stringify({ name: String(error?.name || "Error").slice(0, 64), httpStatusCode: status }),
      );

      try {
        return await this.headViaPresignedGet(safeBucket, safeKey, budget);
      } catch (fallbackError) {
        if (isMissingObject(fallbackError, fallbackError?.$metadata?.httpStatusCode)) {
          return { exists: false, bucket: safeBucket, key: safeKey };
        }
        console.error(
          "audio-browser presigned fallback failed:",
          JSON.stringify({
            name: String(fallbackError?.name || "Error").slice(0, 64),
            httpStatusCode: fallbackError?.$metadata?.httpStatusCode,
          }),
        );
        throw error;
      }
    }
  }

  /**
   * Reads one playlist object as bytes, bounded and budgeted.
   *
   * A range request asks for at most MAX_PLAYLIST_BYTES + 1 bytes. The response
   * is validated before it is trusted: only 200/206 are accepted (plus the
   * zero-byte 416 described at the status check), a 206 must carry a
   * well-formed `bytes 0-<end>/<total>` range within the limit, and any content
   * encoding other than identity is refused. The body itself is read through
   * `readBoundedBody`, so the cap holds even if S3 ignores Range or the headers
   * understate the size. This is the only object-body read in the application;
   * it never fetches audio.
   */
  async readPlaylistObject(key, budget) {
    const safeBucket = this.resolveBucket(null);
    const safeKey = validateObjectKey(key);
    if (!isPlaylistName(safeKey)) throw new PlaylistReadError("Only .m3u playlists can be read.");

    if (budget && !budget.take(1)) throw new BudgetExhaustedError();
    const url = await this.presignerFor(safeBucket).presignGet(safeKey, { expiresIn: 60 });
    // Accept-Encoding is a forbidden request header in Workers, so it is not
    // set here; an encoded response is rejected below instead. Workerd also
    // rejects `redirect: "error"`, so a redirect is left for the status check
    // below (only 200/206 are accepted).
    const response = await this.fetchImpl(url, {
      method: "GET",
      headers: { Range: `bytes=0-${MAX_PLAYLIST_BYTES}` },
      redirect: "manual",
    });

    if (response.status === 404) return { exists: false, bucket: safeBucket, key: safeKey };
    // A ranged GET of a zero-byte object is a 416 with `Content-Range: bytes */0`.
    // That is a valid, empty playlist, not a storage failure.
    if (response.status === 416) {
      const range = String(response.headers.get("content-range") || "").trim();
      try {
        await response.body?.cancel?.();
      } catch {
        // The body is discarded; a failed cancel must not change the result.
      }
      if (/^bytes \*\/0$/i.test(range)) {
        return {
          exists: true,
          bucket: safeBucket,
          key: safeKey,
          bytes: new Uint8Array(0),
          size: 0,
          etag: response.headers.get("etag"),
          modified: isoOrNull(response.headers.get("last-modified")),
        };
      }
      throw new PlaylistReadError("The playlist range was refused.");
    }
    if (response.status !== 200 && response.status !== 206) throw await storageErrorFromResponse(response);

    const encoding = String(response.headers.get("content-encoding") || "").trim().toLowerCase();
    if (encoding && encoding !== "identity") throw new PlaylistReadError("Unexpected content encoding.");

    const declaredLength = response.headers.get("content-length");
    if (declaredLength !== null && Number(declaredLength) > MAX_PLAYLIST_BYTES) throw new PlaylistTooLargeError();

    let total = null;
    let expected = null;
    if (response.status === 206) {
      const range = /^bytes 0-(\d+)\/(\d+|\*)$/i.exec(String(response.headers.get("content-range") || "").trim());
      if (!range || range[2] === "*") throw new PlaylistReadError("Invalid Content-Range.");
      const end = Number(range[1]);
      total = Number(range[2]);
      if (!Number.isInteger(end) || !Number.isInteger(total)) throw new PlaylistReadError("Invalid Content-Range.");
      if (end > MAX_PLAYLIST_BYTES || total > MAX_PLAYLIST_BYTES) throw new PlaylistTooLargeError();
      if (end + 1 > MAX_PLAYLIST_BYTES) throw new PlaylistTooLargeError();
      // A 206 for a prefix is not the whole playlist. Accepting a short range
      // would parse a truncated file while the page reported the full size.
      if (end + 1 !== total) throw new PlaylistReadError("Content-Range does not cover the whole playlist.");
      expected = end + 1;
    }

    const bytes = await readBoundedBody(response, MAX_PLAYLIST_BYTES);
    if (bytes.length > MAX_PLAYLIST_BYTES) throw new PlaylistTooLargeError();
    if (expected !== null && bytes.length !== expected) {
      throw new PlaylistReadError("Content-Range does not match the body.");
    }

    return {
      exists: true,
      bucket: safeBucket,
      key: safeKey,
      bytes,
      size: total ?? bytes.length,
      etag: response.headers.get("etag"),
      modified: isoOrNull(response.headers.get("last-modified")),
    };
  }

  async headViaHead(bucket, key, budget) {
    const head = await this.send(new HeadObjectCommand({ Bucket: bucket, Key: key }), budget);
    return {
      exists: true,
      bucket,
      key,
      size: head.ContentLength ?? null,
      contentType: head.ContentType || null,
      etag: head.ETag || null,
      modified: isoOrNull(head.LastModified),
      userMetadata: stringMetadata(head.Metadata),
    };
  }

  async headViaPresignedGet(bucket, key, budget) {
    if (budget && !budget.take(1)) throw new BudgetExhaustedError();
    const url = await this.presignerFor(bucket).presignGet(key, { expiresIn: 60 });
    const response = await this.fetchImpl(url, { method: "GET", headers: { Range: "bytes=0-0" } });
    if (!response.ok) throw await storageErrorFromResponse(response);
    try {
      await response.body?.cancel?.();
    } catch {
      // The body is one byte; a failed cancel must not fail the page.
    }
    const length = Number(response.headers.get("content-length"));
    const userMetadata = {};
    response.headers.forEach((value, name) => {
      if (name.startsWith("x-amz-meta-")) userMetadata[name.slice("x-amz-meta-".length)] = value;
    });
    return {
      exists: true,
      bucket,
      key,
      size: totalFromContentRange(response.headers.get("content-range")) ?? (Number.isFinite(length) ? length : null),
      contentType: response.headers.get("content-type"),
      etag: response.headers.get("etag"),
      modified: isoOrNull(response.headers.get("last-modified")),
      userMetadata,
    };
  }
}
