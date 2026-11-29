// S3 access for photo-browser: credential handling, input validation, one page
// of listing, object HEAD, and a bounded range read for metadata inspection.
//
// Read-only by construction: this module has no PutObject, CopyObject or
// Delete call anywhere, and Phase 1 adds no route that could reach one.
//
// The bucket/key/prefix validators are copied from s3-browser
// (cloudflare/s3-adapter.mjs) so both applications reject the same traversal
// shapes. See README.md ("Reused from s3-browser").

import { GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";

// Workers Free allows 50 subrequests per invocation. Requests here never need
// more than 30, and keeping a lower ceiling makes the bound explicit in tests.
export const MAX_SUBREQUESTS_PER_INVOCATION = 30;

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
  if (stripped.includes("..")) {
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
  if (normalized.includes("..")) {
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
  if (normalized.includes("..") || normalized.includes("\0")) {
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
  const configured = env.PHOTO_BROWSER_BUCKET || env.DEFAULT_BUCKET || "";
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
  }

  async send(command, budget) {
    if (budget && !budget.take(1)) throw new BudgetExhaustedError();
    return this.client.send(command);
  }

  resolveBucket(bucket) {
    const requested = bucket || this.defaultBucket;
    if (!requested) {
      throw new MissingStorageConfigError("No bucket is configured. Set PHOTO_BROWSER_BUCKET.");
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
  async listPage({ bucket, prefix = "", cursor, maxKeys = 48, budget } = {}) {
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
      .filter((item) => typeof item.Prefix === "string" && item.Prefix !== safePrefix)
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

  /** Returns `{ exists: false }` for a missing object and throws for a denied one. */
  async headObject(bucket, key, budget) {
    const safeBucket = this.resolveBucket(bucket);
    const safeKey = validateObjectKey(key);

    try {
      const head = await this.send(new HeadObjectCommand({ Bucket: safeBucket, Key: safeKey }), budget);
      const userMetadata = {};
      for (const [name, value] of Object.entries(head.Metadata || {})) {
        if (typeof value === "string") userMetadata[name] = value;
      }

      return {
        exists: true,
        bucket: safeBucket,
        key: safeKey,
        size: head.ContentLength ?? null,
        contentType: head.ContentType || null,
        etag: head.ETag || null,
        modified: isoOrNull(head.LastModified),
        userMetadata,
      };
    } catch (error) {
      const status = error?.$metadata?.httpStatusCode;
      if (status === 404 || error?.name === "NotFound" || error?.name === "NoSuchKey") {
        return { exists: false, bucket: safeBucket, key: safeKey };
      }
      throw error;
    }
  }

  /**
   * Reads the head of an object so metadata can be inspected without pulling
   * the photo through the Worker. At most `limitBytes` of body is returned.
   */
  async readHeadBytes(bucket, key, limitBytes, budget) {
    const safeBucket = this.resolveBucket(bucket);
    const safeKey = validateObjectKey(key);
    const range = `bytes=0-${Math.max(0, limitBytes - 1)}`;

    const response = await this.send(
      new GetObjectCommand({ Bucket: safeBucket, Key: safeKey, Range: range }),
      budget,
    );

    const body = response.Body;
    const bytes = body && typeof body.transformToByteArray === "function"
      ? await body.transformToByteArray()
      : new Uint8Array(0);

    return {
      bucket: safeBucket,
      key: safeKey,
      bytes,
      contentType: response.ContentType || null,
      contentRange: response.ContentRange || null,
    };
  }
}
