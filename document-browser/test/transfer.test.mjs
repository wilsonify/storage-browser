// Drills the cutover and rollback transfer paths against real engines:
// node:sqlite running the archived D1 schema, and PostgreSQL (PGlite) running
// migrations/postgres. Nothing here is a mock of the transfer logic.
//
// The fixtures deliberately include the cases that silently break naive
// migrations: a tag whose parent appears later, a note with an apostrophe and a
// newline, a NULL timestamp next to a non-NULL one, a saved search whose JSON
// key order differs, and a document hidden by an exclusion rule.

import test from "node:test";
import assert from "node:assert/strict";

import { createTestDatabase } from "./helpers.mjs";
import { sqliteD1 } from "../scripts/lib/d1.mjs";
import {
  compareSummaries,
  dumpFromParsed,
  exportD1,
  exportPg,
  foreignKeyOrphans,
  importD1,
  importPg,
  parseD1Export,
  summarise,
  toD1Sql,
} from "../scripts/lib/transfer.mjs";

function fixture() {
  const d1 = sqliteD1(":memory:");
  d1.exec(`
    INSERT INTO correspondents (id, name, name_norm, created_at, updated_at)
      VALUES (7, 'O''Brien Bank', 'o''brien bank', '2026-01-02 03:04:05', '2026-01-02 03:04:05');
    INSERT INTO document_types (id, name, name_norm) VALUES (4, 'Statement', 'statement');

    -- Tag 2 was re-parented onto tag 3, which has a larger id, so an id-ordered
    -- export lists the child before its parent: the importer must attach
    -- parents in a second pass rather than rely on file order.
    INSERT INTO tags (id, name, name_norm, parent_id) VALUES (2, 'tax', 'tax', NULL);
    INSERT INTO tags (id, name, name_norm, parent_id, color) VALUES (1, 'finance', 'finance', NULL, '#abcdef');
    INSERT INTO tags (id, name, name_norm, parent_id) VALUES (3, 'school', 'school', NULL);
    UPDATE tags SET parent_id = 3 WHERE id = 2;

    INSERT INTO documents (id, bucket, object_key, filename, filename_norm, object_key_norm, folder, mime_type, extension,
        size_bytes, etag, s3_last_modified, doc_date, correspondent_id, document_type_id, status, reviewed_at,
        generation, first_seen_at, last_seen_at, updated_by)
      VALUES (5, 'bucket', 'School/a.pdf', 'a.pdf', 'a.pdf', 'school/a.pdf', 'School/', 'application/pdf', 'pdf',
        1200, '"etag-a"', NULL, '2025-03-04', 7, 4, 'catalogued', NULL, 3,
        '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', 'user-1');
    INSERT INTO documents (id, bucket, object_key, filename, filename_norm, object_key_norm, folder, mime_type, extension,
        size_bytes, etag, s3_last_modified, doc_date, status, generation, first_seen_at, last_seen_at)
      VALUES (8, 'bucket', 'keys/id_rsa', 'id_rsa', 'id_rsa', 'keys/id_rsa', 'keys/', 'text/plain', '',
        99, '"etag-b"', '2026-02-03T04:05:06Z', NULL, 'catalogued', 0,
        '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');

    INSERT INTO document_tags (document_id, tag_id, created_at) VALUES (5, 2, '2026-01-01 00:00:00');
    INSERT INTO notes (id, document_id, body, body_norm, created_by)
      VALUES (2, 5, 'O''Brien said "hello"' || char(10) || 'second line', 'o''brien said "hello" second line', 'user-1');

    INSERT INTO saved_searches (id, name, filter_json) VALUES (1, 'PDFs', '{"extensions":["pdf"],"folder":"School/"}');
    UPDATE sync_state SET status = 'completed', cursor = 'School/z.pdf', generation = 3,
      objects_seen = 42, objects_excluded = 2, objects_inserted = 40, objects_updated = 1,
      objects_missing = 0, pages_completed = 4, started_at = '2026-01-01 00:00:00',
      finished_at = '2026-01-01 00:01:00', db_size_bytes = 4096 WHERE id = 1;
  `);
  return d1;
}

test("D1 → PostgreSQL → D1 preserves every value by digest", async () => {
  const source = fixture();
  const d1Dump = await exportD1(source);
  assert.deepEqual(d1Dump.tables.documents.map((row) => row[0]), [5, 8], "rows are exported in id order");
  assert.equal(d1Dump.tables.notes[0][2], 'O\'Brien said "hello"\nsecond line');

  const { db } = await createTestDatabase();
  await importPg(db, d1Dump);

  const flagged = await db.one("SELECT is_excluded FROM documents WHERE id = 8");
  assert.equal(flagged.is_excluded, true, "the import recomputes is_excluded from the rules");
  const visible = await db.one("SELECT is_excluded FROM documents WHERE id = 5");
  assert.equal(visible.is_excluded, false);
  const mismatches = await db.one(
    "SELECT count(*)::int AS total FROM documents WHERE is_excluded IS DISTINCT FROM document_key_is_excluded(object_key_norm)",
  );
  assert.equal(mismatches.total, 0);
  assert.deepEqual(await foreignKeyOrphans(db), {
    documents_correspondent: 0,
    documents_type: 0,
    document_tags_document: 0,
    document_tags_tag: 0,
    notes_document: 0,
    tags_parent: 0,
  });

  const pgDump = await exportPg(db);
  const forward = compareSummaries(summarise(d1Dump), summarise(pgDump));
  assert.deepEqual(forward, [], "the PostgreSQL copy matches the D1 export");

  const parent = await db.one("SELECT parent_id FROM tags WHERE id = 2");
  assert.equal(parent.parent_id, 3, "a parent that appeared later is attached");

  // Sequences must continue past migrated ids, not restart at 1.
  const next = await db.one(
    "INSERT INTO documents (bucket, object_key, filename, filename_norm, object_key_norm, mime_type, size_bytes, etag, first_seen_at, last_seen_at) VALUES ('bucket', 'new.pdf', 'new.pdf', 'new.pdf', 'new.pdf', 'application/pdf', 1, 'e', now(), now()) RETURNING id",
  );
  assert.ok(next.id > 8, `new id ${next.id} must be above the imported maximum`);

  const target = sqliteD1(":memory:");
  await importD1(target, pgDump);
  const back = await exportD1(target);
  const rollback = compareSummaries(summarise(d1Dump), summarise(back));
  assert.deepEqual(rollback, [], "the rollback replay reproduces the original D1 dump");

  const nextD1 = target.all(
    "INSERT INTO documents (bucket, object_key, filename, filename_norm, object_key_norm, mime_type, size_bytes, etag, first_seen_at, last_seen_at) VALUES ('bucket', 'new.pdf', 'new.pdf', 'new.pdf', 'new.pdf', 'application/pdf', 1, 'e', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z') RETURNING id",
  );
  assert.ok(nextD1[0].id > 8, `D1 AUTOINCREMENT must continue above the imported maximum (got ${nextD1[0].id})`);

  source.close();
  target.close();
});

test("a re-import replaces instead of duplicating", async () => {
  const source = fixture();
  const dump = await exportD1(source);
  const { db } = await createTestDatabase();
  await importPg(db, dump);
  dump.tables.tags.push([9, "later", "later", null, null, null, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"]);
  await importPg(db, dump);
  assert.equal((await db.one("SELECT count(*)::int AS total FROM tags")).total, 4);
  assert.equal((await db.one("SELECT count(*)::int AS total FROM documents")).total, 2);
  source.close();
});

test("the wrangler d1 export format parses into the same dump", async () => {
  const source = fixture();
  const dump = await exportD1(source);
  const parsed = parseD1Export(toD1Sql(dump));
  const reparsed = dumpFromParsed(parsed);
  assert.deepEqual(compareSummaries(summarise(dump), summarise(reparsed)), []);

  const quoted = parseD1Export(
    `INSERT INTO "documents" VALUES(1,'b','k','f','f','k','','m','',10,'e',NULL,NULL,NULL,NULL,'catalogued',NULL,0,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');\n`,
  );
  assert.equal(quoted.documents.rows.length, 1);
  assert.equal(quoted.documents.rows[0][2], "k");
  source.close();
});
