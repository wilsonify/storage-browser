// File-name predicates shared by browsing and the video page.
//
// VIDEO_EXTENSIONS is the single allow-list, and VIDEO_CONTENT_TYPES is the type
// the signed playback URL asks S3 to answer with. An extension says which
// container the file claims to be, never which codecs it holds: a `.mp4` with
// HEVC may not play, and WebM support depends on the codecs inside. The README
// and the video page say so instead of promising playback.

export const VIDEO_EXTENSIONS = Object.freeze(["mp4", "m4v", "webm", "ogv"]);

export const VIDEO_CONTENT_TYPES = Object.freeze({
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  ogv: "video/ogg",
});

/**
 * `screen/Act 1.MP4` -> `mp4`. Only the final path segment is inspected: a
 * folder named `feature.mp4` does not make its children videos.
 */
export function videoExtensionOf(name) {
  const text = String(name || "");
  const base = text.slice(text.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function isVideoName(name) {
  return VIDEO_EXTENSIONS.includes(videoExtensionOf(name));
}

/** The signed type override for a playable container, or null. */
export function contentTypeFor(name) {
  return isVideoName(name) ? VIDEO_CONTENT_TYPES[videoExtensionOf(name)] : null;
}

/** The file name without its extension, used as the page title. */
export function displayTitle(name) {
  const text = String(name || "").trim();
  const base = text.slice(text.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return base;
  return base.slice(0, dot);
}
