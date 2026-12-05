// Worker boundary tests: authentication runs before any storage or database
// access, security headers are applied everywhere, and the API routes behave.
//
// S3 is an in-memory adapter and D1 is node:sqlite, so nothing here reaches the
// network. The real D1 and `wrangler dev` paths are covered separately by the
// e2e script.

import test from "node:test";
import assert from "node:assert/strict";

import { createHandler } from "../src/worker.mjs";
import { authenticate as realAuthenticate } from "../src/auth.mjs";
import { CONTENT_SECURITY_POLICY } from "../src/http.mjs";
import {
  baseEnv,
  createMemoryS3,
  createTestDatabase,
  authenticatedAs,
  insertDocument,
  s3Object,
  unauthenticated,
} from "./helpers.mjs";

const ORIGIN = "https://document-browser.example.com";

async function setup({ objects = [], env: extraEnv = {}, claims } = {}) {
  const { db, raw } = createTestDatabase();
  const s3 = createMemoryS3({ objects });
  const env = baseEnv({ DB: db, ...extraEnv });
  const handler = createHandler({ authenticate: authenticatedAs(claims), createAdapter: () => s3 });
  const call = (path, { method = "GET", headers = {}, body } = {}) =>
    handler.fetch(new Request(`${ORIGIN}${path}`, { method, headers, body }), env);
  return { db, raw, s3, env, handler, call };
}

test("health is public and never authenticates or touches the database", async () => {
  let authCalls = 0;
  const env = baseEnv({ DB: undefined });
  const handler = createHandler({
    authenticate: async () => {
      authCalls += 1;
      return { ok: false, status: 401 };
    },
    createAdapter: () => {
      throw new Error("storage must not be constructed");
    },
  });
  const response = await handler.fetch(new Request(`${ORIGIN}/api/health`), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, service: "document-browser" });
  assert.equal(authCalls, 0);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("an unauthenticated API request is 401 before the database or storage is touched", async () => {
  let adapterCalls = 0;
  const handler = createHandler({
    authenticate: unauthenticated(401),
    createAdapter: () => {
      adapterCalls += 1;
      return {};
    },
  });
  const response = await handler.fetch(new Request(`${ORIGIN}/api/documents`), baseEnv({ DB: undefined }));
  assert.equal(response.status, 401);
  assert.equal(adapterCalls, 0);
  assert.equal(response.headers.get("www-authenticate"), "Bearer");
  const body = await response.json();
  assert.equal(body.error, "unauthorized");
});

test("missing Access configuration fails closed with 503", async () => {
  const handler = createHandler();
  const env = { ...baseEnv({ DB: undefined }), ACCESS_TEAM_DOMAIN: undefined, ACCESS_AUD: undefined };
  const response = await handler.fetch(new Request(`${ORIGIN}/api/stats`), env);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "auth_not_configured");
});

test("an authentication exception is a 503, never a bypass", async () => {
  const handler = createHandler({
    authenticate: async () => {
      throw new Error("jwks unreachable");
    },
  });
  const response = await handler.fetch(new Request(`${ORIGIN}/`), baseEnv({ DB: undefined }));
  assert.equal(response.status, 503);
});

test("assets are served only after authentication and carry the CSP", async () => {
  const { call } = await setup();
  const response = await call("/app.js");
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "asset:/app.js");
  assert.equal(response.headers.get("content-security-policy"), CONTENT_SECURITY_POLICY);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
});

test("a typed view path falls back to the single-page shell", async () => {
  const { call } = await setup();
  const response = await call("/documents/12");
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "asset:/index.html");
});

test("asset writes are refused and OPTIONS grants no CORS", async () => {
  const { call } = await setup();
  const write = await call("/app.js", { method: "PUT", body: "x" });
  assert.equal(write.status, 405);
  assert.equal(write.headers.get("allow"), "GET, HEAD");

  const preflight = await call("/api/documents", { method: "OPTIONS" });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), null);
  assert.match(preflight.headers.get("allow"), /PATCH/);
});

test("a missing ASSETS binding is a clear 503", async () => {
  const { call } = await setup({ env: { ASSETS: undefined } });
  const response = await call("/");
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "assets_unavailable");
});

test("document listing serves catalog rows with paging and the catalog notice", async () => {
  const { db, call } = await setup();
  await insertDocument(db, { key: "School/2017/lecture.pdf" });
  await insertDocument(db, { key: "keys/id_rsa" });
  const response = await call("/api/documents?sort=name&limit=10");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.documents.length, 1);
  assert.equal(body.documents[0].filename, "lecture.pdf");
  assert.equal(body.scope, "catalog");
  assert.match(body.notices[0], /not document contents/);
});

test("unknown filters and oversized bulk edits are 400s", async () => {
  const { call } = await setup();
  assert.equal((await call("/api/documents?sort=relevance")).status, 400);
  assert.equal((await call("/api/documents?minSize=abc")).status, 400);

  const tooMany = await call("/api/documents/bulk", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids: Array.from({ length: 101 }, (_, index) => index + 1) }),
  });
  assert.equal(tooMany.status, 400);

  const big = await call("/api/tags", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "x".repeat(300 * 1024) }),
  });
  assert.equal(big.status, 400);
});

test("single documents and tag assignment work through the API", async () => {
  const { db, call } = await setup();
  const id = await insertDocument(db, { key: "School/note.txt" });

  const created = await call("/api/tags", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "school" }),
  });
  assert.equal(created.status, 201);
  const { tag } = await created.json();

  const assigned = await call(`/api/documents/${id}/tags`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tagIds: [tag.id] }),
  });
  assert.equal(assigned.status, 200);
  assert.deepEqual((await assigned.json()).tagIds, [tag.id]);

  const document = await call(`/api/documents/${id}`);
  assert.equal(document.status, 200);
  assert.deepEqual((await document.json()).document.tags.map((row) => row.name), ["school"]);

  const merged = await call(`/api/tags/${tag.id}/merge`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ intoId: tag.id }),
  });
  assert.equal(merged.status, 400, "merging a tag into itself is refused");
});

test("saved searches and exclusions validate their input", async () => {
  const { call } = await setup();
  const saved = await call("/api/saved-searches", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Tax PDFs", filters: { q: "tax", extensions: "pdf" } }),
  });
  assert.equal(saved.status, 201);

  const bad = await call("/api/saved-searches", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Nope", filters: { sort: "relevance" } }),
  });
  assert.equal(bad.status, 400);

  const exclusion = await call("/api/exclusions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "prefix", pattern: "paperless/", note: "triage" }),
  });
  assert.equal(exclusion.status, 201);

  const list = await call("/api/exclusions");
  const body = await list.json();
  assert.ok(body.exclusions.some((rule) => rule.pattern === "paperless/"));
  assert.equal(JSON.stringify(body).includes("keys/private"), false);
});

test("content is streamed same-origin with Range support and hardened headers", async () => {
  const { db, call } = await setup({ objects: [s3Object("paperless/a.pdf")] });
  const id = await insertDocument(db, { key: "paperless/a.pdf" });

  const response = await call(`/api/documents/${id}/content`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/pdf");
  assert.match(response.headers.get("content-disposition"), /^inline;/);
  assert.match(response.headers.get("content-security-policy"), /sandbox/);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");

  const ranged = await call(`/api/documents/${id}/content`, { headers: { Range: "bytes=0-1" } });
  assert.equal(ranged.status, 206);
  assert.match(ranged.headers.get("content-range"), /^bytes 0-/);

  const invalid = await call(`/api/documents/${id}/content`, { headers: { Range: "bytes=5-1" } });
  assert.equal(invalid.status, 416);

  const head = await call(`/api/documents/${id}/content`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("unsupported file types are served as attachments, never rendered", async () => {
  const { db, call } = await setup({ objects: [s3Object("paperless/form.docx")] });
  const id = await insertDocument(db, { key: "paperless/form.docx" });
  const response = await call(`/api/documents/${id}/content`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/octet-stream");
  assert.match(response.headers.get("content-disposition"), /^attachment;/);
});

test("an excluded object cannot be read or downloaded even by id", async () => {
  const { db, call, raw } = await setup({ objects: [s3Object("keys/id_rsa")] });
  await insertDocument(db, { key: "keys/id_rsa" });
  const id = raw.prepare("SELECT id FROM documents WHERE object_key = 'keys/id_rsa'").get().id;

  assert.equal((await call(`/api/documents/${id}`)).status, 404);
  assert.equal((await call(`/api/documents/${id}/content`)).status, 404);
  assert.equal(
    (
      await call(`/api/documents/${id}/url`, {
        method: "POST",
      })
    ).status,
    404,
  );

  // Subresources and mutations must not offer a side door to the hidden row.
  assert.equal((await call(`/api/documents/${id}/notes`)).status, 404);
  const json = { "Content-Type": "application/json" };
  assert.equal(
    (await call(`/api/documents/${id}/notes`, { method: "POST", headers: json, body: JSON.stringify({ body: "leak" }) })).status,
    404,
  );
  const hiddenPatch = await call(`/api/documents/${id}`, { method: "PATCH", headers: json, body: JSON.stringify({ reviewed: true }) });
  assert.equal(hiddenPatch.status, 404, await hiddenPatch.clone().text());
  const bulk = await call("/api/documents/bulk", { method: "PATCH", headers: json, body: JSON.stringify({ ids: [id], reviewed: true }) });
  assert.equal(bulk.status, 200);
  assert.equal((await bulk.json()).documents, 0);
  assert.equal(raw.prepare("SELECT reviewed_at FROM documents WHERE id = ?").get(id).reviewed_at, null);

  raw.prepare("INSERT INTO notes (document_id, body, body_norm) VALUES (?, 'secret', 'secret')").run(id);
  const noteId = raw.prepare("SELECT id FROM notes WHERE document_id = ?").get(id).id;
  assert.equal((await call(`/api/notes/${noteId}`, { method: "PATCH", headers: json, body: JSON.stringify({ body: "leak" }) })).status, 404);
  assert.equal((await call(`/api/notes/${noteId}`, { method: "DELETE" })).status, 404);
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM notes WHERE id = ?").get(noteId).n, 1);

  raw.prepare("INSERT INTO correspondents (name, name_norm) VALUES ('Hidden Bank', 'hidden bank')").run();
  const correspondentId = raw.prepare("SELECT id FROM correspondents WHERE name = 'Hidden Bank'").get().id;
  raw.prepare("UPDATE documents SET correspondent_id = ? WHERE id = ?").run(correspondentId, id);
  const correspondents = await (await call("/api/correspondents")).json();
  assert.equal(correspondents.correspondents.find((row) => row.id === correspondentId).documentCount, 0);
});

test("download URLs are presigned, short-lived and never expose the secret", async () => {
  const { db, call } = await setup({ objects: [s3Object("paperless/a.pdf")] });
  const id = await insertDocument(db, { key: "paperless/a.pdf" });
  const response = await call(`/api/documents/${id}/url`, { method: "POST" });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.match(body.url, /^https:\/\/064592191516-docs\.s3\.us-east-1\.amazonaws\.com\/paperless\/a\.pdf\?/);
  assert.match(body.url, /X-Amz-Signature=[0-9a-f]{64}/);
  assert.match(body.url, /X-Amz-Expires=900/);
  assert.match(body.url, /response-content-disposition=attachment/);
  assert.equal(body.expiresInSeconds, 900);
  assert.doesNotMatch(body.url, /wJalrXUtnFEMI/);
});

test("download URLs need configured credentials", async () => {
  const { db, call } = await setup({ objects: [s3Object("paperless/a.pdf")], env: { AWS_ACCESS_KEY_ID: "", AWS_SECRET_ACCESS_KEY: "" } });
  const id = await insertDocument(db, { key: "paperless/a.pdf" });
  const response = await call(`/api/documents/${id}/url`, { method: "POST" });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "storage_not_configured");
});

test("a sync call advances one page through the API and records state", async () => {
  const objects = [s3Object("School/a.pdf"), s3Object("School/b.pdf"), s3Object("keys/id_rsa")];
  const { call, db } = await setup({ objects });
  const response = await call("/api/bucket/sync", { method: "POST" });
  assert.equal(response.status, 202);
  const body = await response.json();
  assert.equal(body.page.objects, 3);
  assert.equal(body.page.excluded, 1);
  assert.equal(body.page.inserted, 2);
  assert.equal(body.page.finished, true);
  assert.equal(body.sync.status, "completed");

  const status = await call("/api/bucket/sync/status");
  assert.equal((await status.json()).sync.objectsSeen, 3);
  assert.equal((await db.prepare("SELECT COUNT(*) AS total FROM documents").first()).total, 2);
});

test("a failing sync returns 502 and records a redacted reason", async () => {
  const { db, env } = await setup();
  const handler = createHandler({
    authenticate: authenticatedAs(),
    createAdapter: () => ({
      async listPage() {
        throw new Error("AccessDenied X-Amz-Signature=deadbeef");
      },
    }),
  });
  const response = await handler.fetch(new Request(`${ORIGIN}/api/bucket/sync`, { method: "POST" }), env);
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.error, "sync_failed");
  assert.doesNotMatch(JSON.stringify(body), /deadbeef/);
  assert.doesNotMatch((await db.prepare("SELECT error FROM sync_state WHERE id = 1").first()).error, /deadbeef/);
});

test("bucket status, stats and inbox answer with catalog state", async () => {
  const { db, call } = await setup();
  await insertDocument(db, { key: "School/unfiled.pdf" });

  const bucket = await call("/api/bucket/status");
  const bucketBody = await bucket.json();
  assert.equal(bucketBody.readOnly, true);
  assert.equal(bucketBody.sync.status, "idle");
  assert.equal(bucketBody.bucket, "064592191516-docs");

  const stats = await call("/api/stats");
  assert.equal((await stats.json()).stats.documents.total, 1);

  const inbox = await call("/api/inbox");
  assert.equal((await inbox.json()).inboxCount, 1);
});

test("unknown API routes are 404 and methods on known routes are explicit", async () => {
  const { call } = await setup();
  assert.equal((await call("/api/nope")).status, 404);
  const method = await call("/api/documents/bulk", { method: "POST" });
  assert.equal(method.status, 405);
});

test("the default handler verifies Access tokens, not test stubs", async () => {
  // A request with no token must be rejected by the real verifier, proving the
  // shipped default is the Access check rather than an open pass-through.
  assert.equal(typeof realAuthenticate, "function");
  const handler = createHandler({ createAdapter: () => ({}) });
  const response = await handler.fetch(new Request(`${ORIGIN}/api/stats`), baseEnv({ DB: undefined }));
  assert.equal(response.status, 401);
});
