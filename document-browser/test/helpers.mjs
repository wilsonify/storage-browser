// Shared test fixtures: a D1-shaped wrapper over node:sqlite, an in-memory S3
// listing, a fake Access caller and document builders.
//
// Nothing here touches Cloudflare, AWS or the network. node:sqlite runs the real
// migration file, so foreign keys, unique constraints and indexes are the ones
// the deployment will use.

import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const BUCKET = "064592191516-docs";
const MIGRATION = readFileSync(fileURLToPath(new URL("../migrations/0001_init.sql", import.meta.url)), "utf8");

function pageSize(raw) {
  try {
    return raw.prepare("SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()").get().bytes;
  } catch {
    return null;
  }
}

class Statement {
  constructor(raw, sql, params = []) {
    this.raw = raw;
    this.sql = sql;
    this.params = params;
  }

  bind(...params) {
    return new Statement(this.raw, this.sql, params);
  }

  async all() {
    const prepared = this.raw.prepare(this.sql);
    const rows = prepared.all(...this.params);
    return { results: rows, success: true, meta: { rows_read: rows.length, rows_written: 0, size_after: pageSize(this.raw) } };
  }

  async first() {
    const prepared = this.raw.prepare(this.sql);
    const row = prepared.get(...this.params);
    return row ?? null;
  }

  async run() {
    const prepared = this.raw.prepare(this.sql);
    const info = prepared.run(...this.params);
    return {
      success: true,
      results: [],
      meta: {
        changes: Number(info.changes ?? 0),
        last_row_id: Number(info.lastInsertRowid ?? 0),
        rows_written: Number(info.changes ?? 0),
        size_after: pageSize(this.raw),
      },
    };
  }
}

/** A minimal D1Database: prepare/bind/all/first/run/batch. */
export function createD1(raw) {
  return {
    prepare(sql) {
      return new Statement(raw, sql);
    },
    async batch(statements) {
      raw.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        raw.exec("COMMIT");
        return results;
      } catch (error) {
        raw.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

export function createTestDatabase({ migrate = true } = {}) {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON");
  if (migrate) raw.exec(MIGRATION);
  return { raw, db: createD1(raw) };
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
export async function insertDocument(db, { key, bucket = BUCKET, size = 1000, etag = `"${key}-etag"`, modified = "2026-02-03T04:05:06.000Z", docDate = null, correspondentId = null, documentTypeId = null, status = "catalogued", reviewed = false, notes = null } = {}) {
  const { folderOf, mimeFor, extensionOf } = await import("../src/normalize.mjs");
  const { normalizeText } = await import("../src/filters.mjs");
  const filename = key.split("/").pop();
  const result = await db
    .prepare(
      `INSERT INTO documents (bucket, object_key, filename, filename_norm, object_key_norm, folder, mime_type, extension,
        size_bytes, etag, s3_last_modified, doc_date, correspondent_id, document_type_id, status, reviewed_at,
        first_seen_at, last_seen_at, generation)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    )
    .bind(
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
    )
    .run();

  const id = result.meta.last_row_id;
  if (notes) {
    await db.prepare("INSERT INTO notes (document_id, body, body_norm) VALUES (?, ?, ?)").bind(id, notes, normalizeText(notes)).run();
  }
  return id;
}

export async function createTagRow(db, name, { parentId = null, color = null, description = null } = {}) {
  const { normalizeText } = await import("../src/filters.mjs");
  const result = await db
    .prepare("INSERT INTO tags (name, name_norm, parent_id, color, description) VALUES (?, ?, ?, ?, ?)")
    .bind(name, normalizeText(name), parentId, color, description)
    .run();
  return result.meta.last_row_id;
}
