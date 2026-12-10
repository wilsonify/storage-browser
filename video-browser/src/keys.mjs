// Pure object-key and prefix validation shared by the S3 adapter, the browse
// domain and the playlist format. No AWS SDK, no Worker API: a playlist parser
// or an offline builder can import this module on its own.
//
// The shapes rejected here are the ones every browser in this workspace rejects
// (audio-browser, photo-browser, s3-browser): traversal segments, absolute
// filesystem paths, drive letters and empty segments.

// S3's maximum object key is 1,024 bytes. The same ceiling is applied to keys
// named by a playlist, so a resolved entry can never exceed what S3 accepts.
export const MAX_KEY_BYTES = 1024;

/**
 * Traversal is a property of a path segment, not of any two consecutive dots.
 * S3 keys such as `Live Sets/Chicago 8-12-06/Set...Two.MP3` are legal, are
 * listed by the bucket, and must stay openable, so only a segment that is
 * exactly `..` is refused.
 */
export function hasTraversalSegment(value) {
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
