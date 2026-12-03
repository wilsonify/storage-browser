// File-name predicates shared by browsing and playlist parsing.
//
// AUDIO_EXTENSIONS is the single MP3 allow-list. It lives here so a playlist
// can never accept an extension the browser would not list, and so widening the
// allow-list stays a one-line change.

export const AUDIO_EXTENSIONS = Object.freeze(["mp3"]);
export const AUDIO_CONTENT_TYPE = "audio/mpeg";

/**
 * `mix/02 Theme.MP3` -> `mp3`. Only the final path segment is inspected: a
 * folder named `album.mp3` does not make its children tracks, and a hidden
 * `.mp3` inside a folder is hidden there too, not an MP3.
 */
export function audioExtensionOf(name) {
  const text = String(name || "");
  const base = text.slice(text.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function isTrackName(name) {
  return AUDIO_EXTENSIONS.includes(audioExtensionOf(name));
}

export function contentTypeFor(name) {
  return isTrackName(name) ? AUDIO_CONTENT_TYPE : null;
}

/** The file name without its extension, used as the track title. */
export function displayTitle(name) {
  const text = String(name || "").trim();
  const base = text.slice(text.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return base;
  return base.slice(0, dot);
}

/**
 * `.m3u` only. `.m3u8` is an HLS manifest, not a plain playlist, and is left as
 * an unsupported object rather than treated as something playable.
 */
export function isPlaylistName(name) {
  return audioExtensionOf(name) === "m3u";
}
