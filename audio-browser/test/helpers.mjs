// Shared test fixtures: an in-memory S3 with S3-like delimiter/keyset semantics,
// a fake presigner, a Worker environment, and audio/playlist objects.
//
// Nothing here talks to AWS or Cloudflare.

import { MAX_PLAYLIST_BYTES, PlaylistTooLargeError } from "../src/s3.mjs";

export const BUCKET = "audio-browser-test";

export function baseEnv(overrides = {}) {
  return {
    ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
    ACCESS_AUD: "aud-tag",
    AUDIO_BROWSER_BUCKET: BUCKET,
    ALLOWED_BUCKETS: BUCKET,
    AWS_ACCESS_KEY_ID: "test-key-id",
    AWS_SECRET_ACCESS_KEY: "test-secret-key",
    AWS_REGION: "us-east-1",
    PAGE_SIZE: "24",
    PRESIGN_TTL_SECONDS: "3600",
    ASSETS: {
      fetch: async () => new Response("/* asset */", { status: 200, headers: { "Content-Type": "text/css" } }),
    },
    ...overrides,
  };
}

/** Calls the handler as an authenticated browser would (Access adds the header). */
export function call(handler, path, { env = baseEnv(), token = "test-token", method = "GET" } = {}) {
  const headers = new Headers();
  if (token) headers.set("Cf-Access-Jwt-Assertion", token);
  const request = new Request(`https://audio.example.com${path}`, { method, headers });
  return handler.fetch(request, env, { waitUntil() {} });
}

export function authenticatedAs(claims = null) {
  const resolved = claims ?? { sub: "user-1", email: "user@example.com" };
  return async () => ({ ok: true, claims: resolved });
}

/** Records presigner calls and returns an unmistakably fake, absolute S3 URL. */
export function createFakePresigner() {
  const calls = [];
  return {
    calls,
    async presignGet(key, options = {}) {
      calls.push({ key, ...options });
      const encoded = key.split("/").map(encodeURIComponent).join("/");
      const params = new URLSearchParams();
      if (options.responseContentType) params.set("response-content-type", options.responseContentType);
      if (options.responseContentDisposition) params.set("response-content-disposition", options.responseContentDisposition);
      const suffix = params.size ? `&${params.toString()}` : "";
      return `https://${BUCKET}.s3.us-east-1.amazonaws.com/${encoded}?X-Amz-Signature=fake-${calls.length}${suffix}`;
    },
  };
}

export function audioObject(key, options = {}) {
  return {
    key,
    size: options.size ?? 4096,
    contentType: options.contentType ?? "audio/mpeg",
    modified: options.modified === undefined ? "2024-05-01T10:00:00.000Z" : options.modified,
    etag: options.etag ?? '"etag-audio"',
    userMetadata: options.userMetadata ?? {},
    denied: options.denied ?? false,
  };
}

/** A `.m3u` object. `bytes` lets a test supply intentionally invalid UTF-8. */
export function playlistObject(key, text, options = {}) {
  return {
    ...audioObject(key, { contentType: "audio/x-mpegurl", size: options.size, ...options }),
    text,
    textBytes: options.bytes ?? null,
  };
}

function s3Error(name, status) {
  const error = new Error(name);
  error.name = name;
  error.$metadata = { httpStatusCode: status };
  return error;
}

/**
 * Minimal S3 replacement with the behaviour the Worker depends on: delimiter
 * grouping, ascending key order, MaxKeys across folders + files, keyset
 * pagination via StartAfter, HEAD, and a denied object.
 */
export function createMemoryS3({ objects = [], calls = [] } = {}) {
  const byKey = new Map(objects.map((object) => [object.key, object]));

  return {
    calls,
    objects,
    async listPage({ prefix = "", cursor, maxKeys = 24 } = {}) {
      calls.push({ type: "listPage", prefix, cursor: cursor ?? null, maxKeys });

      const entries = [];
      const folders = new Set();
      for (const object of [...objects].sort((left, right) => (left.key < right.key ? -1 : 1))) {
        if (!object.key.startsWith(prefix) || object.key === prefix) continue;
        const rest = object.key.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash >= 0) {
          const folderPrefix = `${prefix}${rest.slice(0, slash + 1)}`;
          if (!folders.has(folderPrefix)) {
            folders.add(folderPrefix);
            entries.push({ sortKey: folderPrefix, kind: "folder", prefix: folderPrefix });
          }
        } else {
          entries.push({ sortKey: object.key, kind: "file", object });
        }
      }

      entries.sort((left, right) => (left.sortKey < right.sortKey ? -1 : left.sortKey > right.sortKey ? 1 : 0));
      const remaining = cursor ? entries.filter((entry) => entry.sortKey > cursor) : entries;
      const page = remaining.slice(0, maxKeys);
      const isTruncated = remaining.length > page.length;

      return {
        bucket: BUCKET,
        prefix,
        folders: page
          .filter((entry) => entry.kind === "folder")
          .map((entry) => ({ type: "folder", prefix: entry.prefix, name: entry.prefix.slice(prefix.length).replace(/\/$/, "") })),
        files: page
          .filter((entry) => entry.kind === "file")
          .map((entry) => ({
            type: "file",
            key: entry.object.key,
            name: entry.object.key.split("/").pop(),
            size: entry.object.size ?? null,
            modified: entry.object.modified ?? null,
          })),
        isTruncated,
        nextCursor: isTruncated ? page[page.length - 1].sortKey : null,
      };
    },

    async headObject(bucket, key) {
      calls.push({ type: "headObject", bucket, key });
      const object = byKey.get(key);
      if (!object) return { exists: false, bucket, key };
      if (object.denied) throw s3Error("AccessDenied", 403);
      return {
        exists: true,
        bucket,
        key,
        size: object.size ?? null,
        contentType: object.contentType ?? null,
        etag: object.etag ?? '"etag-test"',
        modified: object.modified ?? null,
        userMetadata: object.userMetadata ?? {},
      };
    },

    async readPlaylistObject(key) {
      calls.push({ type: "readPlaylistObject", key });
      const object = byKey.get(key);
      if (!object) return { exists: false, bucket: BUCKET, key };
      if (object.denied) throw s3Error("AccessDenied", 403);
      const bytes = object.textBytes ?? new TextEncoder().encode(object.text ?? "");
      if (bytes.length > MAX_PLAYLIST_BYTES) throw new PlaylistTooLargeError();
      return {
        exists: true,
        bucket: BUCKET,
        key,
        bytes,
        size: bytes.length,
        etag: object.etag ?? '"etag-playlist"',
        modified: object.modified ?? null,
      };
    },
  };
}

export { s3Error };
