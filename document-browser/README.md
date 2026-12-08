# Document Browser

A private catalogue and organiser for a large S3 document archive. It lists the
bucket once into a PostgreSQL catalogue, then browses, filters, tags, annotates
and opens documents from that catalogue. PDFs render in a PDF.js viewer; Office
files, archives and anything else download intact.

S3 is read-only for this app. Keys are never renamed, moved, copied or deleted:
organisation lives entirely in the catalogue, and the bucket remains the source of
truth.

- **Hosted:** Cloudflare Worker (Free plan) at `https://document-browser.tom-andrew-wilson.workers.dev/`
- **Identity:** the hostname's existing Cloudflare Access policy; the Worker verifies the Access JWT itself
- **Catalogue:** Neon PostgreSQL (separate project), reached through Cloudflare Hyperdrive
- **Storage:** S3 read directly with `s3:ListBucket` + `s3:GetObject`
- **UI:** vanilla HTML/CSS/ES modules; no framework, no bundler, no build step for `public/`

Deeper documents:

| Document | Contents |
| --- | --- |
| [Plan](../docs/document-browser/PLAN.md) | Original scope and non-goals (historical; storage has since moved to PostgreSQL) |
| [Architecture](../docs/document-browser/ARCHITECTURE.md) | Data model, connection model, sync state machine, filtering, API |
| [Security](../docs/document-browser/SECURITY.md) | Auth boundary, exclusion rules, presigning, CSP, logging |
| [Operations](../docs/document-browser/OPERATIONS.md) | Migrations, cutover and rollback runbook, monitoring, capacity, recovery |

## What it does

- **Browse** the whole catalogue, a folder tree derived from object keys, the
  inbox of unreviewed documents, tags, correspondents, document types and saved
  searches.
- **Filter** by filename/path/notes text, extension, MIME type, size, S3
  modification date, document date, tag (including descendants), correspondent,
  type, inbox state and catalogued/missing status. The inbox itself is always
  catalogued, so it hides the catalog-state control. The filter panel collapses
  on narrow screens, and every applied filter becomes a removable chip above the
  results. The extension filter accepts `__none__` for objects with no filename
  extension; an empty value means any type.
- **Sort** by name, path, size, S3 date, document date or date added, with keyset
  paging that cannot repeat or skip a row. Column headers sort on desktop; a
  compact sort control does the same on narrow screens.
- **Tag** hierarchically (create, rename, move, merge, colour, describe), with
  bulk assignment for up to 100 documents at a time. “Select shown” selects the
  loaded page rows, and the UI stops exactly at the server's 100-document bulk
  limit rather than failing after the request.
- **Annotate** with correspondents, document types, document date, reviewed state
  and free-text notes. The user who made each metadata edit is recorded. Marking
  a document reviewed removes it from the inbox; tags, correspondents, types,
  dates and notes are optional classification that can be added later. The inbox
  is the catalogued, non-excluded set with no review timestamp, so it is a review
  queue rather than a metadata-completeness report.
- **Review** through the loaded inbox page with Previous/Next and `R`/`J`/`K`.
  The queue remembers the filtered and sorted inbox URL, re-reads each document
  by id, shows an item reviewed elsewhere as Reviewed without writing again, and
  returns to the same inbox view at the end. Progress is catalogue-wide: it is
  the catalogued, non-excluded total minus the global unreviewed count, and
  filters never change the denominator.
- **View** PDFs (thumbnails, zoom, rotate, page navigation, in-PDF search,
  highlight), images and text/Markdown inline. Everything else is an explicit
  download.
- **Download** the original through a 15-minute presigned URL, or stream it
  same-origin for the viewer (this bucket has no CORS rule).
- **Hide** sensitive prefixes (`.git/` anywhere, `keys/` at the root by default)
  from every listing, count, search and direct read.

### Keyboard

| Keys | Where | Action |
| --- | --- | --- |
| `Ctrl K` / `⌘ K` | Anywhere | Focus the catalog search |
| `R` / `J` / `K` | Inbox review | Mark reviewed & next / next / previous |
| `Escape` | Search box, or a listing with an active search | Clear the search; on a listing it removes only the search term |
| `Tab` / `Shift Tab` | Open modal | Stay inside the dialog; `Escape` closes it and restores focus |
| `←` `→`, `PageUp` `PageDown` | PDF viewer | Previous or next page |
| `+` / `−` | PDF viewer | Zoom in or out |
| `0` | PDF viewer | Fit the page to the viewer width |

Review shortcuts are ignored while focus is in an input, textarea, select or
contenteditable element, while a dialog is open, or while Ctrl, ⌘, Alt or Shift
is held. The viewer only handles its keys when focus is inside it and the target
is not an input, so typing a page number or a search term is never intercepted.

### What it deliberately does not do

- No full-text or content search: search covers filenames, paths, tags and notes
  only. The UI labels this.
- No OCR, no PDF/Office text extraction, no server-side thumbnails.
- No Office preview and no archive browsing: those files download.
- No S3 writes, bucket policy, CORS, ACL or lifecycle changes.
- No per-user permissions: every admitted person can edit all metadata.
- No background jobs, queues or Durable Objects. Sync is a request the user
  starts and the client polls.
- No search index beyond the catalogue's metadata tables, and no `pg_trgm` below
  50k rows.

## Local development

Requires Node 22.8+ (this repository uses Node 24) and `npm install`.

```bash
npm install
npm run vendor:pdfjs          # verifies the pinned PDF.js files against the manifest

cp wrangler.dev.example.jsonc wrangler.dev.jsonc     # gitignored

# AWS read-only credentials for local S3 access (gitignored, never committed)
printf 'AWS_ACCESS_KEY_ID=...\nAWS_SECRET_ACCESS_KEY=...\n' > .dev.vars

npm run dev                   # starts PGlite on 127.0.0.1:55432, then wrangler dev
```

`npm run dev` starts PostgreSQL 18 in-process (PGlite), serves it over the real
wire protocol on the Hyperdrive `localConnectionString`, applies
`migrations/postgres/0001_init.sql` on first run and keeps data in
`.wrangler/pglite`. `npm run dev -- --reset` starts from an empty database;
`npm run dev:db` runs only the database for a two-terminal setup.

### Neon-backed development

The Neon CLI links this directory to the catalogue project and writes `.neon`
(gitignored) plus `neon.ts`; `neon deploy` applies the policy and pulls
`DATABASE_URL` and `DATABASE_URL_UNPOOLED` into `.env` when it already exists,
otherwise `.env.local` (both gitignored).

```bash
neon deploy
npm run db:migrate            # migrations over the direct (unpooled) URL
npm run dev:neon              # wrangler dev against the linked Neon branch
```

`npm run dev:neon` writes a gitignored `.wrangler/neon-dev.jsonc` whose
Hyperdrive `localConnectionString` is `DATABASE_URL_UNPOOLED`, then starts the
loopback-only development entry. The deployed Worker still reaches Neon through
Hyperdrive; `npm run dev` remains the offline PGlite workflow.

`wrangler.dev.jsonc` points at `src/dev-entry.mjs`, which injects a fixed local
caller and refuses any non-loopback Host. The production entry (`src/worker.mjs`)
is never used locally and never contains that bypass.

To sync the real bucket into the local database, open **Settings → Sync** and
start a sync, or call it directly:

```bash
curl -X POST http://127.0.0.1:8788/api/bucket/sync
```

Each call advances one 250-object page and returns the page's counts. Repeat
until `page.finished` is true.

## Tests and checks

```bash
npm test                 # 150 tests on PGlite through the real pg client (no network)
npm run test:coverage    # the same suite with an 80/80/80 gate
npm run check:syntax     # parses every .mjs file, including public/ modules
npm run check:deploy     # wrangler deploy --dry-run, dev-code leak and D1-free checks
npm run test:e2e         # workerd + Hyperdrive binding + PGlite + SigV4 mock S3 (54 checks)
npm run verify           # check:syntax + coverage + check:deploy

# Gates that need real account resources (not part of npm test):
TEST_DATABASE_URL=...        npm run test:pg              # real Neon PostgreSQL (direct URL)
HYPERDRIVE_ID=... E2E_TOKEN=... TEST_DATABASE_URL=... \
                             npm run test:e2e:hyperdrive  # real Hyperdrive from workerd

npm run db:explain       # EXPLAIN (ANALYZE, BUFFERS) for every sort/filter on a 5,892-row seed
npm run spike            # capacity measurement against the real bucket (needs AWS credentials)
```

`npm test` runs PGlite — PostgreSQL compiled to WebAssembly — and connects to it
with the production `pg` driver, so placeholders, type parsers, transactions,
error codes, constraints and indexes are real. It is explicitly **not** the
cutover gate: `test:pg` and `test:e2e:hyperdrive` are, and both must pass against
a Neon branch before cutover (see Operations).

`TEST_DATABASE_URL` must be Neon's direct (unpooled) URL — the
`DATABASE_URL_UNPOOLED` in `.env` or `.env.local`. The `test:pg` gate creates and drops its own schema, so
it never touches another schema in the target database.

The e2e run starts `wrangler dev` in local mode with a Hyperdrive binding whose
`localConnectionString` points at a PGlite socket, then drives the real API: sync
across continuation pages, browsing, filtering, tag CRUD, bulk edits, inbox,
exclusion rules, ranged content, a presigned download whose signature the mock
verifies, and a second phase that runs the production entry with Access configured
and proves signed-out requests are refused before storage is touched.

## Configuration

Committed templates: `wrangler.example.jsonc` (production) and
`wrangler.dev.example.jsonc` (local). Copy them to the gitignored names and fill
in the Hyperdrive id.

| Variable | Kind | Purpose |
| --- | --- | --- |
| `DOCUMENT_BROWSER_BUCKET` | var | Default bucket |
| `ALLOWED_BUCKETS` | var | Comma-separated allow-list; a request cannot name another bucket |
| `AWS_REGION` | var | Bucket region (`us-east-1`) |
| `S3_ENDPOINT` | var | Optional path-style endpoint (local mock, S3-compatible stores) |
| `ACCESS_TEAM_DOMAIN` | var | Access team domain; empty ⇒ every privileged route is `503` |
| `ACCESS_AUD` | var | Access application audience tag |
| `WRITE_FREEZE` | var | `"true"` makes every non-GET/HEAD API call `503 write_freeze`; reads keep working |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | secret | Read-only S3 credentials |
| `HYPERDRIVE` | Hyperdrive binding | Supplies the catalogue connection string; the Worker never stores it |
| `ASSETS` | assets binding | `public/`, served through the Worker after authentication |

There is no database secret in the Worker. Hyperdrive holds the connection string,
and the Neon origin password lives in Cloudflare's Hyperdrive configuration, never
in this repository, the Worker's vars or Terraform state.

## Deployment

Requires explicit approval; see [Operations](../docs/document-browser/OPERATIONS.md)
for the full cutover runbook. The short form after the Neon project exists:

```bash
npx wrangler hyperdrive create document-browser \
  --connection-string="postgresql://neondb_owner:<password>@<neon-direct-host>/neondb?sslmode=require"
# Use DATABASE_URL_UNPOOLED from the Neon env file (.env or .env.local):
# Hyperdrive is the pooler, so its origin is the direct URL, not the -pooler one.
cp wrangler.example.jsonc wrangler.jsonc                 # paste the Hyperdrive id
MIGRATE_DATABASE_URL=postgres://... npm run db:migrate   # schema on Neon
npx wrangler secret put AWS_ACCESS_KEY_ID
npx wrangler secret put AWS_SECRET_ACCESS_KEY
npm run check:deploy
npm run deploy
```

Set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` in `wrangler.jsonc`, enable Access on
the hostname, redeploy and verify.

## Statement model and capacity

Hyperdrive Free allows 100,000 statements/day. Counted by the adapter and logged
per request:

| Action | HTTP | DB statements |
| --- | --- | --- |
| Listing boot | 5 | 8–9 (taxonomy 3, stats 2, list 3, tag tree 0–1) |
| Filter/sort/page 1 | 1 | 3 (list, first-page count, tags) |
| Load more | 1 | 2 (list, tags; total from the cursor) |
| Document detail | 1 | 2–3 |
| PDF range | 1 | 2 (row, rules re-check) |
| Bulk ≤100 | 1 | 3–5 |
| Settings | 3 | 5–6 |
| Sync page (250 objects) | 1 | 5 (state, page, pre-count, upsert, state) |

That is ≈11,000 listing-boot-equivalents/day of capacity; the observed forecast
is ~100 views/day ≈ 1,000–1,500 statements/day, plus ~30 per sync. Every API
request logs one `db_request` line (`route, statements, dbMs, status`) and warns
above 25 statements; see Operations for the tail command and the weekly checklist.

### Measured sync (2026-12-06)

`npm run spike` against the real bucket into PGlite (PostgreSQL 18, local):

| Metric | Measured |
| --- | --- |
| Objects listed | 5,862 |
| Hidden by exclusion rules | 1,564 (1,558 under a `.git` segment, 6 under `keys/`) |
| Catalogued rows | 4,298 |
| Object bytes represented | 3.09 GB |
| Sync pages (250 objects each) | 24 |
| Wall time, all 24 pages | 1.8 s (~75 ms per page, local PGlite + S3 listing) |
| Catalogue file after the pass | 13.6 MB, of which ~8 MB is the PGlite template; ~5.4 MB is the catalogue (≈1.3 KB/row) |

This measures the schema and the sync path, not Neon or Hyperdrive: compute
hours, statement counts and cold starts are recorded from the provider dashboards
during the seven-day monitoring period described in Operations.

## Repository layout

```
document-browser/
├── migrations/
│   ├── postgres/0001_init.sql   schema, function, indexes, seeded exclusion rules
│   └── d1/0001_init.sql         archived D1 schema, kept for the transfer drills
├── public/                      UI: index.html, app.js, api.js, ui.js, viewer.js, styles.css
│   └── vendor/pdfjs/            pinned PDF.js build + SHA-256 manifest
├── src/
│   ├── worker.mjs               auth-first routing, lazy DB/S3, security headers, assets
│   ├── dev-entry.mjs            loopback-only local entry (never deployed)
│   ├── auth.mjs                 Access JWT verification (copied from s3-browser)
│   ├── api.mjs                  /api routes, write freeze, database health
│   ├── db.mjs                   pg client lifecycle, ?→$n, type parsers, error mapping
│   ├── pg.mjs                   Hyperdrive binding → pg options
│   ├── catalog.mjs              every catalogue read and write
│   ├── filters.mjs              filter parsing and SQL compilation
│   ├── exclusions.mjs           JavaScript exclusion matcher and direct-read defence
│   ├── sync.mjs                 one-page sync state machine
│   ├── s3.mjs                   read-only S3 adapter and subrequest budget
│   ├── presign/                 WebCrypto SigV4 presigner (path-style aware)
│   ├── http.mjs                 body limits, validation, error mapping
│   └── normalize.mjs            extensions, MIME types, preview kinds
├── scripts/                     migrate, export/import/verify-transfer, e2e,
│                                e2e-hyperdrive, dev, dev-db, capacity-spike,
│                                check-syntax, coverage, check-deploy, mock-s3
└── test/                        150 tests: auth, http, presign, s3, filters,
                                 exclusions, catalog, sync, worker, routes, UI helpers,
                                 transfer drills; pg.integration and the Hyperdrive
                                 harness are separate gates
```

## Limits and known constraints

- Search is catalog-only; there is no document-content index.
- The catalogue reflects the last sync. A file added to S3 is invisible until the
  next pass; a deleted file is marked `missing` (hidden by default, restorable,
  tags retained) and never removed from S3.
- Presigned download URLs are bearer credentials for 15 minutes.
- Excluded objects are hidden by `documents.is_excluded`, recalculated inside the
  rule-change transaction and on every write; removing a rule restores rows
  immediately without a resync.
- Every request runs through the Worker, including static assets, so Workers Free's
  100,000 requests/day is the real ceiling.
- Neon free compute suspends after five idle minutes; the adapter retries a cold
  connection once, and the Hyperdrive gate measures the cold-start path.
- PDF.js is served from `public/vendor/pdfjs/` and verified against
  `manifest.json`; update it with `npm run vendor:pdfjs` after changing the pinned
  version in `package.json`.
