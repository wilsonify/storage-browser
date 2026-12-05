# Document Browser

A private catalogue and organiser for a large S3 document archive. It lists the
bucket once into D1, then browses, filters, tags, annotates and opens documents
from that catalogue. PDFs render in a PDF.js viewer; Office files, archives and
anything else download intact.

S3 is read-only for this app. Keys are never renamed, moved, copied or deleted:
organisation lives entirely in D1, and the bucket remains the source of truth.

- **Hosted:** Cloudflare Worker (Free plan) at `https://document-browser.tom-andrew-wilson.workers.dev/`
- **Identity:** the hostname's existing Cloudflare Access policy; the Worker verifies the Access JWT itself
- **Storage:** D1 for metadata, S3 read directly with `s3:ListBucket` + `s3:GetObject`
- **UI:** vanilla HTML/CSS/ES modules; no framework, no bundler, no build step for `public/`

Deeper documents:

| Document | Contents |
| --- | --- |
| [Plan](../docs/document-browser/PLAN.md) | Approved scope, phases and explicit non-goals |
| [Architecture](../docs/document-browser/ARCHITECTURE.md) | Data model, sync state machine, filtering, viewer, API |
| [Security](../docs/document-browser/SECURITY.md) | Auth boundary, exclusion rules, presigning, CSP, logging |
| [Operations](../docs/document-browser/OPERATIONS.md) | Deploy, migrations, secrets, sync, capacity, recovery |

## What it does

- **Browse** the whole catalogue, a folder tree derived from object keys, the
  inbox, tags, correspondents, document types and saved searches.
- **Filter** by filename/path/notes text, extension, MIME type, size, S3
  modification date, document date, tag (including descendants), correspondent,
  type, inbox state and catalogued/missing status. The extension filter accepts
  `__none__` for objects with no filename extension; an empty value means any
  type.
- **Sort** by name, path, size, S3 date, document date or date added, with keyset
  paging that cannot repeat or skip a row.
- **Tag** hierarchically (create, rename, move, merge, colour, describe), with
  bulk assignment for up to 100 documents at a time.
- **Annotate** with correspondents, document types, document date, reviewed state
  and free-text notes. The user who made each metadata edit is recorded.
- **View** PDFs (thumbnails, zoom, rotate, page navigation, in-PDF search,
  highlight), images and text/Markdown inline. Everything else is an explicit
  download.
- **Download** the original through a 15-minute presigned URL, or stream it
  same-origin for the viewer (this bucket has no CORS rule).
- **Hide** sensitive prefixes (`.git/` anywhere, `keys/` at the root by default)
  from every listing, count, search and direct read.

### What it deliberately does not do

- No full-text or content search: search covers filenames, paths, tags and notes
  only. The UI labels this.
- No OCR, no PDF/Office text extraction, no server-side thumbnails.
- No Office preview and no archive browsing: those files download.
- No S3 writes, bucket policy, CORS, ACL or lifecycle changes.
- No per-user permissions: every admitted person can edit all metadata.
- No background jobs, queues or Durable Objects. Sync is a request the user
  starts and the client polls.
- No search index beyond D1's metadata tables.

## Local development

Requires Node 22.8+ (this repository uses Node 24) and `npm install`.

```bash
npm install
npm run vendor:pdfjs          # verifies the pinned PDF.js files against the manifest

cp wrangler.dev.example.jsonc wrangler.dev.jsonc     # gitignored
npx wrangler d1 migrations apply document-browser-dev --local --config wrangler.dev.jsonc

# AWS read-only credentials for local S3 access (gitignored, never committed)
printf 'AWS_ACCESS_KEY_ID=...\nAWS_SECRET_ACCESS_KEY=...\n' > .dev.vars

npm run dev                   # http://127.0.0.1:8788
```

`wrangler.dev.jsonc` points at `src/dev-entry.mjs`, which injects a fixed local
caller and refuses any non-loopback Host. The production entry (`src/worker.mjs`)
is never used locally and never contains that bypass.

To sync the real bucket into the local database, open **Settings → Sync** and
start a sync, or call it directly:

```bash
curl -X POST http://127.0.0.1:8788/api/bucket/sync
```

Each call advances one 250-object page and returns the page's counts. Repeat
until `page.finished` is true. The page is deliberately small: D1 rejects bursts
that consume too many resources in a ten-second window, so the UI paces calls and
retries a `503 database_busy` page with backoff.

## Tests and checks

```bash
npm test              # 126 unit and DB tests on node:sqlite (no network)
npm run test:coverage # the same suite with an 80/80/80 gate (actual: 98.5 / 84.9 / 98.0)
npm run check:syntax  # parses every .mjs file, including public/ modules
npm run check:deploy  # wrangler deploy --dry-run and a development-code leak check
npm run test:e2e      # workerd + local D1 + SigV4-verifying mock S3 (54 checks)
npm run verify        # check:syntax + coverage + check:deploy
npm run spike         # capacity spike against the real bucket (needs AWS credentials)
```

The e2e run starts `wrangler dev`, applies the migrations to a fresh local D1 and
drives the real API: sync across continuation pages, browsing, filtering, tag
CRUD, bulk edits, inbox, exclusion rules, ranged content, a presigned download
whose signature the mock verifies, and a second phase that runs the production
entry with Access configured and proves signed-out requests are refused before
storage is touched.

## Configuration

Committed templates: `wrangler.example.jsonc` (production) and
`wrangler.dev.example.jsonc` (local). Copy them to the gitignored names and fill
in the D1 id.

| Variable | Kind | Purpose |
| --- | --- | --- |
| `DOCUMENT_BROWSER_BUCKET` | var | Default bucket |
| `ALLOWED_BUCKETS` | var | Comma-separated allow-list; a request cannot name another bucket |
| `AWS_REGION` | var | Bucket region (`us-east-1`) |
| `S3_ENDPOINT` | var | Optional path-style endpoint (local mock, S3-compatible stores) |
| `ACCESS_TEAM_DOMAIN` | var | Access team domain; empty ⇒ every privileged route is `503` |
| `ACCESS_AUD` | var | Access application audience tag |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | secret | Read-only S3 credentials |
| `DB` | D1 binding | Metadata catalogue |
| `ASSETS` | assets binding | `public/`, served through the Worker after authentication |

## Deployment

Requires explicit approval; see [Operations](../docs/document-browser/OPERATIONS.md)
for the full sequence, including Access configuration and verification. The short
form:

```bash
npx wrangler d1 create document-browser                  # record the database_id
cp wrangler.example.jsonc wrangler.jsonc                 # paste the id
npx wrangler d1 migrations apply document-browser --remote
npx wrangler secret put AWS_ACCESS_KEY_ID
npx wrangler secret put AWS_SECRET_ACCESS_KEY
npm run check:deploy
npm run deploy
```

Then set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` in `wrangler.jsonc`, enable Access
on the hostname, redeploy and verify.

## Measured capacity

From `npm run spike` against bucket `064592191516-docs` on 2026-12-05, into a
fresh local SQLite database with the real migration:

| Metric | Measured |
| --- | --- |
| Objects listed | 5,862 |
| Hidden by exclusion rules | 1,564 (1,558 under a `.git` segment, 6 under `keys/`) |
| Catalogued rows | 4,298 |
| Object bytes represented | 3.09 GB |
| Sync pages (250 objects each) | 24 |
| Database size after a full pass | 4,313,088 bytes (≈1.0 KB/row) |
| Wall time, all 24 pages | 8.6 s (0.07–0.85 s per page, local SQLite + network) |

Against D1 Free's 500 MB database and Workers Free's 100,000 requests/day, the
catalogue uses under 1% of the database and 24 requests per full pass. The
database size is read from D1's `meta.size_after`, because `PRAGMA page_count` is
not available in D1.

The first production pass started before the page size was reduced: its first
six pages held 1,000 objects and the remaining three held 250, so Settings shows
9 page attempts for generation 1. A fresh pass at 250 objects takes 24 pages.

## Repository layout

```
document-browser/
├── migrations/0001_init.sql     schema, indexes, seeded exclusion rules
├── public/                      UI: index.html, app.js, api.js, viewer.js, styles.css
│   └── vendor/pdfjs/            pinned PDF.js build + SHA-256 manifest
├── src/
│   ├── worker.mjs               auth-first routing, security headers, assets
│   ├── dev-entry.mjs            loopback-only local entry (never deployed)
│   ├── auth.mjs                 Access JWT verification (copied from s3-browser)
│   ├── api.mjs                  /api/v1 routes
│   ├── catalog.mjs              every D1 read and write
│   ├── filters.mjs              filter parsing and SQL compilation
│   ├── exclusions.mjs           exclusion rules and SQL predicate
│   ├── sync.mjs                 one-page sync state machine
│   ├── s3.mjs                   read-only S3 adapter and subrequest budget
│   ├── presign/                 WebCrypto SigV4 presigner (path-style aware)
│   ├── http.mjs                 body limits, validation, error mapping
│   └── normalize.mjs            extensions, MIME types, preview kinds
├── scripts/                     check-syntax, coverage, check-deploy, vendor-pdfjs,
│                                mock-s3, e2e, capacity-spike
└── test/                        126 tests: auth, http, presign, s3, filters,
                                 exclusions, catalog, sync, worker, routes
```

## Limits and known constraints

- Search is catalog-only; there is no document-content index.
- The catalogue reflects the last sync. A file added to S3 is invisible until the
  next pass; a deleted file is marked `missing` (hidden by default, restorable,
  tags retained) and never removed from S3.
- Presigned download URLs are bearer credentials for 15 minutes.
- Excluded prefixes stay hidden only while their rules exist. Removing a rule
  makes previously excluded objects visible at the next sync (rows are inserted
  then, not retroactively).
- Every request runs through the Worker, including static assets, so Workers Free's
  100,000 requests/day is the real ceiling.
- PDF.js is served from `public/vendor/pdfjs/` and verified against
  `manifest.json`; update it with `npm run vendor:pdfjs` after changing the pinned
  version in `package.json`.
