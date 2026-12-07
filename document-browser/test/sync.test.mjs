// Sync state machine: one page per invocation, exclusion, generation and the
// missing-object pass. The S3 side is an in-memory lister, so these run offline
// but exercise the same SQL the Worker runs against PostgreSQL.

import test from "node:test";
import assert from "node:assert/strict";

import { advanceSync, failSync, loadSyncRow, syncView } from "../src/sync.mjs";
import { createMemoryS3, createTestDatabase, s3Object } from "./helpers.mjs";

const OBJECTS = [
  s3Object(".git/HEAD", { size: 20 }),
  s3Object("School/2017/notes.txt", { size: 200 }),
  s3Object("Taxes/2025/return.docx", { size: 5000 }),
  s3Object("keys/id_rsa", { size: 1024 }),
  s3Object("paperless/a.pdf", { size: 900 }),
];

async function runToCompletion({ db, s3, limit = 20 }) {
  let last = null;
  for (let index = 0; index < limit; index += 1) {
    last = await advanceSync({ db, s3 });
    if (last.page.finished) return { last, pages: index + 1 };
  }
  throw new Error("sync did not finish");
}

test("a full pass visits every page, skips excluded keys and completes", async () => {
  const { db, raw } = await createTestDatabase();
  const s3 = createMemoryS3({ objects: OBJECTS, pageSize: 2 });
  const { last, pages } = await runToCompletion({ db, s3 });

  assert.equal(pages, 3);
  assert.equal(last.sync.status, "completed");
  assert.equal(last.sync.cursor, null);
  assert.equal(last.sync.generation, 1);
  assert.equal(last.sync.objectsSeen, 5);
  assert.equal(last.sync.objectsExcluded, 2);
  assert.equal(last.sync.objectsInserted, 3);
  assert.equal(last.sync.pagesCompleted, 3);
  assert.equal(last.page.hasMore, false);

  const keys = (await raw.query("SELECT object_key FROM documents ORDER BY object_key")).rows.map((row) => row.object_key);
  assert.deepEqual(keys, ["School/2017/notes.txt", "Taxes/2025/return.docx", "paperless/a.pdf"]);

  const pdf = (await raw.query("SELECT * FROM documents WHERE object_key = 'paperless/a.pdf'")).rows[0];
  assert.equal(pdf.mime_type, "application/pdf");
  assert.equal(pdf.extension, "pdf");
  assert.equal(pdf.folder, "paperless/");
  assert.equal(pdf.filename_norm, "a.pdf");
  assert.equal(pdf.size_bytes, 900);
  assert.equal(pdf.status, "catalogued");
});

test("a second pass writes rows again but inserts nothing", async () => {
  const { db } = await createTestDatabase();
  const s3 = createMemoryS3({ objects: OBJECTS, pageSize: 1000 });
  const first = await advanceSync({ db, s3 });
  assert.equal(first.page.inserted, 3);
  assert.equal(first.sync.generation, 1);

  const second = await advanceSync({ db, s3 });
  assert.equal(second.sync.generation, 2, "a completed pass starts a new generation");
  assert.equal(second.page.inserted, 0);
  assert.equal(second.page.updated, 3);
  assert.equal(second.page.missing, 0);
  assert.equal((await loadSyncRow(db)).objects_inserted, 0, "counters reset per pass");
});

test("objects that disappeared from the bucket become missing, not deleted", async () => {
  const { db, raw } = await createTestDatabase();
  await runToCompletion({ db, s3: createMemoryS3({ objects: OBJECTS, pageSize: 1000 }) });

  const remaining = OBJECTS.filter((object) => object.key !== "Taxes/2025/return.docx");
  const { last } = await runToCompletion({ db, s3: createMemoryS3({ objects: remaining, pageSize: 1000 }) });

  assert.equal(last.page.missing, 1);
  const gone = (await raw.query("SELECT status FROM documents WHERE object_key = 'Taxes/2025/return.docx'")).rows[0];
  assert.equal(gone.status, "missing");
  assert.equal((await raw.query("SELECT COUNT(*)::int AS total FROM documents")).rows[0].total, 3, "missing rows are retained");
});

test("an interrupted pass resumes from its cursor instead of restarting", async () => {
  const { db } = await createTestDatabase();
  const s3 = createMemoryS3({ objects: OBJECTS, pageSize: 2 });

  const first = await advanceSync({ db, s3 });
  assert.equal(first.page.isTruncated, true);
  assert.equal(first.sync.status, "running");
  assert.ok(first.sync.cursor);

  const second = await advanceSync({ db, s3 });
  assert.equal(second.sync.generation, 1);
  assert.equal(second.sync.pagesCompleted, 2);
  assert.equal(second.sync.objectsSeen, 4);
});

test("restart abandons the cursor and opens a new generation", async () => {
  const { db } = await createTestDatabase();
  const s3 = createMemoryS3({ objects: OBJECTS, pageSize: 2 });

  const first = await advanceSync({ db, s3 });
  assert.equal(first.sync.cursor, "Taxes/2025/return.docx");

  const restarted = await advanceSync({ db, s3, restart: true });
  assert.equal(restarted.sync.generation, 2);
  assert.equal(restarted.sync.cursor, "Taxes/2025/return.docx", "restart begins at the first page again");
  assert.equal(restarted.sync.objectsSeen, 2);
  assert.equal(restarted.sync.pagesCompleted, 1);
});

test("records reused from an earlier generation are not marked missing mid-pass", async () => {
  const { db, raw } = await createTestDatabase();
  await runToCompletion({ db, s3: createMemoryS3({ objects: OBJECTS, pageSize: 1000 }) });

  // A new pass that fails on its first page must leave the catalog intact.
  const failing = {
    async listPage() {
      throw new Error("S3 is down");
    },
  };
  await assert.rejects(() => advanceSync({ db, s3: failing }));
  assert.equal((await raw.query("SELECT COUNT(*)::int AS total FROM documents WHERE status = 'missing'")).rows[0].total, 0);
});

test("an empty listing never marks the catalog missing", async () => {
  const { db, raw } = await createTestDatabase();
  await runToCompletion({ db, s3: createMemoryS3({ objects: OBJECTS, pageSize: 1000 }) });

  // An empty bucket is indistinguishable from a broken listing at the state
  // machine level. Restarting against it must complete without deleting or
  // flagging a single catalogue row.
  const result = await advanceSync({ db, s3: createMemoryS3({ objects: [], pageSize: 1000 }), restart: true });
  assert.equal(result.sync.status, "completed");
  assert.equal(result.sync.objectsSeen, 0);
  assert.equal(result.page.missing, 0);
  assert.equal((await raw.query("SELECT COUNT(*)::int AS total FROM documents WHERE status = 'missing'")).rows[0].total, 0);
  assert.equal((await raw.query("SELECT COUNT(*)::int AS total FROM documents")).rows[0].total, 3);
});

test("failSync redacts signed query strings into a bounded reason", async () => {
  const { db, raw } = await createTestDatabase();
  await runToCompletion({ db, s3: createMemoryS3({ objects: OBJECTS, pageSize: 1000 }) });

  const error = Object.assign(new Error("GetObject failed X-Amz-Signature=deadbeef&X-Amz-Expires=900"), { name: "AccessDenied" });
  const row = await failSync(db, error, () => "2026-03-03T00:00:00.000Z");
  assert.equal(row.status, "failed");
  assert.match(row.error, /^AccessDenied:/);
  assert.match(row.error, /X-Amz-<redacted>/);
  assert.doesNotMatch(row.error, /deadbeef/);

  const stored = (await raw.query("SELECT status, error FROM sync_state WHERE id = 1")).rows[0];
  assert.equal(stored.status, "failed");
  assert.doesNotMatch(stored.error, /deadbeef/);
});

test("each sync call asks S3 for one bounded 250-object page", async () => {
  const { db } = await createTestDatabase();
  const s3 = createMemoryS3({ objects: OBJECTS, pageSize: 1000 });
  await advanceSync({ db, s3 });
  assert.equal(s3.calls[0].maxKeys, 250, "one 250-object upsert batch per invocation keeps a sync page to a handful of statements");
});

test("syncView exposes state without keys or credentials", async () => {
  const { db } = await createTestDatabase();
  await runToCompletion({ db, s3: createMemoryS3({ objects: OBJECTS, pageSize: 1000 }) });
  const view = syncView(await loadSyncRow(db));
  assert.equal(view.status, "completed");
  assert.equal(view.objectsSeen, 5);
  assert.equal(JSON.stringify(view).includes("paperless/"), false);
  assert.equal(syncView(null), null);
});
