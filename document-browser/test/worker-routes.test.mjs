// The rest of the v1 route surface, driven through the Worker so validation,
// error mapping and status codes are exercised together.

import test from "node:test";
import assert from "node:assert/strict";

import { createHandler } from "../src/worker.mjs";
import { authenticatedAs, baseEnv, createMemoryS3, createTestDatabase, insertDocument, s3Object } from "./helpers.mjs";

const ORIGIN = "https://document-browser.example.com";

async function setup() {
  const { db, raw } = await createTestDatabase();
  const s3 = createMemoryS3({ objects: [s3Object("School/a.pdf"), s3Object("Taxes/b.docx")] });
  const env = baseEnv();
  const handler = createHandler({ authenticate: authenticatedAs(), createAdapter: () => s3, createDatabase: () => db });
  const call = (path, { method = "GET", body } = {}) =>
    handler.fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      }),
      env,
    );
  return { db, raw, call };
}

test("document PATCH updates metadata and unknown ids are 404", async () => {
  const { db, call } = await setup();
  const id = await insertDocument(db, { key: "School/a.pdf" });

  const correspondent = await call("/api/correspondents", { method: "POST", body: { name: "Bank" } });
  const { correspondent: bank } = await correspondent.json();

  const patched = await call(`/api/documents/${id}`, {
    method: "PATCH",
    body: { documentDate: "2026-04-01", correspondentId: bank.id, reviewed: true },
  });
  assert.equal(patched.status, 200);
  const body = await patched.json();
  assert.equal(body.document.documentDate, "2026-04-01");
  assert.equal(body.document.correspondentName, "Bank");
  assert.ok(body.document.reviewedAt);

  assert.equal((await call(`/api/documents/${id}`, { method: "PATCH", body: { admin: true } })).status, 400);
  assert.equal((await call("/api/documents/424242")).status, 404);
  assert.equal((await call("/api/documents/424242", { method: "PATCH", body: {} })).status, 404);
  assert.equal((await call("/api/documents/not-a-number")).status, 404);
});

test("notes can be created, listed, edited and deleted through the API", async () => {
  const { db, call } = await setup();
  const id = await insertDocument(db, { key: "School/a.pdf" });

  const created = await call(`/api/documents/${id}/notes`, { method: "POST", body: { body: "Called the bank" } });
  assert.equal(created.status, 201);
  const { note } = await created.json();
  assert.equal(note.createdBy, "user@example.com");

  const listed = await call(`/api/documents/${id}/notes`);
  assert.equal((await listed.json()).notes.length, 1);

  const edited = await call(`/api/notes/${note.id}`, { method: "PATCH", body: { body: "Resolved" } });
  assert.equal(edited.status, 200);
  assert.equal((await edited.json()).note.body, "Resolved");

  assert.equal((await call(`/api/notes/${note.id}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(`/api/documents/${id}/notes`)).status, 200);

  const missing = await call("/api/documents/999999/notes", { method: "POST", body: { body: "x" } });
  assert.equal(missing.status, 404);
});

test("correspondents and document types are CRUD resources", async () => {
  const { call } = await setup();

  const bank = await call("/api/correspondents", { method: "POST", body: { name: "Bank" } });
  assert.equal(bank.status, 201);
  const { correspondent } = await bank.json();
  assert.equal((await call("/api/correspondents")).status, 200);
  assert.equal((await call(`/api/correspondents/${correspondent.id}`, { method: "PATCH", body: { name: "The Bank" } })).status, 200);
  assert.equal((await call(`/api/correspondents/${correspondent.id}`, { method: "DELETE" })).status, 200);

  await call("/api/correspondents", { method: "POST", body: { name: "Bank" } });
  const duplicate = await call("/api/correspondents", { method: "POST", body: { name: "Bank" } });
  assert.equal(duplicate.status, 409, "a duplicate name is a conflict, not a server error");

  const type = await call("/api/document-types", { method: "POST", body: { name: "Statement" } });
  assert.equal(type.status, 201);
  const { documentType } = await type.json();
  assert.equal((await call("/api/document-types")).status, 200);
  assert.equal((await call(`/api/document-types/${documentType.id}`, { method: "PATCH", body: { name: "Statements" } })).status, 200);
  assert.equal((await call(`/api/document-types/${documentType.id}`, { method: "DELETE" })).status, 200);
});

test("tags can be renamed and deleted, and a missing tag is 404", async () => {
  const { call } = await setup();
  const created = await call("/api/tags", { method: "POST", body: { name: "school" } });
  const { tag } = await created.json();

  const renamed = await call(`/api/tags/${tag.id}`, { method: "PATCH", body: { name: "School work", color: "#123456" } });
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json()).tag.name, "School work");

  assert.equal((await call("/api/tags/9999", { method: "PATCH", body: { name: "x" } })).status, 404);
  assert.equal((await call(`/api/tags/${tag.id}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(`/api/tags/${tag.id}`, { method: "DELETE" })).status, 404);
});

test("saved searches and exclusions can be edited and removed", async () => {
  const { call } = await setup();
  const created = await call("/api/saved-searches", { method: "POST", body: { name: "Leases", filters: { q: "lease" } } });
  const { savedSearch } = await created.json();

  const listed = await call("/api/saved-searches");
  assert.equal((await listed.json()).savedSearches.length, 1);

  const patched = await call(`/api/saved-searches/${savedSearch.id}`, { method: "PATCH", body: { name: "Leases 2026" } });
  assert.equal(patched.status, 200);
  assert.equal((await patched.json()).savedSearch.name, "Leases 2026");
  assert.equal((await call("/api/saved-searches/9999", { method: "PATCH", body: { name: "x" } })).status, 404);
  assert.equal((await call(`/api/saved-searches/${savedSearch.id}`, { method: "DELETE" })).status, 200);

  const rule = await call("/api/exclusions", { method: "POST", body: { kind: "suffix", pattern: ".pem" } });
  const { exclusion } = await rule.json();
  assert.equal((await call(`/api/exclusions/${exclusion.id}`, { method: "DELETE" })).status, 200);
});

test("folders, search and bulk edit answer from the catalog", async () => {
  const { db, call } = await setup();
  const first = await insertDocument(db, { key: "School/2017/a.pdf" });
  await insertDocument(db, { key: "School/2018/b.pdf" });

  const folders = await call("/api/folders?path=School");
  assert.equal(folders.status, 200);
  assert.deepEqual((await folders.json()).folders.map((folder) => folder.name), ["2017", "2018"]);

  const search = await call("/api/search?q=a.pdf");
  assert.equal(search.status, 200);
  assert.equal((await search.json()).documents.length, 1);

  const tag = await call("/api/tags", { method: "POST", body: { name: "school" } });
  const { tag: created } = await tag.json();
  const bulk = await call("/api/documents/bulk", {
    method: "PATCH",
    body: { ids: [first], addTagIds: [created.id], reviewed: true },
  });
  assert.equal(bulk.status, 200);
  assert.equal((await bulk.json()).documents, 1);
});

test("a JSON array body is refused", async () => {
  const { call } = await setup();
  const response = await call("/api/tags", { method: "POST", body: [{ name: "x" }] });
  assert.equal(response.status, 400);
  assert.match((await response.json()).message, /JSON object/);
});
