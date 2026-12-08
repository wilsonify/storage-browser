// Pure presentation helpers for the catalog UI.
//
// No DOM access lives here: app.js imports these helpers, and Node unit tests
// import the same functions. Keeping the URL and selection rules side-effect free
// is what makes the filters, sort headers and bulk cap testable without a browser.

import { formatBytes } from "./format.js";

/** Must match NO_EXTENSION in src/filters.mjs. */
export const NO_EXTENSION = "__none__";
export const MAX_BULK_SELECTION = 100;

/**
 * Catalogue-wide review progress. The denominator is the catalogued,
 * non-excluded total; filters never change it.
 */
export function reviewProgress(total, unreviewed) {
  const safeTotal = Number.isFinite(Number(total)) ? Math.max(0, Number(total)) : 0;
  const safeUnreviewed = Number.isFinite(Number(unreviewed)) ? Math.max(0, Number(unreviewed)) : 0;
  const reviewed = Math.max(0, safeTotal - safeUnreviewed);
  const percent = safeTotal ? Math.min(100, (reviewed / safeTotal) * 100) : 0;
  return {
    total: safeTotal,
    unreviewed: safeUnreviewed,
    reviewed,
    percent,
    label: `Catalogue review progress: ${reviewed} of ${safeTotal} reviewed · ${safeUnreviewed} to go`,
  };
}

/**
 * The review keyboard action, or null when the event should be left alone.
 * Repeats, modifiers, IME composition and already-handled events are ignored;
 * the review bar's buttons remain the accessible path.
 */
export function reviewShortcutFor(
  key,
  { shiftKey = false, ctrlKey = false, metaKey = false, altKey = false, repeat = false, isComposing = false, defaultPrevented = false } = {},
) {
  if (defaultPrevented || repeat || shiftKey || ctrlKey || metaKey || altKey || isComposing) return null;
  const normalized = String(key ?? "").toLowerCase();
  return normalized === "r" || normalized === "j" || normalized === "k" ? normalized : null;
}

export const SORT_OPTIONS = [
  { value: "path", label: "Path" },
  { value: "name", label: "Filename" },
  { value: "size", label: "Size" },
  { value: "modified", label: "S3 modified" },
  { value: "doc_date", label: "Document date" },
  { value: "added", label: "Date added" },
];

/** Keys owned by the filter form; everything else is preserved on submit. */
export const FILTER_FORM_KEYS = [
  "q",
  "extensions",
  "tagIds",
  "correspondentId",
  "documentTypeId",
  "docDateFrom",
  "minSize",
  "status",
];

/**
 * Converts form entries into catalog query parameters.
 * The form collects KB (friendlier) while the API stores bytes, and the default
 * catalog state is omitted so a URL stays short.
 */
export function filterParamsFromEntries(entries) {
  const params = new URLSearchParams();
  for (const [key, raw] of entries) {
    const value = String(raw).trim();
    if (!value) continue;
    if (key === "minSizeKb") {
      const kb = Number(value);
      if (Number.isFinite(kb) && kb > 0) params.set("minSize", String(Math.round(kb * 1024)));
      continue;
    }
    if (key === "status" && value === "catalogued") continue;
    params.set(key, value);
  }
  return params;
}

function nameFor(rows, id) {
  return (rows || []).find((row) => String(row.id) === String(id))?.name || `#${id}`;
}

/**
 * Describes the filters a URL actually carries, in the order they appear in the
 * UI. Sort and paging parameters are deliberately not filters.
 */
export function describeActiveFilters(params, taxonomy = {}, { inbox = false } = {}) {
  const get = (key) => params.get(key) || "";
  const chips = [];
  const add = (key, label, value) => chips.push({ key, label, value });

  if (get("q")) add("q", "Search", `“${get("q")}”`);
  if (get("folder")) add("folder", "Folder", get("folder"));
  if (get("includeSubfolders") === "true") add("includeSubfolders", "Subfolders", "Included");
  if (get("inbox") === "true") add("inbox", "Inbox", "Only");

  if (get("extensions")) {
    const extensions = get("extensions")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => (value.toLowerCase() === NO_EXTENSION ? "no extension" : `.${value}`));
    if (extensions.length) add("extensions", "File type", extensions.join(", "));
  }

  if (get("mimeType")) add("mimeType", "MIME type", get("mimeType"));

  if (get("minSize")) {
    const min = Number(get("minSize"));
    if (Number.isFinite(min)) add("minSize", "Min size", `≥ ${formatBytes(min)}`);
  }
  if (get("maxSize")) {
    const max = Number(get("maxSize"));
    if (Number.isFinite(max)) add("maxSize", "Max size", `≤ ${formatBytes(max)}`);
  }

  if (get("modifiedFrom")) add("modifiedFrom", "S3 modified from", get("modifiedFrom"));
  if (get("modifiedTo")) add("modifiedTo", "S3 modified to", get("modifiedTo"));
  if (get("docDateFrom")) add("docDateFrom", "Document date from", get("docDateFrom"));
  if (get("docDateTo")) add("docDateTo", "Document date to", get("docDateTo"));
  if (get("docDateMissing") === "true") add("docDateMissing", "Document date", "Missing");

  if (get("tagIds")) {
    const ids = get("tagIds")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    if (ids.length) {
      const names = ids.map((id) => {
        const name = (taxonomy.tags || []).find((tag) => String(tag.id) === String(id))?.name;
        return name ? `#${name}` : `#${id}`;
      });
      add("tagIds", "Tag", names.join(", "));
    }
  }
  if (get("includeTagDescendants") === "false") add("includeTagDescendants", "Tags", "Children excluded");

  if (get("correspondentId")) add("correspondentId", "Correspondent", nameFor(taxonomy.correspondents, get("correspondentId")));
  if (get("documentTypeId")) add("documentTypeId", "Document type", nameFor(taxonomy.documentTypes, get("documentTypeId")));
  if (get("notes")) add("notes", "Notes", `“${get("notes")}”`);

  // The inbox is always catalogued, so its status parameter is not a filter
  // there even if an old or hand-written URL still carries one.
  if (!inbox && get("status") && get("status") !== "catalogued") {
    add("status", "Catalog state", get("status") === "missing" ? "Missing from the bucket" : "Any state");
  }

  return chips;
}

/** Removes one filter while preserving sort, direction and every other filter. */
export function withoutFilter(params, key) {
  const next = new URLSearchParams(params);
  next.delete(key);
  next.delete("cursor");
  return next;
}

/**
 * Returns the query for a header sort. Clicking the active column flips the
 * direction; choosing another column starts ascending. A cursor belongs to the
 * previous ordering and is always discarded.
 */
export function sortParams(params, column, currentSort, currentDirection) {
  const next = new URLSearchParams(params);
  const direction = column === currentSort && currentDirection === "asc" ? "desc" : "asc";
  next.set("sort", column);
  next.set("direction", direction);
  next.delete("cursor");
  return next;
}

/**
 * Applies a checkbox change without ever exceeding the server's bulk ceiling.
 * `capped` tells the caller to undo the visual checkbox state and explain why.
 */
export function applySelection(selected, id, checked, max = MAX_BULK_SELECTION) {
  const next = new Set(selected);
  let capped = false;
  if (checked) {
    if (!next.has(id)) {
      if (next.size >= max) capped = true;
      else next.add(id);
    }
  } else {
    next.delete(id);
  }
  return { selection: next, capped };
}
