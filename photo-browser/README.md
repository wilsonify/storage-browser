# photo-browser

A small, HTML-native photo browser for a **private** S3 bucket. Server-rendered
pages, one Cloudflare Worker, no database, no frontend framework, no build step
for the UI.

Phase 1 (this release) is **read-only**: it lists, previews and describes photos.
It never writes, moves, rewrites or deletes an object.

- Plan, scope and acceptance criteria: [PLAN.md](../docs/photo-browser/PLAN.md)
- Architecture and data model: [ARCHITECTURE.md](../docs/photo-browser/ARCHITECTURE.md)
- Trust boundaries and remaining risks: [SECURITY.md](../docs/photo-browser/SECURITY.md)

## What it does

- Browse a bucket by prefix, with breadcrumbs and keyset pagination
- In an unfiltered root view, the **FOLDERS** section lists every valid,
  browsable top-level prefix, independent of the photo page's keyset cursor;
  subfolder folder lists remain page-scoped
- Responsive thumbnail grid with lazy image loading and compact captions
- Full-size viewer in a `<dialog>` with previous/next buttons, a position
  counter and arrow-key navigation; `/photo` remains the no-JS path
- Per-photo metadata in three clearly separated groups: **S3 object metadata**,
  **image metadata (EXIF)**, and (Phase 2) **application metadata**
- Photo page with image metadata first, the stored-object fields in a collapsed
  disclosure, “Open original” and download actions, and arrow-key previous/next
- Previous/next navigation within the page, a skip link, 44 px controls and
  reduced-motion support
- Honest bounded-result labels: sorting and filtering apply to the objects
  examined for the page, never to the whole folder

## What it does not do

- No uploads, deletes, moves, renames or copies
- No metadata editing yet (descriptions, tags, favourites are Phase 2)
- No favourite or tag filtering yet (the parameters are accepted and reported as
  not applied, never silently ignored)
- No database, KV, R2, Durable Object or queue
- No image resizing (S3 cannot resize; see the thumbnail convention below)
- No embedded-EXIF editing, ever, in this design

## Quick start

```bash
cd photo-browser
npm install
npm test                # 112 unit tests, no credentials or network
npm run verify          # syntax + coverage gate + real Wrangler dry run
```

### Run it locally

The Worker authenticates **every** request except `/api/health` with a Cloudflare
Access JWT and fails closed, so local work uses a separate, loopback-only entry
point:

```bash
cp wrangler.dev.example.jsonc wrangler.dev.jsonc   # gitignored
# fill in PHOTO_BROWSER_BUCKET and, in .dev.vars-free form, your own AWS keys
npm run dev                                        # http://127.0.0.1:8787
```

`src/dev-entry.mjs` injects a fixed local caller, refuses any non-loopback host,
and tags responses with `X-Photo-Browser-Auth: disabled-local-development`. The
production entry (`src/worker.mjs`) never imports it, and a config test asserts
that `wrangler.example.jsonc` does not point at it.

## Configuration

All `vars` values are single JSON **strings** (a JSON array or object makes every
request fail with a validation error).

| Var | Purpose |
| --- | --- |
| `PHOTO_BROWSER_BUCKET` | Bucket the UI opens. Required. |
| `ALLOWED_BUCKETS` | Comma-separated allow-list. Empty exposes every bucket the key can reach. |
| `AWS_REGION` | S3 region. Default `us-east-1`. |
| `S3_ENDPOINT` | Optional S3-compatible endpoint; path-style requests are used when set. |
| `PAGE_SIZE` | Objects per page, default 48, clamped to 12..120. |
| `METADATA_PREFIX` | Reserved prefix for application metadata. Default `.photo-browser/`. Hidden and never browsable. |
| `THUMB_PREFIX` | Optional pre-generated thumbnail tree. Empty disables it. |
| `ACCESS_TEAM_DOMAIN` | Your Access team domain. Empty fails closed with 503. |
| `ACCESS_AUD` | The Access application's AUD tag. Empty fails closed with 503. |

Secrets (never commit these):

```bash
npx wrangler secret put AWS_ACCESS_KEY_ID
npx wrangler secret put AWS_SECRET_ACCESS_KEY
```

## Deploy

```bash
cd photo-browser
cp wrangler.example.jsonc wrangler.jsonc   # gitignored
npx wrangler login
npx wrangler deploy
npx wrangler secret put AWS_ACCESS_KEY_ID
npx wrangler secret put AWS_SECRET_ACCESS_KEY
```

Then, in the Cloudflare dashboard:

1. **Workers & Pages → your Worker → Settings → Domains & Routes**, enable
   **Cloudflare Access** on the `workers.dev` route.
2. Create a policy for the people who should use it, and copy the **team domain**
   and the **Application Audience (AUD) tag**.
3. Put them in `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` and redeploy.

Until both values are set, every page returns `503` — that is the intended
fail-closed behaviour, not a bug. The `workers.dev` hostname needs its **own**
Access application: an AUD is bound to one application, so `s3-browser`'s AUD
cannot be reused here.

`/api/health` skips JWT verification at the Worker level, but that is not a promise
of public reachability. Access sits in front of the Worker, and where Access covers
the whole hostname — the configuration above, and the one this deployment uses — an
external request to `/api/health` is redirected to the Access login. The route
answers `{"ok":true}` only to a caller Access has already admitted.

Verify what will be uploaded before deploying:

```bash
npm run check:deploy     # wrangler deploy --dry-run; prints size and bindings
```

## IAM: a dedicated least-privilege identity

Photo-browser must not share `s3-browser`'s credentials. Phase 1 needs exactly two
actions, and no write permission at all:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListPhotos",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::YOUR-BUCKET"
    },
    {
      "Sid": "ReadPhotos",
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::YOUR-BUCKET/*"
    }
  ]
}
```

`s3:GetObject` also authorises `HeadObject` and ranged `GetObject`. Nothing else is
needed: listings use `ListBucket`, and metadata inspection uses one ranged read.

Do **not** grant `s3:PutObject`, `s3:DeleteObject` or `s3:CopyObject` for Phase 1.
Phase 2 will need `s3:PutObject` scoped to `arn:aws:s3:::YOUR-BUCKET/.photo-browser/*`
only. The Worker never needs write access to photos.

Rotating the key takes effect on `wrangler secret put`. Revoking a person is an
Access policy change; their session lasts until the token expires.

## Reused from `s3-browser`

Copied, with provenance noted in the file:

| File | Origin | Change |
| --- | --- | --- |
| `src/auth.mjs` | `s3-browser/cloudflare/auth.mjs` | None (header comment only). Kept identical on purpose: a divergent copy of an authentication boundary is a security risk. |
| `src/auth.mjs` tests | `s3-browser/cloudflare/auth.test.mjs` | Module path only; the sibling's Worker-integration half tested a different API. |
| `src/s3.mjs` validators | `s3-browser/cloudflare/s3-adapter.mjs` | `validateBucketName`, `sanitizePrefix`, `normalizeKey`, `validateObjectKey`, `parseAllowedBuckets`, and the subrequest budget, so both apps reject the same traversal shapes. |
| Build and quality scripts | `s3-browser/scripts/` | `check-syntax.mjs`, `check-deploy.mjs`, and the coverage-gate pattern. |
| CSS design tokens | `s3-browser/index.html` | Visual language only. |

Not reused: the sibling's `index.html` SPA, its operation queue, its local Node
server, and its destructive-operation planning. Photo-browser renders HTML on the
server and has no write path.

## Tests

```bash
npm test               # node --test: 112 tests
npm run test:coverage  # same suite with the 80/80/80 gate
npm run test:e2e       # real Worker in workerd against a mock S3 (92 checks)
npm run check:deploy   # real Wrangler bundle dry run
npm run bench:presign  # presigning CPU benchmark inside workerd
```

Everything runs offline. RSA keys are generated per run, the JWKS endpoint is
stubbed, and S3 is replaced by an in-memory implementation with S3's delimiter and
keyset semantics. `test/helpers.mjs` also contains an independent TIFF/EXIF
encoder, so the parser is checked against bytes it did not produce.

## End-to-end against a local mock S3

`npm run test:e2e` proves the browse and photo flows work through the real Worker
bundle in workerd, with no AWS account, credentials or network:

1. `scripts/mock-s3.mjs` starts an in-memory S3 endpoint on loopback. It implements
   `ListObjectsV2` with a delimiter and `StartAfter`, `HeadObject`, ranged
   `GetObject`, a 403 object, and it **verifies SigV4 itself** — recomputing the
   canonical request and signature with `node:crypto` for both header-signed SDK
   calls and query-presigned GETs.
2. The script writes `wrangler.e2e.jsonc` (generated, gitignored) pointing the
   Worker at that endpoint through `S3_ENDPOINT`, then runs `wrangler dev`.
3. It fetches real HTML and asserts the plan's labels and panels: root, sub-prefix
   with breadcrumbs and folders, page 2 via `after`, an in-page sort, `q=` matched
   versus examined, the 1,000-object scan bound, `fav=` reported as not applied,
   `/photo` with EXIF+GPS, absent EXIF, a truncated 128 KiB window, an unsupported
   type, a denied object and a missing object.
4. It follows a presigned thumbnail, a presigned full image and a presigned
   download, and fails if the mock rejects any signature.
5. A second phase runs the **production** entry (`src/worker.mjs`) against the same
   mock with Access configured and no token: the Worker answers `/api/health`
   without a token, `/browse` and `/styles.css` are `401` with
   `WWW-Authenticate: Bearer`, and the mock sees no listing request, so nothing
   reaches storage before authentication. This calls the Worker directly; in
   production Access is in front of it, so an external `/api/health` request gets
   the Access login redirect wherever Access covers the hostname.

Substitutions, stated plainly: S3 is the mock, and the authenticated phase uses
`src/dev-entry.mjs`, which wraps the same `createHandler` as production — that is
production JWT verification requires a real Access tenant over HTTPS. Every other
layer (routing, validation, `S3Adapter`, XML parsing, presigning, rendering, error
mapping) is the code that ships. The run leaves `wrangler.e2e.jsonc` and
`.wrangler/e2e/*.log` behind; both are gitignored, and deleting them is safe.

What this run found, before it was green: presigned URLs hard-coded `https://` and
so were unreachable on any plain-HTTP endpoint; the filter notice read "Matched 2
of 6 examined 6 objects"; name sorting used `localeCompare`, which disagrees with
S3's byte order on mixed-case keys; `fav`/`tag` were silently ignored; and a
denied object produced a generic error page instead of a placeholder. Each has a
regression test now.

The suite asserts, among other things, that:

- an unauthenticated request returns `401` and never constructs an S3 client
- Phase 1 source contains no `PutObject` / `CopyObject` / `DeleteObject` call
- no log line contains an object key, GPS value, signed URL or credential
- the presigned URL's signature matches AWS's own SigV4 signer byte for byte
  (apart from the documented `UNSIGNED-PAYLOAD` token)
- absent, truncated and unsupported image metadata render differently

## Cloudflare Workers Free

Hosting fits the Free plan as implemented and measured here: no KV, D1, R2,
Durable Objects, Queues or paid features, a 765 KiB worker bundle
(153 KiB gzip), and presigning measured at ~1 ms for a 48-tile page in workerd.

The limits that shape the design:

| Limit | Free plan | What it means here |
| --- | --- | --- |
| Requests | 100,000/day | Every page view is one Worker request; CSS and JS also pass through the Worker because they are authenticated. Images do **not**. |
| CPU | 10 ms per request | Presigning a full page costs ~1 ms. Lists and XML parsing dominate the rest; not measured in production. |
| Subrequests | 50 per invocation | Browse uses 1 (5 with a filter); an unfiltered root adds a 1,000-key folder scan only when the first listing is truncated or a cursor is in use. A photo page uses 3. The Worker caps itself at 30. |
| Script size | 64 MiB | 0.75 MiB. |
| Static assets | 20,000 files, free | Two files. Because the Worker authenticates first, asset responses are Worker requests, not free asset requests. |

Exceeding these fails the request; on the Free plan it never bills.

## Known limitations

- **Sorting and filtering are page-scoped.** S3 lists in ascending key order only,
  so "sort by size" reorders the objects on this page. A filter scans at most five
  listing pages (1,000 objects) and the page says so.
- **Root FOLDERS is exhaustive within the request budget.** An unfiltered root
  page uses the first listing when it already covered the whole level; otherwise
  it scans the top level until S3 reports it exhausted, 1,000 keys per call,
  inside the 30-subrequest cap. If the scan cannot finish (budget, page limit or
  a missing cursor), the section says so and does not claim completeness.
  Subfolder FOLDERS lists remain page-scoped.
- **No folder-wide search.** There is no index, by design; adding one is Phase 2+
  work and needs the metadata document.
- **Thumbnails are not generated.** S3 has no on-demand resize. By default the
  grid uses the original with `loading="lazy"`; set `THUMB_PREFIX` to serve a
  pre-generated tree that mirrors object keys
  (`_thumbs/photos/2024/IMG_0001.JPG`), with the original as a fallback.
- **EXIF is JPEG only.** PNG, WebP and GIF expose dimensions; TIFF/HEIC are
  reported as unsupported rather than guessed at.
- **Metadata inspection reads at most 128 KiB** of a file (one range request).
  When the object is larger than that window, the page says "not fully
  inspected". When the whole file was read but its header is incomplete, it says
  "malformed" — "could not parse" is never turned into "no metadata".
- **No object tags.** `GetObjectTagging` is not in the Phase 1 IAM policy, so tags
  are not shown. Adding them is a documented IAM change plus a subrequest.
- **No metadata editing yet.** Descriptions, tags and favourites are specified in
  [ARCHITECTURE.md](../docs/photo-browser/ARCHITECTURE.md#phase-2-specification-not-implemented)
  and [PLAN.md](../docs/photo-browser/PLAN.md#phase-2-requirements-not-implemented), and not implemented.
- **Live verification covers this deployment only.** The Worker was exercised
  live against the real bucket through an authenticated Access session: browse,
  folder and photo pages, the lightbox and its close paths, arrow-key handlers,
  the 1440 px and 390 px layouts, and presigned image GETs. The offline suite is
  still the regression gate: the full browse and photo matrix against a mock S3
  that validates every signature (`npm run test:e2e`), the fail-closed `401`,
  `405`/`404` handling, `/api/health`, and `/styles.css` plus `/viewer.js`
  through the real `ASSETS` binding. That live pass predates the exhaustive root
  FOLDERS scan; the scan is covered by the offline unit and e2e suites, not by a
  new live deployment. Not exercised: a fresh interactive Access sign-in, IAM
  policy changes, and production CPU.
- **`fav=` and `tag=` are not filters in Phase 1.** They are accepted so a Phase 2
  link is not rejected, and the notice says explicitly that they need application
  metadata and were not applied. Nothing pretends to filter by them.
- **A tile can still point at an object the bucket will not serve.** The listing
  does not `HEAD` every object (that would be 48 extra subrequests), so a denied or
  just-deleted object can appear in the grid; `viewer.js` tries the original URL
  once (when a thumbnail prefix is configured), then replaces the failed
  thumbnail with the same "no preview" placeholder. Without JavaScript the
  browser shows its own broken-image marker for that tile only.
- **No CI wiring.** `.github/workflows/quality.yml` still runs `s3-browser` only;
  `npm run verify` is the gate for this app.
