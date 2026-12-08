import test from "node:test";
import assert from "node:assert/strict";

import {
  NO_EXTENSION,
  buildCursorClause,
  buildOrder,
  buildSavedSearchName,
  buildWhere,
  decodeCursor,
  defaultDirection,
  encodeCursor,
  filtersToQuery,
  normalizeText,
  parseFilters,
  parsePageSize,
  parseTerms,
} from "../src/filters.mjs";


test("text normalisation folds case and diacritics", () => {
  assert.equal(normalizeText("  Rechnung   März "), "rechnung marz");
});

test("parseFilters applies defaults and rejects nonsense", () => {
  const defaults = parseFilters({});
  assert.equal(defaults.sort, "path");
  assert.equal(defaults.status, "catalogued");
  assert.deepEqual(defaults.extensions, []);
  assert.equal(defaults.includeTagDescendants, true);

  assert.throws(() => parseFilters({ nope: "1" }), /Unknown filter/);
  assert.throws(() => parseFilters({ sort: "relevance" }), /sort must be one of/);
  assert.throws(() => parseFilters({ status: "deleted" }), /status must be/);
  assert.throws(() => parseFilters({ direction: "sideways" }), /direction/);
  assert.throws(() => parseFilters({ docDateFrom: "2026-13-01" }), /date/);
  assert.throws(() => parseFilters({ extensions: "pdf,p df" }), /Invalid file extension/);
  assert.throws(() => parseFilters({ tagIds: "0" }), /positive integer/);
  assert.throws(() => parseFilters({ q: "x".repeat(201) }), /200 characters/);
  assert.throws(() => parseFilters({ mimeType: "not a mime" }), /MIME/);

  const parsed = parseFilters({ extensions: "PDF,.Zip", tagIds: "2,3", minSize: "10", includeTagDescendants: "false" });
  assert.deepEqual(parsed.extensions, ["pdf", "zip"]);
  assert.deepEqual(parsed.tagIds, [2, 3]);
  assert.equal(parsed.minSize, 10);
  assert.equal(parsed.includeTagDescendants, false);

  assert.equal(parseFilters({ folder: "/School/2017/" }).folder, "School/2017");
  assert.throws(() => parseFilters({ folder: "../etc" }), /Invalid folder/);

  // The UI's “no extension” option uses a sentinel; a real extension filter must
  // stay distinguishable from the empty “any type” value.
  assert.deepEqual(parseFilters({ extensions: NO_EXTENSION }).extensions, [NO_EXTENSION]);
  assert.deepEqual(parseFilters({ extensions: `pdf,${NO_EXTENSION.toUpperCase()}` }).extensions, ["pdf", NO_EXTENSION]);
});

test("page size is clamped", () => {
  assert.equal(parsePageSize(undefined), 50);
  assert.equal(parsePageSize(null), 50, "an absent query parameter must not clamp to one row");
  assert.equal(parsePageSize(""), 50);
  assert.equal(parsePageSize("0"), 1);
  assert.equal(parsePageSize("9999"), 200);
  assert.equal(parsePageSize("abc"), 50);
});

test("quoted phrases stay whole and terms are bounded", () => {
  assert.deepEqual(parseTerms("mortgage 2025"), ["mortgage", "2025"]);
  assert.deepEqual(parseTerms('"mccrae lane" disclosure'), ["mccrae lane", "disclosure"]);
  assert.deepEqual(parseTerms("   "), []);
  assert.throws(() => parseTerms("one two three four five six seven eight nine"), /At most 8/);
});

test("the WHERE clause always hides excluded rows and stays parameter-safe", () => {
  const filters = parseFilters({ q: "mortgage", extensions: "pdf,docx", tagIds: "1,2", inbox: "true" });
  const where = buildWhere(filters, { tagIds: [1, 2, 3] });

  assert.match(where.sql, /^NOT d\.is_excluded AND /);
  assert.match(where.sql, /d\.status = \?/);
  assert.match(where.sql, /strpos\(d\.filename_norm, \?\) > 0/);
  assert.match(where.sql, /d\.extension IN \(\?, \?\)/);

  const noExtension = buildWhere(parseFilters({ extensions: `pdf,${NO_EXTENSION}` }));
  assert.match(noExtension.sql, /\(d\.extension IN \(\?\) OR d\.extension = ''\)/);
  assert.deepEqual(noExtension.params, ["catalogued", "pdf"]);

  // Sentinel alone takes the single-clause branch: no IN() placeholder, so the
  // bound parameters must not include the sentinel itself.
  const onlyNoExtension = buildWhere(parseFilters({ extensions: NO_EXTENSION }));
  assert.match(onlyNoExtension.sql, /d\.extension = ''/);
  assert.doesNotMatch(onlyNoExtension.sql, /IN \(/);
  assert.deepEqual(onlyNoExtension.params, ["catalogued"]);
  assert.match(filtersToQuery(parseFilters({ extensions: NO_EXTENSION })), /extensions=__none__/);
  assert.match(where.sql, /strpos\(d\.object_key_norm, \?\) > 0/);
  assert.match(where.sql, /EXISTS \(SELECT 1 FROM document_tags dt2/);
  assert.match(where.sql, /d\.reviewed_at IS NULL/);
  assert.ok(where.params.length < 100);
  // The exclusion flag is a column predicate, so it consumes no bound values.
  assert.equal(where.params[0], "catalogued");
});

test("the inbox is only unreviewed documents, independent of metadata", () => {
  const where = buildWhere(parseFilters({ inbox: "true" }));
  assert.equal(where.sql, "NOT d.is_excluded AND d.status = ? AND d.reviewed_at IS NULL");
  assert.deepEqual(where.params, ["catalogued"]);
  assert.doesNotMatch(where.sql, /correspondent_id|document_type_id|document_tags/);

  // Other filters still narrow the inbox; inbox is not a replacement filter.
  const tagged = buildWhere(parseFilters({ inbox: "true", tagIds: "4" }));
  assert.match(tagged.sql, /d\.reviewed_at IS NULL/);
  assert.match(tagged.sql, /EXISTS \(SELECT 1 FROM document_tags dt2/);

  // A status filter cannot widen the inbox beyond catalogued rows; the count
  // always uses the catalogued guard, so the list must too.
  for (const status of ["all", "missing"]) {
    const pinned = buildWhere(parseFilters({ inbox: "true", status }));
    assert.equal(pinned.sql, "NOT d.is_excluded AND d.status = ? AND d.reviewed_at IS NULL");
    assert.deepEqual(pinned.params, ["catalogued"]);
  }
});

test("status 'all' removes the status predicate", () => {
  const where = buildWhere(parseFilters({ status: "all" }));
  assert.doesNotMatch(where.sql, /d\.status = \?/);
  assert.deepEqual(where.params, []);
});

test("sorting and cursor clauses are direction-aware and null-safe", () => {
  assert.equal(defaultDirection("path"), "asc");
  assert.equal(defaultDirection("size"), "desc");
  assert.match(buildOrder("doc_date", "desc"), /d\.doc_date DESC NULLS FIRST, d\.id DESC/);
  assert.match(buildOrder("name", "asc"), /d\.filename_norm ASC NULLS LAST, d\.id ASC/);

  const cursor = encodeCursor({ sort: "doc_date", direction: "desc", value: "2026-01-01", id: 7, total: 42 });
  assert.deepEqual(decodeCursor(cursor, { sort: "doc_date", direction: "desc" }), { value: "2026-01-01", id: 7, total: 42 });
  const legacy = encodeCursor({ sort: "doc_date", direction: "desc", value: "2026-01-01", id: 7 });
  assert.equal(decodeCursor(legacy, { sort: "doc_date", direction: "desc" }).total, null);
  assert.throws(() => decodeCursor(cursor, { sort: "name", direction: "desc" }), /does not match/);
  assert.throws(() => decodeCursor("not-base64!!", { sort: "name", direction: "asc" }), /Invalid cursor/);
  assert.equal(decodeCursor(null, { sort: "name", direction: "asc" }), null);

  const nonNull = buildCursorClause({ value: "2026-01-01", id: 7 }, { sort: "doc_date", direction: "asc" });
  assert.match(nonNull.sql, /IS NULL\)$/);
  assert.equal(nonNull.params.length, 3);

  const nullCursor = buildCursorClause({ value: null, id: 7 }, { sort: "doc_date", direction: "desc" });
  assert.match(nullCursor.sql, /IS NULL AND d\.id < \?/);
  assert.equal(buildCursorClause(null, { sort: "name", direction: "asc" }), null);
});

test("every filter kind compiles into its own clause", () => {
  const filters = parseFilters({
    folder: "School",
    includeSubfolders: "true",
    mimeType: "application/pdf",
    minSize: "10",
    maxSize: "1000",
    modifiedFrom: "2026-01-01",
    modifiedTo: "2026-02-01",
    docDateFrom: "2025-01-01",
    docDateTo: "2025-12-31",
    docDateMissing: "false",
    notes: "escrow",
    correspondentId: "3",
    documentTypeId: "4",
    status: "all",
  });
  const where = buildWhere(filters);
  for (const fragment of [
    /left\(d\.object_key_norm, \?\) = \?/,
    /d\.mime_type = \?/,
    /d\.size_bytes >= \?/,
    /d\.size_bytes <= \?/,
    /d\.s3_last_modified >= \?/,
    /d\.s3_last_modified <= \?/,
    /d\.doc_date >= \?/,
    /d\.doc_date <= \?/,
    /EXISTS \(SELECT 1 FROM notes n2/,
    /d\.correspondent_id = \?/,
    /d\.document_type_id = \?/,
  ]) {
    assert.match(where.sql, fragment);
  }
  // The subfolder form adds (length, prefix), so 12 bound parameters in total.
  assert.equal(where.params.length, 12);
});

/**
 * The folder clause compares the stored trailing-slash form, and the DESC cursor
 * must continue past the NULL block instead of stopping at it. Both were real
 * bugs caught by the catalog tests; these pin the SQL shape.
 */
test("folder and null-cursor SQL match the stored values", () => {
  const where = buildWhere(parseFilters({ folder: "School/2017" }));
  assert.deepEqual(where.params, ["catalogued", "School/2017/"]);

  const desc = buildCursorClause({ value: null, id: 5 }, { sort: "doc_date", direction: "desc" });
  assert.equal(desc.sql, "(d.doc_date IS NULL AND d.id < ? OR d.doc_date IS NOT NULL)");

  const asc = buildCursorClause({ value: null, id: 5 }, { sort: "doc_date", direction: "asc" });
  assert.equal(asc.sql, "(d.doc_date IS NULL AND d.id > ?)");
});

test("saved search names are required strings", () => {
  assert.equal(buildSavedSearchName("  Tax PDFs  "), "Tax PDFs");
  assert.throws(() => buildSavedSearchName("   "), /required/);
  assert.throws(() => buildSavedSearchName("x".repeat(121)), /at most 120/);
});

test("filters round-trip to a query string without defaults", () => {
  const filters = parseFilters({ q: "lease", extensions: "pdf,docx", tagIds: "4" });
  const query = filtersToQuery(filters);
  assert.match(query, /q=lease/);
  assert.match(query, /extensions=pdf%2Cdocx/);
  assert.match(query, /tagIds=4/);
  assert.doesNotMatch(query, /status=/);
  assert.doesNotMatch(query, /sort=/);
});
