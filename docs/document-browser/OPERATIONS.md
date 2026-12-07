# Operations

Everything an operator needs: configuration, migrations, sync, monitoring, and the
D1 → Neon cutover and rollback runbook.

The cutover ran on 2026-12-06; see the status block below. Production actions
remain approval gates, and the freeze, export, import, deploy and unfreeze steps
are listed in order so a partial run always leaves a working system.

## Configuration

| Where | Value | Notes |
| --- | --- | --- |
| `wrangler.jsonc` (gitignored) | `hyperdrive[0].id` | from `wrangler hyperdrive create` |
| `wrangler.jsonc` | `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` | public identifiers; empty ⇒ 503 |
| `wrangler.jsonc` | `WRITE_FREEZE` | `"false"` normally; `"true"` during cutover |
| Worker secrets | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | read-only S3 |
| Neon project | `document-browser-db` (`misty-hat-17357826`) | created with `neon init`; database `neondb`, role `neondb_owner`; direct URL in `.env.local` as `DATABASE_URL_UNPOOLED` |
| Operator shell | `MIGRATE_DATABASE_URL` | direct Neon URL, only for migrate/import/export |

There is no database secret in the Worker. Hyperdrive holds the connection string;
the Neon password lives in Cloudflare's Hyperdrive configuration and is never
written to this repository, `wrangler.jsonc`, Terraform state or a log.

## Migrations

```bash
MIGRATE_DATABASE_URL=postgres://… npm run db:migrate          # apply
MIGRATE_DATABASE_URL=postgres://… npm run db:migrate:status   # list + drift
```

- Numbered files in `migrations/postgres/`, applied in filename order.
- One transaction per file; `schema_migrations` records each version in the same
  transaction.
- A session advisory lock makes concurrent runs safe.
- Files are never edited after they ship; add `0002_*.sql` instead.
- `--status` prints names and timestamps, never the URL or a credential.

The archived D1 schema is at `migrations/d1/0001_init.sql` and is used only by the
transfer drills.

`npm run db:explain` applies the migrations to a 5,892-row PGlite seed and runs
`EXPLAIN (ANALYZE, BUFFERS)` for every sort and filter. Run it after a query or
index change, and repeat it on the Neon branch before cutover; a plan that differs
there is a reason to revisit an index, not to change the query shape.

## Local development

```bash
npm run dev          # PGlite on 127.0.0.1:55432, then wrangler dev
npm run dev -- --reset
npm run dev:db       # database only, for a two-terminal setup
```

Data lives in `.wrangler/pglite`, gitignored. PGlite is PostgreSQL 18 compiled to
WebAssembly and served over the wire protocol, so the Worker's `pg` client,
statements and types are exercised. It is a development convenience; production
never loads it.

## Sync

`POST /api/bucket/sync` advances one page of 250 objects and returns the page
counts. Repeat until `page.finished`. Settings → Sync does this with backoff on
`503 database_busy`.

- Cursor and counters live in `sync_state`; closing the tab loses nothing.
- `restart: true` abandons the cursor and opens a new generation.
- A pass that fails mid-way can be resumed; the missing pass only runs when a
  complete pass saw at least one object and the generation still matches.
- Full pass: `ceil(objects / 250)` requests, 5 statements each, plus S3 requests.

## Monitoring

**Per request.** Every API request that opened the database logs one line:

```bash
npx wrangler tail --format json | jq 'select(.event=="db_request") | {route, statements, dbMs, status}'
npx wrangler tail --format json | jq 'select(.event=="db_statement_budget")'
```

A route above 25 statements is a regression: check the statement model in the
README and the route's queries before changing a limit.

**Provider dashboards.** Weekly, for the first month after cutover:

| Signal | Where | Healthy |
| --- | --- | --- |
| Neon compute hours | Neon project → Usage | < 40% of 100 CU-hours at day 7 |
| Neon storage | Neon → Usage | < 40% of 1 GB |
| Neon egress | Neon → Usage | < 40% of 5 GB |
| Hyperdrive statements | Cloudflare → Hyperdrive → metrics | < 40% of 100k/day |
| Worker requests | Cloudflare → Workers → metrics | < 40% of 100k/day |
| Cold start | `wrangler tail` duration, or the e2e samples | < 2 s |

The cost position is a **hypothesis under test**, not a promise: 0.25 CU warm for
1–2 h/day ≈ 8–15 of 100 CU-hours; ~4 MB of 1 GB with indexes; < 2k statements/day
of 100k. If any allowance passes 40% in the first week, or a cold start exceeds 2 s,
review before calling it free.

**Health probes.**

- `GET /api/health` — public liveness; no database.
- `GET /api/db/health` — authenticated `SELECT 1` plus latency; returns only
  `{ok, latencyMs}`.

## Cutover: D1 → Neon + Hyperdrive

> **Status (2026-12-06):** executed. Hyperdrive configuration `document-browser`
> (`6c71eea0ea42479a9777df794e3403f1`) points at the direct Neon host; the
> 4,298-document D1 catalogue was imported and verified by digest; Worker version
> `273d9f4b-0e25-4f9c-b1cf-9c21979a4b36` is live on Neon. D1 is untouched for
> rollback (`wrangler rollback` to `8095c171-9c36-41e5-8e31-7e103ed391a5`). The
> checklist below is the original runbook, with the gates that ran this time
> checked and step 1 updated to the path that was used.

> The cutover used one unfrozen deploy, because read verification needs an
> interactive Access session; the import is digest-verified first.

Preconditions:

- [x] `npm test` passes (147 tests).
- [x] `npm run verify` passes.
- [x] `npm run test:e2e` passes (54 checks).
- [x] `npm run test:pg` passes against a **Neon PostgreSQL 19 branch**.
- [x] `npm run test:e2e:hyperdrive` passes against that branch (real TLS, pooling,
      transactions, no session leak; `--cold-start` was not run).
- [ ] `terraform plan` in `FreshInstall/neon/terraform-document-browser` shows no
      replacement or destruction. (Not run: the project was created with
      `neon init`; the module there still describes the pre-existing naming.)
- [x] `npm run db:explain` reports no unexpected sequential scan on a listing sort.
- [x] D1 export quota available (the 2026-12-06 export succeeded; a 7500 error
      would have blocked it).
- [x] Explicit approval for the production steps below.

### 1. Create the infrastructure (approval)

This cutover used the Neon project created with `neon init`:
`document-browser-db` (`misty-hat-17357826`, PostgreSQL 19), database `neondb`,
role `neondb_owner`, direct host
`ep-restless-bird-bdijibjp.c-8.us-east-2.aws.neon.tech`. The direct URL is in
`.env.local` as `DATABASE_URL_UNPOOLED`; the pooled URL is `DATABASE_URL`.

```bash
# Hyperdrive in front of the direct Neon URL, with caching disabled.
npx wrangler hyperdrive create document-browser --caching-disabled --connection-string "$DATABASE_URL_UNPOOLED"

# Record the returned id in wrangler.jsonc hyperdrive[0].id, then confirm.
npx wrangler hyperdrive list
```

`FreshInstall/neon/terraform-document-browser` was not used for this project: it
still describes the earlier us-east-1/PostgreSQL 17 naming. Apply it only after
reconciling it with the `neon init` project; the runbook's
`document_browser_owner`/`document_browser` role and database are not this
project's `neondb_owner`/`neondb`.

### 2. Rehearse on a branch

```bash
# Export D1 (read-only, needs the quota)
npx wrangler d1 export document-browser --remote --output cutover.sql
node scripts/export-d1.mjs --from-sql cutover.sql --out cutover.json

# Import into a Neon branch created from main, not into production
MIGRATE_DATABASE_URL=<branch-url> npm run db:migrate
MIGRATE_DATABASE_URL=<branch-url> node scripts/import-pg.mjs --in cutover.json
MIGRATE_DATABASE_URL=<branch-url> node scripts/verify-transfer.mjs --dump cutover.json --pg

# The real-PostgreSQL gate against that branch
TEST_DATABASE_URL=<branch-url> npm run test:pg
```

The import verifies itself inside its transaction: row counts per table,
`is_excluded` agreement with the SQL function, and that every identity sequence
continues above the imported maximum. `verify-transfer` goes further: per-table
SHA-256 over every value in canonical form, NULL census per nullable column,
min/max ids, `SUM(size_bytes)`, and foreign-key orphan queries.

### 3. Freeze D1 writes (approval)

**Keep the deployed D1 build deployable.** The sources in this tree speak
PostgreSQL only, so the running D1 Worker is the last D1 build that exists.
Record it before starting with `npx wrangler deployments list` (version id and the
commit it was built from); the freeze and any rollback deploy that build. The
site is a Free-plan `*.workers.dev` Worker, which has no zone, so there is no WAF
rule that can block only writes.

**A. Patched D1 build (keeps reads working).** In a worktree of that commit, add
the same `WRITE_FREEZE` guard `src/worker.mjs` has (non-GET/HEAD → 503
`write_freeze`), set `WRITE_FREEZE: "true"` and deploy it. Reads keep working,
every write is refused inside the Worker, and a bulk edit returns 503.

**B. Access maintenance window (no code).** Set the Access application's policy to
deny everyone for the window. Reads stop too; the window is the export/import plus
one deploy, which is minutes at this catalogue's size. Deploy the PostgreSQL
Worker with `WRITE_FREEZE: "true"` first, then restore the Access policy, verify
reads and a bulk-edit 503, and only then unfreeze.

With either mechanism no write can land between export and import.

### 4. Full export and import (approval)

No delta tracking, on purpose: a full copy cannot miss a deletion.

```bash
npx wrangler d1 export document-browser --remote --output cutover.sql
node scripts/export-d1.mjs --from-sql cutover.sql --out cutover.json
MIGRATE_DATABASE_URL=<production-direct-url> npm run db:migrate
MIGRATE_DATABASE_URL=<production-direct-url> node scripts/import-pg.mjs --in cutover.json
MIGRATE_DATABASE_URL=<production-direct-url> node scripts/verify-transfer.mjs --dump cutover.json --pg
```

Nine tables and a few thousand rows: seconds. The import truncates, rebuilds and
verifies row counts, exclusion agreement, table digests, the NULL census and
foreign keys inside one transaction; a mismatch rolls back and leaves the
database unchanged.

### 5. Deploy the PostgreSQL Worker, verify, unfreeze (approval)

1. `wrangler.jsonc` is already Hyperdrive-only; it is also the first deployment
   of this Worker that reads Neon.
2. `npm run check:deploy` — the dry run must bundle, and the D1-free checks must
   pass. `npm run deploy` itself refuses while the Hyperdrive id is the
   placeholder.
3. Set `WRITE_FREEZE: "true"` in `wrangler.jsonc` and `npm run deploy`. With
   mechanism A the D1 Worker's 503 moves to the PostgreSQL Worker; with B, restore
   the Access policy now. Verify: listing, filter, sort, paging, a document detail,
   PDF range, bulk edit (must 503 while frozen), `/api/db/health`.
4. Set `WRITE_FREEZE: "false"` in `wrangler.jsonc`, deploy again, and verify one
   write (a tag rename or a note) and one sync page.
5. Confirm `wrangler tail` shows `db_request` lines with expected statement counts.

### Failure handling

| Fails at | State | Action |
| --- | --- | --- |
| 1–2 (rehearsal) | Nothing in production changed | Fix and repeat |
| 3–4 (freeze/export/import) | D1 frozen, unchanged | Redeploy the D1 build with `WRITE_FREEZE: "false"` (A), or restore the Access policy (B) |
| 5 before unfreeze | D1 frozen, Neon imported | Redeploy the D1 build with freeze false (A) or restore Access (B); the D1 database never changed |
| After unfreeze | Neon has post-cutover writes | Use the rollback below |

## Rollback and the post-cutover window

**The lossless rollback window ends at the first successful Neon write.** Until
then D1 is byte-identical to the export, and re-enabling writes on D1 is lossless.

After that, a rollback has two phases:

1. **Freeze Neon writes** — set `WRITE_FREEZE: "true"` in `wrangler.jsonc` and
   `npm run deploy`. Reads keep working on Neon.
2. **Dump Neon canonically and replay it into D1.**

```bash
MIGRATE_DATABASE_URL=<production-direct-url> node scripts/export-pg.mjs --out rollback.json
node scripts/import-d1.mjs --in rollback.json --sql-out d1-replay.sql
# D1 is safe to write because the Worker is frozen and no other writer exists.
npx wrangler d1 execute document-browser --remote --yes --file d1-replay.sql
```

`import-d1` writes one transaction (`BEGIN` … `COMMIT`) with
`PRAGMA defer_foreign_keys=TRUE`, replays rows in FK order, and copies
`sync_state` verbatim; explicit ids advance SQLite's AUTOINCREMENT counter, so no
system table is touched. Then redeploy the recorded D1 build with
`WRITE_FREEZE: "false"` and restore the Access policy if it was changed.

### Drills

Both directions are drilled without touching production:

- **D1 → PostgreSQL:** `test/transfer.test.mjs` runs the real SQLite D1 schema and
  PGlite, with a re-parented tag, a note containing quotes and a newline, a NULL
  timestamp, a reordered saved-search JSON and an excluded key. It asserts digests
  in both directions and that sequences continue.
- **PostgreSQL → D1:** the same test imports the PostgreSQL dump back into a fresh
  D1 schema and compares the digest to the original export.
- Before cutover, repeat the D1 → PostgreSQL drill against a Neon branch with
  `--db` from a local Miniflare state file, and the reverse after the branch
  import.

## Incidents

| Symptom | Likely cause | Action |
| --- | --- | --- |
| `503 database_unavailable` | Neon suspended and slow resume, or network | Retry; check Neon status and `db_request` status codes |
| `503 database_busy` | serialization failure/deadlock | The client retries with backoff; investigate only if sustained |
| `503 database_not_configured` | `HYPERDRIVE` binding missing | Check `wrangler.jsonc` and the deployed bindings |
| `503 write_freeze` | freeze is on | Expected during cutover; flip and redeploy |
| `409 conflict` | duplicate tag/taxonomy/rule name | Normal validation outcome |
| Slow first request after idle | Neon compute cold start | Expected; the adapter retries once; measure with the Hyperdrive gate |
| `db_statement_budget` warnings | query regression | Inspect the route's statements against the model |

## Backup and recovery

- **Catalogue:** `node scripts/export-pg.mjs --out backup.json` (canonical, with
  digests) is the portable backup. Neon's own point-in-time history is the primary
  recovery path; the export is for cross-provider recovery and drills.
- **Restore:** `node scripts/import-pg.mjs --in backup.json` into a migrated
  database. It truncates and rebuilds inside one transaction.
- **S3:** never written by this app; the bucket's own versioning/lifecycle is the
  backup.
- **D1 (pre-cutover):** `wrangler d1 export` is the only read path, and it needs
  the daily read quota.

## Cost review after week one

Record, for seven consecutive days: Neon CU-hours, storage and egress; Hyperdrive
statements; Worker requests; the slowest cold start seen. Compare against the
40% rule above. If the position is worse than the hypothesis, the levers are:
suspend timeout, autoscaling max, dropping the `documents_visible_*` partial
indexes if plans stop using them, and the page-1-only `COUNT(*)` fallback
(`total: null` + "50+ matches") described in the architecture.
