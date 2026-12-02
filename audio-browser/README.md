# audio-browser

A small, HTML-native browser and player for **MP3 audio in a private S3 bucket**.
Server-rendered pages, one Cloudflare Worker, no database, no frontend framework,
no build step for the UI.

The browser streams the audio itself: a track page renders one short-lived
presigned URL and a native `<audio controls>` element, so playback and seeking
(read: HTTP `Range` requests) go straight from the browser to S3. No audio byte
passes through the Worker.

## What it does

- Browse a bucket by prefix, with breadcrumbs and keyset pagination
- Track list with file name, size and modification date
- Per-track page: native `<audio>` player, previous/next links, download link and
  the S3 object facts in a collapsed disclosure
- Play from the list without leaving the page: each row has a play control fed by
  `GET /api/play`, which mints one signed URL per play (so a tab left open past
  the TTL still works) and returns it with `no-store`. The title still links to
  the detail page
- Continuous play as a progressive enhancement: when a track ends, the next
  track loads — on the detail page by navigating, in the list by playing the next
  row. Without JavaScript the detail page still plays and both pages still link
  onward; the list keeps plain links and never reveals its dead play controls
- Honest bounded-result labels: sorting applies to the tracks on the page, a
  request scans at most five listing pages — up to 1,000 objects when filtering,
  fewer when not — never the folder, and a folder list the scan did not finish
  says so instead of looking complete
- Non-MP3 objects are counted ("Not shown: 2 objects that are not MP3 audio"),
  never silently dropped

## What it does not do

- No uploads, deletes, moves, renames or copies — the source contains no write
  call against S3
- No ID3 tag parsing, so titles come from file names and duration comes from the
  browser's own decoder
- No transcoding, waveforms, playlists, favourites or listening history
- No database, KV, R2, Durable Object or queue
- No client-side framework, bundler or transpiler

Scope is **MP3 only** (`AUDIO_EXTENSIONS` in `src/tracks.mjs` is the single
allow-list). Other extensions are listed as "not MP3 audio" and can only be
downloaded.

## Quick start

```bash
cd audio-browser
npm install
npm test                # unit suites, no credentials or network
npm run verify          # syntax + coverage gate + real Wrangler dry run
```

### Run it locally

The Worker authenticates **every** request except `/api/health` with a Cloudflare
Access JWT and fails closed, so local work uses a separate, loopback-only entry
point:

```bash
cp wrangler.dev.example.jsonc wrangler.dev.jsonc   # gitignored
# set AUDIO_BROWSER_BUCKET, AWS_REGION and (for MinIO or a mock) S3_ENDPOINT,
# then provide your own AWS keys as Worker secrets for the dev session
npm run dev                                        # http://127.0.0.1:8787
```

`src/dev-entry.mjs` injects a fixed local caller, refuses any non-loopback host,
and tags responses with `X-Audio-Browser-Auth: disabled-local-development`. The
production entry (`src/worker.mjs`) never imports it, and a config test asserts
that `wrangler.example.jsonc` does not point at it.

## Configuration

All `vars` values are single JSON **strings** (a JSON array or object makes every
request fail with a validation error).

| Var | Purpose |
| --- | --- |
| `AUDIO_BROWSER_BUCKET` | Bucket the UI opens. Required. |
| `ALLOWED_BUCKETS` | Comma-separated allow-list. Empty exposes every bucket the key can reach. |
| `AWS_REGION` | S3 region. Default `us-east-1`. |
| `S3_ENDPOINT` | Optional S3-compatible endpoint; path-style requests are used when set. |
| `PAGE_SIZE` | Tracks per page, default 24, clamped to 6..120. |
| `PRESIGN_TTL_SECONDS` | Lifetime of a playback/download URL, default 3600, clamped to 60..604800 (S3's maximum). |
| `ACCESS_TEAM_DOMAIN` | Your Access team domain. Empty fails closed with 503. |
| `ACCESS_AUD` | The Access application's AUD tag. Empty fails closed with 503. |

`/api/play` needs no var of its own. It requires `key` and `prefix`, accepts only
an MP3 that is a direct child of that prefix (the folder the list came from), and
returns `{ "url": ..., "expiresAt": ... }`. It signs with the same credentials
and TTL as the track page and makes no S3 call. Every other value, including a
malformed or out-of-folder key, is a JSON `400` before anything is signed.

Secrets (never commit these):

```bash
npx wrangler secret put AWS_ACCESS_KEY_ID
npx wrangler secret put AWS_SECRET_ACCESS_KEY
```

### Why the playback URL carries a type and an expiry

- `response-content-type=audio/mpeg` is added to the signed query, because a
  bucket frequently stores an MP3 as `application/octet-stream` and some browsers
  then refuse to play it. The override is part of the signature, not appended
  afterwards.
- A signed URL expires. The track page prints the exact instant it expires,
  computed from the TTL it minted ("signed until 2026-12-02 16:00:00 UTC (60
  minutes from now)"), and `player.js` reveals a matching notice if the media
  element errors — so a track that outlives its link says so rather than failing
  silently. Playback that already buffered keeps going; a seek after expiry fails
  until the page is reloaded.

## Deploy

```bash
cd audio-browser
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
Access application: an AUD is bound to one application, so a sibling project's
AUD cannot be reused here, and it cannot be read out of the login redirect — copy
it from the application's **Additional settings**.

Access protects the whole hostname once enabled, so `/api/health` is behind the
login too. The Worker still answers it without touching storage; it is simply not
reachable by an anonymous caller. Add an Access **Bypass** policy for that path
if an external uptime check needs it.

Verify what will be uploaded before deploying:

```bash
npm run check:deploy     # wrangler deploy --dry-run; prints size, rejects dev code
```

## IAM: a dedicated least-privilege identity

audio-browser needs exactly two actions, and no write permission at all:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListTracks",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::YOUR-BUCKET"
    },
    {
      "Sid": "ReadTracks",
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::YOUR-BUCKET/*"
    }
  ]
}
```

`s3:GetObject` also authorises `HeadObject` and the presigned ranged reads the
browser makes. Do **not** grant `s3:PutObject`, `s3:DeleteObject` or
`s3:CopyObject`. Rotating the key takes effect on `wrangler secret put`; revoking
a person is an Access policy change.

The playback URLs handed to the browser are bearer credentials for one object
until they expire, which is why pages are `no-store`, links are
`Referrer-Policy: no-referrer`, and the TTL defaults to an hour rather than a week.

## Tests

```bash
npm test               # node --test: unit suites
npm run test:coverage  # same suite with the 80/80/80 gate
npm run test:e2e       # real Worker in workerd against a mock S3
npm run check:deploy   # real Wrangler bundle dry run
npm run check:syntax   # node --check over every .mjs/.js file
```

Everything runs offline. RSA keys for the Access suite are generated per run, the
JWKS endpoint is stubbed, and S3 is replaced by an in-memory implementation with
S3's delimiter and keyset semantics.

### End-to-end against a local mock S3

`npm run test:e2e` proves the browse and playback flows work through the real
Worker bundle in workerd, with no AWS account, credentials or network:

1. `scripts/mock-s3.mjs` starts an in-memory S3 endpoint on loopback. It
   implements `ListObjectsV2` with a delimiter and `StartAfter`, `HeadObject`,
   ranged `GetObject` with `206`/`Content-Range`, the `response-*` overrides, a
   403 object, and it **verifies SigV4 itself** — recomputing the canonical
   request and signature with `node:crypto` for both header-signed SDK calls and
   query-presigned GETs.
2. The script writes `wrangler.e2e.jsonc` (generated, gitignored) pointing the
   Worker at that endpoint through `S3_ENDPOINT`, then runs `wrangler dev`.
3. It fetches real HTML and asserts the labels and behaviours: folders,
   breadcrumbs, a folder of tracks, the non-MP3 count, page 1 → 2 → 3 by keyset
   cursor, an in-page sort, the matched-versus-examined filter, the 1,000-object
   scan bound, the empty and non-MP3 track pages, a denied object and a missing
   object.
4. It fetches the **playback URL** three ways: full (200), `Range: bytes=0-1023`
   (206, 1,024 bytes, `Content-Range: bytes 0-1023/2048`), and the download
   (200, `attachment` disposition). The object is stored as
   `application/octet-stream`, so the `audio/mpeg` assertion proves the signed
   type override works.
5. It fetches `/api/play` for a listed track, asserts the returned URL is
   presigned and that minting it made no S3 request, then ranges that URL at a
   non-zero offset. Malformed keys (missing, traversal, leading slash, NUL,
   non-MP3, outside the folder) must be JSON `400`s that never reach storage.
6. A second phase runs the **production** entry (`src/worker.mjs`) against the
   same mock with Access configured and no token: `/api/health` answers 200,
   `/browse`, `/styles.css` and `/api/play` are `401` with
   `WWW-Authenticate: Bearer`, and the mock sees no listing request.

Substitutions, stated plainly: S3 is the mock, and the authenticated phase uses
`src/dev-entry.mjs`, which wraps the same `createHandler` as production — real
production JWT verification requires an Access tenant over HTTPS. Every other
layer (routing, validation, `S3Adapter`, XML parsing, presigning, rendering,
error mapping) is the code that ships. The run leaves `wrangler.e2e.jsonc` and
`.wrangler/e2e/*.log` behind; both are gitignored.

The suite also asserts that Phase 1 source contains no `PutObject` /
`CopyObject` / `DeleteObject` / `GetObject` call (bytes never pass through the
Worker), that the production entry does not import the development harness, that
the pre-deploy bundle contains no development code, and that the presigned URL's
signature matches AWS's own SigV4 signer byte for byte (apart from the documented
`UNSIGNED-PAYLOAD` token).

## Cloudflare Workers Free

Hosting fits the Free plan as implemented: no KV, D1, R2, Durable Objects or
Queues. A browse page is one listing call (up to five when it must skip other
objects, or when filtering); a track page is one `HEAD` plus a bounded listing
scan (up to five pages, for the same reason); one list play is one `/api/play`
request (a retry after a dead URL makes a second).
Audio bytes are fetched by the browser directly from S3, so the bytes themselves
cost no Worker request and none of the Workers CPU budget is spent on streaming.

## Reused from its siblings

| File | Origin | Change |
| --- | --- | --- |
| `src/auth.mjs` | `s3-browser/cloudflare/auth.mjs` | None. Byte-identical, and `test/config.test.mjs` compares the two files: a divergent copy of an authentication boundary is a security risk. |
| `src/auth.mjs` tests | `s3-browser/cloudflare/auth.test.mjs` | None; the module path is identical. |
| `src/presign/custom.mjs` | `photo-browser/src/presign/custom.mjs` | Adds the `responseContentType` override. |
| `src/s3.mjs` validators, `S3Adapter` | `photo-browser/src/s3.mjs` (which took them from `s3-browser`) | `AUDIO_BROWSER_BUCKET`, no ranged metadata read, no thumbnail helper. |
| `src/tracks.mjs` paging model | `photo-browser/src/photos.mjs` | MP3 predicate instead of a query filter, plus a non-audio count. |
| `scripts/` | `photo-browser/scripts/` | Mock S3 serves a signed `response-content-type`; the e2e asserts `206` streaming. |
| CSS design tokens | `s3-browser/index.html` | Visual language only. |

Not reused: `photo-browser`'s thumbnail grid, EXIF inspection, lightbox and
Phase 2 scaffolding — an audio page needs none of it.

## Known limitations

- **Sorting is page-scoped.** S3 lists in ascending key order only, so "sort by
  size" reorders the tracks on this page; the page says so.
- **Scanning is bounded, and the page names the bound it hit.** A filtered page
  examines at most 1,000 objects; an unfiltered page reads at most five listing
  pages, which is fewer objects when `PAGE_SIZE` is small. The notice states the
  real page/object count instead of a number the request did not use.
- **A very long track can outlive its signed URL.** Seeking after
  `PRESIGN_TTL_SECONDS` fails until the page is reloaded. The detail page says
  so and the player offers a notice. Raise the value (up to S3's 604,800
  seconds) if your files are longer than an hour.
- **List playback is page-scoped and does not survive navigation.** The bar plays
  the page's tracks in order; at the last one it stops and both the bar and the
  track page offer "Continue to the next page". Opening another page reloads the
  document and playback ends. A URL that dies mid-track is re-minted once and
  resumes where it stopped; a second failure is shown and the play button retries.
- **List playback needs JavaScript.** The play controls are hidden until the
  script reveals them; every row is still a link to the detail page, which works
  without it.
- **No duration until the browser loads the file.** The page does not read ID3
  frames or estimate duration from bitrate; `<audio>` reports it itself.
- **No search across folders.** There is no index, by design.
- **The browser is the player.** Playback support is whatever the visitor's
  browser supports for MP3 — universal in practice, but not measured here.
- **No CI wiring.** `.github/workflows/quality.yml` still runs `s3-browser` only,
  matching `photo-browser`; `npm run verify` plus `npm run test:e2e` are the gate
  for this app.
- **Live-bucket playback is verified by hand, not by the suite.** A real object
  from this deployment's bucket was fetched on 2026-12-02: a non-zero-offset
  `Range` request answered `206` with the correct `Content-Range`, and the
  download carried its attachment disposition. The automated e2e still uses the
  mock, because it needs no AWS credentials.
- **A filtered page can still lead to a page that turns out empty.** When S3
  truncates the listing at the boundary, the Worker cannot know whether a later
  page holds a match without reading it; the link stays, because hiding a page
  that might hold tracks would be worse than showing an empty one.
