// Catalog synchronisation with the bucket.
//
// One invocation advances exactly one ListObjectsV2 page and returns. The cursor
// lives in D1, so a sync that spans several requests (the archive needs six)
// resumes where it stopped, and a browser tab closing mid-sync loses nothing.
//
// Change detection: an object is written on every pass it is seen, because the
// generation counter is what lets a completed pass recognise rows the bucket no
// longer contains. That is ~5.9k row writes for the whole archive against a
// 100k/day allowance; the metadata columns themselves only change when the
// ETag, size or last-modified value does.
//
// Excluded keys are never inserted. Only a count of skipped objects is stored,
// so a hidden prefix cannot be reconstructed from the catalog.

import { LIST_PAGE_SIZE, SubrequestBudget } from "./s3.mjs";
import { isExcludedKey, normalizePattern } from "./exclusions.mjs";
import { extensionOf, folderOf, mimeFor } from "./normalize.mjs";
import { normalizeText } from "./filters.mjs";

export const UPSERT_CHUNK = 250;
export const MAX_SYNC_RESTARTS_PER_INVOCATION = 1;

// SQLite (and therefore D1) has no `ON CONFLICT` clause on `INSERT ... SELECT`,
// so a batch is two statements: insert the unseen keys, then refresh every row
// in the batch. Both statements read the same JSON array, which keeps the whole
// page at two queries per 250 objects instead of one per object.
const INSERT_SQL = `INSERT OR IGNORE INTO documents (
    bucket, object_key, filename, filename_norm, object_key_norm, folder,
    mime_type, extension, size_bytes, etag, s3_last_modified,
    first_seen_at, last_seen_at, generation, status
  )
  SELECT ?, json_extract(value, '$.k'), json_extract(value, '$.f'), json_extract(value, '$.fn'),
         json_extract(value, '$.on'), json_extract(value, '$.d'), json_extract(value, '$.m'),
         json_extract(value, '$.x'), json_extract(value, '$.s'), json_extract(value, '$.e'),
         json_extract(value, '$.lm'), ?, ?, ?, 'catalogued'
  FROM json_each(?)`;

const UPDATE_SQL = `UPDATE documents AS d SET
    filename = json_extract(j.value, '$.f'),
    filename_norm = json_extract(j.value, '$.fn'),
    object_key_norm = json_extract(j.value, '$.on'),
    folder = json_extract(j.value, '$.d'),
    mime_type = json_extract(j.value, '$.m'),
    extension = json_extract(j.value, '$.x'),
    size_bytes = json_extract(j.value, '$.s'),
    etag = json_extract(j.value, '$.e'),
    s3_last_modified = json_extract(j.value, '$.lm'),
    last_seen_at = ?,
    generation = ?,
    status = 'catalogued',
    updated_at = datetime('now')
  FROM json_each(?) AS j
  WHERE d.bucket = ? AND d.object_key = json_extract(j.value, '$.k')`;

export async function loadSyncRow(db) {
  return db.prepare("SELECT * FROM sync_state WHERE id = 1").first();
}

export function syncView(row) {
  if (!row) return null;
  return {
    status: row.status,
    cursor: row.cursor,
    generation: row.generation,
    objectsSeen: row.objects_seen,
    objectsExcluded: row.objects_excluded,
    objectsInserted: row.objects_inserted,
    objectsUpdated: row.objects_updated,
    objectsMissing: row.objects_missing,
    pagesCompleted: row.pages_completed,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    error: row.error,
    databaseSizeBytes: row.db_size_bytes,
  };
}

function objectForRow(object) {
  return {
    k: object.key,
    f: object.key.split("/").pop() || object.key,
    fn: normalizeText(object.key.split("/").pop() || object.key),
    on: normalizeText(object.key),
    d: folderOf(object.key),
    m: mimeFor(object.key),
    x: extensionOf(object.key),
    s: object.size,
    e: object.etag,
    lm: object.lastModified,
  };
}

function rowsFor(objects) {
  return objects.map((object) => objectForRow(object));
}

function chunk(items, size) {
  const out = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}

/**
 * Advances the sync by one page.
 *
 * `restart` starts a new generation immediately instead of continuing the
 * current cursor. A completed pass leaves `cursor` null so the next call starts
 * a fresh generation on its own.
 */
export async function advanceSync({ db, s3, now = () => new Date().toISOString(), restart = false, budget = new SubrequestBudget() } = {}) {
  const state = await loadSyncRow(db);
  if (!state) throw new Error("sync_state row is missing; apply the migrations");

  const startingNewPass = restart || state.status !== "running";
  const generation = startingNewPass ? state.generation + 1 : state.generation;
  const startedAt = startingNewPass ? now() : state.started_at;
  const cursor = startingNewPass ? null : state.cursor;

  if (startingNewPass) {
    await db
      .prepare(
        `UPDATE sync_state SET status = 'running', cursor = NULL, generation = ?, started_at = ?,
           finished_at = NULL, error = NULL, objects_seen = 0, objects_excluded = 0,
           objects_inserted = 0, objects_updated = 0, objects_missing = 0, pages_completed = 0
         WHERE id = 1`,
      )
      .bind(generation, startedAt)
      .run();
  }

  s3.budget = budget;
  const page = await s3.listPage({ continuationToken: cursor, maxKeys: LIST_PAGE_SIZE });

  const rules = await db.prepare("SELECT kind, pattern, pattern_norm FROM exclusion_rules ORDER BY id").all();
  const exclusionRules = (rules.results || []).map((rule) => ({
    kind: rule.kind,
    pattern: rule.pattern,
    pattern_norm: rule.pattern_norm || normalizePattern(rule.kind, rule.pattern),
  }));

  const included = [];
  let excluded = 0;
  for (const object of page.objects) {
    if (isExcludedKey(exclusionRules, object.key)) {
      excluded += 1;
      continue;
    }
    included.push(object);
  }

  const seenAt = now();
  let inserted = 0;
  let updated = 0;
  let databaseSizeBytes = null;

  for (const batch of chunk(rowsFor(included), UPSERT_CHUNK)) {
    const json = JSON.stringify(batch);

    // One extra indexed lookup per batch tells inserted rows from updated ones,
    // so the status line reports what actually happened rather than a guess.
    const existing = await db
      .prepare("SELECT object_key FROM documents WHERE bucket = ? AND object_key IN (SELECT json_extract(value, '$.k') FROM json_each(?))")
      .bind(page.bucket, json)
      .all();
    const existingCount = (existing.results || []).length;

    await db.prepare(INSERT_SQL).bind(page.bucket, seenAt, seenAt, generation, json).run();
    const result = await db.prepare(UPDATE_SQL).bind(seenAt, generation, json, page.bucket).run();
    databaseSizeBytes = result.meta?.size_after ?? databaseSizeBytes;

    inserted += Math.max(0, batch.length - existingCount);
    updated += Math.min(batch.length, existingCount);
  }

  let missing = 0;
  if (!page.isTruncated) {
    const result = await db
      .prepare(
        `UPDATE documents SET status = 'missing', updated_at = datetime('now')
         WHERE bucket = ? AND status = 'catalogued' AND generation <> ?`,
      )
      .bind(page.bucket, generation)
      .run();
    missing = result.meta?.changes ?? 0;
    databaseSizeBytes = result.meta?.size_after ?? databaseSizeBytes;
  }

  const status = page.isTruncated ? "running" : "completed";
  const finishedAt = page.isTruncated ? null : now();

  const stateResult = await db
    .prepare(
      `UPDATE sync_state SET
         status = ?, cursor = ?, objects_seen = objects_seen + ?, objects_excluded = objects_excluded + ?,
         objects_inserted = objects_inserted + ?, objects_updated = objects_updated + ?,
         objects_missing = objects_missing + ?, pages_completed = pages_completed + 1,
         finished_at = ?, db_size_bytes = COALESCE(?, db_size_bytes)
       WHERE id = 1`,
    )
    .bind(
      status,
      page.nextToken,
      page.objects.length,
      excluded,
      inserted,
      updated,
      missing,
      finishedAt,
      databaseSizeBytes,
    )
    .run();

  const row = await loadSyncRow(db);
  return {
    sync: syncView(row),
    page: {
      objects: page.objects.length,
      excluded,
      inserted,
      updated,
      missing,
      isTruncated: page.isTruncated,
      hasMore: page.isTruncated,
      nextToken: page.nextToken,
      finished: !page.isTruncated,
    },
    databaseSizeBytes: stateResult.meta?.size_after ?? databaseSizeBytes,
  };
}

/** Records a failed pass without leaking keys, signed URLs or credentials. */
export async function failSync(db, error, now = () => new Date().toISOString()) {
  const reason = `${String(error?.name || "Error").slice(0, 60)}: ${String(error?.message || "").slice(0, 160)}`.replace(
    /X-Amz-[A-Za-z]+=[^&\s]+/g,
    "X-Amz-<redacted>",
  );
  await db
    .prepare("UPDATE sync_state SET status = 'failed', error = ?, finished_at = ? WHERE id = 1")
    .bind(reason, now())
    .run();
  return loadSyncRow(db);
}
