// Read-only S3 access for the document catalog.
//
// Only two IAM actions are ever exercised: ListBucket (ListObjectsV2) and
// GetObject (including HeadObject and ranged reads). The adapter has no write
// method on purpose: this application must never rename, move, copy, overwrite
// or delete an original object, so object keys stay exactly as they were
// uploaded and organisation lives entirely in D1.

import { GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { createPresigner } from "./presign/index.mjs";

// Workers Free allows 50 subrequests per invocation; the adapter keeps a lower
// ceiling so a paginated sync cannot push one request over the platform limit.
export const MAX_SUBREQUESTS_PER_INVOCATION = 20;
// One sync invocation handles 250 objects. D1 rejects bursts that consume too
// many resources in a ten-second window ("D1 DB is overloaded"), and a
// 1,000-object page with its chunked upserts is large enough to trigger it.
// 250 objects means one upsert batch per invocation; a full pass over the
// current bucket is 24 paced requests instead of six.
export const LIST_PAGE_SIZE = 250;

export class BudgetExhaustedError extends Error {
  constructor() {
    super("Subrequest budget exhausted");
    this.name = "BudgetExhaustedError";
  }
}

export class StorageNotConfiguredError extends Error {
  constructor() {
    super("Object storage is not configured");
    this.name = "StorageNotConfiguredError";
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
  if (typeof value !== "string") throw new Error("Invalid bucket: bucket must be a string");
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || trimmed.includes("/") || trimmed.includes("\\")) {
    throw new Error(`Invalid bucket: ${value}`);
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(trimmed) && !/^[a-z0-9]$/.test(trimmed)) {
    throw new Error(`Invalid bucket: ${value}`);
  }
  return trimmed;
}

export function normalizeKey(value) {
  if (value == null) throw new Error("Invalid key: missing value");
  const normalized = String(value).replace(/\\/g, "/");
  if (normalized.includes("..")) throw new Error(`Invalid key: ${value}`);
  const withoutLeadingSlash = normalized.replace(/^\/+/, "");
  if (!withoutLeadingSlash || withoutLeadingSlash.includes("\0")) throw new Error(`Invalid key: ${value}`);
  return withoutLeadingSlash;
}

export function validateObjectKey(value) {
  const key = normalizeKey(value);
  if (key.startsWith("/") || key.includes("//")) throw new Error(`Invalid key: ${value}`);
  return key;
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
  if (stripped.includes("..")) throw new Error(`Invalid key: ${value}`);
  if (stripped === ".") return "";
  return stripped;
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
  if (env.DOCUMENT_BROWSER_BUCKET) return validateBucketName(env.DOCUMENT_BROWSER_BUCKET);
  return null;
}

export function getEndpoint(env) {
  const raw = typeof env.S3_ENDPOINT === "string" ? env.S3_ENDPOINT.trim() : "";
  return raw || null;
}

/**
 * Resolves the configured bucket, refusing anything outside the allow-list so a
 * crafted key can never reach a different bucket with the same credentials.
 */
export function resolveBucket(env, requested) {
  const allowed = parseAllowedBuckets(env.ALLOWED_BUCKETS);
  const bucket = requested ? validateBucketName(requested) : getDefaultBucket(env);
  if (!bucket) throw new Error("Missing bucket. Set DOCUMENT_BROWSER_BUCKET.");
  if (allowed && !allowed.includes(bucket)) throw new Error(`Bucket ${bucket} is not allowed for this deployment.`);
  return bucket;
}

export function getCredentials(env) {
  const accessKeyId = env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) throw new StorageNotConfiguredError();
  return { accessKeyId, secretAccessKey };
}

export function createS3Client(env) {
  const credentials = getCredentials(env);
  const endpoint = getEndpoint(env);
  return new S3Client({
    region: env.AWS_REGION || "us-east-1",
    credentials,
    ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
  });
}

/**
 * Thin read-only wrapper. Every method spends from the invocation budget first
 * so a bug cannot turn one request into hundreds of storage calls.
 */
export class S3Adapter {
  constructor(env, { client = null, budget = null, bucket = null } = {}) {
    this.env = env;
    this.client = client || createS3Client(env);
    this.bucket = bucket || resolveBucket(env);
    this.budget = budget;
  }

  async send(command, cost = 1) {
    if (this.budget && !this.budget.take(cost)) throw new BudgetExhaustedError();
    return this.client.send(command);
  }

  /** One ListObjectsV2 page. No delimiter: the catalog owns the folder tree. */
  async listPage({ prefix = "", continuationToken = null, maxKeys = LIST_PAGE_SIZE } = {}) {
    const safePrefix = sanitizePrefix(prefix);
    const response = await this.send(
      new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: safePrefix || undefined,
        ContinuationToken: continuationToken || undefined,
        MaxKeys: maxKeys,
      }),
    );

    return {
      bucket: this.bucket,
      prefix: safePrefix,
      objects: (response.Contents || [])
        .filter((item) => typeof item?.Key === "string" && item.Key && !item.Key.endsWith("/"))
        .map((item) => ({
          key: item.Key,
          size: Number.isFinite(item.Size) ? item.Size : 0,
          etag: item.ETag || "",
          lastModified: item.LastModified ? new Date(item.LastModified).toISOString() : null,
          storageClass: item.StorageClass || null,
        })),
      isTruncated: !!response.IsTruncated,
      nextToken: response.IsTruncated ? response.NextContinuationToken || null : null,
    };
  }

  async headObject(key) {
    const safeKey = validateObjectKey(key);
    try {
      const head = await this.send(new HeadObjectCommand({ Bucket: this.bucket, Key: safeKey }));
      return {
        exists: true,
        key: safeKey,
        size: head.ContentLength ?? null,
        contentType: head.ContentType || null,
        etag: head.ETag || null,
        lastModified: head.LastModified ? new Date(head.LastModified).toISOString() : null,
      };
    } catch (error) {
      const status = error?.$metadata?.httpStatusCode;
      if (status === 404 || error?.name === "NotFound" || error?.name === "NoSuchKey") {
        return { exists: false, key: safeKey, size: null, contentType: null, etag: null, lastModified: null };
      }
      throw error;
    }
  }

  /**
   * Returns the object body untouched so the Worker can stream it. `range` is
   * forwarded verbatim after validation: PDF.js asks for byte ranges and an
   * image viewer may ask for the whole object.
   */
  async getObject(key, { range = null } = {}) {
    if (range) return this.getObjectRange(key, range);

    const safeKey = validateObjectKey(key);
    const response = await this.send(new GetObjectCommand({ Bucket: this.bucket, Key: safeKey }));

    return {
      key: safeKey,
      body: response.Body,
      status: response.$metadata?.httpStatusCode === 206 ? 206 : 200,
      contentRange: response.ContentRange || null,
      contentLength: response.ContentLength ?? null,
      contentType: response.ContentType || null,
      etag: response.ETag || null,
      lastModified: response.LastModified ? new Date(response.LastModified).toISOString() : null,
      acceptRanges: response.AcceptRanges || "bytes",
    };
  }

  /**
   * Ranged reads use a presigned URL rather than the SDK.
   *
   * SigV4 signs every header the SDK puts on the request, `Range` included, and
   * the Workers runtime rewrites request headers on the way out. S3 then sees a
   * signed Range it did not receive and answers SignatureDoesNotMatch (403).
   * A presigned URL signs only `host`, so the Range header travels — or, if a
   * proxy drops it, S3 simply returns the whole object as 200.
   */
  async getObjectRange(key, range) {
    const safeKey = validateObjectKey(key);
    if (this.budget && !this.budget.take(1)) throw new BudgetExhaustedError();

    const presigner = createPresigner({
      bucket: this.bucket,
      region: this.env.AWS_REGION || "us-east-1",
      credentials: getCredentials(this.env),
      endpoint: getEndpoint(this.env),
    });
    const url = await presigner.presignGet(safeKey, { expiresIn: 60 });
    const response = await fetch(url, { headers: { Range: range } });

    if (response.status === 416) {
      return {
        key: safeKey,
        body: null,
        status: 416,
        contentRange: response.headers.get("content-range"),
        contentLength: null,
        contentType: null,
        etag: null,
        lastModified: null,
        acceptRanges: "bytes",
      };
    }
    if (!response.ok) {
      const error = new Error(`GetObject failed with status ${response.status}`);
      error.name = response.status === 404 ? "NoSuchKey" : "S3RequestError";
      error.$metadata = { httpStatusCode: response.status };
      throw error;
    }

    const length = response.headers.get("content-length");
    return {
      key: safeKey,
      body: response.body,
      status: response.status === 206 ? 206 : 200,
      contentRange: response.headers.get("content-range"),
      contentLength: length === null ? null : Number(length),
      contentType: response.headers.get("content-type"),
      etag: response.headers.get("etag"),
      lastModified: response.headers.get("last-modified"),
      acceptRanges: response.headers.get("accept-ranges") || "bytes",
    };
  }
}
