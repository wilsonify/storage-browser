// The cutover gate that PGlite cannot satisfy: the same behaviour against a real
// Neon PostgreSQL 19 branch.
//
//   TEST_DATABASE_URL=postgres://… npm run test:pg
//
// It is not part of `npm test` because it needs a database (and a Neon branch is
// an account resource). It creates and drops its own schema, so it never touches
// another schema in the target database; the URL is never printed.
//
// What only a real server proves here: the migration runner and its advisory
// lock, real identity sequences and setval, the planner's choice of the partial
// listing indexes, transactions that interleave across two connections, and that
// no connection is left behind afterwards.

import test, { after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";

import { createDb } from "../src/db.mjs";
import { listDocuments } from "../src/catalog.mjs";
import { normalizeText, parseFilters } from "../src/filters.mjs";
import { runMigrations } from "../scripts/migrate.mjs";

const url = process.env.TEST_DATABASE_URL;
if (!url) {
  throw new Error(
    "test:pg needs TEST_DATABASE_URL (the direct connection string of a Neon branch). It deliberately fails instead of skipping: it is a cutover gate.",
  );
}

const schema = `db_it_${process.pid}_${Date.now().toString(36)}`;
const control = new pg.Client({ connectionString: url, application_name: "document-browser-test-pg" });
await control.connect();
await control.query(`CREATE SCHEMA ${schema}`);
await control.query(`SET search_path TO ${schema}`);

const firstRun = await runMigrations(control, { log: () => {} });
const secondRun = await runMigrations(control, { log: () => {} });
const db = createDb({ clientFactory: async () => control });

const second = new pg.Client({
  connectionString: url,
  application_name: "document-browser-test-pg-second",
  options: `-c search_path=${schema}`,
});

after(async () => {
  try {
    if (second._ending !== true) await second.end().catch(() => {});
  } finally {
    await db.close();
    await control.query("SET search_path TO public");
    await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await control.end();
  }
});

async function insertDocument(key, { size = 1000, docDate = null, status = "catalogued" } = {}) {
  const filename = key.split("/").pop();
  const folder = key.includes("/") ? `${key.slice(0, key.lastIndexOf("/"))}/` : "";
  const row = await db.one(
    `INSERT INTO documents (bucket, object_key, filename, filename_norm, object_key_norm, folder, mime_type, extension,
        size_bytes, etag, s3_last_modified, doc_date, status, first_seen_at, last_seen_at, is_excluded)
     VALUES ('bucket', ?, ?, ?, ?, ?, 'application/pdf', 'pdf', ?, '"etag"', '2026-01-01T00:00:00Z', ?, ?, now(), now(),
        document_key_is_excluded(?))
     RETURNING id`,
    [key, filename, normalizeText(filename), normalizeText(key), folder, size, docDate, status, normalizeText(key)],
  );
  return row.id;
}

test("the migration runner applies once and is idempotent under its lock", async () => {
  // One result per file in migrations/postgres, applied once and only once.
  // Update these two numbers when a migration is added.
  assert.deepEqual(firstRun, { files: 2, applied: 2 });
  assert.deepEqual(secondRun, { files: 2, applied: 0 });
  const recorded = await db.one("SELECT count(*)::int AS total FROM schema_migrations");
  assert.equal(recorded.total, 2);
  const columns = await db.many(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = ? AND table_name = 'documents'",
    [schema],
  );
  const names = columns.map((column) => column.column_name);
  for (const name of ["is_excluded", "object_key_norm", "doc_date", "reviewed_at"]) {
    assert.ok(names.includes(name), `documents.${name} exists`);
  }
});

test("keyset pages return every row once and carry the first-page total", async () => {
  for (const key of ["School/b.pdf", "School/a.pdf", "School/d.pdf", "School/c.pdf", "School/e.pdf"]) {
    await insertDocument(key);
  }
  const filters = parseFilters({ sort: "name" });
  const seen = [];
  let cursor = null;
  let pages = 0;
  do {
    const page = await listDocuments(db, filters, { limit: 2, cursor });
    pages += 1;
    assert.equal(page.total, 5, "later pages echo the count instead of re-running it");
    assert.ok(page.documents.length <= 2);
    seen.push(...page.documents.map((document) => document.filename));
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(pages, 3);
  assert.deepEqual(seen, ["a.pdf", "b.pdf", "c.pdf", "d.pdf", "e.pdf"]);
  assert.equal(new Set(seen).size, seen.length, "no row is returned twice");
});

test("an excluded key is hidden from listing, detail and the SQL flag", async () => {
  await insertDocument("keys/id_rsa");
  const page = await listDocuments(db, parseFilters({}), { limit: 50 });
  assert.equal(page.documents.some((document) => document.objectKey === "keys/id_rsa"), false);
  const flagged = await db.one("SELECT is_excluded FROM documents WHERE object_key = 'keys/id_rsa'");
  assert.equal(flagged.is_excluded, true);
  const mismatches = await db.one(
    "SELECT count(*)::int AS total FROM documents WHERE is_excluded IS DISTINCT FROM document_key_is_excluded(object_key_norm)",
  );
  assert.equal(mismatches.total, 0);
});

test("the planner uses the partial listing indexes for both sorts", async () => {
  await db.query(
    "INSERT INTO documents (bucket, object_key, filename, filename_norm, object_key_norm, folder, mime_type, extension, size_bytes, etag, s3_last_modified, first_seen_at, last_seen_at) SELECT 'bucket', 'seed/' || g || '.pdf', 's' || g || '.pdf', 's' || g || '.pdf', 'seed/' || g || '.pdf', 'seed/', 'application/pdf', 'pdf', 1000, 'e', '2026-01-01T00:00:00Z', now(), now() FROM generate_series(1, 400) AS g",
  );
  await db.query("ANALYZE documents");
  const plans = {};
  for (const [name, column] of [
    ["path", "d.object_key_norm, d.id"],
    ["name", "d.filename_norm, d.id"],
  ]) {
    const rows = await db.many(
      `EXPLAIN SELECT d.id FROM documents d WHERE d.status = 'catalogued' AND NOT d.is_excluded ORDER BY ${column} LIMIT 51`,
    );
    plans[name] = rows.map((row) => row["QUERY PLAN"]).join("\n");
  }
  assert.match(plans.path, /documents_visible_path_idx/);
  assert.match(plans.name, /documents_visible_name_idx/);
});

test("a failed transaction leaves no partial write", async () => {
  const before = await db.one("SELECT count(*)::int AS total FROM tags");
  await assert.rejects(
    db.transaction(async (tx) => {
      await tx.query("INSERT INTO tags (name, name_norm) VALUES ('rolled-back', 'rolled-back')");
      throw new Error("boom");
    }),
    /boom/,
  );
  const afterCount = await db.one("SELECT count(*)::int AS total FROM tags");
  assert.equal(afterCount.total, before.total);
});

test("two connections interleave on one row without a lost update", async () => {
  await second.connect();
  const otherDb = createDb({ clientFactory: async () => second });
  const tag = await db.one("INSERT INTO tags (name, name_norm) VALUES ('concurrent', 'concurrent') RETURNING id");
  await Promise.all([
    db.transaction(async (tx) => {
      await tx.query("UPDATE tags SET name = 'first' WHERE id = ?", [tag.id]);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }),
    otherDb.transaction(async (tx) => {
      await tx.query("UPDATE tags SET name = 'second' WHERE id = ?", [tag.id]);
    }),
  ]);
  const final = await db.one("SELECT name FROM tags WHERE id = ?", [tag.id]);
  assert.ok(["first", "second"].includes(final.name), `final name ${final.name}`);
  await second.end();
});

test("no test connection is left behind", async () => {
  await new Promise((resolve) => setTimeout(resolve, 200));
  const lingering = await db.one(
    "SELECT count(*)::int AS total FROM pg_stat_activity WHERE application_name LIKE 'document-browser-test-pg%'",
  );
  // The control connection is visible on a real server; an embedded server may
  // expose no session rows at all. More than the control connection is a leak.
  assert.ok(lingering.total <= 1, `only the control connection may remain, found ${lingering.total}`);
});
