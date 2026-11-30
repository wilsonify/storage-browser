# Architecture and data model

Plan and acceptance criteria: [PLAN.md](PLAN.md).

Phase 1 is a read-only, server-rendered Worker over a private S3 bucket.

```
Browser ──► Cloudflare Access ──► Worker ──► S3 (ListBucket, HeadObject, ranged GetObject)
   │                                 │
   └── <img src="https://bucket.s3...?X-Amz-Signature=..."> ──► S3 (GetObject)
```

Two properties follow from that shape:

1. **Image bytes never pass through the Worker.** The Worker mints one presigned
   URL per visible tile and the browser fetches the object directly from S3. A
   gallery page is one Worker request regardless of image count.
2. **No state.** There is no database, no cache and no per-user session. Every
   page is a pure function of the URL and the bucket.

## Request flow

```
GET /api/health          no token required, `{"ok":true}`, no storage access
GET /styles.css          authenticated, delegated to the ASSETS binding
GET /viewer.js           authenticated, delegated to the ASSETS binding
GET / , /browse , /photo authenticated, one server-rendered page
anything else            404
non-GET/HEAD             405 with `Allow: GET, HEAD`
```

Authentication happens before routing (except `/api/health`), before any S3 client
is constructed, and before static assets are served. A malformed request is
rejected by validation that also runs before the S3 client exists, so a bad prefix
cannot cause a storage call.

The `/api/health` exception is a Worker-level rule: the route skips JWT
verification. It is not a promise of public reachability. Access sits in front of
the Worker, and where Access covers the whole hostname (as it does on this
deployment) an external request to `/api/health` receives the Access login
redirect; the route answers `{"ok":true}` only to a request that has already
passed Access.

Object reads use the AWS SDK, but a `403`/`401` from `HeadObject` or from the
ranged `GetObject` is retried once through the same WebCrypto presigner the tiles
use: one byte for the object metadata, the same 128 KiB window for the EXIF read.
S3 answers the presigned form consistently when it intermittently rejects the
SDK's signature (`SignatureDoesNotMatch`), so a transient rejection no longer
turns a readable object into the "not accessible" page. Both attempts are logged
by error name and status only.

## Pagination, sorting, filtering

One photo page is one `ListObjectsV2` (plus the root folder scan noted below):

```
Prefix=<prefix>  Delimiter=/  MaxKeys=<12..120, default 48>  StartAfter=<cursor>
```

- **Keyset pagination, not continuation tokens.** The cursor is the last object key
  (or folder prefix) of the page, so a page URL is stable, bookmarkable and
  stateless. "Previous" is the browser's Back button plus a "First page" link.
- **S3 only orders by key.** `sort=name&order=asc` *is* that order, so the
  comparison is by UTF-16 code unit, not `localeCompare`: a locale-aware sort
  would place `b.jpg` before `CLIP.HEIC` and quietly disagree with both S3 and the
  cursor. Any other sort reorders the objects already on the page, and the page
  says "sorted within this page (N objects)".
- **Filters that need metadata are not faked.** `fav` and `tag` are parsed and
  carried through links, but Phase 1 has no application metadata, so the notice
  states that they were not applied. A filter that silently returns everything is
  worse than one that admits it is unavailable.
- **Filters are bounded.** With a filter active the Worker walks at most 5 listing
  pages of 200 objects (1,000 objects) from the cursor, accumulating matches until
  one page is full. The notice states how many objects were examined, that the
  whole folder is never covered, and that subfolders are skipped while filtering.
- **Folder lists are complete at the root, page-scoped below it.** An unfiltered
  root request uses its first listing when that listing already covered the
  whole level; otherwise (or when a cursor is in use) it scans the top level
  with `Delimiter=/`, 1,000 keys per call, until `IsTruncated` is false, so
  **FOLDERS** lists every valid, browsable top-level prefix regardless of the
  photo page's cursor. The scan shares the 30-subrequest budget; if it cannot finish
  (budget, page limit or a missing cursor), the section says the list may be
  incomplete. Subfolder pages keep the common prefixes from their current
  listing page. Folders are only listed in an unfiltered view; the reserved
  metadata prefix is filtered out and can never be browsed.

## Photo identity and the metadata model

- A photo is identified by its **full object key**. Keys are opaque strings: no
  path normalisation beyond rejecting `..` and control characters, no assumption
  that `/` means a directory.
- A folder is a **prefix**, not a container.

### Phase 1 (implemented)

No application metadata is stored. The reserved prefix `.photo-browser/` is hidden
from listings and refused as a browse target, so the namespace is reserved before
anything writes to it.

### Phase 2 specification (not implemented)

This is the agreed design; it is **not** in this release.

**Storage.** One small, versioned document per folder:

```
.photo-browser/folders/<hex sha256(folderPrefix)>.json
{
  "schemaVersion": 1,
  "folder": "trips/2024/",
  "updatedAt": "2026-11-29T12:00:00.000Z",
  "updatedBy": "user@example.com",
  "photos": {
    "trips/2024/IMG_0001.JPG": {
      "description": "…", "tags": ["beach"], "favorite": true,
      "updatedAt": "…", "updatedBy": "…"
    }
  }
}
```

One `GetObject` per folder page supplies every tag and favourite on that page — no
per-photo reads. A document is small (hundreds of entries, tens of KiB), so the
rewrite cost per edit is one small `PutObject`.

**Writes are field-level patches.** The client submits `{key, field, value}` (or
`tags.add` / `tags.remove` / `favorite`), never a whole record. The Worker applies
the patch to the document it read, so a stale browser tab cannot roll back fields
it never touched.

**Concurrency.** Read the document and its `ETag`, apply the patches, then `PUT`
with `If-Match: <etag>` (`If-None-Match: *` when creating). On `412 Precondition
Failed`: re-read, replay the same patches onto the fresh document, retry at most
twice, then return a `409` page asking the user to reload. Result: concurrent edits
to different photos, or to different fields of the same photo, both survive;
same-field conflicts are last-write-wins.

**Staleness** is detected by that same `ETag` comparison. The manifest's
`updatedAt` is shown on the detail page.

**Limits** (over-limit writes fail explicitly; nothing is truncated): 4,000
entries per folder, 512 KiB per document, description ≤ 2,000 characters, ≤ 25 tags
of ≤ 40 characters, request body ≤ 16 KiB.

**Moved or deleted photos.** Entries are keyed by absolute key and never migrated:
a moved photo shows no metadata, and its old entry is inert (no pruning in the
MVP). Moving a photo back restores its metadata. Phase 2 does not delete photos, so
nothing here can lose an original.

**Safety.** Only `PutObject` under `.photo-browser/` is ever called. Photo objects
are never rewritten, copied or deleted, which is why object-metadata editing
(which requires an object copy) stays out of scope.

## Image metadata inspection

One ranged `GetObject` (`bytes=0-131071`) per opened photo, parsed in-Worker. The
status is explicit, because "no EXIF", "could not look far enough" and "read it all
but could not parse it" are different facts:

| Status | Meaning | Rendering |
| --- | --- | --- |
| `complete` | Header read, embedded metadata found | Fields + "Read from the image header" |
| `absent` | Whole object read, no EXIF present | Dimensions + "carries no embedded EXIF metadata" |
| `truncated` | The 128 KiB window ended before the object did | "Not fully inspected…" |
| `malformed` | Whole object read, metadata block incomplete or unparseable | "read in full… incomplete or could not be parsed" |
| `unsupported` | Format not parsed (PDF, TIFF, HEIC…) | "not inspected for this file type" |

Supported: JPEG EXIF (make, model, lens, capture time, exposure, aperture, ISO,
focal length, GPS), plus PNG/WebP/GIF dimensions. Missing fields render
"unavailable" — never a fabricated default. When S3 refuses the object entirely
(`403`/`401` on `HeadObject`) the page still renders, with a placeholder instead of
an image, `unavailable` for every unread value, no download link, and a status of
`inaccessible`; it does not collapse into a generic error page and invents no
position in the listing.

GPS is rendered only on the authenticated detail page. It is never placed in a URL
and never logged.

## Thumbnails

S3 cannot resize images, and the Free plan cannot run image processing. So:

- Default: the tile `<img>` points at the original presigned URL with
  `loading="lazy"` and `decoding="async"`. Only visible tiles are fetched.
- Optional: set `THUMB_PREFIX` to a pre-generated tree that mirrors object keys
  (`_thumbs/photos/2024/IMG_0001.JPG`). Tiles load the thumbnail, carry the original
  as `data-full-preview`, and `public/viewer.js` swaps to it if the thumbnail
  fails.

## Presigning: the measured decision

Both implementations are measured for one 48-tile page inside workerd, through the
development entry (`npm run bench:presign`), with the same keys and the same
warm-up call:

| Candidate | Median | Min–max | Verdict |
| --- | --- | --- | --- |
| AWS SDK presigner (`@aws-sdk/s3-request-presigner`) | 9 ms | 8–12 ms | over budget |
| Custom WebCrypto SigV4 signer | **1 ms** | 0–1 ms | within budget |

Budget: 3 ms for 48 URLs, i.e. 30% of the 10 ms Workers Free CPU ceiling. The SDK
candidate spends most of the per-request budget on signing alone, so the custom
signer ships. The comparison is still runnable: `src/bench-entry.mjs` imports the
SDK presigner, only `src/dev-entry.mjs` imports the benchmark, and
`npm run check:deploy` fails if either reaches the emitted bundle.

Why the custom signer is cheap: the credential scope (date, region, service) is
identical for every URL in a page, so the four-step signing-key derivation happens
once and the imported key is reused. Each URL then costs one SHA-256 of the
canonical request plus one HMAC.

Correctness is checked in `test/presign.test.mjs`: the canonical request is
compared byte for byte with AWS's own `@smithy/signature-v4` (a test-only
dependency), and the signature is independently recomputed with `node:crypto`. The
only intentional difference is the payload token — AWS's generic signer hashes the
empty body, while this presigner uses `UNSIGNED-PAYLOAD`, the documented form for
presigned S3 URLs. The URL always carries the canonical URI that was signed, which
is what S3's single-encoding rule requires.

Presigned URLs expire after 15 minutes and are scoped to one key and `GET`.

## Free-plan budget

| Route | Subrequests | Notes |
| --- | --- | --- |
| `GET /browse` | 1 + folder scan | 5 with a filter active (the documented scan bound, no folder scan); an unfiltered root adds the scan only when its first listing is truncated or a cursor is in use, one 1,000-key listing per scan page, inside the 30-call cap |
| `GET /photo` | 3 | `HeadObject` + ranged `GetObject` + one listing for prev/next |
| `GET /api/health` | 0 | |
| Images | 0 Worker requests | Browser ↔ S3 directly |

CPU: presigning ≈ 1 ms per 48 tiles (measured). Listing XML parsing and the EXIF
scan are the remaining costs; the Worker caps itself at 30 subrequests, well under
the platform's 50. Production CPU per request is not measured in this repository —
see the limitations in [README.md](../../photo-browser/README.md#known-limitations).

## How the flows are verified

`npm run test:e2e` runs the real Worker bundle in workerd against a loopback mock
S3 (`scripts/mock-s3.mjs`) that implements delimiter listings, `HeadObject`, ranged
`GetObject` and a denied object, and that recomputes SigV4 for both header-signed
SDK calls and the presigned URLs found in the rendered HTML. It asserts the browse
matrix (root, sub-prefix, page 2, in-page sort, bounded filter, `fav` honesty),
the photo matrix (EXIF+GPS, absent, truncated, malformed, unsupported, denied, missing), and
that presigned thumbnails, full images and downloads are accepted. A second phase
runs the production entry and asserts `401` before any storage call.

Unit tests cover the modules directly; the harness covers them composed, in the
runtime that ships. See [README.md](../../photo-browser/README.md#end-to-end-against-a-local-mock-s3).

## Rejected alternatives

- **A JSON API + client-side rendering.** The app is read-only and page-shaped;
  server-rendered HTML means no CORS surface, no client state and no client router.
- **A database for tags and favourites.** One document per folder in S3 is enough
  for a personal library, and adding D1 would add a service to babysit and a second
  source of truth to keep in sync with the bucket.
- **Per-photo metadata sidecars.** Writing one object per edited photo is cheaper
  per write but needs N reads to render one grid page (N subrequests), which breaks
  the 50-subrequest limit at 48 tiles.
- **Proxy image bytes through the Worker.** It would turn every image into a Worker
  request and a CPU-heavy stream; presigned direct access is strictly better here.
- **Accepting the SDK presigner for simplicity.** Measured at 9 ms for one page,
  it alone consumes the Free-plan CPU budget.
