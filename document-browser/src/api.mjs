// Versioned Worker API (v1).
//
// Every route below runs only after the Access JWT check in worker.mjs. Inputs
// are validated, every listing is paginated with a keyset cursor, and no handler
// performs a query per row: a page of documents is one rows query plus one tags
// query, whatever the page size.
//
// The API never proxies bytes unless it must. Object downloads use a short-lived
// presigned S3 URL, which works without a bucket CORS rule because the browser
// navigates to it. In-app viewing asks for `/content`, a same-origin stream with
// Range support, because this bucket has no CORS configuration and a cross-origin
// fetch of a presigned URL would be unreadable to JavaScript.

import { isDatabaseBusy, json, notFound, parseRangeHeader, rangeNotSatisfiable, readJson, rejectUnknownKeys, requireId } from "./http.mjs";
import { createPresigner } from "./presign/index.mjs";
import { isExcludedKey } from "./exclusions.mjs";
import {
  bulkUpdateDocuments,
  catalogStats,
  createCorrespondent,
  createDocumentType,
  createExclusion,
  createNote,
  createSavedSearch,
  createTag,
  deleteCorrespondent,
  deleteDocumentType,
  deleteExclusion,
  deleteNote,
  deleteSavedSearch,
  deleteTag,
  getDocument,
  inboxCount,
  listCorrespondents,
  listDocumentTypes,
  listDocuments,
  listExclusions,
  listFolders,
  listNotes,
  listSavedSearches,
  listTagsWithCounts,
  loadExclusionRules,
  mergeTags,
  renameCorrespondent,
  renameDocumentType,
  setDocumentTags,
  updateDocument,
  updateNote,
  updateSavedSearch,
  updateTag,
} from "./catalog.mjs";
import { contentDisposition, isInlineSafe, previewKindFor } from "./normalize.mjs";
import { advanceSync, failSync, loadSyncRow, syncView } from "./sync.mjs";
import { parseFilters, parsePageSize } from "./filters.mjs";
import { resolveBucket } from "./s3.mjs";

const PRESIGN_TTL_SECONDS = 900;
const FILTER_QUERY_KEYS = new Set([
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
]);

/** Reads only the filter-shaped query parameters; paging keys stay separate. */
export function filtersFromUrl(url) {
  const filters = {};
  for (const key of FILTER_QUERY_KEYS) {
    if (url.searchParams.has(key)) filters[key] = url.searchParams.get(key);
  }
  return parseFilters(filters);
}

function actorOf(claims) {
  const actor = claims?.email || claims?.sub || "";
  return typeof actor === "string" ? actor.slice(0, 200) : "";
}

async function serveContent({ request, env, s3, document }) {
  const mimeType = document.mimeType || "application/octet-stream";
  const inline = isInlineSafe(mimeType, document.extension);
  const kind = previewKindFor(mimeType, document.extension);
  const range = parseRangeHeader(request.headers.get("range"));

  if (range?.invalid) {
    return new Response(
      JSON.stringify({ error: "invalid_range", message: "Only a single byte range is supported" }),
      { status: 416, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } },
    );
  }

  const object = await s3.getObject(document.objectKey, { range: range?.header ?? null });

  if (object.status === 416) return rangeNotSatisfiable(document.size);

  const headers = new Headers({
    "Content-Type": kind === "unsupported" ? "application/octet-stream" : mimeType,
    "Content-Disposition": contentDisposition(inline ? "inline" : "attachment", document.filename),
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    // The bytes come from an untrusted archive: neutralise anything that could
    // execute if the browser rendered them in this origin.
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Accept-Ranges": "bytes",
  });
  if (object.contentRange) headers.set("Content-Range", object.contentRange);
  if (object.contentLength !== null && object.contentLength !== undefined) headers.set("Content-Length", String(object.contentLength));
  if (object.etag) headers.set("ETag", object.etag);

  const stream = typeof object.body?.transformToWebStream === "function" ? object.body.transformToWebStream() : object.body;
  return new Response(stream ?? null, { status: object.status === 206 ? 206 : 200, headers });
}

function presignDownload(env, document) {
  const bucket = resolveBucket(env);
  const presigner = createPresigner({
    bucket,
    region: env.AWS_REGION || "us-east-1",
    credentials: { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY },
    endpoint: env.S3_ENDPOINT || null,
  });
  return presigner.presignGet(document.objectKey, {
    expiresIn: PRESIGN_TTL_SECONDS,
    responseContentDisposition: contentDisposition("attachment", document.filename),
  });
}

/**
 * Handles `/api/*` after authentication.
 *
 * `s3` is created lazily so a route that only touches the catalogue never
 * constructs an S3
 * client, and an unauthenticated request never reaches storage at all.
 */
export async function handleApi({ request, env, url, path, claims, getS3, getDb, now = () => new Date().toISOString() }) {
  const method = request.method;

  // Migration cutover guard. Reads keep working; any mutation is refused with a
  // clear, retryable error instead of writing to a database that is about to be
  // replaced.
  if ((env.WRITE_FREEZE === "1" || env.WRITE_FREEZE === "true") && method !== "GET" && method !== "HEAD") {
    return json(
      { error: "write_freeze", message: "The catalogue is being migrated and is temporarily read-only; retry shortly." },
      503,
      { "Retry-After": "60" },
    );
  }

  let db;
  try {
    db = getDb();
  } catch (error) {
    if (error?.name === "DatabaseNotConfiguredError") {
      return json({ error: "database_not_configured", message: error.message }, 503);
    }
    throw error;
  }

  const actor = actorOf(claims);

  // Authenticated database probe: one statement, timing only. It never returns
  // the host, user, database name or any driver diagnostic.
  if (path === "/api/db/health" && method === "GET") {
    const started = performance.now();
    const row = await db.one("SELECT 1 AS ok");
    return json({ ok: row?.ok === 1, latencyMs: Math.round(performance.now() - started) });
  }

  if (path === "/api/bucket/status" && method === "GET") {
    // catalogStats carries the sync row, so the status view costs two statements
    // rather than reading sync_state twice.
    const stats = await catalogStats(db);
    return json({
      bucket: env.DOCUMENT_BROWSER_BUCKET || null,
      allowedBuckets: env.ALLOWED_BUCKETS || null,
      region: env.AWS_REGION || "us-east-1",
      customEndpoint: !!env.S3_ENDPOINT,
      readOnly: true,
      sync: stats.sync,
      documents: stats.documents,
      taxonomy: stats.taxonomy,
      storage: stats.storage,
    });
  }

  if (path === "/api/bucket/sync" && method === "POST") {
    const body = await readJson(request);
    rejectUnknownKeys(body, ["restart"]);
    const restart = body.restart === true;
    try {
      const result = await advanceSync({ db, s3: getS3(), now, restart });
      return json(result, 202);
    } catch (error) {
      // Recording the failure needs the database too, and an overloaded one can reject
      // that write as well. It must never mask the original error or turn a
      // retryable page into an opaque 500.
      let row = null;
      try {
        row = await failSync(db, error, now);
      } catch {
        /* the cursor is still unchanged, so the client can retry this page */
      }
      if (isDatabaseBusy(error)) {
        return json(
          { error: "database_busy", message: "The catalog database is busy; retry this page in a moment.", retryAfterSeconds: 2, ...(row ? { sync: syncView(row) } : {}) },
          503,
          { "Retry-After": "2" },
        );
      }
      return json(
        { error: "sync_failed", message: "The sync page failed; the cursor is unchanged.", ...(row ? { sync: syncView(row) } : {}) },
        502,
      );
    }
  }

  if (path === "/api/bucket/sync/status" && method === "GET") {
    return json({ sync: syncView(await loadSyncRow(db)) });
  }

  if ((path === "/api/documents" || path === "/api/search") && method === "GET") {
    const filters = filtersFromUrl(url);
    const limit = parsePageSize(url.searchParams.get("limit"));
    const cursor = url.searchParams.get("cursor");
    const result = await listDocuments(db, filters, { limit, cursor });
    return json({ ...result, scope: "catalog", notices: ["Search covers filenames, paths, tags and notes, not document contents."] });
  }

  if (path === "/api/inbox" && method === "GET") {
    const filters = { ...filtersFromUrl(url), inbox: true };
    const result = await listDocuments(db, filters, {
      limit: parsePageSize(url.searchParams.get("limit")),
      cursor: url.searchParams.get("cursor"),
    });
    return json({ ...result, inboxCount: await inboxCount(db) });
  }

  if (path === "/api/folders" && method === "GET") {
    const folders = await listFolders(db, url.searchParams.get("path") || "");
    return json(folders);
  }

  const documentMatch = /^\/api\/documents\/(\d+)$/.exec(path);
  if (documentMatch) {
    const id = requireId(documentMatch[1], "document id");
    if (method === "GET") {
      const document = await getDocument(db, id, { withNotes: true, includeMissing: true });
      if (!document) return notFound("That document is not in the catalog.");
      return json({ document });
    }
    if (method === "PATCH") {
      const body = await readJson(request);
      rejectUnknownKeys(body, ["documentDate", "correspondentId", "documentTypeId", "reviewed"]);
      const document = await updateDocument(db, id, body, actor);
      if (!document) return notFound("That document is not in the catalog.");
      return json({ document });
    }
  }

  const contentMatch = /^\/api\/documents\/(\d+)\/content$/.exec(path);
  if (contentMatch && (method === "GET" || method === "HEAD")) {
    const id = requireId(contentMatch[1], "document id");
    const document = await getDocument(db, id, { includeMissing: true });
    if (!document) return notFound("That document is not in the catalog.");

    // Defence in depth: the row may predate a rule added minutes ago.
    if (isExcludedKey(await loadExclusionRules(db), document.objectKey)) {
      return notFound("That document is not in the catalog.");
    }

    const response = await serveContent({ request, env, s3: getS3(), document });
    if (method === "HEAD") return new Response(null, { status: response.status, headers: response.headers });
    return response;
  }

  const urlMatch = /^\/api\/documents\/(\d+)\/url$/.exec(path);
  if (urlMatch && method === "POST") {
    const id = requireId(urlMatch[1], "document id");
    const document = await getDocument(db, id, { includeMissing: true });
    if (!document) return notFound("That document is not in the catalog.");
    if (!env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY) {
      return json({ error: "storage_not_configured", message: "Object storage is not configured." }, 503);
    }
    const url = await presignDownload(env, document);
    return json({ url, expiresAt: new Date(Date.now() + PRESIGN_TTL_SECONDS * 1000).toISOString(), expiresInSeconds: PRESIGN_TTL_SECONDS });
  }

  const tagsMatch = /^\/api\/documents\/(\d+)\/tags$/.exec(path);
  if (tagsMatch && method === "PUT") {
    const id = requireId(tagsMatch[1], "document id");
    const body = await readJson(request);
    rejectUnknownKeys(body, ["tagIds"]);
    const document = await getDocument(db, id, { includeMissing: true });
    if (!document) return notFound("That document is not in the catalog.");
    const tagIds = await setDocumentTags(db, id, body.tagIds || []);
    return json({ documentId: id, tagIds });
  }

  const documentNotesMatch = /^\/api\/documents\/(\d+)\/notes$/.exec(path);
  if (documentNotesMatch) {
    const id = requireId(documentNotesMatch[1], "document id");
    // Notes are a subresource of a visible document; an excluded row must not
    // leak its notes or accept new ones by enumerable id.
    if (!(await getDocument(db, id, { includeMissing: true }))) {
      return notFound("That document is not in the catalog.");
    }
    if (method === "GET") return json({ notes: await listNotes(db, id) });
    if (method === "POST") {
      const body = await readJson(request);
      rejectUnknownKeys(body, ["body"]);
      return json({ note: await createNote(db, id, body, actor) }, 201);
    }
  }

  if (path === "/api/documents/bulk" && method === "PATCH") {
    const body = await readJson(request);
    rejectUnknownKeys(body, [
      "ids",
      "addTagIds",
      "removeTagIds",
      "documentDate",
      "correspondentId",
      "documentTypeId",
      "reviewed",
    ]);
    const summary = await bulkUpdateDocuments(db, body, actor);
    return json(summary);
  }

  if (path === "/api/tags" && method === "GET") {
    return json({ tags: await listTagsWithCounts(db) });
  }
  if (path === "/api/tags" && method === "POST") {
    const body = await readJson(request);
    rejectUnknownKeys(body, ["name", "parentId", "color", "description"]);
    return json({ tag: await createTag(db, body) }, 201);
  }

  const tagMergeMatch = /^\/api\/tags\/(\d+)\/merge$/.exec(path);
  if (tagMergeMatch && method === "POST") {
    const body = await readJson(request);
    rejectUnknownKeys(body, ["intoId"]);
    return json(await mergeTags(db, requireId(tagMergeMatch[1], "tag id"), body.intoId));
  }

  const tagMatch = /^\/api\/tags\/(\d+)$/.exec(path);
  if (tagMatch) {
    const id = requireId(tagMatch[1], "tag id");
    if (method === "PATCH") {
      const body = await readJson(request);
      rejectUnknownKeys(body, ["name", "parentId", "color", "description"]);
      const tag = await updateTag(db, id, body);
      if (!tag) return notFound("That tag does not exist.");
      return json({ tag });
    }
    if (method === "DELETE") {
      const deleted = await deleteTag(db, id);
      if (!deleted) return notFound("That tag does not exist.");
      return json({ deleted: id });
    }
  }

  if (path === "/api/correspondents" && method === "GET") return json({ correspondents: await listCorrespondents(db) });
  if (path === "/api/correspondents" && method === "POST") {
    const body = await readJson(request);
    rejectUnknownKeys(body, ["name"]);
    return json({ correspondent: await createCorrespondent(db, body) }, 201);
  }
  const correspondentMatch = /^\/api\/correspondents\/(\d+)$/.exec(path);
  if (correspondentMatch) {
    const id = requireId(correspondentMatch[1], "correspondent id");
    if (method === "PATCH") {
      const body = await readJson(request);
      rejectUnknownKeys(body, ["name"]);
      return json({ correspondent: await renameCorrespondent(db, id, body) });
    }
    if (method === "DELETE") return json({ deleted: await deleteCorrespondent(db, id) });
  }

  if (path === "/api/document-types" && method === "GET") return json({ documentTypes: await listDocumentTypes(db) });
  if (path === "/api/document-types" && method === "POST") {
    const body = await readJson(request);
    rejectUnknownKeys(body, ["name"]);
    return json({ documentType: await createDocumentType(db, body) }, 201);
  }
  const typeMatch = /^\/api\/document-types\/(\d+)$/.exec(path);
  if (typeMatch) {
    const id = requireId(typeMatch[1], "document type id");
    if (method === "PATCH") {
      const body = await readJson(request);
      rejectUnknownKeys(body, ["name"]);
      return json({ documentType: await renameDocumentType(db, id, body) });
    }
    if (method === "DELETE") return json({ deleted: await deleteDocumentType(db, id) });
  }

  const noteMatch = /^\/api\/notes\/(\d+)$/.exec(path);
  if (noteMatch) {
    const id = requireId(noteMatch[1], "note id");
    if (method === "PATCH") {
      const body = await readJson(request);
      rejectUnknownKeys(body, ["body"]);
      const note = await updateNote(db, id, body);
      if (!note) return notFound("That note is not available.");
      return json({ note });
    }
    if (method === "DELETE") {
      if (!(await deleteNote(db, id))) return notFound("That note is not available.");
      return json({ deleted: true });
    }
  }

  if (path === "/api/saved-searches" && method === "GET") return json({ savedSearches: await listSavedSearches(db) });
  if (path === "/api/saved-searches" && method === "POST") {
    const body = await readJson(request);
    rejectUnknownKeys(body, ["name", "filters"]);
    return json({ savedSearch: await createSavedSearch(db, body) }, 201);
  }
  const savedMatch = /^\/api\/saved-searches\/(\d+)$/.exec(path);
  if (savedMatch) {
    const id = requireId(savedMatch[1], "saved search id");
    if (method === "PATCH") {
      const body = await readJson(request);
      rejectUnknownKeys(body, ["name", "filters"]);
      const savedSearch = await updateSavedSearch(db, id, body);
      if (!savedSearch) return notFound("That saved search does not exist.");
      return json({ savedSearch });
    }
    if (method === "DELETE") return json({ deleted: await deleteSavedSearch(db, id) });
  }

  if (path === "/api/exclusions" && method === "GET") return json({ exclusions: await listExclusions(db) });
  if (path === "/api/exclusions" && method === "POST") {
    const body = await readJson(request);
    rejectUnknownKeys(body, ["kind", "pattern", "note"]);
    return json({ exclusion: await createExclusion(db, body) }, 201);
  }
  const exclusionMatch = /^\/api\/exclusions\/(\d+)$/.exec(path);
  if (exclusionMatch && method === "DELETE") {
    return json({ deleted: await deleteExclusion(db, requireId(exclusionMatch[1], "rule id")) });
  }

  if (path === "/api/stats" && method === "GET") {
    return json({ stats: await catalogStats(db) });
  }

  if (path === "/api/documents/bulk" && method !== "PATCH") {
    return json({ error: "method_not_allowed", message: "Use PATCH" }, 405);
  }

  return notFound();
}
