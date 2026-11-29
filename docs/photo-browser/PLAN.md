# Plan, scope and acceptance criteria

Phase 1 is implemented and accepted locally. Phase 2 is specified here and **not
implemented**. Nothing in this repository deploys itself.

- Application: [photo-browser README](../../photo-browser/README.md)
- Architecture and data model: [ARCHITECTURE.md](ARCHITECTURE.md)
- Trust boundaries and risks: [SECURITY.md](SECURITY.md)

## Phase 1 scope (implemented, read-only)

A hosted-only Cloudflare Worker that renders HTML on the server over a private S3
bucket. Cloudflare Access admits the person; the Worker verifies the Access JWT on
every request and fails closed; images are fetched by the browser directly from S3
through short-lived presigned URLs, so image bytes never pass through the Worker.

Phase 1 never writes: no `PutObject`, `CopyObject` or `DeleteObject`, no mutation
route, no database, KV, R2, Durable Object or queue.

## Refinements and how they are met

| # | Refinement | Status |
| --- | --- | --- |
| 1 | Hosted-only Worker, server-rendered HTML, Access, private bucket, direct presigned access | Unchanged; covered by the e2e run and config tests |
| 2 | Authentication module copied from `s3-browser`, tests and provenance preserved | `src/auth.mjs` differs from `s3-browser/cloudflare/auth.mjs` only by its provenance header; `test/auth.test.mjs` keeps the copied tests; `test/config.test.mjs` asserts the note and the absence of a bypass |
| 3 | Separate least-privilege IAM identity | Policy documented in the [README](../../photo-browser/README.md#iam-a-dedicated-least-privilege-identity): `s3:ListBucket` + `s3:GetObject` only, dedicated to photo-browser. Creating the identity and setting Worker secrets is an operator step; no credentials live here |
| 4 | Phase 2 manifest with field-level patches, CAS retry, size limits, concurrency tests | Specified under [Phase 2](#phase-2-requirements-not-implemented); not built |
| 5 | Bounded pagination and filtering never imply folder-wide coverage | Notices are page-scoped and tested: "sorted within this page (N objects)", "Matched X of Y examined objects", "never the whole folder", "scan stopped at that limit", `fav`/`tag` "Not applied" |
| 6 | Benchmark the SDK presigner against the custom signer before committing | Reproduced in workerd with identical keys and warm-up; see [Presigning decision](ARCHITECTURE.md#presigning-the-measured-decision). The SDK candidate is development-only and excluded from the bundle |
| 7 | Incomplete inspection distinguished from missing metadata | `truncated` means the 128 KiB window ended first; `malformed` means the whole object was read and its metadata block is incomplete or unparseable; `absent` means the whole object was read and carries no EXIF |
| 8 | No object-metadata editing, embedded-EXIF editing, destructive operations or deployment | Preserved: read-only source, `405` for non-GET/HEAD, no write IAM action, no deployment in this work |

## Phase 1 acceptance criteria and results

Verified on 2026-11-29 on this machine (Windows, Node 24, workerd via Wrangler),
against a loopback mock S3 and with no AWS or Cloudflare account access.

| Criterion | Check | Result |
| --- | --- | --- |
| Syntax | `npm run check:syntax` | 25 files parsed, exit 0 |
| Unit tests | `npm test` | 102/102 pass, exit 0 |
| Coverage | `npm run test:coverage` | lines 94.54%, branches 84.12%, functions 97.53% (thresholds 80) |
| Deployment dry run | `npm run check:deploy` | exit 0; 771,125 bytes, 153,779 bytes gzip; bindings are `ASSETS` plus string vars only |
| End-to-end | `npm run test:e2e` | 73/73 checks pass against a SigV4-verifying mock |
| Presigning | `npm run bench:presign` | custom median 1 ms, SDK median 9 ms for 48 URLs; custom retained |
| Bundle excludes harness | `npm run check:deploy` marker check | no `@aws-sdk/s3-request-presigner`, `bench-entry.mjs` or `dev-entry.mjs` in the emitted Worker |
| Read-only | `test/config.test.mjs` | no `PutObject`/`CopyObject`/`DeleteObject` in `src`; non-GET/HEAD returns `405`; no extra service bindings |
| Fail-closed auth | auth + worker tests, e2e production phase | missing Access config → `503`; missing/bad token → `401` before any storage call; production entry cannot use the development authenticator |

Not verified here, and not claimed: a real Cloudflare Access sign-in, a real S3
bucket and its IAM policy, and production CPU per request.

## Phase 2 requirements (not implemented)

Approval gate: Phase 2 starts only with explicit approval, and each item below is an
acceptance criterion for it.

- **Storage** — one versioned manifest per folder at
  `.photo-browser/folders/<hex sha256(folderPrefix)>.json`; one `GetObject` per grid
  page supplies every tag and favourite on that page.
- **Field-level patches only** — the client sends `{key, field, value}` or
  `tags.add` / `tags.remove` / `favorite`, never a whole record.
- **CAS correct on retry** — read the document with its `ETag`, apply the patches,
  `PUT` with `If-Match` (`If-None-Match: *` when creating). On `412`, re-read and
  replay the *same patches* onto the fresh document, at most twice, then return
  `409`. Replay must be idempotent for `tags.add`/`tags.remove`.
- **Concurrency tests** — two writers patching different photos in one folder both
  survive; two writers patching different fields of one photo both survive; the same
  field is deterministic last-write-wins; a stale client cannot roll back a field it
  did not send.
- **Explicit size limits, checked before writing** — request body over 16 KiB →
  `413`; description over 2,000 characters, more than 25 tags, or a tag over 40
  characters → `422`; more than 4,000 entries or a document over 512 KiB → `409`.
  Nothing is truncated and no partial write is made.
- **CSRF** — same-origin check plus a token bound to the Access `sub`, the target key
  and a short expiry; a forged origin is `403`.
- **IAM** — add `s3:PutObject` on `.photo-browser/*` only. No `DeleteObject`, no
  photo-object writes. Object-metadata editing (which needs a copy), embedded-EXIF
  editing and destructive operations remain excluded.
- **No production deployment** without separate approval.

## Known limitations

- **Sorting and filtering are page-scoped.** S3 lists in ascending key order only;
  any other sort reorders the objects on the page. A filter scans at most 1,000
  objects from the cursor and the page says so.
- **No folder-wide search.** There is no index; that is Phase 2+ work.
- **Thumbnails are not generated.** S3 cannot resize; the grid uses the original
  with `loading="lazy"` unless `THUMB_PREFIX` points at a pre-generated tree.
- **EXIF is JPEG only.** PNG, WebP and GIF expose dimensions; TIFF/HEIC are reported
  as unsupported rather than guessed at.
- **Metadata inspection reads at most 128 KiB.** Larger objects can be
  `truncated`; a whole-file read with an unparseable header is `malformed`.
- **No object tags.** `GetObjectTagging` is not in the Phase 1 IAM policy.
- **No live verification in this repository.** Verified locally in workerd only: no
  Access tenant, real bucket or production CPU was exercised.
- **`fav=` and `tag=` are not filters yet.** They are accepted for forward links and
  reported as not applied.
- **No CI wiring.** `.github/workflows/quality.yml` still runs `s3-browser` only;
  `npm run verify` is this app's gate.
- **Operator steps remain**: create the dedicated IAM identity, set
  `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` as Worker secrets, and enable Access
  on the Worker's own hostname with its own AUD.
