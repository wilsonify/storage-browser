// Browse domain logic: request parsing, bounded page collection, sorting and the
// labels the pages show. No Worker and no S3 client, so the semantics can be
// tested directly.
//
// The rules the UI must never overstate:
//   * S3 lists in ascending key order only. Any other order is applied to the
//     tracks already on this page.
//   * A page is filled by scanning a bounded window of objects — at most
//     MAX_SCAN_PAGES listing pages — never the whole folder.
//   * Objects that are not MP3s are counted, never silently dropped.

import {
  AUDIO_CONTENT_TYPE,
  AUDIO_EXTENSIONS,
  audioExtensionOf,
  contentTypeFor,
  displayTitle,
  isPlaylistName,
  isTrackName,
} from "./names.mjs";
import { normalizeKey, sanitizePrefix, validateCursor } from "./s3.mjs";

// Re-exported so the rest of the application keeps one import path for the
// filename rules; names.mjs is the single definition.
export {
  AUDIO_CONTENT_TYPE,
  AUDIO_EXTENSIONS,
  audioExtensionOf,
  contentTypeFor,
  displayTitle,
  isPlaylistName,
  isTrackName,
};

export const DEFAULT_PAGE_SIZE = 24;
export const MIN_PAGE_SIZE = 6;
export const MAX_PAGE_SIZE = 120;
export const MAX_SCAN_PAGES = 5;
export const SCAN_PAGE_SIZE = 200;
export const MAX_SCANNED_OBJECTS = MAX_SCAN_PAGES * SCAN_PAGE_SIZE;
export const MAX_FILTER_LENGTH = 100;

// The browse page shows a resolved entry count for at most this many playlists.
// Each count is one small S3 read; beyond the bound the row says so instead of
// quietly omitting the number.
export const MAX_PLAYLIST_SUMMARIES = 3;

export const SORT_FIELDS = Object.freeze(["name", "modified", "size"]);
export const SORT_ORDERS = Object.freeze(["asc", "desc"]);

// Playback URL lifetime. S3 accepts at most seven days, and a URL shorter than a
// minute is not usable to seek inside a track.
const DEFAULT_PRESIGN_TTL_SECONDS = 3600;
const MIN_PRESIGN_TTL_SECONDS = 60;
const MAX_PRESIGN_TTL_SECONDS = 604800;

/**
 * `PRESIGN_TTL_SECONDS` is the lifetime of a playback URL. A file still playing
 * when it expires fails on its next range request (a seek), which the track page
 * states rather than hides.
 */
export function parsePresignTtl(value) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return DEFAULT_PRESIGN_TTL_SECONDS;
  return Math.min(MAX_PRESIGN_TTL_SECONDS, Math.max(MIN_PRESIGN_TTL_SECONDS, parsed));
}

export function parsePageSize(value) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return DEFAULT_PAGE_SIZE;
  return Math.min(MAX_PAGE_SIZE, Math.max(MIN_PAGE_SIZE, parsed));
}

export function parseSort(value) {
  return SORT_FIELDS.includes(value) ? value : "name";
}

export function parseOrder(value) {
  return SORT_ORDERS.includes(value) ? value : "asc";
}

export function parseFilter(value) {
  if (!value) return "";
  return String(value).trim().slice(0, MAX_FILTER_LENGTH);
}

export function parseBrowseParams(searchParams, { pageSize = DEFAULT_PAGE_SIZE } = {}) {
  const prefix = sanitizePrefix(searchParams.get("prefix") || "");
  const cursorRaw = searchParams.get("after") || "";
  return {
    prefix,
    cursor: cursorRaw ? validateCursor(cursorRaw, prefix) : "",
    q: parseFilter(searchParams.get("q")),
    sort: parseSort(searchParams.get("sort")),
    order: parseOrder(searchParams.get("order")),
    pageSize,
  };
}

export function parseTrackParams(searchParams, { pageSize = DEFAULT_PAGE_SIZE } = {}) {
  const prefix = sanitizePrefix(searchParams.get("prefix") || "");
  const cursorRaw = searchParams.get("after") || "";
  const requestedSize = searchParams.get("size");
  return {
    key: normalizeKey(searchParams.get("key") || ""),
    prefix,
    cursor: cursorRaw ? validateCursor(cursorRaw, prefix) : "",
    q: parseFilter(searchParams.get("q")),
    sort: parseSort(searchParams.get("sort")),
    order: parseOrder(searchParams.get("order")),
    // The sibling list must be the same page the browse page showed, or the
    // position and the previous/next links would not match it.
    pageSize: requestedSize ? parsePageSize(requestedSize) : pageSize,
  };
}

export function matchesFilter(file, query) {
  if (!query) return true;
  return String(file.name || "").toLowerCase().includes(query.toLowerCase());
}

export function sortTracks(tracks, sort, order) {
  const direction = order === "desc" ? -1 : 1;
  const compare = (left, right) => {
    if (sort === "size") return (left.size ?? -1) - (right.size ?? -1);
    // ISO-8601 timestamps compare lexicographically, oldest first.
    if (sort === "modified") return String(left.modified ?? "").localeCompare(String(right.modified ?? ""));
    // Code-unit order, not locale order: `sort=name&order=asc` must be exactly
    // the order S3 listed (UTF-8 byte order), so a locale-aware compare would
    // quietly disagree with the cursor and the "ascending key order" notice.
    const leftKey = String(left.key ?? left.name ?? "");
    const rightKey = String(right.key ?? right.name ?? "");
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  };
  return [...tracks].sort((left, right) => direction * compare(left, right));
}

/**
 * Collects one page of MP3 tracks.
 *
 * Without a filter this is normally one listing call, but a folder that also
 * holds other files can need more: folders and non-audio objects occupy the
 * same ascending listing. At most MAX_SCAN_PAGES pages are read, and `examined`
 * reports how many objects were looked at so the page can state the bound.
 */
export async function collectTracks({ listPage, prefix, cursor, q, pageSize, budget }) {
  const filtered = Boolean(q);
  const maxKeys = filtered ? Math.max(pageSize, SCAN_PAGE_SIZE) : pageSize;

  const page = {
    tracks: [],
    folders: [],
    playlists: [],
    // True only once a listing came back untruncated, i.e. every child prefix of
    // this level was seen. Until then the folder list may be missing entries.
    foldersComplete: false,
    // Separate from playlist *entry counts*: this says whether every object in
    // the scanned window was inspected for a `.m3u`, not how many entries any
    // playlist holds.
    playlistsDiscoveredComplete: false,
    examined: 0,
    matched: 0,
    nonAudio: 0,
    scannedPages: 0,
    hasMore: false,
    nextCursor: null,
    scanLimitReached: false,
    filtered,
  };

  const folderSeen = new Set();
  const playlistSeen = new Set();
  let after = cursor || undefined;

  for (let index = 0; index < MAX_SCAN_PAGES; index += 1) {
    const listing = await listPage({ prefix, cursor: after, maxKeys, budget });
    page.scannedPages += 1;

    // Subfolders belong to the folder level, not to the track cursor, and a
    // filter skips them. A folder can sort after files, so every listing page
    // this request reads can reveal one: they are all collected, once each,
    // rather than only the first page's.
    if (!filtered) {
      for (const folder of listing.folders) {
        if (!folder || typeof folder.prefix !== "string" || folderSeen.has(folder.prefix)) continue;
        folderSeen.add(folder.prefix);
        page.folders.push(folder);
      }
      if (!listing.isTruncated) page.foldersComplete = true;
    }

    let filled = false;
    // A playlist that sorts after the object that filled this page has not been
    // examined. `playlistsDiscoveredComplete` must stay false in that case, or
    // the page would imply there are no more playlists in the folder.
    let processedAllFiles = true;
    for (let fileIndex = 0; fileIndex < listing.files.length; fileIndex += 1) {
      const file = listing.files[fileIndex];
      page.examined += 1;
      if (isPlaylistName(file.name)) {
        // A filter narrows tracks, not the folder's playlists: the section
        // still shows them, with the usual bounded-scan disclosure.
        if (!playlistSeen.has(file.key)) {
          playlistSeen.add(file.key);
          page.playlists.push(file);
        }
        continue;
      }
      if (!isTrackName(file.name)) {
        page.nonAudio += 1;
        continue;
      }
      if (!matchesFilter(file, q)) continue;
      page.matched += 1;
      page.tracks.push(file);
      if (page.tracks.length >= pageSize) {
        // The cursor is the last accepted key, so the next page resumes exactly
        // after it — no track is shown twice or skipped.
        page.nextCursor = file.key;
        filled = true;

        // `hasMore` must mean "a later page can still show something", not just
        // "this page filled". Otherwise a filter whose last match lands exactly
        // on the page boundary would offer a next page that is empty. A
        // truncated listing may still hold a match we have not read, so it stays
        // a maybe; an untruncated one can answer exactly from what it already
        // returned. Every name this lookahead reads is counted as examined, so
        // the notice never understates what the request looked at.
        let laterMatch = false;
        for (let laterIndex = fileIndex + 1; laterIndex < listing.files.length; laterIndex += 1) {
          const candidate = listing.files[laterIndex];
          page.examined += 1;
          if (isPlaylistName(candidate.name)) continue;
          if (!isTrackName(candidate.name)) {
            page.nonAudio += 1;
            continue;
          }
          if (matchesFilter(candidate, q)) {
            page.matched += 1;
            laterMatch = true;
            break;
          }
        }
        page.hasMore = listing.isTruncated || laterMatch;
        if (!page.hasMore) page.nextCursor = null;

        const lastFile = fileIndex === listing.files.length - 1;
        if (!lastFile || listing.isTruncated) processedAllFiles = false;
        break;
      }
    }

    if (processedAllFiles && !listing.isTruncated) page.playlistsDiscoveredComplete = true;

    if (filled) return page;

    if (!listing.isTruncated || !listing.nextCursor) {
      page.hasMore = false;
      page.nextCursor = null;
      page.playlistsDiscoveredComplete = true;
      return page;
    }

    page.nextCursor = listing.nextCursor;
    page.hasMore = true;
    after = listing.nextCursor;

    if (index === MAX_SCAN_PAGES - 1) page.scanLimitReached = true;
  }

  return page;
}

export function breadcrumbs(prefix) {
  const crumbs = [{ label: "All tracks", prefix: "" }];
  const trimmed = prefix.replace(/\/$/, "");
  if (!trimmed) return crumbs;

  let accumulated = "";
  for (const part of trimmed.split("/")) {
    if (!part) continue;
    accumulated += `${part}/`;
    crumbs.push({ label: part, prefix: accumulated });
  }
  return crumbs;
}

function appendCommonParams(searchParams, params) {
  if (params.prefix) searchParams.set("prefix", params.prefix);
  if (params.cursor) searchParams.set("after", params.cursor);
  if (params.q) searchParams.set("q", params.q);
  if (params.sort && params.sort !== "name") searchParams.set("sort", params.sort);
  if (params.order && params.order !== "asc") searchParams.set("order", params.order);
}

export function browseHref(params = {}) {
  const searchParams = new URLSearchParams();
  appendCommonParams(searchParams, params);
  const query = searchParams.toString();
  return query ? `/browse?${query}` : "/browse";
}

export function trackHref(key, params = {}) {
  const searchParams = new URLSearchParams();
  searchParams.set("key", key);
  appendCommonParams(searchParams, params);
  return `/track?${searchParams.toString()}`;
}

/**
 * `prefix` is always present, even at the bucket root: `/playlist` requires the
 * folder the playlist key was validated against, and a missing value would be
 * an invalid request rather than "the root".
 */
export function playlistHref(key, params = {}) {
  const searchParams = new URLSearchParams();
  searchParams.set("key", key);
  searchParams.set("prefix", params.prefix || "");
  return `/playlist?${searchParams.toString()}`;
}

/**
 * The playlist download is an authenticated Worker response, never a presigned
 * S3 URL: the page must not carry a bearer credential for the object.
 */
export function playlistDownloadHref(key, params = {}) {
  const searchParams = new URLSearchParams();
  searchParams.set("key", key);
  searchParams.set("prefix", params.prefix || "");
  return `/download-playlist?${searchParams.toString()}`;
}

export function describeSortLabel(sort, order) {
  const field = sort === "modified" ? "modification time" : sort === "size" ? "size" : "filename";
  return `${field} (${order === "desc" ? "descending" : "ascending"})`;
}

/**
 * The page notice. Every claim here is bounded by what the request actually did:
 * the track count for an in-page sort, the matched-versus-examined count for a
 * filter, and the number of objects that were not MP3s.
 */
export function describeBrowseNotice(page, { sort, order, q } = {}) {
  const shown = page.tracks.length;
  const folderCount = (page.folders ?? []).length;
  const playlistCount = (page.playlists ?? []).length;
  const sortedWithinPage = sort !== "name" || order === "desc";
  const track = (count) => `${count} track${count === 1 ? "" : "s"}`;
  const folder = (count) => `${count} folder${count === 1 ? "" : "s"}`;
  const playlist = (count) => `${count} playlist${count === 1 ? "" : "s"}`;
  const object = (count) => `${count} object${count === 1 ? "" : "s"}`;
  const scanBound = MAX_SCANNED_OBJECTS.toLocaleString("en-US");

  if (page.filtered) {
    // `matched` counts every accepted match, including the lookahead object that
    // proved a next page exists; it can exceed what this page shows. Old or
    // hand-built page objects may omit it, in which case the page is all there is.
    const matched = page.matched ?? shown;
    const parts = [
      `Matched ${matched} of ${page.examined.toLocaleString("en-US")} examined object${page.examined === 1 ? "" : "s"} for “${q}”; this page shows ${track(shown)}.`,
      `The scan examines at most ${scanBound} objects from this position, never the whole folder, and subfolders are skipped while a filter is active.`,
    ];
    if (page.scannedPages > 1) {
      parts.push(`It took ${page.scannedPages} listing pages to reach this result.`);
    }
    if (page.playlistsDiscoveredComplete === false) {
      parts.push("Playlists were looked for only in the objects this scan read, so a playlist may exist beyond them.");
    }
    if (page.scanLimitReached) {
      parts.push("The scan stopped at that limit, so a later object may also match.");
    }
    if (sortedWithinPage) {
      parts.push(`Ordered by ${describeSortLabel(sort, order)} within these ${shown} results only.`);
    }
    return parts.join(" ");
  }

  // Lead with what the visitor can act on, not with S3's ordering rules. The
  // per-page sort caveat below still states the bound whenever it matters.
  const parts = [];
  const counts = [];
  if (shown > 0) counts.push(track(shown));
  if (folderCount > 0) counts.push(folder(folderCount));
  if (playlistCount > 0) counts.push(playlist(playlistCount));

  if (counts.length === 0) {
    parts.push("0 tracks.");
  } else if (shown === 0 && folderCount > 0 && playlistCount > 0) {
    parts.push(`${counts.join(", ")}. Open a folder for tracks, or open a playlist.`);
  } else if (shown === 0 && playlistCount > 0) {
    parts.push(`${counts.join(", ")}. Open a playlist to see its entries.`);
  } else if (shown === 0 && folderCount > 0) {
    parts.push(`${counts.join(", ")}. Open one to see its tracks.`);
  } else {
    parts.push(`${counts.join(", ")}.`);
  }
  if (page.scannedPages > 1) {
    parts.push(`It took ${page.scannedPages} listing pages to fill this page, because the folder also holds other files.`);
  }
  if (page.nonAudio > 0) {
    parts.push(`Not shown: ${object(page.nonAudio)} that ${page.nonAudio === 1 ? "is" : "are"} not MP3 audio.`);
  }
  if (page.scanLimitReached) {
    // An unfiltered page reads a page-sized listing each time, so its real bound
    // is the page count, not the 1,000-object filtered scan. Naming the wrong
    // number would be a false claim about what was examined.
    const pages = page.scannedPages === 1 ? "one listing page" : `${page.scannedPages} listing pages`;
    parts.push(
      `The scan stopped after ${pages} (${page.examined.toLocaleString("en-US")} object${page.examined === 1 ? "" : "s"} examined), so this folder may hold MP3 tracks that are not listed here.`,
    );
  }
  if (page.folders.length && !page.foldersComplete) {
    const which = page.scannedPages === 1 ? "the one listing page" : `the ${page.scannedPages} listing pages`;
    const beyond = page.scannedPages === 1 ? "it" : "them";
    parts.push(`The folder list comes from ${which} this request read, so more folders may exist beyond ${beyond}.`);
  }
  if (page.playlistsDiscoveredComplete === false) {
    const pages = (page.scannedPages ?? 1) === 1 ? "the one listing page" : `the ${page.scannedPages} listing pages`;
    parts.push(`Playlists were looked for only in ${pages} this request read, so a playlist may exist beyond them.`);
  }
  if (sortedWithinPage) {
    parts.push(`Sorted by ${describeSortLabel(sort, order)} — within this page (${track(shown)}) only, not across the folder.`);
  }
  return parts.join(" ");
}
