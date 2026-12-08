import test from "node:test";
import assert from "node:assert/strict";

import { typeLabel } from "../public/format.js";
import {
  MAX_BULK_SELECTION,
  NO_EXTENSION,
  applySelection,
  describeActiveFilters,
  filterParamsFromEntries,
  reviewProgress,
  reviewShortcutFor,
  sortParams,
  withoutFilter,
} from "../public/ui.js";

const taxonomy = {
  tags: [
    { id: 2, name: "School" },
    { id: 5, name: "Tax" },
  ],
  correspondents: [{ id: 7, name: "Bank" }],
  documentTypes: [{ id: 3, name: "Statement" }],
};

test("typeLabel names common document formats and falls back to the MIME kind", () => {
  assert.equal(typeLabel("docx"), "Word");
  assert.equal(typeLabel("xlsx"), "Excel");
  assert.equal(typeLabel("pptx"), "PowerPoint");
  assert.equal(typeLabel("pdf"), "PDF");
  assert.equal(typeLabel("md"), "Markdown");
  assert.equal(typeLabel("png"), "Image");
  assert.equal(typeLabel("", "application/pdf"), "PDF");
  assert.equal(typeLabel("", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"), "Word");
  assert.equal(typeLabel("", "text/plain"), "Text");
  assert.equal(typeLabel("", "application/zip"), "Archive");
  assert.equal(typeLabel("", "application/octet-stream"), "File");
});

test("active filters describe every visible URL filter and ignore sort and paging", () => {
  const params = new URLSearchParams({
    q: "tax return",
    extensions: `pdf,${NO_EXTENSION}`,
    tagIds: "2,5",
    correspondentId: "7",
    documentTypeId: "3",
    docDateFrom: "2020-01-01",
    minSize: "2048",
    status: "missing",
    sort: "name",
    direction: "desc",
    limit: "50",
  });

  const chips = describeActiveFilters(params, taxonomy);
  const byKey = new Map(chips.map((chip) => [chip.key, chip]));

  assert.equal(byKey.get("q").value, "“tax return”");
  assert.equal(byKey.get("extensions").value, ".pdf, no extension");
  assert.equal(byKey.get("tagIds").value, "#School, #Tax");
  assert.equal(byKey.get("correspondentId").value, "Bank");
  assert.equal(byKey.get("documentTypeId").value, "Statement");
  assert.equal(byKey.get("minSize").value, "≥ 2.0 KB");
  assert.equal(byKey.get("docDateFrom").value, "2020-01-01");
  assert.equal(byKey.get("status").value, "Missing from the bucket");
  assert.equal(byKey.has("sort"), false);
  assert.equal(byKey.has("direction"), false);
  assert.equal(byKey.has("limit"), false);

  // The inbox is catalogued by definition, so a status parameter is not one of
  // its active filters even when an old URL still carries one.
  assert.equal(describeActiveFilters(params, taxonomy, { inbox: true }).some((chip) => chip.key === "status"), false);
});

test("folder, subfolder, notes and exact-state filters are described", () => {
  const chips = describeActiveFilters(
    new URLSearchParams({
      folder: "School/2017",
      includeSubfolders: "true",
      notes: "renewal",
      docDateMissing: "true",
      status: "all",
      includeTagDescendants: "false",
    }),
    taxonomy,
  );
  const values = Object.fromEntries(chips.map((chip) => [chip.key, chip.value]));
  assert.equal(values.folder, "School/2017");
  assert.equal(values.includeSubfolders, "Included");
  assert.equal(values.notes, "“renewal”");
  assert.equal(values.docDateMissing, "Missing");
  assert.equal(values.status, "Any state");
  assert.equal(values.includeTagDescendants, "Children excluded");
});

test("the default catalog state and absent filters produce no chips", () => {
  assert.deepEqual(describeActiveFilters(new URLSearchParams({ status: "catalogued", sort: "path" }), taxonomy), []);
});

test("removing a chip preserves other filters and sort but drops the cursor", () => {
  const params = new URLSearchParams({ q: "tax", tagIds: "2", sort: "name", direction: "desc", cursor: "abc" });
  const next = withoutFilter(params, "tagIds");
  assert.equal(next.get("tagIds"), null);
  assert.equal(next.get("q"), "tax");
  assert.equal(next.get("sort"), "name");
  assert.equal(next.get("direction"), "desc");
  assert.equal(next.get("cursor"), null);
  assert.equal(params.get("tagIds"), "2");
});

test("sorting the active column flips direction; a new column starts ascending", () => {
  const params = new URLSearchParams({ q: "tax", sort: "size", direction: "desc", cursor: "abc" });

  const same = sortParams(params, "size", "size", "desc");
  assert.equal(same.get("sort"), "size");
  assert.equal(same.get("direction"), "asc");
  assert.equal(same.get("cursor"), null);
  assert.equal(same.get("q"), "tax");

  const next = sortParams(params, "name", "size", "desc");
  assert.equal(next.get("sort"), "name");
  assert.equal(next.get("direction"), "asc");
  assert.equal(params.get("sort"), "size");
});

test("the filter form converts KB to bytes and omits the default state", () => {
  const params = filterParamsFromEntries([
    ["q", "  tax  "],
    ["status", "catalogued"],
    ["minSizeKb", "2"],
    ["extensions", ""],
    ["docDateFrom", "2020-01-01"],
  ]);
  assert.equal(params.get("q"), "tax");
  assert.equal(params.get("minSize"), "2048");
  assert.equal(params.get("docDateFrom"), "2020-01-01");
  assert.equal(params.get("status"), null);
  assert.equal(params.get("extensions"), null);

  const missing = filterParamsFromEntries([["status", "missing"]]);
  assert.equal(missing.get("status"), "missing");
});

test("review progress is catalogue-wide and clamped", () => {
  const progress = reviewProgress(4298, 4241);
  assert.equal(progress.total, 4298);
  assert.equal(progress.unreviewed, 4241);
  assert.equal(progress.reviewed, 57);
  assert.equal(progress.percent, (57 / 4298) * 100);
  assert.equal(progress.label, "Catalogue review progress: 57 of 4298 reviewed · 4241 to go");

  assert.equal(reviewProgress(10, 12).reviewed, 0);
  assert.equal(reviewProgress(10, -2).reviewed, 10);
  assert.equal(reviewProgress(0, 0).percent, 0);
});

test("review shortcuts ignore modifiers, repeats and composition", () => {
  assert.equal(reviewShortcutFor("R"), "r");
  assert.equal(reviewShortcutFor("j"), "j");
  assert.equal(reviewShortcutFor("K"), "k");
  assert.equal(reviewShortcutFor("r", { shiftKey: true }), null);
  assert.equal(reviewShortcutFor("r", { ctrlKey: true }), null);
  assert.equal(reviewShortcutFor("r", { metaKey: true }), null);
  assert.equal(reviewShortcutFor("r", { altKey: true }), null);
  assert.equal(reviewShortcutFor("r", { repeat: true }), null);
  assert.equal(reviewShortcutFor("r", { isComposing: true }), null);
  assert.equal(reviewShortcutFor("r", { defaultPrevented: true }), null);
  assert.equal(reviewShortcutFor("x"), null);
});

test("selection stops exactly at the bulk ceiling and unselecting always works", () => {
  const full = new Set(Array.from({ length: MAX_BULK_SELECTION }, (_, index) => index + 1));
  const capped = applySelection(full, 999, true);
  assert.equal(capped.capped, true);
  assert.equal(capped.selection.size, MAX_BULK_SELECTION);
  assert.equal(capped.selection.has(999), false);

  const removed = applySelection(new Set([1, 2]), 2, false);
  assert.equal(removed.capped, false);
  assert.deepEqual([...removed.selection], [1]);

  const duplicate = applySelection(new Set([1]), 1, true);
  assert.equal(duplicate.capped, false);
  assert.equal(duplicate.selection.size, 1);

  const small = applySelection(new Set([1]), 2, true, 2);
  assert.equal(small.selection.size, 2);
  const over = applySelection(new Set([1, 2]), 3, true, 2);
  assert.equal(over.capped, true);
});
