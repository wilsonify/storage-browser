# Document Browser: approved plan (historical)

> **Historical record.** This is the plan the first implementation was built from,
> when the catalogue ran on Cloudflare D1. Storage has since moved to Neon
> PostgreSQL behind Hyperdrive: D1 statements below are superseded by
> [ARCHITECTURE.md](ARCHITECTURE.md), and the cutover runbook is in
> [OPERATIONS.md](OPERATIONS.md). Scope and non-goals still describe the product.

The plan this application was built from, kept as the record of what was in scope
and what was deliberately left out. Implementation notes live in
[ARCHITECTURE.md](ARCHITECTURE.md); deployment and capacity numbers live in
[OPERATIONS.md](OPERATIONS.md).

## Scope change from the first draft

**Removed:** FTS5 and all full-text indexing; `document_pages` and
`document_search`; PDF/Office text extraction; Tesseract/OCR; indexing jobs,
claims, leases, retries and IndexedDB processing state; Mammoth, SheetJS and
JSZip (Office files are download-only).

**Kept:** PDF.js viewer, Access-gated Worker, D1 metadata catalogue, hierarchical
tags, saved searches, inbox, presigned downloads, the target URL
`https://document-browser.tom-andrew-wilson.workers.dev/`.

## Verified facts at approval

- `storage-browser` repository; `document-browser/` was empty; siblings
  `photo-browser`, `audio-browser`, `s3-browser`; docs in `docs/`; no OpenSpec,
  no existing D1 usage.
- Cloudflare account `76da0eb2…` with `wrangler` logged in; Worker
  `document-browser` absent (API error 10007, URL 404); the only database was an
  unrelated `dex-oidc`; account subdomain `tom-andrew-wilson`; Access team
  `renewed-renaissance.cloudflareaccess.com`.
- Bucket `064592191516-docs`: private (public access blocked, no bucket policy,
  anonymous `403`), `us-east-1`, no CORS rule; 5,879 objects / 3.17 GB at the time
  of the survey; 476 pdf, 274 docx, 179 xlsx, 114 pptx, 349 txt, 1,033 htm,
  309 csv, 209 webp, 101 png; prefixes School 3,369, paperless 1,171, Chords
  1,037, Taxes 97; contains `.git/` internals and `keys/`.
- Reusable from siblings: `auth.mjs`, a tested WebCrypto presigner, S3 validators,
  `check-deploy`/`coverage` scripts and a mock-S3 e2e pattern. Node 24.15,
  wrangler 4.169, AWS CLI as IAM user `thom`.
- Limits: Workers Free 100k requests/day and 10 ms CPU; D1 Free 500 MB, 5M rows
  read/day, 100k written/day, 50 queries per invocation, 100 KB SQL, 100 bound
  parameters, 2 MB row. D1 size must come from `meta.size_after` because
  `PRAGMA page_count` is denied.

The capacity spike re-measured the bucket after implementation; the current
numbers are in [OPERATIONS.md](OPERATIONS.md#measured-capacity).

## Architecture

- New Worker `document-browser`; committed `wrangler.example.jsonc` plus a
  gitignored `wrangler.jsonc`; `nodejs_compat`, the `@aws-sdk/xml-builder` alias,
  `assets: ./public` with `run_worker_first`, D1 binding `DB`.
- Vanilla HTML/CSS/JS ES modules; no framework or bundler; assets are
  authenticated through the Worker.
- Auth: `auth.mjs` copied verbatim with a provenance header; everything except
  `/api/health` and `OPTIONS` fails closed `401`/`503`. Metadata edits record
  `claims.sub`/email.
- S3 read-only: ListObjectsV2 (250 per page after production D1 rejected
  1,000-object bursts; one page per sync call),
  HeadObject, ranged GetObject. No bucket policy, CORS or IAM write changes.
- Content: same-origin `/api/documents/:id/content` with Range passthrough for
  PDF.js and images (the bucket has no CORS). "Download original" uses a
  15-minute presigned URL followed by the browser, which needs no CORS.
- Dependencies: `@aws-sdk/client-s3` only; `pdfjs-dist` vendored, pinned and
  checksummed into `public/vendor/pdfjs/`; strict CSP with `worker-src 'self'` and
  no wasm.

## Data model (metadata only)

`documents`: id, bucket + object_key (unique together), filename,
filename_norm, object_key_norm, folder, mime_type, extension, size_bytes, etag,
s3_last_modified, doc_date, correspondent_id, document_type_id, status
(`catalogued`/`missing`), reviewed_at, generation, first/last seen, updated_at,
updated_by.

`tags` (self-referencing parent, cycles rejected), `document_tags` (composite key,
cascades, indexed by tag), `correspondents`, `document_types`, `notes`,
`saved_searches` (validated filter JSON), `exclusion_rules`, `sync_state`.

Indexes: `filename_norm`, `object_key_norm`, `s3_last_modified`, `doc_date`,
`size_bytes`, `correspondent_id`, `document_type_id`, `document_tags(tag_id)`,
`notes(document_id)`. No content, page rows or duplicated text.

## Browsing, search and organisation

- Catalogue-driven browsing, never a per-request S3 listing: all documents,
  folders (prefix tree from object keys with counts), inbox, tags,
  correspondents, types, saved searches, settings.
- Listing: keyset pagination; sort by filename, path, size, S3 date or document
  date; filters on filename/path/notes text, extension, MIME type, size range,
  S3 date range, document date range or empty, tag (with descendants),
  correspondent, type, inbox state and status.
- Bounded joins only: one page query plus one tag/aggregate query, no N+1.
  Search is catalogue-only and the UI says so.
- Tags: hierarchical create/rename/move/merge (transactional, cycles rejected),
  colour and description, usage counts, multi-tag assignment, bulk assign/remove
  for up to 100 documents.
- Bulk edit: tags, correspondent, type, document date, reviewed state.
- Saved searches store validated filter JSON and re-run against the live
  catalogue.
- S3 keys are immutable in the catalogue; nothing is renamed or moved in S3.

## Exclusion rules (sensitive prefixes)

- Defaults: `.git` as any path segment and `keys/` at the root; editable in
  Settings as prefix, segment or suffix rules with a note; capped at 10 rules.
- Enforced in three places: sync (never inserted, only counted), every
  list/search/count query (generated SQL predicate), and direct id/key reads
  (`404`) so an excluded object cannot be fetched by guessing an id.
- Excluded prefixes are absent from the folder tree; Settings never shows excluded
  keys.

## Sync

- `POST /api/bucket/sync` advances exactly one 250-object page per call; the
  client polls and repeats.
- Resumable cursor plus a generation counter in `sync_state`.
- Every seen row is written each pass so the generation can identify rows the
  bucket no longer contains; a completed pass marks unseen documents `missing`
  (hidden by default, restorable, tags retained). "Remove from catalogue" never
  touches S3.
- Expected cost: six calls and ≈4.3k rows for the current bucket, inside D1's
  100k writes/day.

## Viewer

- PDF.js: thumbnails, zoom, rotate, page navigation, in-PDF search and highlight,
  download.
- Images inline. Text and Markdown escaped. Office, ZIP and unknown types get an
  explicit download fallback naming type and size.
- Metadata sidebar: tags, correspondent, type, document date, notes and S3 facts.

## API (v1, authed, ≤256 KB JSON, bounded SQL, keyset paging)

`/api/health`, `/api/bucket/status`, `/api/bucket/sync`,
`/api/bucket/sync/status`, `/api/documents`, `/api/documents/:id` (GET, PATCH),
`/api/documents/:id/url`, `/api/documents/:id/content` (Range),
`/api/documents/bulk`, `/api/documents/:id/tags`, `/api/documents/:id/notes`,
`/api/notes/:id`, `/api/folders`, `/api/search`, `/api/inbox`, `/api/stats`,
`/api/tags` and `/api/tags/:id` plus `/merge`, `/api/correspondents`,
`/api/document-types`, `/api/saved-searches`, `/api/exclusions`.

## Capacity spike

Run the real sync against the bucket into local D1 first, then production: record
object count, `meta.size_after` before and after, rows written, rows read and
per-call CPU. Expectation was ≈5.9k rows and well under 100 MB against 500 MB.

Measured result: 5,862 objects listed, 1,564 hidden by the default rules
(1,558 under `.git`, 6 under `keys/`), 4,298 catalogued rows, 4.31 MB database,
24 pages of 250 (the page shrank after production D1 rejected 1,000-object
bursts). Details and the production measurement checklist are in
[OPERATIONS.md](OPERATIONS.md#measured-capacity).

## Tests and gates

- Unit: 401/503 and auth-before-storage, validators, presign parity with
  `@smithy/signature-v4`, sync chunking/ETag/exclusion/generation, filter compiler,
  saved-search validation, tag cycles/merge/rename, bulk limits, cursors.
- DB: the real migration (foreign keys, uniques, cascades,
  indexes checked with `EXPLAIN QUERY PLAN`, exclusion guards) plus D1-shaped
  limits.
- e2e: `wrangler dev` + local D1 + a SigV4-verifying mock S3: browse, folders,
  filters, tag CRUD, bulk, inbox, exclusions invisible, presigned download,
  production 401s.
- `npm run verify` = `check:syntax` + 80/80/80 coverage + a real bundle dry run.

## Phases

1. Sync, catalogue, browse and folders
2. Viewer and downloads
3. Metadata, hierarchical tags, bulk operations
4. Filters, saved searches, inbox
5. Exclusions and hardening
6. Tests, docs, dry run
7. Deploy and verify

Phases 1–6 are implemented and verified locally. Phase 7 is gated on explicit
approval (see below).

## Deployment and approvals

The following still need the owner's approval and are not performed by the
implementation: creating D1 `document-browser` and applying remote migrations; a
dedicated IAM key (`s3:ListBucket`, `s3:GetObject`) and the Worker secrets; the
first deploy of the new Worker; enabling Access on the hostname and supplying the
AUD; then verifying URL/Access, health, D1, a sync of the archive, filtering, tag
assignment, a PDF in the viewer and a presigned download.

Not requested and not done: bucket policy or CORS changes, S3 writes, paid
services.

## Limitations (documented, not bugs)

- No full-text or content search (catalogue only); no OCR; no Office preview.
- The catalogue reflects the last sync.
- Single tenant: every admitted person can edit all metadata.
- Presigned links are bearer tokens until they expire.
- No server-side thumbnails.
- `.git` and `keys/` stay hidden only while their exclusion rules exist.
