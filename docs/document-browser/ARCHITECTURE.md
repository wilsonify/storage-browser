# Document Browser: architecture

How the Worker, D1, S3 and the browser fit together, and why each unusual choice
was made. Security properties are in [SECURITY.md](SECURITY.md); deployment in
[OPERATIONS.md](OPERATIONS.md).

## Request flow

```
Browser ──► Cloudflare Access ──► Worker (src/worker.mjs)
                                    │
                                    ├─ OPTIONS            → 204, no CORS grant
                                    ├─ GET /api/health    → public {ok:true}
                                    ├─ /api/*             → verify JWT → handleApi
                                    └─ anything else      → verify JWT → ASSETS
```

Authentication runs **before** routing and before the assets binding, so an
unauthenticated request never reaches D1, S3 or the UI. The S3 adapter is created
lazily per request: a route that only reads D1 never constructs an S3 client.

`public/` is served through the Worker (`run_worker_first`), so the shell and its
modules are protected even though they are static files. A typed route such as
`/documents/12` falls back to `index.html` because the UI uses hash routing.

## Source map

| Module | Responsibility |
| --- | --- |
| `src/worker.mjs` | Auth-first routing, security headers, asset serving, error boundary |
| `src/dev-entry.mjs` | Loopback-only development caller; never reachable in production |
| `src/auth.mjs` | Access JWT verification (RS256, issuer, audience, exp/nbf, key cache) |
| `src/api.mjs` | The v1 API surface; validation and response shaping |
| `src/catalog.mjs` | Every D1 statement: documents, tags, taxonomy, notes, saved searches, exclusions, stats |
| `src/filters.mjs` | Filter parsing, SQL WHERE/ORDER compilation, keyset cursors |
| `src/exclusions.mjs` | Rule validation, JavaScript matcher, SQL predicate |
| `src/sync.mjs` | One-page sync state machine and failed-pass recording |
| `src/s3.mjs` | Read-only S3 adapter, validators, subrequest budget |
| `src/presign/` | WebCrypto SigV4 presigner, virtual-hosted and path-style |
| `src/http.mjs` | JSON responses, body ceiling, validators, error mapping, Range parser |
| `src/normalize.mjs` | Extension, MIME, preview kind, inline safety, Content-Disposition |

Frontend modules: `public/api.js` (fetch wrapper), `public/app.js` (views, bulk
bar, modals, settings), `public/viewer.js` (PDF.js), `public/format.js`,
`public/markdown.js` (escaped rendering), `public/styles.css`.

## D1 schema

`migrations/0001_init.sql` is the only migration. It creates:

| Table | Key points |
| --- | --- |
| `documents` | `UNIQUE(bucket, object_key)`; normalised filename/key; `folder` with trailing slash; `status` catalogued/missing; `generation`; `reviewed_at`; `updated_by` |
| `tags` | self-FK `parent_id ON DELETE SET NULL`; `name_norm` unique |
| `document_tags` | PK `(document_id, tag_id)`, both cascade, index on `tag_id` |
| `correspondents`, `document_types` | `name_norm` unique |
| `notes` | FK to documents, cascade; `body_norm` for search; index on `document_id` |
| `saved_searches` | name plus validated filter JSON |
| `exclusion_rules` | kind `prefix`/`segment`/`suffix`, `pattern`, `pattern_norm`, note; unique `(kind, pattern_norm)` |
| `sync_state` | singleton row `id = 1`: status, cursor, generation, counters, error, `db_size_bytes` |

The migration seeds the two default exclusion rules (`.git` segment, `keys/`
prefix). Indexes cover every listing sort column and both foreign keys used in
filters.

Sizes come from D1's `meta.size_after` on writes; `PRAGMA page_count` is not
available in D1, so the catalogue records the size the platform reports.

## Sync state machine

`advanceSync` does exactly one `ListObjectsV2` page (`MaxKeys: 250`, no
delimiter) per request. The size is set by D1, not S3: a 1,000-object page writes
enough in a few seconds to trip D1's ten-second resource window, so one
invocation now handles a single 250-row upsert batch.

1. Read `sync_state`.
2. If `restart` was requested or the previous pass is not `running`, open a new
   generation: increment `generation`, clear the cursor and counters, set
   `started_at`. Otherwise continue from `cursor`.
3. List one page. Filter excluded keys in JavaScript; count them only.
4. Upsert the included objects (one 250-row batch for a full page).
5. When the page is the last one, mark every catalogued row whose `generation`
   differs as `missing`.
6. Write the cursor, status and counters back to `sync_state`.

Why every seen row is written each pass: the generation is what lets a completed
pass identify rows the bucket no longer contains. Written rows are cheap metadata
updates (≈4.3k against D1's 100k/day), and the counter is what the status line
reports. A pass therefore costs `ceil(objects / 250)` requests and the same
number of D1 write batches. The UI pauses briefly between pages and retries a
`503 database_busy` page with backoff, so a full pass stays inside D1's limit.

SQLite has no `ON CONFLICT` clause on `INSERT ... SELECT`, so each batch is three
statements over the same JSON array — one indexed existence check that keeps the
inserted/updated counters honest, then the two writes:

```sql
SELECT object_key FROM documents WHERE bucket = ? AND object_key IN
  (SELECT json_extract(value, '$.k') FROM json_each(?)) ;
INSERT OR IGNORE INTO documents (...) SELECT ... FROM json_each(?) ;
UPDATE documents AS d SET ... FROM json_each(?) AS j
  WHERE d.bucket = ? AND d.object_key = json_extract(j.value, '$.k') ;
```

An indexed lookup of the chunk's keys beforehand distinguishes inserted from
updated rows without guessing from `changes()`.

A failed page throws; `failSync` records `status = 'failed'` with a bounded,
redacted reason (signed query parameters are replaced). The cursor is left
unchanged, so the next call resumes rather than losing progress.

## Filtering and paging

`parseFilters` validates every field and rejects unknown ones, so a stored saved
search cannot silently ignore a condition. `buildWhere` compiles the filter set
into one WHERE clause with bound parameters, always ANDing the exclusion
predicate first.

- **Text**: keys are stored normalised (NFKD, accents stripped, lowercased) and
  matched with `instr()` rather than `LIKE`, because D1 limits a LIKE pattern to
  50 bytes. Quoted phrases stay whole; terms are capped at 8.
- **Folder**: stored folders include the trailing slash (`School/2017/`), which is
  what distinguishes files in the folder itself from files in a subfolder sharing
  the prefix. `includeSubfolders` uses `substr(object_key_norm, 1, ?)`.
- **Tags**: the tag tree is loaded once and expanded in JavaScript, so "tag plus
  descendants" is a single `IN` list, not a recursive query.
- **Inbox**: unreviewed *or* missing a correspondent, a type or any tag.

Listing uses keyset pagination. The cursor carries the sort field, direction, the
last row's sort value and its id, base64url-encoded; a cursor from another sort or
direction is refused rather than misused. `ORDER BY` puts `id` last as a
tie-breaker, and NULL placement is explicit:

| Direction | NULLs | Cursor continuation |
| --- | --- | --- |
| ASC | last | value greater, or tie with greater id, or any NULL row |
| DESC | first | value smaller, or tie with smaller id |
| ASC cursor on NULL | — | remaining NULL rows with greater id |
| DESC cursor on NULL | — | remaining NULL rows with smaller id **or any non-NULL row** |

The last row is the one case that silently truncates a listing if it is wrong;
`test/filters.test.mjs` pins both directions and `test/catalog.test.mjs` pages a
nullable column to its end.

A page costs one rows query, one count query and one tag query, whatever the page
size. Bulk operations are single statements over `json_each()` arrays, so 100
documents do not become 100 queries.

## Folders and tags

Folders are derived from `object_key`, never listed from S3: `listFolders` groups
catalogued rows by stored folder prefix, strips excluded keys and aggregates child
counts in JavaScript. The result is bounded (`LIMIT 2001`) and reports
`truncated`.

Tags are a tree in D1. Cycle rejection walks the subtree before a move; merge
inserts the source's links into the target, reparents children and deletes the
source in one `batch` transaction. Deleting a tag detaches documents (links
cascade) and leaves children at the root (`ON DELETE SET NULL`).

## Content, viewer and downloads

The bucket has no CORS rule, so a cross-origin `fetch()` of a presigned URL would
be unreadable to JavaScript. Two paths therefore exist:

- **Viewing**: `GET /api/documents/:id/content` streams the object through the
  Worker with `Range` passthrough. PDF.js asks for byte ranges; images ask for the
  whole object. A whole-object read uses the SDK. A ranged read uses a 60-second
  presigned URL and a plain `fetch` with the `Range` header: SigV4 signs every
  header the SDK sends, `Range` included, and the Workers runtime rewrites
  request headers, so S3 answered the SDK's ranged reads with
  `SignatureDoesNotMatch`. A presigned URL signs only `host`, so the Range header
  survives. Responses carry `Content-Disposition` (inline only for PDF, raster
  images and plain text/Markdown), `nosniff`, `no-store`, `Accept-Ranges` and a
  `default-src 'none'; sandbox` CSP so a hostile file cannot execute in this
  origin. HTML, XHTML, SVG and Office files are always attachments with an
  octet-stream type. The shell's CSP allows inline styles (the viewer positions
  highlights and the sync bar reports progress) but no inline or eval script.
- **Downloading**: `POST /api/documents/:id/url` returns a 15-minute presigned URL
  with an attachment disposition. The browser follows it with a normal
  navigation, which needs no CORS.

The presigner (`src/presign/custom.mjs`) derives the signing key once per
credential scope and reuses it, so a page of links costs one HMAC each. It
supports virtual-hosted and path-style endpoints (the local mock and S3-compatible
stores). `test/presign.test.mjs` compares its signature with
`@smithy/signature-v4` for the same canonical request.

`public/viewer.js` lazy-loads PDF.js from the vendored build, renders thumbnails,
supports zoom, rotate, page navigation, text search with highlight and a download
button. Non-PDF types render text or Markdown (escaped) or the download fallback.

## API

All routes are authenticated, return JSON with `no-store`, and accept at most
256 KB. Document reads are bounded and paginated.

| Route | Purpose |
| --- | --- |
| `GET /api/health` | Public health probe |
| `GET /api/bucket/status` | Bucket configuration, sync state, catalogue stats |
| `POST /api/bucket/sync` | Advance one page; `{restart:true}` opens a new pass |
| `GET /api/bucket/sync/status` | Sync state only |
| `GET /api/documents`, `/api/search` | Catalogue listing with filters, sorting, cursor |
| `GET/PATCH /api/documents/:id` | Read or edit metadata |
| `GET/HEAD /api/documents/:id/content` | Same-origin stream with Range |
| `POST /api/documents/:id/url` | Presigned download URL |
| `PUT /api/documents/:id/tags` | Replace a document's tags |
| `GET/POST /api/documents/:id/notes`, `PATCH/DELETE /api/notes/:id` | Notes |
| `PATCH /api/documents/bulk` | Bulk tags, taxonomy, date, reviewed |
| `GET /api/folders` | Folder tree for a path |
| `GET /api/inbox` | Inbox listing plus count |
| `GET /api/stats` | Catalogue, taxonomy and storage statistics |
| `/api/tags`, `/api/tags/:id`, `POST /api/tags/:id/merge` | Tag tree |
| `/api/correspondents`, `/api/document-types` | Taxonomy CRUD |
| `/api/saved-searches` | Stored filter JSON |
| `/api/exclusions` | Exclusion rules |

## Testing architecture

- `test/helpers.mjs` wraps `node:sqlite` in a D1-shaped interface
  (`prepare/bind/all/first/run/batch`, `meta.changes/last_row_id/size_after`) and
  applies the real migration, so foreign keys, uniques and cascades are the ones
  production uses.
- Unit tests cover validators, the presigner (against Smithy), the filter
  compiler, exclusions, HTTP helpers and S3 request shaping with a fake client.
- DB tests cover listing, paging, folders, tags, notes, saved searches, bulk and
  the exclusion guard, plus an `EXPLAIN QUERY PLAN` check that the upsert key and
  the default sort use their indexes.
- Worker tests prove authentication happens before storage or D1, that assets are
  gated, and exercise every API route.
- `scripts/e2e.mjs` runs the Worker in workerd against local D1 and
  `scripts/mock-s3.mjs`, which re-derives SigV4 signatures with `node:crypto`.
  A second phase runs the production entry with Access configured and proves
  signed-out requests are refused before any S3 call.
