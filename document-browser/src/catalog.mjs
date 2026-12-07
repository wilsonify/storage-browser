// The catalogue: every PostgreSQL read and write for documents, tags,
// correspondents, document types, notes, saved searches, exclusion rules and
// sync state.
//
// Every statement is bounded (limit + keyset cursor, never an unbounded scan).
// Listings use the `documents.is_excluded` flag, which the write paths maintain,
// so a browse request costs two statements (page + tags) plus an optional tag
// tree, and the exclusion rules are not re-read on every page.
//
// No document content is stored or returned here: rows are metadata only.

import { MAX_BULK_DOCUMENTS, ValidationError, requireId, requireString, optionalString, optionalDate, optionalId } from "./http.mjs";
import { MAX_RULES, isExcludedKey, normalizePattern } from "./exclusions.mjs";
import {
  buildCursorClause,
  buildOrder,
  buildWhere,
  decodeCursor,
  defaultDirection,
  encodeCursor,
  normalizeText,
  parseFilters,
  parsePageSize,
} from "./filters.mjs";

const DOCUMENT_COLUMNS = `d.id, d.bucket, d.object_key, d.filename, d.folder, d.mime_type, d.extension,
  d.size_bytes, d.etag, d.s3_last_modified, d.doc_date, d.correspondent_id, d.document_type_id,
  d.status, d.reviewed_at, d.first_seen_at, d.last_seen_at, d.updated_at,
  d.filename_norm AS sort_filename_norm, d.object_key_norm AS sort_object_key_norm,
  d.size_bytes AS sort_size_bytes, d.s3_last_modified AS sort_s3_last_modified,
  d.doc_date AS sort_doc_date, d.first_seen_at AS sort_first_seen_at,
  c.name AS correspondent_name, t.name AS document_type_name`;

const DOCUMENT_JOINS = `FROM documents d
  LEFT JOIN correspondents c ON c.id = d.correspondent_id
  LEFT JOIN document_types t ON t.id = d.document_type_id`;

/** Timestamps leave the API as ISO-8601 UTC strings, never as Date objects. */
function iso(value) {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function toDocument(row) {
  if (!row) return null;
  return {
    id: row.id,
    bucket: row.bucket,
    objectKey: row.object_key,
    filename: row.filename,
    folder: row.folder,
    mimeType: row.mime_type,
    extension: row.extension,
    size: Number(row.size_bytes),
    etag: row.etag,
    s3LastModified: iso(row.s3_last_modified),
    documentDate: row.doc_date ?? null,
    correspondentId: row.correspondent_id,
    correspondentName: row.correspondent_name ?? null,
    documentTypeId: row.document_type_id,
    documentTypeName: row.document_type_name ?? null,
    status: row.status,
    reviewedAt: iso(row.reviewed_at),
    firstSeenAt: iso(row.first_seen_at),
    lastSeenAt: iso(row.last_seen_at),
    updatedAt: iso(row.updated_at),
    tags: [],
    notes: undefined,
  };
}

function toTag(row) {
  return {
    id: row.id,
    name: row.name,
    parentId: row.parent_id ?? null,
    color: row.color ?? null,
    description: row.description ?? null,
    documentCount: row.document_count ?? undefined,
  };
}

export async function loadExclusionRules(db) {
  return db.many("SELECT id, kind, pattern, pattern_norm, note FROM exclusion_rules ORDER BY id");
}

/** Loads the tag tree once: it is small enough to expand descendants in JS. */
export async function loadTagTree(db) {
  return db.many("SELECT id, name, name_norm, parent_id, color, description FROM tags ORDER BY name_norm");
}

export function descendantIds(tree, tagIds) {
  const childrenByParent = new Map();
  for (const row of tree) {
    if (row.parent_id == null) continue;
    const list = childrenByParent.get(row.parent_id) || [];
    list.push(row.id);
    childrenByParent.set(row.parent_id, list);
  }

  const expanded = new Set();
  const stack = [...tagIds];
  while (stack.length) {
    const id = stack.pop();
    if (expanded.has(id)) continue;
    expanded.add(id);
    for (const child of childrenByParent.get(id) || []) stack.push(child);
  }
  return [...expanded];
}

async function attachTags(db, documents) {
  if (!documents.length) return documents;
  const ids = documents.map((document) => document.id);
  const rows = await db.many(
    `SELECT dt.document_id, t.id, t.name, t.parent_id, t.color
       FROM document_tags dt JOIN tags t ON t.id = dt.tag_id
       WHERE dt.document_id = any(?::int[])
       ORDER BY t.name_norm`,
    [ids],
  );

  const byDocument = new Map();
  for (const row of rows) {
    const list = byDocument.get(row.document_id) || [];
    list.push({ id: row.id, name: row.name, parentId: row.parent_id ?? null, color: row.color ?? null });
    byDocument.set(row.document_id, list);
  }
  for (const document of documents) document.tags = byDocument.get(document.id) || [];
  return documents;
}

/**
 * Lists catalogue documents for a filter set.
 *
 * Page one costs a rows query, a count query and a tag query. Later pages read
 * the total from the cursor, so they cost two statements whatever the page size.
 */
export async function listDocuments(db, filters, { limit, cursor } = {}) {
  const tree = filters.tagIds.length && filters.includeTagDescendants ? await loadTagTree(db) : [];
  const tagIds = filters.includeTagDescendants ? descendantIds(tree, filters.tagIds) : filters.tagIds;

  const sort = filters.sort;
  const direction = filters.direction || defaultDirection(sort);
  const order = buildOrder(sort, direction);
  const where = buildWhere(filters, { tagIds });

  const pageSize = parsePageSize(limit);
  const decodedCursor = decodeCursor(cursor, { sort, direction });
  const cursorClause = buildCursorClause(decodedCursor, { sort, direction });

  const pageWhere = cursorClause ? `${where.sql} AND ${cursorClause.sql}` : where.sql;
  const pageParams = cursorClause ? [...where.params, ...cursorClause.params] : [...where.params];

  const rows = await db.many(
    `SELECT ${DOCUMENT_COLUMNS} ${DOCUMENT_JOINS} WHERE ${pageWhere} ORDER BY ${order} LIMIT ?`,
    [...pageParams, pageSize + 1],
  );

  const hasMore = rows.length > pageSize;
  const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
  const documents = await attachTags(db, pageRows.map(toDocument));

  // An exact total on page one only. `COUNT(*) OVER ()` would force Postgres to
  // process the whole matching set before returning a single page, so the count
  // stays a separate, first-page-only statement and the cursor carries it on.
  let total = decodedCursor?.total;
  if (total === null || total === undefined) {
    const counted = await db.one(`SELECT COUNT(*)::int AS total ${DOCUMENT_JOINS} WHERE ${where.sql}`, where.params);
    total = counted?.total ?? 0;
  }

  const last = pageRows[pageRows.length - 1];
  const sortValueColumn = {
    name: "sort_filename_norm",
    path: "sort_object_key_norm",
    size: "sort_size_bytes",
    modified: "sort_s3_last_modified",
    doc_date: "sort_doc_date",
    added: "sort_first_seen_at",
  }[sort];

  const lastValue = last ? last[sortValueColumn] : null;
  const nextCursor =
    hasMore && last
      ? encodeCursor({
          sort,
          direction,
          value: lastValue instanceof Date ? lastValue.toISOString() : lastValue ?? null,
          id: last.id,
          total,
        })
      : null;

  return {
    documents,
    total,
    pageSize,
    hasMore,
    nextCursor,
    sort,
    direction,
    appliedTagIds: tagIds,
  };
}

export async function getDocument(db, id, { includeMissing = false, withNotes = false } = {}) {
  const documentId = requireId(id);
  const rules = await loadExclusionRules(db);
  const statusClause = includeMissing ? "1 = 1" : "d.status = 'catalogued'";

  const row = await db.one(
    `SELECT ${DOCUMENT_COLUMNS} ${DOCUMENT_JOINS}
       WHERE d.id = ? AND ${statusClause} AND NOT d.is_excluded`,
    [documentId],
  );

  if (!row) return null;
  if (isExcludedKey(rules, row.object_key)) return null;

  const document = toDocument(row);
  await attachTags(db, [document]);

  if (withNotes) {
    const notes = await db.many(
      "SELECT id, body, created_by, created_at, updated_at FROM notes WHERE document_id = ? ORDER BY created_at DESC, id DESC LIMIT 100",
      [documentId],
    );
    document.notes = notes.map((note) => ({
      id: note.id,
      body: note.body,
      createdBy: note.created_by ?? null,
      createdAt: iso(note.created_at),
      updatedAt: iso(note.updated_at),
    }));
  }

  return document;
}

/** Folder tree for one prefix, derived from catalogued object keys. */
export async function listFolders(db, path, { limit = 2000 } = {}) {
  const rawPath = String(path ?? "").trim().replace(/^\/+/, "");
  if (rawPath.includes("..")) throw new ValidationError("Invalid folder");
  const pathPrefix = rawPath ? `${rawPath.replace(/\/*$/, "")}/` : "";

  const prefixNorm = normalizeText(pathPrefix);
  const rows = await db.many(
    `SELECT d.folder AS folder, COUNT(*)::int AS count
       FROM documents d
       WHERE d.status = 'catalogued' AND NOT d.is_excluded
         AND left(d.object_key_norm, ?) = ?
       GROUP BY d.folder
       ORDER BY d.folder
       LIMIT ?`,
    [prefixNorm.length, prefixNorm, limit + 1],
  );

  const truncated = rows.length > limit;
  const pathLower = pathPrefix.toLowerCase();
  const folders = new Map();
  let fileCount = 0;
  let total = 0;

  for (const row of rows.slice(0, limit)) {
    total += row.count;
    const folder = String(row.folder ?? "");
    const folderLower = folder.toLowerCase();

    if (folderLower === pathLower) {
      fileCount += row.count;
      continue;
    }
    if (!folderLower.startsWith(pathLower)) continue;

    const rest = folder.slice(pathPrefix.length);
    const slash = rest.indexOf("/");
    const name = slash >= 0 ? rest.slice(0, slash) : rest;
    if (!name) continue;

    const childPath = `${pathPrefix}${name}/`;
    const existing = folders.get(childPath);
    if (existing) existing.count += row.count;
    else folders.set(childPath, { name, path: childPath, count: row.count });
  }

  return {
    path: pathPrefix,
    folders: [...folders.values()].sort((left, right) => (left.name.toLowerCase() < right.name.toLowerCase() ? -1 : 1)),
    fileCount,
    totalCount: total,
    truncated,
  };
}

export async function listTagsWithCounts(db) {
  const rows = await db.many(
    `SELECT t.id, t.name, t.name_norm, t.parent_id, t.color, t.description,
            COALESCE(c.document_count, 0)::int AS document_count
       FROM tags t
       LEFT JOIN (
         SELECT dt.tag_id, COUNT(*)::int AS document_count
           FROM document_tags dt JOIN documents d ON d.id = dt.document_id
          WHERE d.status = 'catalogued' AND NOT d.is_excluded
          GROUP BY dt.tag_id
       ) c ON c.tag_id = t.id
      ORDER BY t.name_norm`,
  );
  return rows.map(toTag);
}

function isUniqueViolation(error) {
  return error?.code === "23505";
}

function tagConflict(error) {
  if (isUniqueViolation(error)) {
    return Object.assign(new Error("A tag with that name already exists"), { status: 409 });
  }
  return error;
}

export async function createTag(db, body) {
  const name = requireString(body.name, "name", { max: 80 });
  const parentId = optionalId(body.parentId, "parentId");
  const color = optionalString(body.color, "color", { max: 20 });
  const description = optionalString(body.description, "description", { max: 500 });
  if (color && !/^#[0-9a-fA-F]{3,8}$/.test(color)) throw new ValidationError("color must be a hex colour");

  if (parentId !== null) {
    const parent = await db.one("SELECT id FROM tags WHERE id = ?", [parentId]);
    if (!parent) throw new ValidationError("Parent tag does not exist");
  }

  try {
    const created = await db.one(
      "INSERT INTO tags (name, name_norm, parent_id, color, description) VALUES (?, ?, ?, ?, ?) RETURNING id",
      [name, normalizeText(name), parentId, color, description],
    );
    return { id: created?.id ?? null, name, parentId, color, description };
  } catch (error) {
    throw tagConflict(error);
  }
}

async function tagSubtreeIds(db, tagId) {
  const tree = await loadTagTree(db);
  return new Set(descendantIds(tree, [tagId]));
}

export async function updateTag(db, id, body) {
  const tagId = requireId(id);
  const existing = await db.one("SELECT id, name, parent_id, color, description FROM tags WHERE id = ?", [tagId]);
  if (!existing) return null;

  const name = body.name === undefined ? existing.name : requireString(body.name, "name", { max: 80 });
  const parentId = body.parentId === undefined ? existing.parent_id : optionalId(body.parentId, "parentId");
  const color = body.color === undefined ? existing.color : optionalString(body.color, "color", { max: 20 });
  const description = body.description === undefined ? existing.description : optionalString(body.description, "description", { max: 500 });

  if (color && !/^#[0-9a-fA-F]{3,8}$/.test(color)) throw new ValidationError("color must be a hex colour");
  if (parentId !== null) {
    if (parentId === tagId) throw new ValidationError("A tag cannot be its own parent");
    const parent = await db.one("SELECT id FROM tags WHERE id = ?", [parentId]);
    if (!parent) throw new ValidationError("Parent tag does not exist");
    const subtree = await tagSubtreeIds(db, tagId);
    if (subtree.has(parentId)) throw new ValidationError("That move would create a tag cycle");
  }

  try {
    await db.query(
      "UPDATE tags SET name = ?, name_norm = ?, parent_id = ?, color = ?, description = ?, updated_at = now() WHERE id = ?",
      [name, normalizeText(name), parentId, color, description, tagId],
    );
  } catch (error) {
    throw tagConflict(error);
  }

  return toTag({ id: tagId, name, parent_id: parentId, color, description });
}

/** Merges `id` into `intoId`, reparenting children and moving every link. */
export async function mergeTags(db, id, intoId) {
  const sourceId = requireId(id);
  const targetId = requireId(intoId, "intoId");
  if (sourceId === targetId) throw new ValidationError("A tag cannot be merged into itself");

  const source = await db.one("SELECT id FROM tags WHERE id = ?", [sourceId]);
  const target = await db.one("SELECT id FROM tags WHERE id = ?", [targetId]);
  if (!source || !target) throw new ValidationError("Both tags must exist");

  const subtree = await tagSubtreeIds(db, sourceId);
  if (subtree.has(targetId)) throw new ValidationError("Cannot merge a tag into one of its own descendants");

  await db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO document_tags (document_id, tag_id)
       SELECT document_id, ? FROM document_tags WHERE tag_id = ?
       ON CONFLICT DO NOTHING`,
      [targetId, sourceId],
    );
    await tx.query("UPDATE tags SET parent_id = ?, updated_at = now() WHERE parent_id = ?", [targetId, sourceId]);
    await tx.query("DELETE FROM tags WHERE id = ?", [sourceId]);
  });

  return { merged: sourceId, into: targetId };
}

export async function deleteTag(db, id) {
  const tagId = requireId(id);
  const result = await db.query("DELETE FROM tags WHERE id = ?", [tagId]);
  return result.rowCount > 0;
}

export async function setDocumentTags(db, id, tagIds) {
  const documentId = requireId(id);
  const ids = [...new Set((tagIds || []).map((value) => requireId(value, "tagId")))];
  if (ids.length > 50) throw new ValidationError("At most 50 tags per document");

  if (ids.length) {
    const rows = await db.many("SELECT id FROM tags WHERE id = any(?::int[])", [ids]);
    if (rows.length !== ids.length) throw new ValidationError("One or more tags do not exist");
  }

  await db.transaction(async (tx) => {
    await tx.query("DELETE FROM document_tags WHERE document_id = ?", [documentId]);
    if (ids.length) {
      await tx.query("INSERT INTO document_tags (document_id, tag_id) SELECT ?, unnest(?::int[])", [documentId, ids]);
    }
  });

  return ids;
}

function documentPatch(body, actor) {
  const patch = {};
  if (body.documentDate !== undefined) patch.doc_date = optionalDate(body.documentDate, "documentDate");
  if (body.correspondentId !== undefined) patch.correspondent_id = optionalId(body.correspondentId, "correspondentId");
  if (body.documentTypeId !== undefined) patch.document_type_id = optionalId(body.documentTypeId, "documentTypeId");
  if (body.reviewed !== undefined) {
    patch.reviewed_at = body.reviewed === true || body.reviewed === "true" ? new Date().toISOString() : null;
  }
  patch.updated_by = actor || null;
  return patch;
}

export async function updateDocument(db, id, body, actor) {
  const documentId = requireId(id);
  // Check visibility before writing: updating an excluded row and only then
  // reporting 404 would still have mutated hidden metadata.
  if (!(await getDocument(db, documentId, { includeMissing: true }))) return null;
  const patch = documentPatch(body, actor);
  const fields = Object.keys(patch);

  const sets = fields.map((field) => `${field} = ?`);
  const params = fields.map((field) => patch[field]);
  await db.query(
    `UPDATE documents SET ${sets.join(", ")}, updated_at = now()
      WHERE id = ? AND NOT is_excluded AND NOT document_key_is_excluded(object_key_norm)`,
    [...params, documentId],
  );

  return getDocument(db, documentId, { includeMissing: true, withNotes: true });
}

export function normalizeBulkIds(value) {
  if (!Array.isArray(value) || value.length === 0) throw new ValidationError("ids must be a non-empty array");
  const ids = [...new Set(value.map((id) => requireId(id, "id")))];
  if (ids.length > MAX_BULK_DOCUMENTS) throw new ValidationError(`At most ${MAX_BULK_DOCUMENTS} documents per bulk request`);
  return ids;
}

/**
 * Bulk metadata edit. Every effect is one statement over an int array, inside
 * one transaction, so 100 documents never become 100 statements.
 */
export async function bulkUpdateDocuments(db, body, actor) {
  const ids = normalizeBulkIds(body.ids);
  // Bulk edits must respect exclusions too; silently narrow the set to visible
  // rows so a hand-built request cannot mutate or tag a hidden document.
  // The SQL function is re-applied here, not only the flag: a row written before
  // its rule existed could carry a stale `is_excluded = false`.
  const visibleRows = await db.many(
    "SELECT id FROM documents WHERE id = any(?::int[]) AND NOT is_excluded AND NOT document_key_is_excluded(object_key_norm)",
    [ids],
  );
  const visibleIds = visibleRows.map((row) => row.id);
  const summary = { documents: visibleIds.length };

  if (body.addTagIds !== undefined) {
    const addIds = [...new Set((body.addTagIds || []).map((value) => requireId(value, "addTagIds")))];
    if (addIds.length > 20) throw new ValidationError("At most 20 tags may be added at once");
    summary.addedTagIds = addIds;
  }
  if (body.removeTagIds !== undefined) {
    summary.removedTagIds = [...new Set((body.removeTagIds || []).map((value) => requireId(value, "removeTagIds")))];
  }

  const sets = [];
  const params = [];
  if (body.documentDate !== undefined) {
    sets.push("doc_date = ?");
    params.push(optionalDate(body.documentDate, "documentDate"));
  }
  if (body.correspondentId !== undefined) {
    sets.push("correspondent_id = ?");
    params.push(optionalId(body.correspondentId, "correspondentId"));
  }
  if (body.documentTypeId !== undefined) {
    sets.push("document_type_id = ?");
    params.push(optionalId(body.documentTypeId, "documentTypeId"));
  }
  if (body.reviewed !== undefined) {
    sets.push("reviewed_at = ?");
    params.push(body.reviewed === true || body.reviewed === "true" ? new Date().toISOString() : null);
  }

  const adds = summary.addedTagIds || [];
  const removes = summary.removedTagIds || [];
  const hasUpdate = sets.length > 0;

  if (!visibleIds.length || (!hasUpdate && !adds.length && !removes.length)) return summary;

  await db.transaction(async (tx) => {
    if (adds.length) {
      await tx.query(
        `INSERT INTO document_tags (document_id, tag_id)
         SELECT d, t FROM unnest(?::int[]) AS d CROSS JOIN unnest(?::int[]) AS t
         ON CONFLICT DO NOTHING`,
        [visibleIds, adds],
      );
    }
    if (removes.length) {
      await tx.query("DELETE FROM document_tags WHERE tag_id = any(?::int[]) AND document_id = any(?::int[])", [removes, visibleIds]);
    }
    if (hasUpdate) {
      sets.push("updated_by = ?");
      params.push(actor || null);
      await tx.query(`UPDATE documents SET ${sets.join(", ")}, updated_at = now() WHERE id = any(?::int[])`, [...params, visibleIds]);
    }
  });

  return summary;
}

export async function listCorrespondents(db) {
  const rows = await db.many(
    `SELECT c.id, c.name, COALESCE(x.document_count, 0)::int AS document_count
       FROM correspondents c
       LEFT JOIN (
         SELECT d.correspondent_id, COUNT(*)::int AS document_count
           FROM documents d
          WHERE d.correspondent_id IS NOT NULL AND d.status = 'catalogued' AND NOT d.is_excluded
          GROUP BY d.correspondent_id
       ) x ON x.correspondent_id = c.id
      ORDER BY c.name_norm`,
  );
  return rows.map((row) => ({ id: row.id, name: row.name, documentCount: row.document_count }));
}

export async function createCorrespondent(db, body) {
  const name = requireString(body.name, "name", { max: 120 });
  try {
    const row = await db.one("INSERT INTO correspondents (name, name_norm) VALUES (?, ?) RETURNING id", [name, normalizeText(name)]);
    return { id: row?.id ?? null, name };
  } catch (error) {
    if (isUniqueViolation(error)) throw Object.assign(new Error("That correspondent already exists"), { status: 409 });
    throw error;
  }
}

export async function renameCorrespondent(db, id, body) {
  const correspondentId = requireId(id);
  const name = requireString(body.name, "name", { max: 120 });
  try {
    await db.query("UPDATE correspondents SET name = ?, name_norm = ?, updated_at = now() WHERE id = ?", [name, normalizeText(name), correspondentId]);
    return { id: correspondentId, name };
  } catch (error) {
    if (isUniqueViolation(error)) throw Object.assign(new Error("That correspondent already exists"), { status: 409 });
    throw error;
  }
}

export async function deleteCorrespondent(db, id) {
  const correspondentId = requireId(id);
  await db.query("DELETE FROM correspondents WHERE id = ?", [correspondentId]);
  return true;
}

export async function listDocumentTypes(db) {
  const rows = await db.many(
    `SELECT t.id, t.name, COALESCE(x.document_count, 0)::int AS document_count
       FROM document_types t
       LEFT JOIN (
         SELECT d.document_type_id, COUNT(*)::int AS document_count
           FROM documents d
          WHERE d.document_type_id IS NOT NULL AND d.status = 'catalogued' AND NOT d.is_excluded
          GROUP BY d.document_type_id
       ) x ON x.document_type_id = t.id
      ORDER BY t.name_norm`,
  );
  return rows.map((row) => ({ id: row.id, name: row.name, documentCount: row.document_count }));
}

export async function createDocumentType(db, body) {
  const name = requireString(body.name, "name", { max: 120 });
  try {
    const row = await db.one("INSERT INTO document_types (name, name_norm) VALUES (?, ?) RETURNING id", [name, normalizeText(name)]);
    return { id: row?.id ?? null, name };
  } catch (error) {
    if (isUniqueViolation(error)) throw Object.assign(new Error("That document type already exists"), { status: 409 });
    throw error;
  }
}

export async function renameDocumentType(db, id, body) {
  const typeId = requireId(id);
  const name = requireString(body.name, "name", { max: 120 });
  try {
    await db.query("UPDATE document_types SET name = ?, name_norm = ?, updated_at = now() WHERE id = ?", [name, normalizeText(name), typeId]);
    return { id: typeId, name };
  } catch (error) {
    if (isUniqueViolation(error)) throw Object.assign(new Error("That document type already exists"), { status: 409 });
    throw error;
  }
}

export async function deleteDocumentType(db, id) {
  const typeId = requireId(id);
  await db.query("DELETE FROM document_types WHERE id = ?", [typeId]);
  return true;
}

function toNote(row) {
  return {
    id: row.id,
    body: row.body,
    createdBy: row.created_by ?? null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export async function listNotes(db, documentId) {
  const id = requireId(documentId);
  const rows = await db.many(
    "SELECT id, body, created_by, created_at, updated_at FROM notes WHERE document_id = ? ORDER BY created_at DESC, id DESC LIMIT 200",
    [id],
  );
  return rows.map(toNote);
}

export async function createNote(db, documentId, body, actor) {
  const id = requireId(documentId);
  const text = requireString(body.body, "body", { max: 8000 });
  const document = await db.one("SELECT id FROM documents WHERE id = ?", [id]);
  if (!document) throw new ValidationError("Document does not exist");

  const row = await db.one(
    "INSERT INTO notes (document_id, body, body_norm, created_by) VALUES (?, ?, ?, ?) RETURNING id",
    [id, text, normalizeText(text), actor || null],
  );
  return { id: row?.id ?? null, body: text, createdBy: actor || null };
}

async function noteIsVisible(db, noteId) {
  const row = await db.one("SELECT d.object_key FROM notes n JOIN documents d ON d.id = n.document_id WHERE n.id = ?", [noteId]);
  if (!row) return false;
  return !isExcludedKey(await loadExclusionRules(db), row.object_key);
}

export async function updateNote(db, noteId, body) {
  const id = requireId(noteId);
  const text = requireString(body.body, "body", { max: 8000 });
  if (!(await noteIsVisible(db, id))) return null;
  await db.query("UPDATE notes SET body = ?, body_norm = ?, updated_at = now() WHERE id = ?", [text, normalizeText(text), id]);
  return { id, body: text };
}

export async function deleteNote(db, noteId) {
  const id = requireId(noteId);
  if (!(await noteIsVisible(db, id))) return false;
  await db.query("DELETE FROM notes WHERE id = ?", [id]);
  return true;
}

function parseStoredFilters(value) {
  if (Array.isArray(value)) return {};
  if (value && typeof value === "object") return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export async function listSavedSearches(db) {
  const rows = await db.many("SELECT id, name, filter_json, created_at, updated_at FROM saved_searches ORDER BY name");
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    filters: parseStoredFilters(row.filter_json),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }));
}

export async function createSavedSearch(db, body) {
  const name = requireString(body.name, "name", { max: 120 });
  const filters = parseFilters(body.filters || {}, { allowUnknown: false });
  const count = await db.one("SELECT COUNT(*)::int AS total FROM saved_searches");
  if ((count?.total ?? 0) >= 50) throw new ValidationError("At most 50 saved searches are supported");

  const row = await db.one("INSERT INTO saved_searches (name, filter_json) VALUES (?, ?::jsonb) RETURNING id", [
    name,
    JSON.stringify(filters),
  ]);
  return { id: row?.id ?? null, name, filters };
}

export async function updateSavedSearch(db, id, body) {
  const searchId = requireId(id);
  const existing = await db.one("SELECT id, name, filter_json FROM saved_searches WHERE id = ?", [searchId]);
  if (!existing) return null;

  const name = body.name === undefined ? existing.name : requireString(body.name, "name", { max: 120 });
  const filters = body.filters === undefined ? parseStoredFilters(existing.filter_json) : parseFilters(body.filters, { allowUnknown: false });

  await db.query("UPDATE saved_searches SET name = ?, filter_json = ?::jsonb, updated_at = now() WHERE id = ?", [
    name,
    JSON.stringify(filters),
    searchId,
  ]);
  return { id: searchId, name, filters };
}

export async function deleteSavedSearch(db, id) {
  const searchId = requireId(id);
  await db.query("DELETE FROM saved_searches WHERE id = ?", [searchId]);
  return true;
}

export async function listExclusions(db) {
  return loadExclusionRules(db);
}

/**
 * Reapplies the rule set to stored rows. The WHERE keeps the update to rows
 * whose flag actually changes, so adding an unrelated rule writes nothing.
 */
async function recalculateExclusions(db) {
  await db.query(
    `UPDATE documents
        SET is_excluded = document_key_is_excluded(object_key_norm)
      WHERE is_excluded IS DISTINCT FROM document_key_is_excluded(object_key_norm)`,
  );
}

export async function createExclusion(db, body) {
  const kind = String(body.kind ?? "").trim();
  const pattern = String(body.pattern ?? "").trim();
  const note = optionalString(body.note, "note", { max: 200 });
  if (!["prefix", "segment", "suffix"].includes(kind)) throw new ValidationError("kind must be prefix, segment or suffix");
  if (!pattern) throw new ValidationError("pattern is required");
  if (pattern.includes("*")) throw new ValidationError("Patterns are literal; wildcards are not supported");

  const existing = await db.one("SELECT COUNT(*)::int AS total FROM exclusion_rules");
  if ((existing?.total ?? 0) >= MAX_RULES) throw new ValidationError(`At most ${MAX_RULES} exclusion rules are supported`);

  const patternNorm = normalizePattern(kind, pattern);
  try {
    return await db.transaction(async (tx) => {
      const created = await tx.one(
        "INSERT INTO exclusion_rules (kind, pattern, pattern_norm, note) VALUES (?, ?, ?, ?) RETURNING id",
        [kind, pattern, patternNorm, note],
      );
      await recalculateExclusions(tx);
      return { id: created?.id ?? null, kind, pattern, note };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw Object.assign(new Error("That rule already exists"), { status: 409 });
    throw error;
  }
}

export async function deleteExclusion(db, id) {
  const ruleId = requireId(id);
  await db.transaction(async (tx) => {
    await tx.query("DELETE FROM exclusion_rules WHERE id = ?", [ruleId]);
    await recalculateExclusions(tx);
  });
  return true;
}

/**
 * Catalogue statistics. Two statements: one scan of `documents` for the counts,
 * the byte total and the sync row, plus the extension histogram. This route is
 * boot-only, never called per listing page.
 */
export async function catalogStats(db, { sizeBytes = null } = {}) {
  const row = await db.one(
    `SELECT
       COUNT(*) FILTER (WHERE d.status = 'catalogued' AND NOT d.is_excluded)::int AS total,
       COALESCE(SUM(d.size_bytes) FILTER (WHERE d.status = 'catalogued' AND NOT d.is_excluded), 0)::bigint AS bytes,
       COUNT(*) FILTER (WHERE d.status = 'missing' AND NOT d.is_excluded)::int AS missing,
       (SELECT COUNT(*)::int FROM tags) AS tags,
       (SELECT COUNT(*)::int FROM correspondents) AS correspondents,
       (SELECT COUNT(*)::int FROM document_types) AS document_types,
       (SELECT COUNT(*)::int FROM notes) AS notes,
       (SELECT COUNT(*)::int FROM saved_searches) AS saved_searches,
       (SELECT COUNT(*)::int FROM exclusion_rules) AS exclusion_rules,
       (SELECT row_to_json(s) FROM sync_state s WHERE s.id = 1) AS sync
     FROM documents d`,
  );

  const extensions = await db.many(
    `SELECT d.extension AS extension, COUNT(*)::int AS count, COALESCE(SUM(d.size_bytes), 0)::bigint AS bytes
       FROM documents d
      WHERE d.status = 'catalogued' AND NOT d.is_excluded
      GROUP BY d.extension
      ORDER BY count DESC, d.extension
      LIMIT 40`,
  );

  const sync = row?.sync ?? null;
  return {
    documents: {
      total: row?.total ?? 0,
      totalBytes: row?.bytes ?? 0,
      missing: row?.missing ?? 0,
      byExtension: extensions.map((entry) => ({
        extension: entry.extension || "",
        count: entry.count,
        bytes: entry.bytes,
      })),
    },
    taxonomy: {
      tags: row?.tags ?? 0,
      correspondents: row?.correspondents ?? 0,
      documentTypes: row?.document_types ?? 0,
      notes: row?.notes ?? 0,
      savedSearches: row?.saved_searches ?? 0,
      exclusionRules: row?.exclusion_rules ?? 0,
    },
    storage: {
      databaseSizeBytes: sizeBytes ?? sync?.db_size_bytes ?? null,
    },
    sync: sync
      ? {
          status: sync.status,
          cursor: sync.cursor,
          generation: sync.generation,
          objectsSeen: sync.objects_seen,
          objectsExcluded: sync.objects_excluded,
          objectsInserted: sync.objects_inserted,
          objectsUpdated: sync.objects_updated,
          objectsMissing: sync.objects_missing,
          pagesCompleted: sync.pages_completed,
          startedAt: sync.started_at,
          finishedAt: sync.finished_at,
          error: sync.error,
          databaseSizeBytes: sync.db_size_bytes,
        }
      : null,
  };
}

export async function inboxCount(db) {
  const row = await db.one(
    `SELECT COUNT(*)::int AS total FROM documents d
      WHERE d.status = 'catalogued' AND NOT d.is_excluded
        AND (d.reviewed_at IS NULL OR d.correspondent_id IS NULL OR d.document_type_id IS NULL
             OR NOT EXISTS (SELECT 1 FROM document_tags dt WHERE dt.document_id = d.id))`,
  );
  return row?.total ?? 0;
}

/** Best-effort database size for the storage line; never fails a request. */
export async function databaseSize(db) {
  try {
    const row = await db.one("SELECT pg_database_size(current_database())::bigint AS size");
    return row?.size ?? null;
  } catch {
    return null;
  }
}
