// Writer-side branches that the main catalog test does not reach: conflict
// paths, caps, partial updates and the folder/truncation edge cases.

import test from "node:test";
import assert from "node:assert/strict";

import {
  bulkUpdateDocuments,
  catalogStats,
  createExclusion,
  createSavedSearch,
  createTag,
  deleteExclusion,
  descendantIds,
  listDocuments,
  listFolders,
  listSavedSearches,
  mergeTags,
  setDocumentTags,
  updateDocument,
  updateSavedSearch,
  updateTag,
} from "../src/catalog.mjs";
import { parseFilters } from "../src/filters.mjs";
import { MAX_RULES } from "../src/exclusions.mjs";
import { createTestDatabase, createTagRow, insertDocument } from "./helpers.mjs";

test("tag creation validates parent, colour and uniqueness", async () => {
  const { db } = await createTestDatabase();
  const parent = await createTagRow(db, "finance");

  const child = await createTag(db, { name: "  taxes  ", parentId: parent, color: "#336699", description: "Filed returns" });
  assert.equal(child.name, "taxes");
  assert.equal(child.parentId, parent);
  assert.equal(child.color, "#336699");

  await assert.rejects(() => createTag(db, { name: "finance" }), /already exists/);
  await assert.rejects(() => createTag(db, { name: "other", parentId: 9999 }), /Parent tag does not exist/);
  await assert.rejects(() => createTag(db, { name: "other2", color: "red" }), /hex colour/);
  await assert.rejects(() => createTag(db, { name: "" }), /required/);
});

test("tags can be moved, recoloured and re-described", async () => {
  const { db } = await createTestDatabase();
  const finance = await createTagRow(db, "finance");
  const taxes = await createTagRow(db, "taxes", { parentId: finance });
  const school = await createTagRow(db, "school");

  await assert.rejects(() => mergeTags(db, finance, taxes), /descendants/);

  const moved = await updateTag(db, taxes, { parentId: school, color: "#abcdef", description: "Moved" });
  assert.equal(moved.parentId, school);
  assert.equal(moved.color, "#abcdef");
  assert.equal(moved.description, "Moved");

  const detached = await updateTag(db, taxes, { parentId: null });
  assert.equal(detached.parentId, null);
  assert.equal(detached.color, "#abcdef", "an omitted field is preserved in the response and the row");

  const cleared = await updateTag(db, taxes, { color: null });
  assert.equal(cleared.color, null, "an explicit null clears the colour");

  await assert.rejects(() => updateTag(db, taxes, { parentId: 9999 }), /Parent tag does not exist/);
  await assert.rejects(() => updateTag(db, taxes, { color: "#xyz" }), /hex colour/);
});

test("subtree expansion is cycle-safe and returns each id once", () => {
  const tree = [
    { id: 1, parent_id: null },
    { id: 2, parent_id: 1 },
    { id: 3, parent_id: 2 },
    { id: 4, parent_id: null },
  ];
  assert.deepEqual(descendantIds(tree, [1]).sort(), [1, 2, 3]);
  assert.deepEqual(descendantIds(tree, [4, 4]).sort(), [4]);
  assert.deepEqual(descendantIds(tree, [99]), [99]);
});

test("document tag assignment de-duplicates and caps the tag count", async () => {
  const { db } = await createTestDatabase();
  const id = await insertDocument(db, { key: "School/a.pdf" });
  const tag = await createTagRow(db, "school");
  assert.deepEqual(await setDocumentTags(db, id, [tag, tag, String(tag)]), [tag]);
  await assert.rejects(() => setDocumentTags(db, id, Array.from({ length: 51 }, (_, index) => index + 1)), /At most 50/);
});

test("bulk edits cover every field and tolerate empty tag lists", async () => {
  const { db, raw } = await createTestDatabase();
  const first = await insertDocument(db, { key: "School/a.pdf", docDate: "2025-01-01" });
  const second = await insertDocument(db, { key: "School/b.pdf" });
  const tag = await createTagRow(db, "school");
  const type = (await db.one("INSERT INTO document_types (name, name_norm) VALUES ('Scan', 'scan') RETURNING id")).id;
  const correspondent = (await db.one("INSERT INTO correspondents (name, name_norm) VALUES ('Bank', 'bank') RETURNING id")).id;

  const summary = await bulkUpdateDocuments(
    db,
    {
      ids: [first, second],
      addTagIds: [tag],
      removeTagIds: [],
      documentDate: "2026-05-05",
      correspondentId: correspondent,
      documentTypeId: type,
      reviewed: false,
    },
    "bulk@example.com",
  );
  assert.deepEqual(summary.addedTagIds, [tag]);
  assert.deepEqual(summary.removedTagIds, []);

  const rows = (await raw.query("SELECT doc_date, correspondent_id, document_type_id, reviewed_at, updated_by FROM documents ORDER BY id")).rows;
  assert.deepEqual(rows.map((row) => row.doc_date), ["2026-05-05", "2026-05-05"]);
  assert.equal(rows[0].correspondent_id, correspondent);
  assert.equal(rows[0].document_type_id, type);
  assert.equal(rows[0].reviewed_at, null, "reviewed:false clears the review stamp");
  assert.equal(rows[0].updated_by, "bulk@example.com");

  // A no-op body still reports the affected count without issuing statements.
  const noop = await bulkUpdateDocuments(db, { ids: [first] }, null);
  assert.equal(noop.documents, 1);
  assert.equal(noop.addedTagIds, undefined);
});

test("reviewed:false clears the review stamp on a single document", async () => {
  const { db } = await createTestDatabase();
  const id = await insertDocument(db, { key: "School/a.pdf", reviewed: true });
  const cleared = await updateDocument(db, id, { reviewed: false }, "me@example.com");
  assert.equal(cleared.reviewedAt, null);
  await assert.rejects(() => updateDocument(db, id, { documentDate: "not-a-date" }), /date/);
});

test("folders validate their path and report truncation", async () => {
  const { db } = await createTestDatabase();
  await insertDocument(db, { key: "School/2017/a.pdf" });
  await insertDocument(db, { key: "School/2018/b.pdf" });
  await insertDocument(db, { key: "Taxes/c.pdf" });

  await assert.rejects(() => listFolders(db, "../etc"), /Invalid folder/);
  const truncated = await listFolders(db, "", { limit: 1 });
  assert.equal(truncated.folders.length, 1);
  assert.equal(truncated.truncated, true);
  assert.deepEqual(await listFolders(db, "/School/"), {
    path: "School/",
    folders: [{ name: "2017", path: "School/2017/", count: 1 }, { name: "2018", path: "School/2018/", count: 1 }],
    fileCount: 0,
    totalCount: 2,
    truncated: false,
  });
});

test("saved searches tolerate a corrupt row and can change their filters", async () => {
  const { db, raw } = await createTestDatabase();
  await raw.query("INSERT INTO saved_searches (name, filter_json) VALUES ('Broken', '[]'::jsonb)");
  const listed = await listSavedSearches(db);
  assert.deepEqual(listed[0].filters, {});

  const created = await createSavedSearch(db, { name: "Leases", filters: { q: "lease" } });
  const updated = await updateSavedSearch(db, created.id, { filters: { q: "lease", extensions: "pdf" } });
  assert.equal(updated.filters.extensions[0], "pdf");
  await assert.rejects(() => updateSavedSearch(db, created.id, { filters: { sort: "relevance" } }), /sort must be/);
});

test("saved searches and exclusion rules enforce their caps", async () => {
  const { db, raw } = await createTestDatabase();
  for (let index = 0; index < 50; index += 1) {
    await raw.query("INSERT INTO saved_searches (name, filter_json) VALUES (?, '{}'::jsonb)", [`search-${index}`]);
  }
  await assert.rejects(() => createSavedSearch(db, { name: "one too many" }), /At most 50/);

  for (let index = 0; index < MAX_RULES - 2; index += 1) {
    await createExclusion(db, { kind: "prefix", pattern: `hidden-${index}/` });
  }
  await assert.rejects(() => createExclusion(db, { kind: "prefix", pattern: "one-too-many/" }), /At most 10/);
  assert.equal(await deleteExclusion(db, 9999), true, "deleting an absent rule is idempotent");
});

test("stats fall back to the recorded database size and ignore excluded rows", async () => {
  const { db, raw } = await createTestDatabase();
  await insertDocument(db, { key: "School/a.pdf", size: 100 });
  await insertDocument(db, { key: "keys/id_rsa", size: 500 });
  await raw.query("UPDATE sync_state SET db_size_bytes = 4096 WHERE id = 1");

  const stats = await catalogStats(db);
  assert.equal(stats.documents.total, 1);
  assert.equal(stats.documents.totalBytes, 100);
  assert.equal(stats.storage.databaseSizeBytes, 4096);
  assert.equal(stats.sync.status, "idle");
});

test("listing reports applied tag ids and a null cursor on the last page", async () => {
  const { db } = await createTestDatabase();
  await insertDocument(db, { key: "School/a.pdf" });
  const parent = await createTagRow(db, "finance");
  const child = await createTagRow(db, "taxes", { parentId: parent });
  const id = await insertDocument(db, { key: "Taxes/b.pdf" });
  await setDocumentTags(db, id, [child]);

  const result = await listDocuments(db, parseFilters({ tagIds: String(parent) }), { limit: 10 });
  assert.deepEqual(result.appliedTagIds.sort(), [parent, child].sort());
  assert.equal(result.hasMore, false);
  assert.equal(result.nextCursor, null);
  assert.equal(result.pageSize, 10);
});
