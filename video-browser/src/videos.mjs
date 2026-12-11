// Browse domain logic: request parsing, bounded page collection, sorting and the
// labels the pages show. No Worker and no S3 client, so the semantics can be
// tested directly.
//
// The rules the UI must never overstate:
//   * S3 lists in ascending key order only. Any other order is applied to the
//     videos already on this page.
//   * A page is filled by scanning a bounded window of objects — at most
//     MAX_SCAN_PAGES listing pages — never the whole folder.
//   * Objects that are not playable video are counted, never silently dropped.
//   * Next/Previous move within this page in the page's own order, and the last
//     video of the page links to the next listing page with the same context.

import { contentTypeFor, displayTitle, isVideoName, VIDEO_CONTENT_TYPES, VIDEO_EXTENSIONS, videoExtensionOf } from "./names.mjs";
import { normalizeKey, sanitizePrefix, validateCursor } from "./s3.mjs";

// Re-exported so the rest of the application keeps one import path for the
// filename rules; names.mjs is the single definition.
export { contentTypeFor, displayTitle, isVideoName, VIDEO_CONTENT_TYPES, VIDEO_EXTENSIONS, videoExtensionOf };

export const DEFAULT_PAGE_SIZE = 24;
export const MIN_PAGE_SIZE = 6;
export const MAX_PAGE_SIZE = 120;
export const MAX_SCAN_PAGES = 5;
export const SCAN_PAGE_SIZE = 200;
export const MAX_SCANNED_OBJECTS = MAX_SCAN_PAGES * SCAN_PAGE_SIZE;
export const MAX_FILTER_LENGTH = 100;

export const SORT_FIELDS = Object.freeze(["name", "modified", "size"]);
export const SORT_ORDERS = Object.freeze(["asc", "desc"]);

// Playback URL lifetime. One hour by default: a shorter-lived bearer credential
// is the safer default, and the page prints the exact instant it expires. S3
// accepts at most seven days, and a URL shorter than a minute is not usable to
// seek inside a video. A temporary AWS session key can still end sooner than
// this; the Worker cannot read its remaining lifetime, so the page's failure
// message covers that case too.
const DEFAULT_PRESIGN_TTL_SECONDS = 3600;
const MIN_PRESIGN_TTL_SECONDS = 60;
const MAX_PRESIGN_TTL_SECONDS = 604800;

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

const BUCKET_ALIAS_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/**
 * The bucket alias from `?b=`. Only the shape is checked here: whether the
 * alias is configured for this deployment is the bucket map's question, asked
 * before any storage client exists. An unknown alias is a 400, never a fallback.
 */
export function parseBucketAlias(value) {
  if (value === null || value === undefined) return "";
  const alias = String(value).trim();
  if (!alias) return "";
  if (alias.length > 24 || !BUCKET_ALIAS_PATTERN.test(alias)) {
    throw new Error(`Invalid bucket: ${alias}`);
  }
  return alias;
}

export function parseBrowseParams(searchParams, { pageSize = DEFAULT_PAGE_SIZE } = {}) {
  const prefix = sanitizePrefix(searchParams.get("prefix") || "");
  const cursorRaw = searchParams.get("after") || "";
  return {
    bucket: parseBucketAlias(searchParams.get("b")),
    prefix,
    cursor: cursorRaw ? validateCursor(cursorRaw, prefix) : "",
    q: parseFilter(searchParams.get("q")),
    sort: parseSort(searchParams.get("sort")),
    order: parseOrder(searchParams.get("order")),
    pageSize,
  };
}

export function parseVideoParams(searchParams, { pageSize = DEFAULT_PAGE_SIZE } = {}) {
  const prefix = sanitizePrefix(searchParams.get("prefix") || "");
  const cursorRaw = searchParams.get("after") || "";
  const requestedSize = searchParams.get("size");
  const rawKey = searchParams.get("key") || "";
  // A leading slash is not a bucket-root path here: the key must be exactly the
  // object key. Rejecting it keeps `/video?key=/x` from being normalized into a
  // request the caller did not write. An encoded `%2F` decodes to `/` and is
  // rejected the same way.
  if (rawKey.startsWith("/")) throw new Error(`Invalid key: ${rawKey}`);
  return {
    key: normalizeKey(rawKey),
    bucket: parseBucketAlias(searchParams.get("b")),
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

export function sortVideos(videos, sort, order) {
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
  return [...videos].sort((left, right) => direction * compare(left, right));
}

/**
 * Collects one page of playable videos.
 *
 * Without a filter this is normally one listing call, but a folder that also
 * holds other files can need more: folders and other objects occupy the same
 * ascending listing. At most MAX_SCAN_PAGES pages are read, and `examined`
 * reports how many objects were looked at so the page can state the bound.
 */
export async function collectVideos({ listPage, prefix, cursor, q, pageSize, budget }) {
  const filtered = Boolean(q);
  const maxKeys = filtered ? Math.max(pageSize, SCAN_PAGE_SIZE) : pageSize;

  const page = {
    videos: [],
    folders: [],
    // True only once a listing came back untruncated, i.e. every child prefix of
    // this level was seen. Until then the folder list may be missing entries.
    foldersComplete: false,
    examined: 0,
    matched: 0,
    nonVideo: 0,
    scannedPages: 0,
    hasMore: false,
    nextCursor: null,
    scanLimitReached: false,
    filtered,
  };

  const folderSeen = new Set();
  let after = cursor || undefined;

  for (let index = 0; index < MAX_SCAN_PAGES; index += 1) {
    const listing = await listPage({ prefix, cursor: after, maxKeys, budget });
    page.scannedPages += 1;

    // Subfolders belong to the folder level, not to the video cursor, and a
    // filter skips them. A folder can sort after files, so every listing page
    // this request reads can reveal one: they are all collected, once each.
    if (!filtered) {
      for (const folder of listing.folders) {
        if (!folder || typeof folder.prefix !== "string" || folderSeen.has(folder.prefix)) continue;
        folderSeen.add(folder.prefix);
        page.folders.push(folder);
      }
      if (!listing.isTruncated) page.foldersComplete = true;
    }

    let filled = false;
    for (let fileIndex = 0; fileIndex < listing.files.length; fileIndex += 1) {
      const file = listing.files[fileIndex];
      page.examined += 1;
      if (!isVideoName(file.name)) {
        page.nonVideo += 1;
        continue;
      }
      if (!matchesFilter(file, q)) continue;
      page.matched += 1;
      page.videos.push(file);
      if (page.videos.length >= pageSize) {
        // The cursor is the last accepted key, so the next page resumes exactly
        // after it — no video is shown twice or skipped.
        page.nextCursor = file.key;
        filled = true;

        // `hasMore` must mean "a later page can still show something", not just
        // "this page filled". Otherwise a filter whose last match lands exactly
        // on the page boundary would offer a next page that is empty. A
        // truncated listing may still hold a match we have not read, so it stays
        // a maybe; an untruncated one can answer exactly from what it already
        // returned. Every name this lookahead reads is counted as examined.
        let laterMatch = false;
        for (let laterIndex = fileIndex + 1; laterIndex < listing.files.length; laterIndex += 1) {
          const candidate = listing.files[laterIndex];
          page.examined += 1;
          if (!isVideoName(candidate.name)) {
            page.nonVideo += 1;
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
        break;
      }
    }

    if (filled) return page;

    if (!listing.isTruncated || !listing.nextCursor) {
      page.hasMore = false;
      page.nextCursor = null;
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
  const crumbs = [{ label: "All videos", prefix: "" }];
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
  // The bucket alias is written only when it is not the default one, so a
  // bookmark of the default bucket keeps working after the default changes.
  if (params.bucket) searchParams.set("b", params.bucket);
  if (params.prefix) searchParams.set("prefix", params.prefix);
  if (params.cursor) searchParams.set("after", params.cursor);
  if (params.q) searchParams.set("q", params.q);
  if (params.sort && params.sort !== "name") searchParams.set("sort", params.sort);
  if (params.order && params.order !== "asc") searchParams.set("order", params.order);
  // A video page must list exactly the page the browse page listed. A folder's
  // page size comes from PAGE_SIZE and is normally absent from the URL, so only
  // a non-default value is written down.
  if (Number.isInteger(params.pageSize) && params.pageSize !== DEFAULT_PAGE_SIZE) {
    searchParams.set("size", String(params.pageSize));
  }
}

export function browseHref(params = {}) {
  const searchParams = new URLSearchParams();
  appendCommonParams(searchParams, params);
  const query = searchParams.toString();
  return query ? `/browse?${query}` : "/browse";
}

export function videoHref(key, params = {}) {
  const searchParams = new URLSearchParams();
  searchParams.set("key", key);
  appendCommonParams(searchParams, params);
  return `/video?${searchParams.toString()}`;
}

export function describeSortLabel(sort, order) {
  const field = sort === "modified" ? "modification time" : sort === "size" ? "size" : "filename";
  return `${field} (${order === "desc" ? "descending" : "ascending"})`;
}

/**
 * The page notice. Every claim here is bounded by what the request actually did:
 * the video count for an in-page sort, the matched-versus-examined count for a
 * filter, and the number of objects that were not playable video.
 */
export function describeBrowseNotice(page, { sort, order, q } = {}) {
  const shown = page.videos.length;
  const folderCount = (page.folders ?? []).length;
  const sortedWithinPage = sort !== "name" || order === "desc";
  const video = (count) => `${count} video${count === 1 ? "" : "s"}`;
  const folder = (count) => `${count} folder${count === 1 ? "" : "s"}`;
  const object = (count) => `${count} object${count === 1 ? "" : "s"}`;
  const scanBound = MAX_SCANNED_OBJECTS.toLocaleString("en-US");

  if (page.filtered) {
    // `matched` counts every accepted match, including the lookahead object that
    // proved a next page exists; it can exceed what this page shows.
    const matched = page.matched ?? shown;
    const parts = [
      `Matched ${matched} of ${page.examined.toLocaleString("en-US")} examined object${page.examined === 1 ? "" : "s"} for “${q}”; this page shows ${video(shown)}.`,
      `The scan examines at most ${scanBound} objects from this position, never the whole folder, and subfolders are skipped while a filter is active.`,
    ];
    if (page.scannedPages > 1) {
      parts.push(`It took ${page.scannedPages} listing pages to reach this result.`);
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
  if (shown > 0) counts.push(video(shown));
  if (folderCount > 0) counts.push(folder(folderCount));

  if (counts.length === 0) {
    parts.push("0 videos.");
  } else if (shown === 0 && folderCount > 0) {
    parts.push(`${counts.join(", ")}. Open one to see its videos.`);
  } else {
    parts.push(`${counts.join(", ")}.`);
  }
  if (page.scannedPages > 1) {
    parts.push(`It took ${page.scannedPages} listing pages to fill this page, because the folder also holds other files.`);
  }
  if (page.nonVideo > 0) {
    parts.push(`Not shown: ${object(page.nonVideo)} that ${page.nonVideo === 1 ? "is" : "are"} not playable video.`);
  }
  if (page.scanLimitReached) {
    // An unfiltered page reads a page-sized listing each time, so its real bound
    // is the page count, not the 1,000-object filtered scan. Naming the wrong
    // number would be a false claim about what was examined.
    const pages = page.scannedPages === 1 ? "one listing page" : `${page.scannedPages} listing pages`;
    parts.push(
      `The scan stopped after ${pages} (${page.examined.toLocaleString("en-US")} object${page.examined === 1 ? "" : "s"} examined), so this folder may hold videos that are not listed here.`,
    );
  }
  if (page.folders.length && !page.foldersComplete) {
    const which = page.scannedPages === 1 ? "the one listing page" : `the ${page.scannedPages} listing pages`;
    const beyond = page.scannedPages === 1 ? "it" : "them";
    parts.push(`The folder list comes from ${which} this request read, so more folders may exist beyond ${beyond}.`);
  }
  if (sortedWithinPage) {
    parts.push(`Sorted by ${describeSortLabel(sort, order)} — within this page (${video(shown)}) only, not across the folder.`);
  }
  return parts.join(" ");
}
