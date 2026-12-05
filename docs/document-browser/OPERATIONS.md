# Document Browser: operations

Deployment, migrations, secrets, syncing and recovery. Nothing in this document
has been performed against production: creating the database, the IAM key, the
secrets and the first deploy each need the owner's explicit approval.

## Prerequisites

- Node 22.8+ and `npm install` in `document-browser/`.
- `wrangler` logged in to account `76da0eb2…` (`npx wrangler whoami`).
- An IAM user limited to `s3:ListBucket` and `s3:GetObject` on the bucket.
- Access enabled on the target hostname, with its AUD tag to hand.

## Deploy sequence

Each step is a separate approval.

### 1. Create the database and apply migrations

```bash
cd document-browser
npx wrangler d1 create document-browser
# copy database_id from the output
cp wrangler.example.jsonc wrangler.jsonc
# paste database_id into wrangler.jsonc
npx wrangler d1 migrations apply document-browser --remote
```

The migration creates every table, index and the two default exclusion rules. It
is the only migration; a second one would be added rather than editing it.

### 2. Store the AWS credentials as secrets

```bash
npx wrangler secret put AWS_ACCESS_KEY_ID
npx wrangler secret put AWS_SECRET_ACCESS_KEY
```

Secrets are never placed in `wrangler.jsonc`, assets or the repository. Rotate by
running `secret put` again; the new value takes effect on the next request.

### 3. First deploy

```bash
npm run check:deploy     # bundle dry run, expected bindings only
npm run deploy           # wrangler deploy
```

`check:deploy` must show exactly: `DB` (D1), `ASSETS`, the bucket/allow-list,
region and `S3_ENDPOINT` vars, and the two Access vars. It fails if the
development entry, mock S3 or e2e code is in the bundle.

### 4. Configure Access

In the Cloudflare dashboard, enable Access on
`document-browser.tom-andrew-wilson.workers.dev` with the intended policy, then
copy the application's AUD into `wrangler.jsonc` as `ACCESS_AUD` and the team
domain as `ACCESS_TEAM_DOMAIN`. Redeploy so the vars take effect.

Until both are set, every route except `/api/health` returns `503`. This is the
intended fail-closed state, not a bug.

### 5. Verify

- [ ] Anonymous request is redirected to the Access login (or `401` if Access
      does not cover the hostname).
- [ ] `/api/health` returns `{"ok":true,"service":"document-browser"}`.
- [ ] Signed in, `/api/bucket/status` returns the bucket name, `readOnly: true`
      and a sync row with `status: "idle"`.
- [ ] Start a sync from Settings; the current bucket takes 24 pages of 250.
- [ ] `/api/documents` reports the catalogued count (see below).
- [ ] Filter by extension (use `extensions=__none__` for files without one) and
      folder; open a PDF in the viewer; page through it.
- [ ] Create a tag, assign it to a document, filter by it.
- [ ] Download an original; the presigned URL loads the file.
- [ ] Search for a `.git` or `keys/` path; nothing appears.
- [ ] `SELECT COUNT(*) FROM documents` in D1 matches the UI total.

## Syncing

`POST /api/bucket/sync` advances exactly one 250-object page and returns:

```json
{
  "sync": { "status": "running", "cursor": "…", "generation": 1, "objectsSeen": 250, … },
  "page": { "objects": 250, "excluded": 0, "inserted": 250, "updated": 0,
            "missing": 0, "isTruncated": true, "finished": false }
}
```

Call it again until `page.finished` is true. The UI's Settings view does this and
shows progress; a closed tab loses nothing because the cursor is in D1.

- `{ "restart": true }` opens a new generation immediately instead of continuing.
- A failed page returns `502`, records `status: "failed"` with a redacted reason
  and leaves the cursor unchanged; the next call resumes.
- A page that D1 rejects for consuming too much in its ten-second window returns
  `503 database_busy` with `Retry-After: 2`; the cursor is unchanged and the UI
  retries with backoff. This is why pages hold 250 objects rather than 1,000.
- A completed pass marks catalogued rows it did not see as `missing`. They are
  hidden by default, still tagged, and can be listed with `status=missing`. S3 is
  never modified.

Full pass cost: `ceil(objects / 250)` requests and one D1 upsert batch per
request — an existence check plus the insert and update statements over that
page's rows. For the current bucket that is 24 requests, inside Workers Free's
100,000 requests/day; steady-state row writes are about one per catalogued row
(≈4.3k), inside D1 Free's 100,000 writes/day.

## Measured capacity

`npm run spike` runs the same sync against the real bucket into a throwaway local
database and prints JSON. Measured on 2026-12-05:

| Metric | Measured | D1 Free limit |
| --- | --- | --- |
| Objects listed | 5,862 | — |
| Hidden by default rules | 1,564 (1,558 `.git`, 6 `keys/`) | — |
| Catalogued rows | 4,298 | — |
| Object bytes represented | 3.09 GB | — |
| Sync pages (250 objects) | 24 | 100,000 requests/day |
| Production generation 1 page attempts | 9 (first six pages used the old 1,000-object size) | — |
| Database size after a full pass | 4,313,088 bytes | 500 MB |
| Bytes per row | ≈1,003 | 2 MB/row |
| Wall time, 24 pages | 8.6 s (0.07–0.85 s/page) | 10 ms CPU/page target |

The database overhead is under 1% of the free allowance, so tags, notes, saved
searches and exclusion rules have ample room. The per-page wall time includes
network and local SQLite; workerd CPU per page is lower. Re-run `npm run spike`
after a large archive change, and repeat it against production once approved,
reading `meta.size_after` from a sync response before and after.

## Failure modes

| Symptom | Meaning | Action |
| --- | --- | --- |
| Every route `503 auth_not_configured` | `ACCESS_TEAM_DOMAIN`/`ACCESS_AUD` empty | Set both, redeploy |
| `401` while signed in | Token audience or issuer mismatch | Check the AUD belongs to this hostname's application |
| `503` on auth with a valid session | JWKS fetch failed | Retry; the Worker fails closed rather than trusting stale keys |
| `502 sync_failed` | S3 call failed or credentials invalid | Read the stored `error`, check the IAM policy; the cursor is preserved |
| Sync never finishes | Client stopped before the last page | Call sync again; it resumes |
| Documents disappear from the list | Their objects were removed from the bucket | Expected: marked `missing`, still tagged; `status=missing` lists them |
| `storage_not_configured` | Secrets missing on this deployment | `wrangler secret put` for both keys |
| Content `404` but the row exists | An exclusion rule matches the key | Check Settings; the rule hides it by design |
| PDF page blank | Object unreadable or truncated | Try the download; check the Worker log for an S3 status |
| `500` with "check the Worker logs" | Unexpected error | `npx wrangler tail`; the log is bounded and redacted |

## Backup and restore

Metadata is the only thing this app owns.

```bash
npx wrangler d1 export document-browser --remote --output documents-YYYY-MM-DD.sql
```

Restore by applying the SQL to a fresh database and pointing `DB` at it. S3 is
untouched by any of this; the worst a lost database costs is a re-sync and the
loss of tags, notes, saved searches and exclusion-rule edits.

## Costs

Workers Free covers 100,000 requests/day. Every page load, asset and API call is
one request, so a single user browsing heavily stays in the hundreds per day. D1
Free covers 5M rows read/day, 100k written/day and 500 MB; a full sync uses about
4.3k writes and 4.3 MB. Presigned downloads go directly to S3 and consume no
Worker request.

## Local development and checks

```bash
npm install
npm run vendor:pdfjs
cp wrangler.dev.example.jsonc wrangler.dev.jsonc
npx wrangler d1 migrations apply document-browser-dev --local --config wrangler.dev.jsonc
npm run dev                 # http://127.0.0.1:8788, loopback-only auth
npm test                    # unit and DB tests on node:sqlite
npm run test:e2e            # workerd + local D1 + mock S3
npm run verify              # syntax + coverage gate + deploy dry run
```

The e2e script writes `wrangler.e2e.jsonc` and `wrangler.e2e-production.jsonc`
(gitignored), resets `.wrangler/state`, applies migrations, starts `wrangler dev`
and tears both processes down. It needs no credentials or network.

## Rotation and revocation

- **AWS key**: create a replacement, `wrangler secret put` both values, verify a
  sync and a download, then deactivate the old key.
- **Access user**: remove them from the policy. Their session lasts until the
  Access token expires, at most the session duration.
- **AUD or team domain**: update `wrangler.jsonc` and redeploy. Tokens signed for
  the old application stop being accepted immediately.
- **Exclusion rules**: edit in Settings. Removing a rule makes matching objects
  visible at the next sync; it never exposes them retroactively.
