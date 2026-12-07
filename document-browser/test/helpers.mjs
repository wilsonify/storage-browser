// Shared test fixtures: a real PostgreSQL (PGlite) behind the production `pg`
// driver, an in-memory S3 listing, a fake Access caller and document builders.
//
// Nothing here touches Cloudflare, AWS, Neon or the network. PGlite runs the
// real PostgreSQL 18 engine in-process and `createPgConfig()` connects to it
// through node-postgres, so placeholders, type parsers, transactions and error
// codes are the same ones production uses. Each test gets its own schema, so
// indexes, foreign keys, cascades and sequences are the real ones without paying
// a database start-up per test.
//
// This suite is local verification only; `npm run test:pg` runs the same
// behaviour against a Neon PostgreSQL 19 branch and is the cutover gate.

import { PGlite } from "@electric-sql/pglite";
import { createPgConfig } from "@electric-sql/pglite/node-postgres";
import pg from "pg";

import { createDb, toPgParams } from "../src/db.mjs";
import { runMigrations } from "../scripts/migrate.mjs";

const { Client } = pg;

export const BUCKET = "064592191516-docs";

let shared = null;
let schemaCounter = 0;

async function sharedDatabase() {
  if (!shared) {
    const pglite = new PGlite();
    await pglite.waitReady;
    const client = new Client(createPgConfig({ db: pglite }));
    await client.connect();
    shared = { pglite, client };
  }
  return shared;
}

/**
 * Creates an isolated catalogue schema and returns a `db` handle for it.
 * Tests run sequentially within a file, so the shared session's search_path is
 * stable for the duration of each test.
 */
export async function createTestDatabase({ migrate = true } = {}) {
  const { client } = await sharedDatabase();
  const schema = `test_${(schemaCounter += 1)}`;
  await client.query(`CREATE SCHEMA ${schema}`);
  await client.query(`SET search_path TO ${schema}`);
  // The real runner, so a new migration is exercised by every test that needs a
  // schema rather than only by the ones that read files directly.
  if (migrate) await runMigrations(client, { log: () => {} });

  const db = createDb({ clientFactory: async () => client });
  const raw = {
    async query(sql, params = []) {
      return client.query(toPgParams(sql), params);
    },
  };
  return { db, raw, schema };
}

export function baseEnv(overrides = {}) {
  return {
    ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
    ACCESS_AUD: "aud-tag",
    DOCUMENT_BROWSER_BUCKET: BUCKET,
    ALLOWED_BUCKETS: BUCKET,
    AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
    AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
    AWS_REGION: "us-east-1",
    S3_ENDPOINT: "",
    // The connection string is never dialled in tests: the injected
    // createDatabase returns the PGlite-backed handle instead.
    HYPERDRIVE: { connectionString: "postgres://hyperdrive.invalid/document-browser" },
    ASSETS: {
      // Static hosting answers only real file paths; anything else is a 404 the
      // Worker turns into the single-page shell.
      fetch: async (request) => {
        const url = new URL(request.url);
        const isFile = /\.[a-z0-9]+$/i.test(url.pathname);
        if (!isFile) return new Response("not found", { status: 404 });
        return new Response(`asset:${url.pathname}`, { status: 200, headers: { "Content-Type": "text/plain" } });
      },
    },
    ...overrides,
  };
}

export function authenticatedAs(claims = { sub: "user-1", email: "user@example.com" }) {
  return async () => ({ ok: true, claims });
}

export function unauthenticated(status = 401) {
  return async () => ({ ok: false, status, reason: "test" });
}

/** In-memory ListObjectsV2 with keyset pagination across pages of `pageSize`. */
export function createMemoryS3({ objects = [], pageSize = 1000, bucket = BUCKET, calls = [] } = {}) {
  const sorted = [...objects].sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));

  return {
    calls,
    objects: sorted,
    bucket,
    async listPage({ continuationToken = null, maxKeys = 1000 } = {}) {
      calls.push({ type: "listPage", continuationToken, maxKeys });
      // The token is the key of the first object on the next page, which is what
      // a real ListObjectsV2 continuation token resolves to.
      const start = continuationToken ? Math.max(0, sorted.findIndex((object) => object.key === continuationToken)) : 0;
      const slice = sorted.slice(start, start + Math.min(pageSize, maxKeys));
      const next = sorted[start + slice.length];
      return {
        bucket,
        objects: slice,
        isTruncated: Boolean(next),
        nextToken: next ? next.key : null,
      };
    },
    async getObject(key, { range = null } = {}) {
      calls.push({ type: "getObject", key, range });
      const object = sorted.find((candidate) => candidate.key === key);
      if (!object) {
        const error = new Error("NoSuchKey");
        error.name = "NoSuchKey";
        error.$metadata = { httpStatusCode: 404 };
        throw error;
      }
      const bytes = object.bytes || new TextEncoder().encode(`content of ${key}`);
      return {
        key,
        body: new Blob([bytes]).stream(),
        status: range ? 206 : 200,
        contentRange: range ? `bytes 0-${bytes.length - 1}/${bytes.length}` : null,
        contentLength: bytes.length,
        contentType: object.contentType || "application/octet-stream",
        etag: object.etag || '"etag"',
        acceptRanges: "bytes",
        bytes,
      };
    },
  };
}

export function s3Object(key, { size = 1200, etag = `"${key.length}-etag"`, lastModified = "2026-01-02T03:04:05.000Z" } = {}) {
  return { key, size, etag, lastModified };
}

/** Inserts a catalog row directly, bypassing sync, for read-path tests. */
export async function insertDocument(
  db,
  {
    key,
    bucket = BUCKET,
    size = 1000,
    etag = `"${key}-etag"`,
    modified = "2026-02-03T04:05:06.000Z",
    docDate = null,
    correspondentId = null,
    documentTypeId = null,
    status = "catalogued",
    reviewed = false,
    notes = null,
    excluded = null,
  } = {},
) {
  const { folderOf, mimeFor, extensionOf } = await import("../src/normalize.mjs");
  const { normalizeText } = await import("../src/filters.mjs");
  const filename = key.split("/").pop();
  const row = await db.one(
    `INSERT INTO documents (bucket, object_key, filename, filename_norm, object_key_norm, folder, mime_type, extension,
        size_bytes, etag, s3_last_modified, doc_date, correspondent_id, document_type_id, status, reviewed_at,
        first_seen_at, last_seen_at, generation, is_excluded)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, COALESCE(?, document_key_is_excluded(?)))
       RETURNING id`,
    [
      bucket,
      key,
      filename,
      normalizeText(filename),
      normalizeText(key),
      folderOf(key),
      mimeFor(key),
      extensionOf(key),
      size,
      etag,
      modified,
      docDate,
      correspondentId,
      documentTypeId,
      status,
      reviewed ? "2026-01-01T00:00:00.000Z" : null,
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
      excluded,
      normalizeText(key),
    ],
  );

  const id = row.id;
  if (notes) {
    await db.query("INSERT INTO notes (document_id, body, body_norm) VALUES (?, ?, ?)", [id, notes, normalizeText(notes)]);
  }
  return id;
}

export async function createTagRow(db, name, { parentId = null, color = null, description = null } = {}) {
  const { normalizeText } = await import("../src/filters.mjs");
  const row = await db.one(
    "INSERT INTO tags (name, name_norm, parent_id, color, description) VALUES (?, ?, ?, ?, ?) RETURNING id",
    [name, normalizeText(name), parentId, color, description],
  );
  return row.id;
}
