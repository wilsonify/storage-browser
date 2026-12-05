// The catalog: every D1 read and write for documents, tags, correspondents,
// document types, notes, saved searches, exclusion rules and sync state.
//
// All statements are bounded (limit + keyset cursor, never an unbounded scan),
// all object-shaped reads carry the exclusion predicate, and bulk operations use
// json_each() so one statement handles up to 100 ids without exhausting D1's
// 100-bound-parameter or 50-query-per-invocation limits.
//
// No document content is stored or returned here: rows are metadata only.

import { MAX_BULK_DOCUMENTS, ValidationError, requireId, requireString, optionalString, optionalDate, optionalId } from "./http.mjs";
import { exclusionPredicate, isExcludedKey, MAX_RULES, normalizePattern } from "./exclusions.mjs";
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

// The sort columns are selected alongside the row so the next keyset cursor can
// read the exact value the ORDER BY used, without a second query.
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
    size: row.size_bytes,
    etag: row.etag,
    s3LastModified: row.s3_last_modified,
    documentDate: row.doc_date,
    correspondentId: row.correspondent_id,
    correspondentName: row.correspondent_name ?? null,
    documentTypeId: row.document_type_id,
    documentTypeName: row.document_type_name ?? null,
    status: row.status,
    reviewedAt: row.reviewed_at,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    updatedAt: row.updated_at,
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
  const { results } = await db.prepare("SELECT id, kind, pattern, pattern_norm, note FROM exclusion_rules ORDER BY id").all();
  return results || [];
}

/** Loads the tag tree once: it is small enough to expand descendants in JS. */
export async function loadTagTree(db) {
  const { results } = await db.prepare("SELECT id, name, name_norm, parent_id, color, description FROM tags ORDER BY name_norm").all();
  return results || [];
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
  const { results } = await db
    .prepare(
      `SELECT dt.document_id, t.id, t.name, t.parent_id, t.color
       FROM document_tags dt JOIN tags t ON t.id = dt.tag_id
       WHERE dt.document_id IN (SELECT value FROM json_each(?))
       ORDER BY t.name_norm`,
    )
    .bind(JSON.stringify(ids))
    .all();

  const byDocument = new Map();
  for (const row of results || []) {
    const list = byDocument.get(row.document_id) || [];
    list.push({ id: row.id, name: row.name, parentId: row.parent_id ?? null, color: row.color ?? null });
    byDocument.set(row.document_id, list);
  }
  for (const document of documents) document.tags = byDocument.get(document.id) || [];
  return documents;
}

/**
 * Lists catalog documents for a filter set.
 *
 * Returns one page, the total matching count and the next cursor. Two D1 reads
 * for the page (rows, tags) plus one count: no per-document query.
 */
export async function listDocuments(db, filters, { limit, cursor } = {}) {
  const rules = await loadExclusionRules(db);
  const tree = filters.tagIds.length && filters.includeTagDescendants ? await loadTagTree(db) : [];
  const tagIds = filters.includeTagDescendants ? descendantIds(tree, filters.tagIds) : filters.tagIds;
  const exclusions = exclusionPredicate(rules, "d.object_key_norm");

  const sort = filters.sort;
  const direction = filters.direction || defaultDirection(sort);
  const order = buildOrder(sort, direction);
  const where = buildWhere(filters, { exclusions, tagIds });

  const pageSize = parsePageSize(limit);
  const decodedCursor = decodeCursor(cursor, { sort, direction });
  const cursorClause = buildCursorClause(decodedCursor, { sort, direction });

  const pageWhere = cursorClause ? `${where.sql} AND ${cursorClause.sql}` : where.sql;
  const pageParams = cursorClause ? [...where.params, ...cursorClause.params] : [...where.params];

  const [page, count] = await Promise.all([
    db
      .prepare(
        `SELECT ${DOCUMENT_COLUMNS} ${DOCUMENT_JOINS} WHERE ${pageWhere} ORDER BY ${order} LIMIT ?`,
      )
      .bind(...pageParams, pageSize + 1)
      .all(),
    db.prepare(`SELECT COUNT(*) AS total ${DOCUMENT_JOINS} WHERE ${where.sql}`).bind(...where.params).all(),
  ]);

  const rows = page.results || [];
  const hasMore = rows.length > pageSize;
  const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
  const documents = await attachTags(db, pageRows.map(toDocument));

  const last = pageRows[pageRows.length - 1];
  const sortValueColumn = {
    name: "sort_filename_norm",
    path: "sort_object_key_norm",
    size: "sort_size_bytes",
    modified: "sort_s3_last_modified",
    doc_date: "sort_doc_date",
    added: "sort_first_seen_at",
  }[sort];

  const nextCursor = hasMore && last
    ? encodeCursor({ sort, direction, value: last[sortValueColumn] ?? null, id: last.id })
    : null;

  return {
    documents,
    total: count.results?.[0]?.total ?? 0,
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
  const exclusions = exclusionPredicate(rules, "d.object_key_norm");
  const statusClause = includeMissing ? "1 = 1" : "d.status = 'catalogued'";

  const row = await db
    .prepare(
      `SELECT ${DOCUMENT_COLUMNS} ${DOCUMENT_JOINS}
       WHERE d.id = ? AND ${statusClause} ${exclusions.sql ? `AND ${exclusions.sql}` : ""}`,
    )
    .bind(documentId, ...exclusions.params)
    .first();

  if (!row) return null;
  if (isExcludedKey(rules, row.object_key)) return null;

  const document = toDocument(row);
  await attachTags(db, [document]);

  if (withNotes) {
    const { results } = await db
      .prepare("SELECT id, body, created_by, created_at, updated_at FROM notes WHERE document_id = ? ORDER BY created_at DESC, id DESC LIMIT 100")
      .bind(documentId)
      .all();
    document.notes = (results || []).map((note) => ({
      id: note.id,
      body: note.body,
      createdBy: note.created_by ?? null,
      createdAt: note.created_at,
      updatedAt: note.updated_at,
    }));
  }

  return document;
}

/** Folder tree for one prefix, derived from catalogued object keys. */
export async function listFolders(db, path, { limit = 2000 } = {}) {
  const rawPath = String(path ?? "").trim().replace(/^\/+/, "");
  if (rawPath.includes("..")) throw new ValidationError("Invalid folder");
  const pathPrefix = rawPath ? `${rawPath.replace(/\/*$/, "")}/` : "";
  const rules = await loadExclusionRules(db);
  const exclusions = exclusionPredicate(rules, "d.object_key_norm");

  const prefixNorm = normalizeText(pathPrefix);
  const { results } = await db
    .prepare(
      `SELECT d.folder AS folder, COUNT(*) AS count
       FROM documents d
       WHERE d.status = 'catalogued' ${exclusions.sql ? `AND ${exclusions.sql}` : ""}
         AND substr(d.object_key_norm, 1, ?) = ?
       GROUP BY d.folder
       ORDER BY d.folder
       LIMIT ?`,
    )
    .bind(...exclusions.params, prefixNorm.length, prefixNorm, limit + 1)
    .all();

  const rows = results || [];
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
  const rules = await loadExclusionRules(db);
  const exclusions = exclusionPredicate(rules, "d.object_key_norm");
  const { results } = await db
    .prepare(
      `SELECT t.id, t.name, t.name_norm, t.parent_id, t.color, t.description,
              (SELECT COUNT(*) FROM document_tags dt JOIN documents d ON d.id = dt.document_id
               WHERE dt.tag_id = t.id AND d.status = 'catalogued' ${exclusions.sql ? `AND ${exclusions.sql}` : ""}) AS document_count
       FROM tags t
       ORDER BY t.name_norm`,
    )
    .bind(...exclusions.params)
    .all();
  return (results || []).map(toTag);
}

function tagConflict(error) {
  if (/UNIQUE/i.test(String(error?.message))) {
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
    const parent = await db.prepare("SELECT id FROM tags WHERE id = ?").bind(parentId).first();
    if (!parent) throw new ValidationError("Parent tag does not exist");
  }

  try {
    const result = await db
      .prepare("INSERT INTO tags (name, name_norm, parent_id, color, description) VALUES (?, ?, ?, ?, ?)")
      .bind(name, normalizeText(name), parentId, color, description)
      .run();
    return { id: result.meta?.last_row_id ?? null, name, parentId, color, description };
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
  const existing = await db.prepare("SELECT id, name, parent_id FROM tags WHERE id = ?").bind(tagId).first();
  if (!existing) return null;

  const name = body.name === undefined ? existing.name : requireString(body.name, "name", { max: 80 });
  const parentId = body.parentId === undefined ? existing.parent_id : optionalId(body.parentId, "parentId");
  const color = body.color === undefined ? undefined : optionalString(body.color, "color", { max: 20 });
  const description = body.description === undefined ? undefined : optionalString(body.description, "description", { max: 500 });

  if (color && !/^#[0-9a-fA-F]{3,8}$/.test(color)) throw new ValidationError("color must be a hex colour");
  if (parentId !== null) {
    if (parentId === tagId) throw new ValidationError("A tag cannot be its own parent");
    const parent = await db.prepare("SELECT id FROM tags WHERE id = ?").bind(parentId).first();
    if (!parent) throw new ValidationError("Parent tag does not exist");
    const subtree = await tagSubtreeIds(db, tagId);
    if (subtree.has(parentId)) throw new ValidationError("That move would create a tag cycle");
  }

  const sets = ["name = ?", "name_norm = ?", "parent_id = ?", "updated_at = datetime('now')"];
  const params = [name, normalizeText(name), parentId];
  if (color !== undefined) {
    sets.push("color = ?");
    params.push(color);
  }
  if (description !== undefined) {
    sets.push("description = ?");
    params.push(description);
  }

  try {
    await db.prepare(`UPDATE tags SET ${sets.join(", ")} WHERE id = ?`).bind(...params, tagId).run();
  } catch (error) {
    throw tagConflict(error);
  }

  return toTag({ id: tagId, name, parent_id: parentId, color: color === undefined ? undefined : color, description });
}

/** Merges `id` into `intoId`, reparenting children and moving every link. */
export async function mergeTags(db, id, intoId) {
  const sourceId = requireId(id);
  const targetId = requireId(intoId, "intoId");
  if (sourceId === targetId) throw new ValidationError("A tag cannot be merged into itself");

  const source = await db.prepare("SELECT id FROM tags WHERE id = ?").bind(sourceId).first();
  const target = await db.prepare("SELECT id FROM tags WHERE id = ?").bind(targetId).first();
  if (!source || !target) throw new ValidationError("Both tags must exist");

  const subtree = await tagSubtreeIds(db, sourceId);
  if (subtree.has(targetId)) throw new ValidationError("Cannot merge a tag into one of its own descendants");

  await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO document_tags (document_id, tag_id)
         SELECT document_id, ? FROM document_tags WHERE tag_id = ?`,
      )
      .bind(targetId, sourceId),
    db.prepare("UPDATE tags SET parent_id = ?, updated_at = datetime('now') WHERE parent_id = ?").bind(targetId, sourceId),
    db.prepare("DELETE FROM tags WHERE id = ?").bind(sourceId),
  ]);

  return { merged: sourceId, into: targetId };
}

export async function deleteTag(db, id) {
  const tagId = requireId(id);
  const existing = await db.prepare("SELECT id FROM tags WHERE id = ?").bind(tagId).first();
  if (!existing) return false;
  // document_tags rows cascade; child tags fall back to the root (SET NULL).
  await db.prepare("DELETE FROM tags WHERE id = ?").bind(tagId).run();
  return true;
}

export async function setDocumentTags(db, id, tagIds) {
  const documentId = requireId(id);
  const ids = [...new Set((tagIds || []).map((value) => requireId(value, "tagId")))];
  if (ids.length > 50) throw new ValidationError("At most 50 tags per document");

  if (ids.length) {
    const { results } = await db
      .prepare("SELECT id FROM tags WHERE id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(ids))
      .all();
    if ((results || []).length !== ids.length) throw new ValidationError("One or more tags do not exist");
  }

  await db.batch([
    db.prepare("DELETE FROM document_tags WHERE document_id = ?").bind(documentId),
    db.prepare("INSERT INTO document_tags (document_id, tag_id) SELECT ?, value FROM json_each(?)").bind(documentId, JSON.stringify(ids)),
  ]);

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
  sets.push("updated_at = datetime('now')");
  await db.prepare(`UPDATE documents SET ${sets.join(", ")} WHERE id = ?`).bind(...params, documentId).run();

  return getDocument(db, documentId, { includeMissing: true, withNotes: true });
}

export function normalizeBulkIds(value) {
  if (!Array.isArray(value) || value.length === 0) throw new ValidationError("ids must be a non-empty array");
  const ids = [...new Set(value.map((id) => requireId(id, "id")))];
  if (ids.length > MAX_BULK_DOCUMENTS) throw new ValidationError(`At most ${MAX_BULK_DOCUMENTS} documents per bulk request`);
  return ids;
}

/**
 * Bulk metadata edit. Every effect is one statement over a JSON id array, so the
 * invocation never approaches the 50-query ceiling.
 */
export async function bulkUpdateDocuments(db, body, actor) {
  const ids = normalizeBulkIds(body.ids);
  // Bulk edits must respect exclusions too; silently narrow the set to visible
  // rows so a hand-built request cannot mutate or tag a hidden document.
  const rules = await loadExclusionRules(db);
  const exclusions = exclusionPredicate(rules, "object_key_norm");
  const { results: visibleRows } = await db
    .prepare(
      `SELECT id FROM documents WHERE id IN (SELECT value FROM json_each(?)) ${exclusions.sql ? `AND ${exclusions.sql}` : ""}`,
    )
    .bind(JSON.stringify(ids), ...exclusions.params)
    .all();
  const visibleIds = (visibleRows || []).map((row) => row.id);
  const docIds = JSON.stringify(visibleIds);
  const statements = [];
  const summary = { documents: visibleIds.length };

  if (body.addTagIds !== undefined) {
    const addIds = [...new Set((body.addTagIds || []).map((value) => requireId(value, "addTagIds")))];
    if (addIds.length > 20) throw new ValidationError("At most 20 tags may be added at once");
    if (addIds.length) {
      statements.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO document_tags (document_id, tag_id)
             SELECT docs.value, tags.value FROM json_each(?) AS docs, json_each(?) AS tags`,
          )
          .bind(docIds, JSON.stringify(addIds)),
      );
    }
    summary.addedTagIds = addIds;
  }

  if (body.removeTagIds !== undefined) {
    const removeIds = [...new Set((body.removeTagIds || []).map((value) => requireId(value, "removeTagIds")))];
    if (removeIds.length) {
      statements.push(
        db
          .prepare(
            "DELETE FROM document_tags WHERE tag_id IN (SELECT value FROM json_each(?)) AND document_id IN (SELECT value FROM json_each(?))",
          )
          .bind(JSON.stringify(removeIds), docIds),
      );
    }
    summary.removedTagIds = removeIds;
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

  if (sets.length) {
    sets.push("updated_by = ?");
    params.push(actor || null);
    sets.push("updated_at = datetime('now')");
    statements.push(
      db
        .prepare(`UPDATE documents SET ${sets.join(", ")} WHERE id IN (SELECT value FROM json_each(?))`)
        .bind(...params, docIds),
    );
  }

  if (statements.length) await db.batch(statements);
  return summary;
}

export async function listCorrespondents(db) {
  const rules = await loadExclusionRules(db);
  const exclusions = exclusionPredicate(rules, "d.object_key_norm");
  const statement = db.prepare(
    `SELECT c.id, c.name, (SELECT COUNT(*) FROM documents d WHERE d.correspondent_id = c.id AND d.status = 'catalogued' ${exclusions.sql ? `AND ${exclusions.sql}` : ""}) AS document_count
     FROM correspondents c ORDER BY c.name_norm`,
  );
  const { results } = await (exclusions.params.length ? statement.bind(...exclusions.params) : statement).all();
  return (results || []).map((row) => ({ id: row.id, name: row.name, documentCount: row.document_count }));
}

export async function createCorrespondent(db, body) {
  const name = requireString(body.name, "name", { max: 120 });
  try {
    const result = await db.prepare("INSERT INTO correspondents (name, name_norm) VALUES (?, ?)").bind(name, normalizeText(name)).run();
    return { id: result.meta?.last_row_id ?? null, name };
  } catch (error) {
    if (/UNIQUE/i.test(String(error?.message))) throw Object.assign(new Error("That correspondent already exists"), { status: 409 });
    throw error;
  }
}

export async function renameCorrespondent(db, id, body) {
  const correspondentId = requireId(id);
  const name = requireString(body.name, "name", { max: 120 });
  try {
    await db
      .prepare("UPDATE correspondents SET name = ?, name_norm = ?, updated_at = datetime('now') WHERE id = ?")
      .bind(name, normalizeText(name), correspondentId)
      .run();
    return { id: correspondentId, name };
  } catch (error) {
    if (/UNIQUE/i.test(String(error?.message))) throw Object.assign(new Error("That correspondent already exists"), { status: 409 });
    throw error;
  }
}

export async function deleteCorrespondent(db, id) {
  const correspondentId = requireId(id);
  await db.prepare("DELETE FROM correspondents WHERE id = ?").bind(correspondentId).run();
  return true;
}

export async function listDocumentTypes(db) {
  const rules = await loadExclusionRules(db);
  const exclusions = exclusionPredicate(rules, "d.object_key_norm");
  const statement = db.prepare(
    `SELECT t.id, t.name, (SELECT COUNT(*) FROM documents d WHERE d.document_type_id = t.id AND d.status = 'catalogued' ${exclusions.sql ? `AND ${exclusions.sql}` : ""}) AS document_count
     FROM document_types t ORDER BY t.name_norm`,
  );
  const { results } = await (exclusions.params.length ? statement.bind(...exclusions.params) : statement).all();
  return (results || []).map((row) => ({ id: row.id, name: row.name, documentCount: row.document_count }));
}

export async function createDocumentType(db, body) {
  const name = requireString(body.name, "name", { max: 120 });
  try {
    const result = await db.prepare("INSERT INTO document_types (name, name_norm) VALUES (?, ?)").bind(name, normalizeText(name)).run();
    return { id: result.meta?.last_row_id ?? null, name };
  } catch (error) {
    if (/UNIQUE/i.test(String(error?.message))) throw Object.assign(new Error("That document type already exists"), { status: 409 });
    throw error;
  }
}

export async function renameDocumentType(db, id, body) {
  const typeId = requireId(id);
  const name = requireString(body.name, "name", { max: 120 });
  try {
    await db
      .prepare("UPDATE document_types SET name = ?, name_norm = ?, updated_at = datetime('now') WHERE id = ?")
      .bind(name, normalizeText(name), typeId)
      .run();
    return { id: typeId, name };
  } catch (error) {
    if (/UNIQUE/i.test(String(error?.message))) throw Object.assign(new Error("That document type already exists"), { status: 409 });
    throw error;
  }
}

export async function deleteDocumentType(db, id) {
  const typeId = requireId(id);
  await db.prepare("DELETE FROM document_types WHERE id = ?").bind(typeId).run();
  return true;
}

export async function listNotes(db, documentId) {
  const id = requireId(documentId);
  const { results } = await db
    .prepare("SELECT id, body, created_by, created_at, updated_at FROM notes WHERE document_id = ? ORDER BY created_at DESC, id DESC LIMIT 200")
    .bind(id)
    .all();
  return (results || []).map((note) => ({
    id: note.id,
    body: note.body,
    createdBy: note.created_by ?? null,
    createdAt: note.created_at,
    updatedAt: note.updated_at,
  }));
}

export async function createNote(db, documentId, body, actor) {
  const id = requireId(documentId);
  const text = requireString(body.body, "body", { max: 8000 });
  const document = await db.prepare("SELECT id FROM documents WHERE id = ?").bind(id).first();
  if (!document) throw new ValidationError("Document does not exist");

  const result = await db
    .prepare("INSERT INTO notes (document_id, body, body_norm, created_by) VALUES (?, ?, ?, ?)")
    .bind(id, text, normalizeText(text), actor || null)
    .run();
  return { id: result.meta?.last_row_id ?? null, body: text, createdBy: actor || null };
}

async function noteIsVisible(db, noteId) {
  const row = await db
    .prepare("SELECT d.object_key FROM notes n JOIN documents d ON d.id = n.document_id WHERE n.id = ?")
    .bind(noteId)
    .first();
  if (!row) return false;
  return !isExcludedKey(await loadExclusionRules(db), row.object_key);
}

export async function updateNote(db, noteId, body) {
  const id = requireId(noteId);
  const text = requireString(body.body, "body", { max: 8000 });
  if (!(await noteIsVisible(db, id))) return null;
  await db
    .prepare("UPDATE notes SET body = ?, body_norm = ?, updated_at = datetime('now') WHERE id = ?")
    .bind(text, normalizeText(text), id)
    .run();
  return { id, body: text };
}

export async function deleteNote(db, noteId) {
  const id = requireId(noteId);
  if (!(await noteIsVisible(db, id))) return false;
  await db.prepare("DELETE FROM notes WHERE id = ?").bind(id).run();
  return true;
}

export async function listSavedSearches(db) {
  const { results } = await db
    .prepare("SELECT id, name, filter_json, created_at, updated_at FROM saved_searches ORDER BY name")
    .all();
  return (results || []).map((row) => {
    let filters = {};
    try {
      filters = JSON.parse(row.filter_json);
    } catch {
      filters = {};
    }
    return { id: row.id, name: row.name, filters, createdAt: row.created_at, updatedAt: row.updated_at };
  });
}

export async function createSavedSearch(db, body) {
  const name = requireString(body.name, "name", { max: 120 });
  const filters = parseFilters(body.filters || {}, { allowUnknown: false });
  const count = await db.prepare("SELECT COUNT(*) AS total FROM saved_searches").first();
  if ((count?.total ?? 0) >= 50) throw new ValidationError("At most 50 saved searches are supported");

  const result = await db
    .prepare("INSERT INTO saved_searches (name, filter_json) VALUES (?, ?)")
    .bind(name, JSON.stringify(filters))
    .run();
  return { id: result.meta?.last_row_id ?? null, name, filters };
}

export async function updateSavedSearch(db, id, body) {
  const searchId = requireId(id);
  const existing = await db.prepare("SELECT id, name, filter_json FROM saved_searches WHERE id = ?").bind(searchId).first();
  if (!existing) return null;

  const name = body.name === undefined ? existing.name : requireString(body.name, "name", { max: 120 });
  const filters = body.filters === undefined ? JSON.parse(existing.filter_json) : parseFilters(body.filters, { allowUnknown: false });

  await db
    .prepare("UPDATE saved_searches SET name = ?, filter_json = ?, updated_at = datetime('now') WHERE id = ?")
    .bind(name, JSON.stringify(filters), searchId)
    .run();
  return { id: searchId, name, filters };
}

export async function deleteSavedSearch(db, id) {
  const searchId = requireId(id);
  await db.prepare("DELETE FROM saved_searches WHERE id = ?").bind(searchId).run();
  return true;
}

export async function listExclusions(db) {
  return loadExclusionRules(db);
}

export async function createExclusion(db, body) {
  const kind = String(body.kind ?? "").trim();
  const pattern = String(body.pattern ?? "").trim();
  const note = optionalString(body.note, "note", { max: 200 });
  if (!["prefix", "segment", "suffix"].includes(kind)) throw new ValidationError("kind must be prefix, segment or suffix");
  if (!pattern) throw new ValidationError("pattern is required");
  if (pattern.includes("*")) throw new ValidationError("Patterns are literal; wildcards are not supported");

  const existing = await db.prepare("SELECT COUNT(*) AS total FROM exclusion_rules").first();
  if ((existing?.total ?? 0) >= MAX_RULES) throw new ValidationError(`At most ${MAX_RULES} exclusion rules are supported`);

  const patternNorm = normalizePattern(kind, pattern);
  try {
    const result = await db
      .prepare("INSERT INTO exclusion_rules (kind, pattern, pattern_norm, note) VALUES (?, ?, ?, ?)")
      .bind(kind, pattern, patternNorm, note)
      .run();
    return { id: result.meta?.last_row_id ?? null, kind, pattern, note };
  } catch (error) {
    if (/UNIQUE/i.test(String(error?.message))) throw Object.assign(new Error("That rule already exists"), { status: 409 });
    throw error;
  }
}

export async function deleteExclusion(db, id) {
  const ruleId = requireId(id);
  await db.prepare("DELETE FROM exclusion_rules WHERE id = ?").bind(ruleId).run();
  return true;
}

export async function catalogStats(db, { sizeBytes = null } = {}) {
  const rules = await loadExclusionRules(db);
  const exclusions = exclusionPredicate(rules, "d.object_key_norm");
  const guard = exclusions.sql ? ` AND ${exclusions.sql}` : "";

  const [counts, byExtension, byStatus, tags, correspondents, types, notes, searches, sync] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(d.size_bytes), 0) AS bytes FROM documents d WHERE d.status = 'catalogued'${guard}`).bind(...exclusions.params).all(),
    db
      .prepare(
        `SELECT d.extension AS extension, COUNT(*) AS count, COALESCE(SUM(d.size_bytes), 0) AS bytes
         FROM documents d WHERE d.status = 'catalogued'${guard}
         GROUP BY d.extension ORDER BY count DESC LIMIT 40`,
      )
      .bind(...exclusions.params)
      .all(),
    db.prepare(`SELECT d.status AS status, COUNT(*) AS count FROM documents d WHERE 1 = 1${guard} GROUP BY d.status`).bind(...exclusions.params).all(),
    db.prepare("SELECT COUNT(*) AS total FROM tags").all(),
    db.prepare("SELECT COUNT(*) AS total FROM correspondents").all(),
    db.prepare("SELECT COUNT(*) AS total FROM document_types").all(),
    db.prepare("SELECT COUNT(*) AS total FROM notes").all(),
    db.prepare("SELECT COUNT(*) AS total FROM saved_searches").all(),
    db.prepare("SELECT * FROM sync_state WHERE id = 1").first(),
  ]);

  const missing = (byStatus.results || []).find((row) => row.status === "missing")?.count ?? 0;

  return {
    documents: {
      total: counts.results?.[0]?.total ?? 0,
      totalBytes: counts.results?.[0]?.bytes ?? 0,
      missing,
      byExtension: (byExtension.results || []).map((row) => ({
        extension: row.extension || "",
        count: row.count,
        bytes: row.bytes,
      })),
    },
    taxonomy: {
      tags: tags.results?.[0]?.total ?? 0,
      correspondents: correspondents.results?.[0]?.total ?? 0,
      documentTypes: types.results?.[0]?.total ?? 0,
      notes: notes.results?.[0]?.total ?? 0,
      savedSearches: searches.results?.[0]?.total ?? 0,
      exclusionRules: rules.length,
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
  const rules = await loadExclusionRules(db);
  const exclusions = exclusionPredicate(rules, "d.object_key_norm");
  const guard = exclusions.sql ? ` AND ${exclusions.sql}` : "";
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS total FROM documents d
       WHERE d.status = 'catalogued'${guard}
         AND (d.reviewed_at IS NULL OR d.correspondent_id IS NULL OR d.document_type_id IS NULL
              OR NOT EXISTS (SELECT 1 FROM document_tags dt WHERE dt.document_id = d.id))`,
    )
    .bind(...exclusions.params)
    .first();
  return row?.total ?? 0;
}

