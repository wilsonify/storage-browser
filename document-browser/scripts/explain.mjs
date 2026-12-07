// EXPLAIN (ANALYZE, BUFFERS) for every listing sort and filter, on a seeded
// catalogue of the same size as the real bucket (5,892 objects, 4,298 visible).
//
//   npm run db:explain
//
// PGlite runs PostgreSQL 18 locally, so the plans come from the real planner with
// real statistics. The cutover gate repeats this on the Neon PostgreSQL 19 branch
// (`docs/document-browser/OPERATIONS.md`); a plan that differs there is a reason
// to revisit an index, not to change the query shape.
//
// It prints one line per case and marks a sequential scan on `documents` where the
// visible partial index should have been usable. It changes nothing.

import { PGlite } from "@electric-sql/pglite";
import { createPgConfig } from "@electric-sql/pglite/node-postgres";
import pg from "pg";

import { createDb } from "../src/db.mjs";
import { buildOrder, buildWhere, parseFilters, SORT_FIELDS, defaultDirection } from "../src/filters.mjs";
import { loadMigrations } from "./migrate.mjs";

const migrations = loadMigrations();
const ROWS = 5_892;

const pglite = new PGlite();
await pglite.waitReady;
const client = new pg.Client(createPgConfig({ db: pglite }));
await client.connect();
// Apply the schema through the same connection the plans will use: a PGlite
// instance can host several databases, and `pg` connects to a named one.
for (const file of migrations) await client.query(file.sql);
const db = createDb({ clientFactory: async () => client });

// Deterministic seed: extension and folder cycle, one in fifty missing, one in
// eleven without a document date, sizes spread over 5 MB.
await db.query(
  `INSERT INTO documents (bucket, object_key, filename, filename_norm, object_key_norm, folder, mime_type, extension,
      size_bytes, etag, s3_last_modified, doc_date, status, first_seen_at, last_seen_at)
   SELECT 'bucket',
     'folder' || (g % 120) || '/sub' || (g % 7) || '/file-' || g ||
       CASE WHEN g % 3 = 0 THEN '.pdf' WHEN g % 3 = 1 THEN '.docx' ELSE '.txt' END,
     'file-' || g || CASE WHEN g % 3 = 0 THEN '.pdf' WHEN g % 3 = 1 THEN '.docx' ELSE '.txt' END,
     'file-' || g || CASE WHEN g % 3 = 0 THEN '.pdf' WHEN g % 3 = 1 THEN '.docx' ELSE '.txt' END,
     'folder' || (g % 120) || '/sub' || (g % 7) || '/file-' || g ||
       CASE WHEN g % 3 = 0 THEN '.pdf' WHEN g % 3 = 1 THEN '.docx' ELSE '.txt' END,
     'folder' || (g % 120) || '/sub' || (g % 7) || '/',
     'application/octet-stream',
     CASE WHEN g % 3 = 0 THEN 'pdf' WHEN g % 3 = 1 THEN 'docx' ELSE 'txt' END,
     (g * 137) % 5000000,
     'etag-' || g,
     timestamptz '2020-01-01' + (g % 2000) * interval '1 day',
     CASE WHEN g % 11 = 0 THEN NULL ELSE date '2020-01-01' + (g % 1500) END,
     CASE WHEN g % 50 = 0 THEN 'missing' ELSE 'catalogued' END,
     now(), now()
   FROM generate_series(1, ${ROWS}) AS g`,
);
await db.query("INSERT INTO tags (name, name_norm) SELECT 'tag-' || g, 'tag-' || g FROM generate_series(1, 12) AS g");
await db.query(
  `INSERT INTO document_tags (document_id, tag_id)
   SELECT d.id, 1 + (d.id % 12) FROM documents d WHERE d.id % 10 = 0 ON CONFLICT DO NOTHING`,
);
await db.query("ANALYZE documents");
await db.query("ANALYZE document_tags");

const CASES = [];
for (const sort of SORT_FIELDS) {
  for (const direction of ["asc", "desc"]) {
    CASES.push({ name: `sort ${sort} ${direction}`, filters: { sort, direction } });
  }
}
CASES.push(
  { name: "default listing", filters: {} },
  { name: "text q", filters: { q: "file-123" } },
  { name: "text phrase", filters: { q: '"file-123.pdf"' } },
  { name: "folder", filters: { folder: "folder5/sub3" } },
  { name: "extension", filters: { extensions: "pdf" } },
  { name: "extension none", filters: { extensions: "__none__" } },
  { name: "size range", filters: { minSize: 1000000 } },
  { name: "doc date range", filters: { docDateFrom: "2021-01-01", docDateTo: "2021-12-31" } },
  { name: "tag", filters: { tagIds: "3" } },
  { name: "inbox", filters: { inbox: "true" } },
  { name: "status all", filters: { status: "all" } },
);

let flagged = 0;
for (const entry of CASES) {
  const filters = parseFilters(entry.filters);
  const where = buildWhere(filters);
  const direction = filters.direction || defaultDirection(filters.sort);
  const sql = `EXPLAIN (ANALYZE, BUFFERS) SELECT d.id FROM documents d WHERE ${where.sql} ORDER BY ${buildOrder(filters.sort, direction)} LIMIT 51`;
  const started = performance.now();
  const rows = await db.many(sql, where.params);
  const total = Math.round(performance.now() - started);
  const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
  const index = /Index (?:Only )?Scan(?: Backward)? using (\w+)/.exec(plan)?.[1];
  const node = index || (plan.includes("Seq Scan on documents") ? "Seq Scan" : /Bitmap Heap Scan/.test(plan) ? "Bitmap Heap Scan" : "other");
  const execution = /Execution Time: ([\d.]+) ms/.exec(plan)?.[1] ?? String(total);
  // A filter without an index is allowed to scan; a default listing order is not.
  const listingOrder = entry.name.startsWith("sort ") || entry.name === "default listing";
  const suspicious = node === "Seq Scan" && listingOrder;
  if (suspicious) flagged += 1;
  console.log(`${suspicious ? "FLAG" : "ok  "}  ${entry.name.padEnd(22)} ${String(execution).padStart(8)} ms  ${node}`);
  if (suspicious) console.log(plan.split("\n").slice(0, 8).map((line) => `        ${line}`).join("\n"));
}

console.log(
  `\n${CASES.length} case(s); ${flagged} sequential scan(s) on documents where a visible partial index was expected.`,
);
if (flagged) process.exitCode = 1;

await client.end();
await pglite.close();
