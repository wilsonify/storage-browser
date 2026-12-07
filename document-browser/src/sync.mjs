// Catalogue synchronisation with the bucket.
//
// One invocation advances exactly one ListObjectsV2 page and returns. The cursor
// lives in the database, so a sync that spans many requests (the archive is 24
// pages at 250 objects) resumes where it stopped, and closing the tab loses nothing.
//
// Change detection: an object is written on every pass it is seen, because the
// generation counter is what lets a completed pass recognise rows the bucket no
// longer contains. PostgreSQL treats that as ordinary row churn; there is no row
// write quota to exhaust.
//
// Excluded keys are never inserted. Only a count of skipped objects is stored,
// so a hidden prefix cannot be reconstructed from the catalog.
//
// Inserted/updated counters come from an explicit indexed count of the chunk's
// keys before the upsert, not from PostgreSQL system columns: correctness must
// not depend on `xmax`.

import { LIST_PAGE_SIZE, SubrequestBudget } from "./s3.mjs";
import { isExcludedKey, normalizePattern } from "./exclusions.mjs";
import { extensionOf, folderOf, mimeFor } from "./normalize.mjs";
import { normalizeText } from "./filters.mjs";

export const UPSERT_CHUNK = 250;
export const MAX_SYNC_RESTARTS_PER_INVOCATION = 1;

// One statement per chunk. `first_seen_at` is deliberately left alone on
// conflict: it records when the row first entered the catalogue.
const UPSERT_SQL = `INSERT INTO documents (
    bucket, object_key, filename, filename_norm, object_key_norm, folder,
    mime_type, extension, size_bytes, etag, s3_last_modified,
    first_seen_at, last_seen_at, generation, status, is_excluded
  )
  SELECT ?, v.k, v.f, v.fn, v.key_norm, v.d, v.m, v.x, v.s, v.e, v.lm,
         ?, ?, ?, 'catalogued', document_key_is_excluded(v.key_norm)
    FROM unnest(?::text[], ?::text[], ?::text[], ?::text[], ?::text[], ?::text[], ?::text[], ?::bigint[], ?::text[], ?::timestamptz[])
      AS v(k, f, fn, key_norm, d, m, x, s, e, lm)
  ON CONFLICT (bucket, object_key) DO UPDATE SET
    filename = excluded.filename,
    filename_norm = excluded.filename_norm,
    object_key_norm = excluded.object_key_norm,
    folder = excluded.folder,
    mime_type = excluded.mime_type,
    extension = excluded.extension,
    size_bytes = excluded.size_bytes,
    etag = excluded.etag,
    s3_last_modified = excluded.s3_last_modified,
    last_seen_at = excluded.last_seen_at,
    generation = excluded.generation,
    status = 'catalogued',
    is_excluded = excluded.is_excluded,
    updated_at = now()`;

function iso(value) {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

export async function loadSyncRow(db) {
  return db.one("SELECT * FROM sync_state WHERE id = 1");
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
    startedAt: iso(row.started_at),
    finishedAt: iso(row.finished_at),
    error: row.error,
    databaseSizeBytes: row.db_size_bytes,
  };
}

function objectForRow(object) {
  const filename = object.key.split("/").pop() || object.key;
  return {
    k: object.key,
    f: filename,
    fn: normalizeText(filename),
    on: normalizeText(object.key),
    d: folderOf(object.key),
    m: mimeFor(object.key),
    x: extensionOf(object.key),
    s: object.size,
    e: object.etag,
    lm: object.lastModified,
  };
}

function columnsFor(rows) {
  const columns = { k: [], f: [], fn: [], on: [], d: [], m: [], x: [], s: [], e: [], lm: [] };
  for (const row of rows) {
    for (const key of Object.keys(columns)) columns[key].push(row[key]);
  }
  return columns;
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
  const startedAt = startingNewPass ? now() : iso(state.started_at);
  const cursor = startingNewPass ? null : state.cursor;

  if (startingNewPass) {
    await db.query(
      `UPDATE sync_state SET status = 'running', cursor = NULL, generation = ?, started_at = ?,
         finished_at = NULL, error = NULL, objects_seen = 0, objects_excluded = 0,
         objects_inserted = 0, objects_updated = 0, objects_missing = 0, pages_completed = 0
       WHERE id = 1`,
      [generation, startedAt],
    );
  }

  s3.budget = budget;
  const page = await s3.listPage({ continuationToken: cursor, maxKeys: LIST_PAGE_SIZE });

  const rules = await db.many("SELECT kind, pattern, pattern_norm FROM exclusion_rules ORDER BY id");
  const exclusionRules = rules.map((rule) => ({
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

  for (const batch of chunk(included.map(objectForRow), UPSERT_CHUNK)) {
    const columns = columnsFor(batch);

    // One indexed lookup per chunk keeps the inserted/updated counters honest
    // without relying on an internal system column.
    const existing = await db.one("SELECT COUNT(*)::int AS count FROM documents WHERE bucket = ? AND object_key = any(?::text[])", [
      page.bucket,
      columns.k,
    ]);
    const existingCount = existing?.count ?? 0;

    await db.query(UPSERT_SQL, [
      page.bucket,
      seenAt,
      seenAt,
      generation,
      columns.k,
      columns.f,
      columns.fn,
      columns.on,
      columns.d,
      columns.m,
      columns.x,
      columns.s,
      columns.e,
      columns.lm,
    ]);

    inserted += Math.max(0, batch.length - existingCount);
    updated += Math.min(batch.length, existingCount);
  }

  let missing = 0;
  let databaseSizeBytes = null;

  if (!page.isTruncated) {
    // An empty first page is treated as suspect rather than authoritative: a
    // listing hiccup must never mark the whole catalogue missing. A pass that
    // has seen objects (now or earlier in the same generation) may retire rows.
    // A restart resets the counters in the database, so the stale in-memory
    // `state` must not be used here: otherwise an empty restart would treat the
    // previous pass's count as its own and retire the whole catalogue.
    const seenBeforeThisPage = startingNewPass ? 0 : (state.objects_seen ?? 0);
    const passSawObjects = seenBeforeThisPage > 0 || page.objects.length > 0;
    if (passSawObjects) {
      const result = await db.query(
        `UPDATE documents SET status = 'missing', updated_at = now()
          WHERE bucket = ? AND status = 'catalogued' AND generation <> ?`,
        [page.bucket, generation],
      );
      missing = result.rowCount;
    }
    try {
      const sized = await db.one("SELECT pg_database_size(current_database())::bigint AS size");
      databaseSizeBytes = sized?.size ?? null;
    } catch {
      databaseSizeBytes = null;
    }
  }

  const status = page.isTruncated ? "running" : "completed";
  const finishedAt = page.isTruncated ? null : now();

  await db.query(
    `UPDATE sync_state SET
       status = ?, cursor = ?, objects_seen = objects_seen + ?, objects_excluded = objects_excluded + ?,
       objects_inserted = objects_inserted + ?, objects_updated = objects_updated + ?,
       objects_missing = objects_missing + ?, pages_completed = pages_completed + 1,
       finished_at = ?, db_size_bytes = COALESCE(?, db_size_bytes)
     WHERE id = 1`,
    [status, page.nextToken, page.objects.length, excluded, inserted, updated, missing, finishedAt, databaseSizeBytes],
  );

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
    databaseSizeBytes: databaseSizeBytes ?? row?.db_size_bytes ?? null,
  };
}

/** Records a failed pass without leaking keys, signed URLs or credentials. */
export async function failSync(db, error, now = () => new Date().toISOString()) {
  const reason = `${String(error?.name || "Error").slice(0, 60)}: ${String(error?.message || "").slice(0, 160)}`.replace(
    /X-Amz-[A-Za-z]+=[^&\s]+/g,
    "X-Amz-<redacted>",
  );
  await db.query("UPDATE sync_state SET status = 'failed', error = ?, finished_at = ? WHERE id = 1", [reason, now()]);
  return loadSyncRow(db);
}
