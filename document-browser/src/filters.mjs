// Catalog filter model: parsing, validation and the SQL compiler.
//
// The catalog is the only search surface. There is no content index, so "search"
// means filename, object path, folder, extension, size, dates, tags,
// correspondents, document types and notes. Everything a user can express as a
// filter is validated here and compiled into one bounded SQL query, so the same
// definition can be stored in a saved search and re-run later without re-parsing
// arbitrary input.
//
// Case-insensitivity note: PostgreSQL's lower() only folds ASCII, while filenames
// can be accented. Text is therefore normalised in JavaScript (`filename_norm`,
// `object_key_norm`, `body_norm`) and matched with strpos(), which keeps the
// comparison consistent across the write path, the filter and the SQL function.

import { ValidationError, optionalBoolean, optionalDate, optionalId, optionalInteger, optionalTimestamp, requireString } from "./http.mjs";

export const SORT_FIELDS = ["name", "path", "size", "modified", "doc_date", "added"];
export const DEFAULT_SORT = "path";
export const PAGE_SIZE_DEFAULT = 50;
export const PAGE_SIZE_MAX = 200;
export const MAX_SEARCH_TERMS = 8;
export const MAX_FILTER_TAGS = 20;
export const MAX_SAVED_SEARCHES = 50;

/** Sentinel the UI uses to ask for objects whose filename has no extension. */
export const NO_EXTENSION = "__none__";

export const FILTER_KEYS = [
  "q",
  "folder",
  "includeSubfolders",
  "extensions",
  "mimeType",
  "minSize",
  "maxSize",
  "modifiedFrom",
  "modifiedTo",
  "docDateFrom",
  "docDateTo",
  "docDateMissing",
  "tagIds",
  "includeTagDescendants",
  "correspondentId",
  "documentTypeId",
  "notes",
  "inbox",
  "status",
  "sort",
  "direction",
];

export function normalizeText(value) {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function parseList(value) {
  if (value === undefined || value === null || value === "") return [];
  const raw = Array.isArray(value) ? value : String(value).split(",");
  return raw
    .map((item) => String(item).trim())
    .filter(Boolean);
}

/** Accepts `pdf` or `.PDF` and returns a lowercase extension without the dot. */
export function normalizeExtension(value) {
  const text = String(value ?? "").trim().toLowerCase().replace(/^\.+/, "");
  if (!text) return null;
  if (!/^[a-z0-9][a-z0-9+_-]{0,15}$/.test(text)) {
    throw new ValidationError(`Invalid file extension: ${value}`);
  }
  return text;
}

export function parsePageSize(value) {
  // URLSearchParams returns null for an absent `limit`; Number(null) is 0, which
  // would otherwise clamp every unpaginated request to one row.
  if (value === undefined || value === null || value === "") return PAGE_SIZE_DEFAULT;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return PAGE_SIZE_DEFAULT;
  return Math.min(PAGE_SIZE_MAX, Math.max(1, Math.trunc(parsed)));
}

/**
 * Parses filters from URL query parameters (GET) or a stored JSON object.
 * Unknown keys are rejected: a saved search that silently ignored a field would
 * report results for a question the user did not ask.
 */
export function parseFilters(input = {}, { allowUnknown = false } = {}) {
  const source = input && typeof input === "object" ? input : {};

  if (!allowUnknown) {
    const unknown = Object.keys(source).filter((key) => !FILTER_KEYS.includes(key));
    if (unknown.length) throw new ValidationError(`Unknown filter(s): ${unknown.slice(0, 8).join(", ")}`);
  }

  const q = source.q === undefined || source.q === null ? "" : String(source.q).trim();
  if (q.length > 200) throw new ValidationError("Search text must be at most 200 characters");

  const extensions = parseList(source.extensions)
    .map((value) => (value.toLowerCase() === NO_EXTENSION ? NO_EXTENSION : normalizeExtension(value)))
    .filter(Boolean);
  if (extensions.length > MAX_SEARCH_TERMS) {
    throw new ValidationError(`At most ${MAX_SEARCH_TERMS} file extensions may be filtered at once`);
  }

  const folderRaw = source.folder === undefined || source.folder === null ? "" : String(source.folder).trim();
  if (folderRaw.includes("..")) throw new ValidationError("Invalid folder");
  const folder = folderRaw.replace(/^\/+/, "").replace(/\/*$/, "");

  const tagIds = parseList(source.tagIds).map((value) => optionalId(value, "tagIds"));
  if (tagIds.length > MAX_FILTER_TAGS) throw new ValidationError(`At most ${MAX_FILTER_TAGS} tags may be filtered at once`);

  const status = source.status === undefined || source.status === "" ? null : String(source.status);
  if (status !== null && status !== "catalogued" && status !== "missing" && status !== "all") {
    throw new ValidationError("status must be catalogued, missing or all");
  }

  const sort = source.sort === undefined || source.sort === "" ? DEFAULT_SORT : String(source.sort);
  if (!SORT_FIELDS.includes(sort)) throw new ValidationError(`sort must be one of ${SORT_FIELDS.join(", ")}`);

  const directionRaw = source.direction === undefined || source.direction === "" ? null : String(source.direction).toLowerCase();
  if (directionRaw !== null && directionRaw !== "asc" && directionRaw !== "desc") {
    throw new ValidationError("direction must be asc or desc");
  }

  const mimeType = source.mimeType === undefined || source.mimeType === "" ? null : String(source.mimeType).trim().toLowerCase();
  if (mimeType !== null && !/^[a-z0-9.+-]+\/[a-z0-9.+-]{1,60}$/.test(mimeType)) {
    throw new ValidationError("Invalid MIME type");
  }

  return {
    q,
    folder,
    includeSubfolders: optionalBoolean(source.includeSubfolders, "includeSubfolders") ?? false,
    extensions,
    mimeType,
    minSize: optionalInteger(source.minSize, "minSize", { min: 0 }),
    maxSize: optionalInteger(source.maxSize, "maxSize", { min: 0 }),
    modifiedFrom: optionalTimestamp(source.modifiedFrom, "modifiedFrom"),
    modifiedTo: optionalTimestamp(source.modifiedTo, "modifiedTo"),
    docDateFrom: optionalDate(source.docDateFrom, "docDateFrom"),
    docDateTo: optionalDate(source.docDateTo, "docDateTo"),
    docDateMissing: optionalBoolean(source.docDateMissing, "docDateMissing") ?? false,
    tagIds,
    includeTagDescendants: optionalBoolean(source.includeTagDescendants, "includeTagDescendants") ?? true,
    correspondentId: optionalId(source.correspondentId, "correspondentId"),
    documentTypeId: optionalId(source.documentTypeId, "documentTypeId"),
    notes: source.notes === undefined || source.notes === null ? "" : String(source.notes).trim().slice(0, 200),
    inbox: optionalBoolean(source.inbox, "inbox") ?? false,
    status: status ?? "catalogued",
    sort,
    direction: directionRaw,
  };
}

/** Converts a filter object back into URL parameters (for saved-search links). */
export function filtersToQuery(filters) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value === null || value === undefined || value === "" || value === false) continue;
    if (key === "status" && value === "catalogued") continue;
    if (key === "sort" && value === DEFAULT_SORT) continue;
    if (Array.isArray(value)) {
      if (value.length) query.set(key, value.join(","));
      continue;
    }
    query.set(key, String(value));
  }
  return query.toString();
}

export function defaultDirection(sort) {
  return sort === "name" || sort === "path" ? "asc" : "desc";
}

const SORT_COLUMNS = {
  name: "d.filename_norm",
  path: "d.object_key_norm",
  size: "d.size_bytes",
  modified: "d.s3_last_modified",
  doc_date: "d.doc_date",
  added: "d.first_seen_at",
};

/** A token may not be empty, HTML, or longer than a filename plausibly is. */
function cleanTerm(value) {
  const term = String(value ?? "").trim();
  if (!term) return null;
  if (term.length > 64) throw new ValidationError("Search terms must be at most 64 characters");
  return normalizeText(term);
}

/**
 * Splits the free-text box into terms. All terms must match (AND) across the
 * filename, the full object path and any note body. Quoted phrases are kept
 * whole so a phrase is not silently split into a looser AND search.
 */
export function parseTerms(q) {
  const text = String(q ?? "").trim();
  if (!text) return [];

  const terms = [];
  const pattern = /"([^"]{1,64})"|(\S{1,64})/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const term = cleanTerm(match[1] ?? match[2]);
    if (term) terms.push(term);
    if (terms.length > MAX_SEARCH_TERMS) throw new ValidationError(`At most ${MAX_SEARCH_TERMS} search terms are supported`);
  }
  return terms;
}

/**
 * Compiles filters into a WHERE clause plus ordered bound parameters.
 *
 * `NOT d.is_excluded` is always first, so no caller can widen past the exclusion
 * policy. The flag is maintained by the write paths rather than recomputed here.
 */
export function buildWhere(filters, { tagIds = null } = {}) {
  const clauses = ["NOT d.is_excluded"];
  const params = [];

  // The inbox is catalogued by definition. Pin its status here as well as in
  // inboxCount so a URL status filter can never widen it to missing rows.
  const status = filters.inbox ? "catalogued" : filters.status;
  if (status !== "all") {
    clauses.push("d.status = ?");
    params.push(status === "missing" ? "missing" : "catalogued");
  }

  for (const term of parseTerms(filters.q)) {
    clauses.push("(strpos(d.filename_norm, ?) > 0 OR strpos(d.object_key_norm, ?) > 0 OR EXISTS (SELECT 1 FROM notes n WHERE n.document_id = d.id AND strpos(n.body_norm, ?) > 0))");
    params.push(term, term, term);
  }

  if (filters.folder) {
    const folderNorm = normalizeText(`${filters.folder}/`);
    if (filters.includeSubfolders) {
      clauses.push("left(d.object_key_norm, ?) = ?");
      params.push(folderNorm.length, folderNorm);
    } else {
      // Stored folders carry their trailing slash (`School/2017/`), which is
      // what makes a file in the folder itself distinct from one in a
      // subfolder of the same name prefix.
      clauses.push("d.folder = ?");
      params.push(`${filters.folder}/`);
    }
  }

  if (filters.extensions.length) {
    const named = filters.extensions.filter((extension) => extension !== NO_EXTENSION);
    const parts = [];
    if (named.length) {
      parts.push(`d.extension IN (${named.map(() => "?").join(", ")})`);
      params.push(...named);
    }
    if (filters.extensions.includes(NO_EXTENSION)) parts.push("d.extension = ''");
    clauses.push(parts.length > 1 ? `(${parts.join(" OR ")})` : parts[0]);
  }

  if (filters.mimeType) {
    clauses.push("d.mime_type = ?");
    params.push(filters.mimeType);
  }

  if (filters.minSize !== null) {
    clauses.push("d.size_bytes >= ?");
    params.push(filters.minSize);
  }
  if (filters.maxSize !== null) {
    clauses.push("d.size_bytes <= ?");
    params.push(filters.maxSize);
  }

  if (filters.modifiedFrom) {
    clauses.push("d.s3_last_modified >= ?");
    params.push(filters.modifiedFrom);
  }
  if (filters.modifiedTo) {
    clauses.push("d.s3_last_modified <= ?");
    params.push(filters.modifiedTo);
  }

  if (filters.docDateFrom) {
    clauses.push("d.doc_date >= ?");
    params.push(filters.docDateFrom);
  }
  if (filters.docDateTo) {
    clauses.push("d.doc_date <= ?");
    params.push(filters.docDateTo);
  }
  if (filters.docDateMissing) clauses.push("d.doc_date IS NULL");

  if (filters.correspondentId !== null) {
    clauses.push("d.correspondent_id = ?");
    params.push(filters.correspondentId);
  }
  if (filters.documentTypeId !== null) {
    clauses.push("d.document_type_id = ?");
    params.push(filters.documentTypeId);
  }

  if (filters.notes) {
    clauses.push("EXISTS (SELECT 1 FROM notes n2 WHERE n2.document_id = d.id AND strpos(n2.body_norm, ?) > 0)");
    params.push(normalizeText(filters.notes));
  }

  if (filters.inbox) {
    // The inbox is a review queue, not a metadata-completeness report: a
    // document leaves it when it is marked reviewed, even if it has no
    // correspondent, type or tags yet. Keep this predicate identical to
    // inboxCount in catalog.mjs.
    clauses.push("d.reviewed_at IS NULL");
  }

  const effectiveTagIds = tagIds ?? filters.tagIds;
  if (effectiveTagIds.length) {
    const placeholders = effectiveTagIds.map(() => "?").join(", ");
    clauses.push(
      `EXISTS (SELECT 1 FROM document_tags dt2 WHERE dt2.document_id = d.id AND dt2.tag_id IN (${placeholders}))`,
    );
    params.push(...effectiveTagIds);
  }

  return { sql: clauses.length ? clauses.join(" AND ") : "1 = 1", params };
}

/** Keyset ORDER BY. `id` breaks ties so paging cannot repeat or skip a row. */
export function buildOrder(sort, direction) {
  const column = SORT_COLUMNS[sort] || SORT_COLUMNS[DEFAULT_SORT];
  const dir = (direction || defaultDirection(sort)).toUpperCase() === "ASC" ? "ASC" : "DESC";
  const nulls = dir === "ASC" ? "NULLS LAST" : "NULLS FIRST";
  return `${column} ${dir} ${nulls}, d.id ${dir}`;
}

/**
 * Keyset cursor: the sort value plus id of the last row on the previous page.
 * Encoded as JSON+base64url so it carries its own sort, direction and filter
 * generation and a cursor from another query is refused rather than misused.
 */
export function encodeCursor({ sort, direction, value, id, total = null }) {
  const payload = JSON.stringify({ s: sort, d: direction, v: value ?? null, i: id, t: Number.isInteger(total) ? total : null });
  return btoa(payload).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeCursor(cursor, { sort, direction }) {
  if (!cursor) return null;
  let parsed;
  try {
    const padded = String(cursor).replace(/-/g, "+").replace(/_/g, "/");
    parsed = JSON.parse(atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, "=")));
  } catch {
    throw new ValidationError("Invalid cursor");
  }
  if (!parsed || typeof parsed !== "object") throw new ValidationError("Invalid cursor");
  if (parsed.s !== sort || parsed.d !== direction) throw new ValidationError("Cursor does not match this sort order");
  if (!Number.isInteger(parsed.i)) throw new ValidationError("Invalid cursor");
  return { value: parsed.v ?? null, id: parsed.i, total: Number.isInteger(parsed.t) ? parsed.t : null };
}

/** Adds the keyset condition for the page after `cursor` to a WHERE clause. */
export function buildCursorClause(cursor, { sort, direction }) {
  if (!cursor) return null;
  const column = SORT_COLUMNS[sort] || SORT_COLUMNS[DEFAULT_SORT];
  const dir = (direction || defaultDirection(sort)).toUpperCase() === "ASC" ? "ASC" : "DESC";
  const op = dir === "ASC" ? ">" : "<";

  // ASC sorts NULLs last and DESC sorts them first (see buildOrder), so the
  // comparison is written out per direction instead of a single `col > value`,
  // which would drop or repeat every row with a NULL sort value.
  if (cursor.value === null || cursor.value === undefined) {
    // DESC puts NULLs first, so every non-NULL row still follows the NULL block.
    // ASC puts them last, so only the remaining NULLs follow.
    const tail = dir === "DESC" ? ` OR ${column} IS NOT NULL` : "";
    return { sql: `(${column} IS NULL AND d.id ${op} ?${tail})`, params: [cursor.id] };
  }

  if (dir === "ASC") {
    // NULLs come after every non-NULL value, so they are still ahead.
    return {
      sql: `(${column} > ? OR (${column} = ? AND d.id > ?) OR ${column} IS NULL)`,
      params: [cursor.value, cursor.value, cursor.id],
    };
  }

  return {
    sql: `(${column} < ? OR (${column} = ? AND d.id < ?))`,
    params: [cursor.value, cursor.value, cursor.id],
  };
}

export function buildSavedSearchName(value) {
  return requireString(value, "name", { max: 120 });
}
