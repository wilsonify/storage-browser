// Catalog behaviour against the real migration file on node:sqlite.
//
// These cover the read paths (filters, sorting, pagination, folders, counts), the
// organisation writes (tags, correspondents, types, notes, saved searches) and
// the exclusion guard that keeps hidden prefixes out of every result.

import test from "node:test";
import assert from "node:assert/strict";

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
  descendantIds,
  getDocument,
  inboxCount,
  listCorrespondents,
  listDocumentTypes,
  listDocuments,
  listFolders,
  listNotes,
  listSavedSearches,
  listTagsWithCounts,
  loadExclusionRules,
  loadTagTree,
  mergeTags,
  renameCorrespondent,
  renameDocumentType,
  setDocumentTags,
  updateDocument,
  updateNote,
  updateSavedSearch,
  updateTag,
} from "../src/catalog.mjs";
import { normalizeText, parseFilters } from "../src/filters.mjs";
import { isExcludedKey } from "../src/exclusions.mjs";
import { createTestDatabase, createTagRow, insertDocument } from "./helpers.mjs";

async function seed() {
  const { db, raw } = await createTestDatabase();
  const irs = await createCorrespondent(db, { name: "IRS" });
  const bank = await createCorrespondent(db, { name: "Bank" });
  const returnType = await createDocumentType(db, { name: "Tax return" });
  const statementType = await createDocumentType(db, { name: "Statement" });

  const finance = await createTagRow(db, "finance");
  const taxes = await createTagRow(db, "taxes", { parentId: finance });
  const school = await createTagRow(db, "school");

  const lecture = await insertDocument(db, {
    key: "School/2017/lecture.pdf",
    size: 1_048_576,
    modified: "2026-01-05T00:00:00.000Z",
    docDate: "2025-09-01",
    correspondentId: bank.id,
    documentTypeId: statementType.id,
    notes: "Lecture slides appendix",
  });
  const notes = await insertDocument(db, { key: "School/2017/notes.txt", size: 200, modified: "2026-02-05T00:00:00.000Z", reviewed: true });
  const mortgage = await insertDocument(db, { key: "paperless/consume/mortgage/statement.pdf", size: 2_097_152, modified: "2025-12-31T00:00:00.000Z" });
  const taxReturn = await insertDocument(db, {
    key: "Taxes/2025/return.docx",
    size: 500_000,
    modified: "2026-03-01T00:00:00.000Z",
    docDate: "2026-04-15",
    correspondentId: irs.id,
    documentTypeId: returnType.id,
    reviewed: true,
  });
  const missing = await insertDocument(db, { key: "Taxes/2024/gone.pdf", size: 100, status: "missing" });
  await insertDocument(db, { key: "keys/id_rsa", size: 1024 });
  await insertDocument(db, { key: "School/.git/config", size: 20 });

  await setDocumentTags(db, lecture, [finance]);
  await setDocumentTags(db, notes, [taxes]);
  await setDocumentTags(db, taxReturn, [taxes, school]);

  return { db, raw, ids: { lecture, notes, mortgage, taxReturn, missing }, tags: { finance, taxes, school }, irs, bank, returnType, statementType };
}

function ids(result) {
  return result.documents.map((document) => document.id).sort((left, right) => left - right);
}

test("default listing hides missing objects and excluded prefixes", async () => {
  const { db, ids: seeded } = await seed();
  const result = await listDocuments(db, parseFilters({}));
  assert.equal(result.total, 4);
  assert.deepEqual(ids(result), [seeded.lecture, seeded.notes, seeded.mortgage, seeded.taxReturn].sort((a, b) => a - b));
  assert.equal(result.documents.some((document) => document.objectKey.startsWith("keys/")), false);
  assert.equal(result.documents.some((document) => document.objectKey.includes(".git")), false);
});

test("text search covers filename, path and notes", async () => {
  const { db, ids: seeded } = await seed();
  assert.deepEqual(ids(await listDocuments(db, parseFilters({ q: "mortgage" }))), [seeded.mortgage]);
  assert.deepEqual(ids(await listDocuments(db, parseFilters({ q: "school" }))), [seeded.lecture, seeded.notes]);
  assert.deepEqual(ids(await listDocuments(db, parseFilters({ q: "appendix" }))), [seeded.lecture]);
  assert.deepEqual(ids(await listDocuments(db, parseFilters({ q: '"lecture slides"' }))), [seeded.lecture]);
  assert.deepEqual(ids(await listDocuments(db, parseFilters({ q: '"slides lecture"' }))), []);
  assert.deepEqual(ids(await listDocuments(db, parseFilters({ q: "LECTURE" }))), [seeded.lecture]);
});

test("extension, size, date, state and taxonomies all filter", async () => {
  const { db, ids: seeded, tags, irs, returnType } = await seed();

  assert.deepEqual(ids(await listDocuments(db, parseFilters({ extensions: "pdf" }))), [seeded.lecture, seeded.mortgage]);
  assert.deepEqual(ids(await listDocuments(db, parseFilters({ minSize: "1000000" }))), [seeded.lecture, seeded.mortgage]);
  assert.deepEqual(ids(await listDocuments(db, parseFilters({ modifiedFrom: "2026-02-01" }))), [seeded.notes, seeded.taxReturn]);
  assert.deepEqual(ids(await listDocuments(db, parseFilters({ docDateMissing: "true" }))), [seeded.notes, seeded.mortgage]);
  assert.deepEqual(ids(await listDocuments(db, parseFilters({ correspondentId: String(irs.id) }))), [seeded.taxReturn]);
  assert.deepEqual(ids(await listDocuments(db, parseFilters({ documentTypeId: String(returnType.id) }))), [seeded.taxReturn]);
  assert.deepEqual(ids(await listDocuments(db, parseFilters({ tagIds: String(tags.finance) }))), [seeded.lecture, seeded.notes, seeded.taxReturn]);
  assert.deepEqual(
    ids(await listDocuments(db, parseFilters({ tagIds: String(tags.finance), includeTagDescendants: "false" }))),
    [seeded.lecture],
  );
  assert.deepEqual(ids(await listDocuments(db, parseFilters({ folder: "School/2017" }))), [seeded.lecture, seeded.notes]);
  assert.deepEqual(ids(await listDocuments(db, parseFilters({ folder: "School", includeSubfolders: "true" }))), [seeded.lecture, seeded.notes]);
});

test("inbox is unreviewed documents, independent of classification", async () => {
  const { db, ids: seeded } = await seed();
  // `notes` (partial metadata) and `taxReturn` (complete metadata) are both
  // reviewed, so both are out; review is the only inbox criterion.
  const inbox = await listDocuments(db, parseFilters({ inbox: "true" }));
  assert.deepEqual(ids(inbox), [seeded.lecture, seeded.mortgage]);
  assert.equal(inbox.total, 2);
  assert.equal(inbox.documents.some((document) => document.id === seeded.notes), false);
  assert.equal(inbox.documents.some((document) => document.id === seeded.taxReturn), false);
  // The count and the listing share eligibility, including the exclusions and
  // catalogued-state guards, so they cannot disagree. The excluded keys/ and
  // .git rows are unreviewed but must not appear.
  assert.equal(await inboxCount(db), inbox.total);

  // Status filters cannot widen the inbox: the inbox pins them to catalogued,
  // so status=all and status=missing both return the same two catalogued rows
  // and the missing row never enters the queue.
  const anyStatus = await listDocuments(db, parseFilters({ inbox: "true", status: "all" }));
  assert.deepEqual(ids(anyStatus), [seeded.lecture, seeded.mortgage]);
  assert.equal(anyStatus.total, inbox.total);
  const missingStatus = await listDocuments(db, parseFilters({ inbox: "true", status: "missing" }));
  assert.deepEqual(ids(missingStatus), [seeded.lecture, seeded.mortgage]);
  assert.equal(missingStatus.documents.some((document) => document.id === seeded.missing), false);
  assert.equal(missingStatus.total, inbox.total);

  // An unreviewed document with complete metadata (lecture has a correspondent,
  // type and tag) stays in the inbox until it is reviewed.
  assert.ok(inbox.documents.find((document) => document.id === seeded.lecture)?.correspondentName);

  // Reviewing a document with no correspondent, type or tags removes it too.
  await updateDocument(db, seeded.mortgage, { reviewed: true }, "me@example.com");
  const after = await listDocuments(db, parseFilters({ inbox: "true" }));
  assert.deepEqual(ids(after), [seeded.lecture]);
  assert.equal(after.total, 1);
  assert.equal(await inboxCount(db), after.total);

  const missing = await listDocuments(db, parseFilters({ status: "missing" }));
  assert.deepEqual(ids(missing), [seeded.missing]);

  const all = await listDocuments(db, parseFilters({ status: "all" }));
  assert.equal(all.total, 5);
});

test("keyset pagination returns every row once, in order", async () => {
  const { db } = await seed();
  const filters = parseFilters({ sort: "name", direction: "asc" });
  const seen = [];
  let cursor = null;
  for (let page = 0; page < 10; page += 1) {
    const result = await listDocuments(db, filters, { limit: 2, cursor });
    seen.push(...result.documents.map((document) => document.filename));
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  assert.equal(seen.length, 4);
  assert.equal(new Set(seen).size, 4);
  assert.deepEqual(seen, [...seen].sort((left, right) => left.localeCompare(right)));
});

test("sorting by size and document date handles NULLs without losing rows", async () => {
  const { db, ids: seeded } = await seed();
  const bySize = await listDocuments(db, parseFilters({ sort: "size", direction: "desc" }));
  assert.deepEqual(bySize.documents.map((document) => document.size), [2_097_152, 1_048_576, 500_000, 200]);

  const pageOne = await listDocuments(db, parseFilters({ sort: "doc_date", direction: "desc" }), { limit: 2 });
  const pageTwo = await listDocuments(db, parseFilters({ sort: "doc_date", direction: "desc" }), { limit: 2, cursor: pageOne.nextCursor });
  const combined = [...pageOne.documents, ...pageTwo.documents].map((document) => document.id);
  assert.equal(new Set(combined).size, 4);
  assert.equal(combined.length, 4);
  // DESC on a nullable column puts NULLs first, then the dated rows.
  assert.deepEqual(combined.slice(0, 2).sort(), [seeded.notes, seeded.mortgage].sort());
  assert.deepEqual(combined.slice(2).sort(), [seeded.lecture, seeded.taxReturn].sort());
});

test("single-document reads respect the exclusion guard and status", async () => {
  const { db, raw, ids: seeded } = await seed();
  const excluded = (await raw.query("SELECT id FROM documents WHERE object_key = 'keys/id_rsa'")).rows[0].id;
  assert.equal(await getDocument(db, excluded), null);
  assert.equal(await getDocument(db, seeded.missing), null);
  assert.equal((await getDocument(db, seeded.missing, { includeMissing: true })).status, "missing");

  const document = await getDocument(db, seeded.lecture, { withNotes: true });
  assert.equal(document.filename, "lecture.pdf");
  assert.equal(document.correspondentName, "Bank");
  assert.equal(document.tags.length, 1);
  assert.equal(document.notes.length, 1);
});

test("folders derive from object keys and omit hidden prefixes", async () => {
  const { db } = await seed();
  const root = await listFolders(db, "");
  assert.deepEqual(root.folders.map((folder) => folder.name), ["paperless", "School", "Taxes"]);
  assert.equal(root.fileCount, 0);

  const school = await listFolders(db, "School");
  assert.deepEqual(school.folders.map((folder) => folder.name), ["2017"]);
  assert.equal(school.totalCount, 2);

  const deep = await listFolders(db, "School/2017");
  assert.equal(deep.fileCount, 2);
  assert.equal(deep.folders.length, 0);
});

test("tags are hierarchical, counted, renameable and cycle-safe", async () => {
  const { db, tags } = await seed();
  const tree = await loadTagTree(db);
  assert.deepEqual(descendantIds(tree, [tags.finance]).sort(), [tags.finance, tags.taxes].sort());

  const counts = await listTagsWithCounts(db);
  const finance = counts.find((tag) => tag.name === "finance");
  assert.equal(finance.documentCount, 1);

  await assert.rejects(() => updateTag(db, tags.finance, { parentId: tags.taxes }), /cycle/);
  await assert.rejects(() => updateTag(db, tags.finance, { parentId: tags.finance }), /own parent/);
  assert.equal(await updateTag(db, 9999, { name: "x" }), null);

  const renamed = await updateTag(db, tags.school, { name: "School work", color: "#336699" });
  assert.equal(renamed.name, "School work");
  await assert.rejects(() => updateTag(db, tags.school, { name: "finance" }), /already exists/);
});

test("merging tags moves links, reparents children and removes the source", async () => {
  const { db, raw, ids: seeded, tags } = await seed();
  await mergeTags(db, tags.taxes, tags.school);

  const links = (await raw.query("SELECT COUNT(*)::int AS total FROM document_tags WHERE tag_id = ?", [tags.taxes])).rows[0];
  assert.equal(links.total, 0);
  assert.equal((await raw.query("SELECT COUNT(*)::int AS total FROM tags WHERE id = ?", [tags.taxes])).rows[0].total, 0);

  const document = await getDocument(db, seeded.taxReturn);
  assert.deepEqual(document.tags.map((tag) => tag.name), ["school"]);
  await assert.rejects(() => mergeTags(db, tags.school, tags.school), /itself/);
  await assert.rejects(() => mergeTags(db, 999, tags.school), /must exist/);
});

test("deleting a tag detaches documents and keeps them catalogued", async () => {
  const { db, ids: seeded, tags } = await seed();
  assert.equal(await deleteTag(db, tags.finance), true);
  const document = await getDocument(db, seeded.lecture);
  assert.deepEqual(document.tags, []);
  assert.equal(await deleteTag(db, 4242), false);
});

test("notes can be searched, edited and deleted", async () => {
  const { db, ids: seeded } = await seed();
  const created = await createNote(db, seeded.mortgage, { body: "Called the bank about escrow" }, "user@example.com");
  assert.ok(created.id);

  assert.deepEqual(ids(await listDocuments(db, parseFilters({ notes: "escrow" }))), [seeded.mortgage]);
  await updateNote(db, created.id, { body: "Escrow resolved" });
  assert.equal((await listNotes(db, seeded.mortgage))[0].body, "Escrow resolved");

  await deleteNote(db, created.id);
  assert.equal((await listNotes(db, seeded.mortgage)).length, 0);
  await assert.rejects(() => createNote(db, 999_999, { body: "x" }), /does not exist/);
});

test("correspondents and document types have CRUD with usage counts", async () => {
  const { db, irs, returnType } = await seed();
  assert.equal((await listCorrespondents(db)).find((row) => row.id === irs.id).documentCount, 1);
  assert.equal((await listDocumentTypes(db)).find((row) => row.id === returnType.id).documentCount, 1);

  await assert.rejects(() => createCorrespondent(db, { name: "IRS" }), /already exists/);
  await assert.rejects(() => createDocumentType(db, { name: "Tax return" }), /already exists/);
  const renamed = await renameCorrespondent(db, irs.id, { name: "Internal Revenue Service" });
  assert.equal(renamed.name, "Internal Revenue Service");
  await assert.rejects(() => renameCorrespondent(db, irs.id, { name: "Bank" }), /already exists/);

  await deleteCorrespondent(db, irs.id);
  assert.equal((await listCorrespondents(db)).length, 1);
  await deleteDocumentType(db, returnType.id);
  assert.equal((await listDocumentTypes(db)).length, 1);
});

test("saved searches store validated filters and reject unknowns", async () => {
  const { db } = await seed();
  const created = await createSavedSearch(db, { name: "Tax PDFs", filters: { q: "tax", extensions: "pdf" } });
  assert.equal(created.filters.extensions[0], "pdf");

  const list = await listSavedSearches(db);
  assert.equal(list.length, 1);
  assert.equal(list[0].name, "Tax PDFs");

  const updated = await updateSavedSearch(db, created.id, { name: "Tax returns" });
  assert.equal(updated.name, "Tax returns");
  assert.equal(await updateSavedSearch(db, 999, { name: "x" }), null);

  await assert.rejects(() => createSavedSearch(db, { name: "Bad", filters: { nonsense: "1" } }), /Unknown filter/);
  await deleteSavedSearch(db, created.id);
  assert.equal((await listSavedSearches(db)).length, 0);
});

test("an exclusion rule added later hides rows, counts and folders immediately", async () => {
  const { db, ids: seeded } = await seed();
  const rule = await createExclusion(db, { kind: "prefix", pattern: "paperless/", note: "work in progress" });
  assert.ok(rule.id);

  const result = await listDocuments(db, parseFilters({}));
  assert.equal(result.documents.some((document) => document.id === seeded.mortgage), false);
  assert.equal(await getDocument(db, seeded.mortgage), null);

  const root = await listFolders(db, "");
  assert.equal(root.folders.some((folder) => folder.name === "paperless"), false);

  await assert.rejects(() => createExclusion(db, { kind: "prefix", pattern: "paperless/" }), /already exists/);
  await assert.rejects(() => createExclusion(db, { kind: "glob", pattern: "x" }), /kind/);
  await assert.rejects(() => createExclusion(db, { kind: "prefix", pattern: "x*y" }), /wildcards/);

  await deleteExclusion(db, rule.id);
  assert.equal((await listDocuments(db, parseFilters({}))).documents.some((document) => document.id === seeded.mortgage), true);
  assert.ok((await loadExclusionRules(db)).length >= 2);
});

test("bulk edits touch tags, taxonomy and review state in one request", async () => {
  const { db, ids: seeded, tags } = await seed();
  const summary = await bulkUpdateDocuments(
    db,
    {
      ids: [seeded.lecture, seeded.mortgage],
      addTagIds: [tags.school],
      correspondentId: null,
      reviewed: true,
    },
    "bulk@example.com",
  );
  assert.equal(summary.documents, 2);

  const lecture = await getDocument(db, seeded.lecture);
  assert.ok(lecture.tags.some((tag) => tag.name === "school"));
  assert.equal(lecture.correspondentId, null);
  assert.ok(lecture.reviewedAt);

  await bulkUpdateDocuments(db, { ids: [seeded.lecture], removeTagIds: [tags.school] }, "bulk@example.com");
  assert.equal((await getDocument(db, seeded.lecture)).tags.some((tag) => tag.name === "school"), false);

  await assert.rejects(() => bulkUpdateDocuments(db, { ids: Array.from({ length: 101 }, (_, index) => index + 1) }), /At most 100/);
  await assert.rejects(() => bulkUpdateDocuments(db, { ids: [] }), /non-empty/);
});

test("updateDocument edits metadata and setDocumentTags validates tag ids", async () => {
  const { db, ids: seeded, irs } = await seed();
  const updated = await updateDocument(db, seeded.mortgage, { documentDate: "2025-05-05", correspondentId: irs.id, reviewed: true }, "me@example.com");
  assert.equal(updated.documentDate, "2025-05-05");
  assert.equal(updated.correspondentName, "IRS");
  assert.ok(updated.reviewedAt);

  await assert.rejects(() => setDocumentTags(db, seeded.mortgage, [9999]), /do not exist/);
  assert.deepEqual(await setDocumentTags(db, seeded.mortgage, []), []);
});

test("stats report catalog size, extension histogram and sync state", async () => {
  const { db } = await seed();
  const stats = await catalogStats(db, { sizeBytes: 12_345 });
  assert.equal(stats.documents.total, 4);
  assert.equal(stats.documents.missing, 1);
  assert.equal(stats.storage.databaseSizeBytes, 12_345);
  assert.equal(stats.taxonomy.tags, 3);
  assert.equal(stats.taxonomy.correspondents, 2);
  assert.equal(stats.sync.status, "idle");
  const pdf = stats.documents.byExtension.find((row) => row.extension === "pdf");
  assert.equal(pdf.count, 2);
});

test("the SQL rule function and the JavaScript matcher agree on tricky keys", async () => {
  const { db } = await createTestDatabase();
  const rules = await db.many("SELECT kind, pattern, pattern_norm FROM exclusion_rules");
  const keys = [
    ".git",
    ".git/config",
    "a/.git/HEAD",
    "a/.gitignore",
    "git/config",
    "keys/id_rsa",
    "KEYS/id_rsa",
    "School/keys/id_rsa",
    "mykeys/x",
    ".GIT/objects/x",
    "Café/notes.txt",
  ];
  for (const key of keys) {
    const sql = await db.one("SELECT document_key_is_excluded(?) AS excluded", [normalizeText(key)]);
    assert.equal(sql.excluded, isExcludedKey(rules, key), `rule disagreement on ${key}`);
  }
});

test("the PostgreSQL schema indexes the upsert key and both listing sorts", async () => {
  const { db } = await createTestDatabase();
  const unique = await db.many(
    "SELECT conname FROM pg_constraint WHERE conrelid = 'documents'::regclass AND contype = 'u'",
  );
  assert.equal(unique.length, 1, "bucket/object_key identity is enforced by a unique constraint");

  const indexes = (await db.many("SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()")).map((row) => row.indexname);
  for (const name of [
    "documents_obj_key_norm_idx",
    "documents_filename_norm_idx",
    "documents_visible_path_idx",
    "documents_visible_name_idx",
    "documents_visible_added_idx",
  ]) {
    assert.ok(indexes.includes(name), `missing index ${name}`);
  }

  const plan = await db.many("EXPLAIN SELECT id FROM documents WHERE bucket = ? AND object_key = ?", ["b", "k"]);
  assert.ok(plan.length > 0, "the planner answers the upsert lookup");
});
