// Bucket configuration: which buckets this deployment serves, the short URL
// alias each one answers to, and which alias the bare URL opens.
//
// One source of truth: `BUCKETS=alias=bucket,alias=bucket`. The allow-list and
// the default are derived from it, so a bucket cannot be listed without also
// being allowed, and the default cannot name a bucket that is not configured.
//
// Every failure here is a configuration error (503). None of them can fall back
// to a default bucket, because a wrong bucket that answers is worse than a page
// that refuses to.
//
// Pure module: no AWS SDK, no Worker API, so the rules are tested directly.

const MAX_ALIAS_LENGTH = 24;
const ALIAS_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

export class BucketConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "BucketConfigError";
  }
}

/** S3's own bucket-name shape. Checked before any name reaches a request. */
export function validateBucketName(value) {
  if (typeof value !== "string") {
    throw new BucketConfigError("Invalid bucket: bucket must be a string");
  }

  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || trimmed.includes("/") || trimmed.includes("\\")) {
    throw new BucketConfigError(`Invalid bucket: ${value}`);
  }

  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(trimmed) && !/^[a-z0-9]$/.test(trimmed)) {
    throw new BucketConfigError(`Invalid bucket: ${value}`);
  }

  return trimmed;
}

/** The label a page shows for an alias. `tele` -> `Tele`. */
export function labelFor(alias) {
  return `${alias.charAt(0).toUpperCase()}${alias.slice(1)}`;
}

/**
 * Parses `BUCKETS`. Duplicate aliases, duplicate buckets, empty parts, bad
 * aliases and unparseable bucket names are all refused: each one would make the
 * map ambiguous, and an ambiguous map is a bucket mix-up waiting to happen.
 */
export function parseBucketList(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new BucketConfigError("BUCKETS is not set");
  }

  const entries = [];
  const seenAliases = new Set();
  const seenBuckets = new Set();

  for (const rawPart of value.split(",")) {
    const part = rawPart.trim();
    if (!part) throw new BucketConfigError("BUCKETS has an empty entry");

    const separator = part.indexOf("=");
    if (separator === -1) throw new BucketConfigError(`BUCKETS entry "${part}" is not alias=bucket`);

    const alias = part.slice(0, separator).trim();
    const rawBucket = part.slice(separator + 1).trim();

    if (!alias) throw new BucketConfigError(`BUCKETS entry "${part}" has an empty alias`);
    if (!rawBucket) throw new BucketConfigError(`BUCKETS entry "${part}" has an empty bucket name`);
    if (alias.length > MAX_ALIAS_LENGTH || !ALIAS_PATTERN.test(alias)) {
      throw new BucketConfigError(`BUCKETS alias "${alias}" must be 1-${MAX_ALIAS_LENGTH} lowercase letters, digits or hyphens`);
    }

    const bucket = validateBucketName(rawBucket);
    if (seenAliases.has(alias)) throw new BucketConfigError(`BUCKETS lists the alias "${alias}" twice`);
    if (seenBuckets.has(bucket)) throw new BucketConfigError(`BUCKETS lists the bucket "${bucket}" twice`);

    seenAliases.add(alias);
    seenBuckets.add(bucket);
    entries.push({ alias, bucket, label: labelFor(alias) });
  }

  return entries;
}

/**
 * The resolved bucket map for one deployment.
 *
 * `defaultAlias` comes from `DEFAULT_BUCKET_ALIAS`, or is the first entry when
 * that is unset. It must exist in `BUCKETS`.
 */
export function resolveBucketConfig(env = {}) {
  const entries = parseBucketList(env.BUCKETS);
  const byAlias = new Map(entries.map((entry) => [entry.alias, entry]));
  const requested = typeof env.DEFAULT_BUCKET_ALIAS === "string" ? env.DEFAULT_BUCKET_ALIAS.trim() : "";
  const defaultAlias = requested || entries[0].alias;

  if (!byAlias.has(defaultAlias)) {
    throw new BucketConfigError(`DEFAULT_BUCKET_ALIAS "${defaultAlias}" is not in BUCKETS`);
  }

  return Object.freeze({
    entries: Object.freeze(entries),
    byAlias,
    defaultAlias,
    defaultBucket: byAlias.get(defaultAlias).bucket,
    allowed: new Set(entries.map((entry) => entry.bucket)),
  });
}
