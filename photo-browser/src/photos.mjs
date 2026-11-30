// Browse-page domain logic: request parsing, bounded paging, sorting, filtering
// and labels. No Worker or S3 client construction, so the semantics can be
// tested directly.
//
// The rules the UI must never overstate:
//   * S3 lists in ascending key order only. Any other order is applied to the
//     objects already on this page.
//   * A filter inspects a bounded window of objects (one page, or at most
//     MAX_SCAN_PAGES pages), never the whole folder.

import { MAX_SUBREQUESTS_PER_INVOCATION, normalizeKey, sanitizePrefix, validateCursor } from "./s3.mjs";

export const DEFAULT_PAGE_SIZE = 48;
export const MIN_PAGE_SIZE = 12;
export const MAX_PAGE_SIZE = 120;
export const MAX_SCAN_PAGES = 5;
export const SCAN_PAGE_SIZE = 200;
export const MAX_SCANNED_OBJECTS = MAX_SCAN_PAGES * SCAN_PAGE_SIZE;
export const MAX_FILTER_LENGTH = 100;
// One ListObjectsV2 call can return at most 1,000 keys. A complete folder list
// therefore needs one call per 1,000 entries at the level being listed.
export const FOLDER_SCAN_PAGE_SIZE = 1000;

export const SORT_FIELDS = Object.freeze(["name", "modified", "size"]);
export const SORT_ORDERS = Object.freeze(["asc", "desc"]);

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

/**
 * `fav`/`tag` are accepted so a Phase 2 link is not rejected, but Phase 1 has no
 * application metadata to filter on. They are reported as not applied rather
 * than silently ignored or pretended to work.
 */
export function parseFlag(value) {
  if (!value) return false;
  const normalized = String(value).trim().toLowerCase();
  return normalized !== "0" && normalized !== "false" && normalized !== "no" && normalized !== "off";
}

export function parseBrowseParams(searchParams, { pageSize = DEFAULT_PAGE_SIZE } = {}) {
  const prefix = sanitizePrefix(searchParams.get("prefix") || "");
  const cursorRaw = searchParams.get("after") || "";
  return {
    prefix,
    cursor: cursorRaw ? validateCursor(cursorRaw, prefix) : "",
    q: parseFilter(searchParams.get("q")),
    tag: parseFilter(searchParams.get("tag")),
    fav: parseFlag(searchParams.get("fav")),
    sort: parseSort(searchParams.get("sort")),
    order: parseOrder(searchParams.get("order")),
    pageSize,
  };
}

export function parsePhotoParams(searchParams) {
  const prefix = sanitizePrefix(searchParams.get("prefix") || "");
  const cursorRaw = searchParams.get("after") || "";
  return {
    key: normalizeKey(searchParams.get("key") || ""),
    prefix,
    cursor: cursorRaw ? validateCursor(cursorRaw, prefix) : "",
    q: parseFilter(searchParams.get("q")),
    tag: parseFilter(searchParams.get("tag")),
    fav: parseFlag(searchParams.get("fav")),
    sort: parseSort(searchParams.get("sort")),
    order: parseOrder(searchParams.get("order")),
    pageSize: parsePageSize(searchParams.get("size")),
  };
}

/** The reserved metadata prefix is never browsable and never listed. */
export function metadataPrefix(env = {}) {
  const configured = typeof env.METADATA_PREFIX === "string" ? env.METADATA_PREFIX.trim() : "";
  return sanitizePrefix(configured || ".photo-browser/");
}

export function isReservedPrefix(prefix, env = {}) {
  const reserved = metadataPrefix(env);
  const bare = reserved.replace(/\/$/, "");
  // The prefix may arrive with or without its trailing slash, so both spellings
  // of the reserved name are refused, and so is anything beneath it.
  return prefix === bare || prefix === reserved || prefix.startsWith(reserved);
}

export function assertBrowsablePrefix(prefix, env = {}) {
  if (isReservedPrefix(prefix, env)) {
    throw new Error("Invalid prefix: this prefix is reserved for application metadata");
  }
  return prefix;
}

/** A common prefix is only usable if it is already the exact prefix the app will browse. */
function isBrowsableFolderPrefix(prefix, reservedPrefix) {
  if (reservedPrefix && prefix.startsWith(reservedPrefix)) return false;
  try {
    // A prefix such as `/photos/`, `photos//` or `photos\2024/` normalises to
    // something else, so its label and its destination would disagree.
    return prefix.endsWith("/") && sanitizePrefix(prefix) === prefix;
  } catch {
    return false;
  }
}

export function matchesFilter(file, query) {
  if (!query) return true;
  return String(file.name || "").toLowerCase().includes(query.toLowerCase());
}

export function sortFiles(files, sort, order) {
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
  return [...files].sort((left, right) => direction * compare(left, right));
}

/**
 * Collects one page of results.
 *
 * Without a filter this is exactly one listing call. With a filter it advances
 * at most MAX_SCAN_PAGES times, accumulating matches, and reports how many
 * objects were examined so the UI can state the bound.
 */
export async function collectPage({
  listPage,
  prefix,
  cursor,
  q,
  pageSize,
  budget,
  reservedPrefix = ".photo-browser/",
}) {
  const filtered = Boolean(q);
  const maxLoops = filtered ? MAX_SCAN_PAGES : 1;
  const maxKeys = filtered ? Math.max(pageSize, SCAN_PAGE_SIZE) : pageSize;

  const page = {
    files: [],
    folders: [],
    // Additive metadata for the root folder section; the photo fields are unchanged.
    firstListingComplete: false,
    examined: 0,
    scannedPages: 0,
    hasMore: false,
    nextCursor: null,
    scanLimitReached: false,
    filtered,
  };

  let after = cursor || undefined;

  for (let index = 0; index < maxLoops; index += 1) {
    const listing = await listPage({ prefix, cursor: after, maxKeys, budget });
    page.scannedPages += 1;

    if (index === 0 && !filtered) {
      page.folders = listing.folders.filter((folder) => isBrowsableFolderPrefix(folder.prefix, reservedPrefix));
      // This listing covered the whole level, so its common prefixes are the
      // complete folder list. A truncated listing only proves the first page.
      page.firstListingComplete = !listing.isTruncated;
    }

    let reachedPageSize = false;
    for (const file of listing.files) {
      page.examined += 1;
      if (matchesFilter(file, q)) page.files.push(file);
      if (page.files.length >= pageSize) {
        reachedPageSize = true;
        page.nextCursor = file.key;
        break;
      }
    }

    if (reachedPageSize) {
      page.hasMore = true;
      break;
    }

    if (!listing.isTruncated || !listing.nextCursor) {
      page.hasMore = false;
      page.nextCursor = null;
      break;
    }

    page.nextCursor = listing.nextCursor;
    page.hasMore = true;
    after = listing.nextCursor;

    if (index === maxLoops - 1) page.scanLimitReached = filtered;
  }

  return page;
}

/**
 * Collects every common prefix at one level, independently of the photo page.
 *
 * S3 returns common prefixes and files together in a key-ordered, MaxKeys-
 * limited listing, so a single page cannot promise a complete folder list. This
 * walks from the beginning until S3 reports the listing exhausted, using 1,000
 * keys per call. It shares the request's subrequest budget: if the budget runs
 * out first, `complete` is false and the caller must say the list may be
 * incomplete.
 */
export async function collectFolderLevel({
  listPage,
  prefix = "",
  budget,
  reservedPrefix = ".photo-browser/",
}) {
  const folders = [];
  const seen = new Set();
  let cursor;
  let scannedPages = 0;
  let complete = false;
  let stopReason = "page-cap";

  const remaining = Number.isFinite(budget?.remaining)
    ? budget.remaining
    : MAX_SUBREQUESTS_PER_INVOCATION;
  const maxPages = Math.min(MAX_SUBREQUESTS_PER_INVOCATION, remaining);

  for (let index = 0; index < maxPages; index += 1) {
    if (budget && Number.isFinite(budget.remaining) && budget.remaining <= 0) {
      stopReason = "budget";
      break;
    }

    const listing = await listPage({
      prefix,
      cursor,
      maxKeys: FOLDER_SCAN_PAGE_SIZE,
      budget,
    });
    scannedPages += 1;

    for (const folder of listing.folders) {
      if (!isBrowsableFolderPrefix(folder.prefix, reservedPrefix)) continue;
      if (seen.has(folder.prefix)) continue;
      seen.add(folder.prefix);
      folders.push(folder);
    }

    if (!listing.isTruncated) {
      complete = true;
      stopReason = "complete";
      break;
    }
    if (!listing.nextCursor) {
      stopReason = "no-cursor";
      break;
    }
    cursor = listing.nextCursor;
  }

  // The budget can run out during the last allowed call, so inspect it after
  // the loop as well. Only a page-cap stop is relabelled: a no-cursor stop on
  // the same call is still a no-cursor stop, even if the budget is now empty.
  if (!complete && stopReason === "page-cap" && budget && Number.isFinite(budget.remaining) && budget.remaining <= 0) {
    stopReason = "budget";
  }

  return { folders, complete, scannedPages, stopReason };
}

export function breadcrumbs(prefix) {
  const crumbs = [{ label: "All photos", prefix: "" }];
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
  if (params.tag) searchParams.set("tag", params.tag);
  if (params.fav) searchParams.set("fav", "1");
  if (params.sort && params.sort !== "name") searchParams.set("sort", params.sort);
  if (params.order && params.order !== "asc") searchParams.set("order", params.order);
}

export function browseHref(params = {}) {
  const searchParams = new URLSearchParams();
  appendCommonParams(searchParams, params);
  const query = searchParams.toString();
  return query ? `/browse?${query}` : "/browse";
}

export function photoHref(key, params = {}) {
  const searchParams = new URLSearchParams();
  searchParams.set("key", key);
  appendCommonParams(searchParams, params);
  return `/photo?${searchParams.toString()}`;
}

export function describeSortLabel(sort, order) {
  const field = sort === "modified" ? "modification time" : sort === "size" ? "size" : "filename";
  return `${field} (${order === "desc" ? "descending" : "ascending"})`;
}

/**
 * The page notice. Every claim here is bounded by what the request actually did:
 * the object count for an in-page sort, and the matched-versus-examined count for
 * a filter.
 */
export function describeListNotice(page, { sort, order, q, tag, fav } = {}) {
  const shown = page.files.length;
  const sortedWithinPage = sort !== "name" || order === "desc";
  const objects = (count) => `${count} object${count === 1 ? "" : "s"}`;

  const unapplied = [];
  if (fav) unapplied.push("the favourite filter");
  if (tag) unapplied.push(`the tag filter “${tag}”`);
  const caveat = unapplied.length
    ? `Not applied: ${unapplied.join(" and ")} ${unapplied.length === 1 ? "needs" : "need"} Phase 2 application metadata, so this listing is not filtered by ${unapplied.length === 1 ? "it" : "them"}.`
    : "";

  if (page.filtered) {
    const parts = [
      `Matched ${shown} of ${page.examined} examined object${page.examined === 1 ? "" : "s"} for “${q}”.`,
      `The scan examines at most ${MAX_SCANNED_OBJECTS.toLocaleString("en-US")} objects from this position, never the whole folder, and subfolders are skipped while a filter is active.`,
    ];
    if (page.scanLimitReached) {
      parts.push("The scan stopped at that limit, so a later object may also match.");
    }
    if (sortedWithinPage) {
      parts.push(`Ordered by ${describeSortLabel(sort, order)} within these ${shown} results only.`);
    }
    if (caveat) parts.push(caveat);
    return parts.join(" ");
  }

  const parts = [
    `S3 lists objects in ascending key order; this page shows ${shown}.`,
  ];
  if (sortedWithinPage) {
    parts.push(
      `Sorted by ${describeSortLabel(sort, order)} — sorted within this page (${objects(shown)}) only, not across the folder.`,
    );
  }
  if (shown === 0 && (page.folders ?? []).length === 0) {
    parts.push("This folder has no photos at this position.");
  }
  if (caveat) parts.push(caveat);
  return parts.join(" ");
}
