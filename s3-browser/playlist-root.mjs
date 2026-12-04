// Shared playlist-authoring rules for the s3-browser backends.
//
// The audio-browser owns playback semantics; this file only has to agree with
// it about two things: which keys may be written as `/music/...` entries, and
// how large a playlist may be. Keeping the rule in one module means the Worker,
// the local Node server and their tests cannot drift apart.
//
// The inline UI mirrors the copy-eligibility rule because it cannot import this
// module; audio-browser's cross-app contract test executes the live menu
// function, checks it against this module, and feeds its output to the player
// resolver.
//
// No AWS and no browser API here, so the same module is imported by
// cloudflare/worker.mjs, server.mjs and the tests.

export const MAX_PLAYLIST_BYTES = 65536;
export const DEFAULT_PLAYLIST_ROOT_PREFIX = "music/";

/**
 * Validates `PLAYLIST_ROOT_PREFIX` without normalizing it.
 *
 * `""` disables bucket-root copying. Otherwise the value must already be a
 * plain `segment/.../` prefix: no leading slash, no backslashes, no control
 * characters, no empty/`.`/`..` segments, and a trailing slash. A malformed
 * value fails the request instead of being silently repaired.
 */
export function parsePlaylistRootPrefix(value) {
  if (value === undefined || value === null) return DEFAULT_PLAYLIST_ROOT_PREFIX;
  if (typeof value !== "string") {
    throw new Error("Invalid PLAYLIST_ROOT_PREFIX: it must be a string.");
  }
  if (value === "") return "";

  const fail = (reason) => {
    throw new Error(`Invalid PLAYLIST_ROOT_PREFIX: ${reason}`);
  };

  if (value.startsWith("/")) fail("it must not start with \"/\".");
  if (value.includes("\\")) fail("it must use \"/\" separators.");
  if (/[\u0000-\u001f\u007f]/.test(value)) fail("it must not contain control characters.");
  if (!value.endsWith("/")) fail("it must end with \"/\".");

  const segments = value.slice(0, -1).split("/");
  if (!segments.length || segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    fail("it must not contain empty, \".\" or \"..\" segments.");
  }

  return value;
}

/** The prefix this deployment allows, or `""` when root entries are disabled. */
export function configuredPlaylistRootPrefix(env) {
  return parsePlaylistRootPrefix(env?.PLAYLIST_ROOT_PREFIX);
}

export function isM3uKey(key) {
  return typeof key === "string" && key.toLowerCase().endsWith(".m3u");
}

export function isMp3Key(key) {
  return typeof key === "string" && key.toLowerCase().endsWith(".mp3");
}

/**
 * True when percent-decoding (twice, like the player's resolver) would expose a
 * traversal segment, a NUL, or an absolute path. A literal `%` that is not a
 * valid escape stays literal and is allowed.
 */
function hasEncodedEscape(value) {
  let current = value;
  for (let round = 0; round < 2; round += 1) {
    let decoded;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return false;
    }
    if (decoded === current) return false;
    current = decoded;
    if (current.includes("\0") || current.startsWith("/") || current.startsWith("\\")) return true;
    if (current.replace(/\\/g, "/").split("/").some((segment) => segment === "..")) return true;
  }
  return false;
}

/**
 * The literal `/bucket-root` text the audio-browser accepts for `key`, or
 * `null` when the object is outside the configured namespace. The key is never
 * URL-encoded here: a paste must preserve spaces, commas, apostrophes, `#` and
 * `%` byte for byte.
 *
 * Only keys whose literal text the player resolves to that exact key are
 * offered: a backslash would be read as a separator, and empty, `.` or `..`
 * segments (or encoded traversal) are rejected by the player.
 */
export function playlistEntryFor(key, rootPrefix) {
  if (!rootPrefix || !isMp3Key(key) || !key.startsWith(rootPrefix)) return null;
  if (/[\\\u0000-\u001f\u007f]/.test(key)) return null;
  if (key.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  if (hasEncodedEscape(key)) return null;
  return `/${key}`;
}

/**
 * Validates the conditional-write headers for a playlist save.
 *
 * A save is only ever optimistic: `If-Match` must be the concrete quoted ETag
 * the editor read (never the `*` wildcard), and creation must use exactly
 * `If-None-Match: *`. Returns `{ ifMatch }` / `{ ifNoneMatch }` or a status and
 * message for the rejection, so the Worker and the local server share one rule.
 */
export function playlistWriteCondition(ifMatch, ifNoneMatch) {
  if (!ifMatch && !ifNoneMatch) {
    return {
      status: 428,
      error: "A conditional write header (If-Match or If-None-Match) is required.",
    };
  }
  if (ifMatch && ifNoneMatch) {
    return { status: 400, error: "Send either If-Match or If-None-Match, not both." };
  }
  if (ifNoneMatch) {
    if (ifNoneMatch !== "*") {
      return { status: 400, error: 'Creating a playlist requires If-None-Match: "*".' };
    }
    return { ifNoneMatch: "*" };
  }
  if (!/^"[^"\r\n]+"$/.test(ifMatch)) {
    return { status: 400, error: "If-Match must be the ETag returned when the playlist was read." };
  }
  return { ifMatch };
}

/** Strict UTF-8 text, or `null` when the bytes are not valid UTF-8. */
export function decodePlaylistText(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}
