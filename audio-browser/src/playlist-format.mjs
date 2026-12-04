// A small, strict M3U parser and resolver.
//
// A playlist is untrusted input. Parsing therefore never guesses at an S3 key:
// it keeps the path exactly as written (apart from documented separator and
// leading `./` handling), rejects anything that could leave the permitted
// namespace, and reports each unusable entry with a reason instead of dropping
// it.
//
// Two entry forms:
//   * relative    `01 - Disc/04 - Song.mp3` resolves inside the playlist's own
//                 folder, exactly as it always has.
//   * bucket root `/music/Artist/Album/Song.mp3` resolves from the bucket root
//                 and must stay inside `PLAYLIST_ROOT_PREFIX`. The leading `/`
//                 means "from the bucket root", not a filesystem path or a URL.
//
// Supported: `#EXTM3U`, `#PLAYLIST:`, `#EXTINF:<seconds>,<title>`, comments,
// blank lines, CRLF/LF/CR, UTF-8 BOM. `.m3u8`/HLS is rejected as unsupported.
//
// Pure module: no AWS SDK and no Worker API, so the same parser can be used by
// an offline playlist builder/validator as well as by the Worker.

import { displayTitle, isTrackName } from "./names.mjs";
import { MAX_KEY_BYTES, folderOf, validateObjectKey } from "./keys.mjs";

export const MAX_PLAYLIST_ENTRIES = 500;

/** Root entries are only permitted under this prefix unless a deployment says otherwise. */
export const DEFAULT_PLAYLIST_ROOT_PREFIX = "music/";

export class PlaylistError extends Error {
  constructor(message) {
    super(message);
    this.name = "PlaylistError";
  }
}

export class PlaylistEncodingError extends Error {
  constructor(message = "This playlist is not valid UTF-8.") {
    super(message);
    this.name = "PlaylistEncodingError";
  }
}

export class PlaylistRootPrefixError extends Error {
  constructor(message) {
    super(message);
    this.name = "PlaylistRootPrefixError";
  }
}

const DRIVE_PREFIX = /^[A-Za-z]:/;
// RFC 3986 scheme syntax. This also covers drive-relative `C:music.mp3`; a
// colon after a letter is never a safe relative object path here.
const SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/**
 * Strict UTF-8, with only the leading BOM removed. A NUL anywhere means the
 * file is not a text playlist, so it is refused rather than half-parsed.
 */
export function decodePlaylistBytes(bytes) {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new PlaylistEncodingError();
  }
  if (text.includes("\0")) throw new PlaylistError("The playlist contains a NUL byte.");
  return text.replace(/^\uFEFF/, "");
}

/**
 * Validates `PLAYLIST_ROOT_PREFIX` once, without normalizing it.
 *
 * `""` disables bucket-root entries. Otherwise the value must already be a
 * plain `segment/.../` prefix: no leading slash, no backslashes, no control
 * characters, no empty/`.`/`..` segments, and a trailing slash. A malformed
 * value is a configuration error, not something to repair silently.
 */
export function parsePlaylistRootPrefix(value) {
  if (value === undefined || value === null) return DEFAULT_PLAYLIST_ROOT_PREFIX;
  if (typeof value !== "string") {
    throw new PlaylistRootPrefixError("Invalid PLAYLIST_ROOT_PREFIX: it must be a string.");
  }
  if (value === "") return "";

  const fail = (reason) => {
    throw new PlaylistRootPrefixError(`Invalid PLAYLIST_ROOT_PREFIX: ${reason}`);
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

function parseExtinf(line) {
  const rest = line.slice("#EXTINF:".length);
  const comma = rest.indexOf(",");
  const durationText = (comma === -1 ? rest : rest.slice(0, comma)).trim();
  const rawTitle = comma === -1 ? "" : rest.slice(comma + 1).trim();
  const duration = /^-?\d+(?:\.\d+)?$/.test(durationText) ? Number(durationText) : null;
  return {
    duration: duration !== null && duration >= 0 ? duration : null,
    title: rawTitle,
  };
}

/**
 * Parses the file into ordered entries. Metadata applies to the next path line;
 * a repeated `#EXTINF` before a path replaces the earlier one, an orphaned one
 * at end-of-file is ignored, and unknown `#` lines are comments.
 */
export function parsePlaylist(text, { fallbackName = "" } = {}) {
  if (typeof text !== "string") throw new PlaylistError("The playlist is not text.");
  if (text.includes("\0")) throw new PlaylistError("The playlist contains a NUL byte.");

  const lines = text.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/);
  const entries = [];
  let name = "";
  let pending = null;
  let hls = false;

  for (const line of lines) {
    if (!line.trim()) continue;

    if (line.startsWith("#")) {
      if (line.startsWith("#EXT-X-")) {
        hls = true;
        continue;
      }
      if (line.startsWith("#EXTINF:")) {
        pending = parseExtinf(line);
        continue;
      }
      if (line.startsWith("#PLAYLIST:")) {
        name = line.slice("#PLAYLIST:".length).trim();
        continue;
      }
      // #EXTM3U and every other comment are ignored.
      continue;
    }

    entries.push({ path: line, duration: pending?.duration ?? null, title: pending?.title ?? "" });
    if (entries.length > MAX_PLAYLIST_ENTRIES) {
      throw new PlaylistError(`This playlist has more than ${MAX_PLAYLIST_ENTRIES} entries.`);
    }
    pending = null;
  }

  if (hls) {
    throw new PlaylistError("This is an HLS (M3U8) playlist; only plain .m3u playlists are supported.");
  }

  return { name: name || fallbackName, entries, sourceCount: entries.length };
}

/** True for shapes that are absolute, URL-like, or drive-relative. */
function isForbiddenPathShape(value) {
  if (value.startsWith("/") || value.startsWith("\\")) return true;
  if (DRIVE_PREFIX.test(value)) return true;
  if (SCHEME_PREFIX.test(value)) return true;
  return false;
}

/**
 * Percent-decoding is used *only* to detect encoded traversal or absolutes;
 * the key that is signed always uses the literal path. Two rounds catch the
 * usual double encoding without turning parsing into a decoding loop.
 */
function hasEncodedEscape(value) {
  let current = value;
  for (let round = 0; round < 2; round += 1) {
    let decoded;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return false; // A literal `%` that is not an escape stays literal.
    }
    if (decoded === current) return false;
    current = decoded;
    if (current.includes("\0") || isForbiddenPathShape(current)) return true;
    const segments = current.replace(/\\/g, "/").split("/");
    if (segments.some((segment) => segment === "..")) return true;
  }
  return false;
}

function invalid(reason) {
  return { valid: false, reason };
}

function isRootEntry(value) {
  return value.startsWith("/");
}

/**
 * Resolves one playlist path. Relative entries bind to the playlist's own
 * folder — a caller cannot choose a different base — while `/` entries bind to
 * the bucket root and are held to `rootPrefix`.
 *
 * `rootPrefix` must already be validated by `parsePlaylistRootPrefix`; an empty
 * string disables bucket-root entries.
 */
export function resolveEntryPath(playlistKey, rawPath, { rootPrefix = DEFAULT_PLAYLIST_ROOT_PREFIX } = {}) {
  if (typeof rawPath !== "string" || rawPath === "") return invalid("empty path");
  if (/[\u0000-\u001f\u007f]/.test(rawPath)) return invalid("control character in path");
  // Whitespace is part of the key: S3 keys may begin or end with a space, and
  // trimming here would sign a key the file did not name.
  //
  // Normalize the documented separators first: checking before that would let
  // `./C:music.mp3` or `\\music\\01.mp3` hide their real shape.
  let path = rawPath.replace(/\\/g, "/");
  const bucketRoot = isRootEntry(path);
  if (bucketRoot) {
    // Exactly one leading slash marks the bucket-root form; a second one is an
    // empty segment and is rejected below.
    path = path.slice(1);
  } else {
    while (path.startsWith("./")) path = path.slice(2);
  }
  if (!path) return invalid("empty path");
  if (isForbiddenPathShape(path)) return invalid("absolute, drive-relative or external path");
  if (hasEncodedEscape(path)) return invalid("encoded traversal or absolute path");

  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return invalid("invalid path segment");
  }

  let key;
  if (bucketRoot) {
    if (!rootPrefix) return invalid("bucket-root entries are disabled");
    key = path;
    if (!key.startsWith(rootPrefix)) {
      return invalid(`outside the permitted playlist root (${rootPrefix})`);
    }
  } else {
    key = `${folderOf(playlistKey)}${path}`;
  }

  if (new TextEncoder().encode(key).length > MAX_KEY_BYTES) return invalid("object key is too long");
  try {
    validateObjectKey(key);
  } catch {
    return invalid("invalid object key");
  }
  if (!isTrackName(path)) return invalid("only MP3 entries can be played");

  return { valid: true, key };
}

/**
 * Parses and resolves a whole playlist, preserving order and duplicates. Both
 * the rendered page and `/api/play` call this with the same `rootPrefix`, so
 * the queue and the signer can never disagree about what an entry names.
 */
export function resolvePlaylist({ playlistKey, text, fallbackName = "", rootPrefix = DEFAULT_PLAYLIST_ROOT_PREFIX }) {
  const parsed = parsePlaylist(text, { fallbackName });
  const entries = parsed.entries.map((entry) => {
    const resolved = resolveEntryPath(playlistKey, entry.path, { rootPrefix });
    const fileName = resolved.valid ? resolved.key.slice(resolved.key.lastIndexOf("/") + 1) : "";
    return {
      path: entry.path,
      duration: entry.duration,
      title: entry.title || (resolved.valid ? displayTitle(fileName) : ""),
      key: resolved.valid ? resolved.key : null,
      valid: resolved.valid,
      reason: resolved.valid ? null : resolved.reason,
    };
  });

  return {
    name: parsed.name || fallbackName || "Playlist",
    folder: folderOf(playlistKey),
    sourceCount: entries.length,
    entries,
    valid: entries.filter((entry) => entry.valid),
    invalid: entries.filter((entry) => !entry.valid),
  };
}

export function formatDuration(value) {
  if (!Number.isFinite(value) || value < 0) return "";
  const total = Math.round(value);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}
