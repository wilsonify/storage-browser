# video-browser

A small, HTML-native browser and player for **videos in private S3 buckets**.
Server-rendered pages, one Cloudflare Worker, no database, no frontend framework,
no build step for the UI. One deployment can serve several buckets, and a
switcher in the header moves between them.

The browser streams the video itself: a video page renders one short-lived
presigned URL and a native `<video controls>` element, so playback and seeking
(HTTP `Range` requests) go straight from the browser to S3. No video byte passes
through the Worker.

## What it does

- Browse a bucket by prefix, with breadcrumbs and keyset pagination
- More than one bucket in one deployment: a header switcher, `?b=<alias>` in the
  URL, and one bucket listed at a time
- Video list with file name, size and modification date
- Per-video page: native `<video>` player, previous/next links, "Continue to the
  next page" at a page boundary, download link and the S3 object facts in a
  collapsed disclosure
- Continuous play as a progressive enhancement: when a video ends, the next one
  loads — the next video on the page, or the next listing page at a boundary.
  Without JavaScript the page still plays and every link still works
- Honest bounded-result labels: sorting applies to the videos on the page, a
  request scans at most five listing pages — up to 1,000 objects when filtering,
  fewer when not — never the folder, and a list the scan did not finish says so
- Non-playable objects are counted ("Not shown: 2 objects that are not playable
  video"), never silently dropped
- An expired playback link is explained, with a **Reload and resume** control
  that signs a new link and restores the position
- A non-video key is not an error page: it renders without a player, says why,
  and offers only the download. No playback URL is ever signed for it

## What it does not do

- No uploads, deletes, moves, renames or copies — the source contains no write
  call against S3
- No transcoding, thumbnails, posters, HLS/DASH, subtitles or watch history
- No codec detection: the allow-list is about containers, not a promise that a
  file will decode (see below)
- No playlists, no in-page list player, no search index
- No database, KV, R2, Durable Object or queue
- No client-side framework, bundler or transpiler

## Supported containers and codecs

`VIDEO_EXTENSIONS` in `src/names.mjs` is the single allow-list. The extension
says which container a file claims to be; the browser decides whether it can
decode what is inside.

| Extension | Signed type | Expected codecs | Notes |
| --- | --- | --- | --- |
| `.mp4`, `.m4v` | `video/mp4` | H.264 video + AAC audio | The safest choice. HEVC/H.265 is not universal. |
| `.webm` | `video/webm` | VP8 or VP9 + Opus or Vorbis | Widely supported; codec support still varies. |
| `.ogv` | `video/ogg` | Theora + Vorbis | Least supported of the four. |

Other containers (`.mov`, `.mkv`, `.avi`, …) are counted as "not playable video"
and can only be downloaded. Widening the list is one line in `src/names.mjs` plus
its content type, but it does not make a codec playable.

An MP4 should be written with its `moov` atom at the front ("faststart"), or the
browser may have to fetch the end of the file before it can start. The Worker
cannot inspect or rewrite the file.

## Differences from audio-browser

| | audio-browser | video-browser |
| --- | --- | --- |
| Playback surface | Track page **and** an in-page list player | Video page only; a list row is a plain link |
| `GET /api/play` | Mints a URL per play for the list player | None; the page render signs both URLs |
| Playlists | Plain `.m3u` supported | None |
| Expiry recovery | Reload the page; the list player re-mints once | "Reload and resume" keeps the position via `#t=<seconds>` |
| Failure message | Expired link only | Expired link, or a codec/link message when the link is still valid |
| Media type | `audio/mpeg` | The container's own type (`video/mp4`, `video/webm`, `video/ogg`) |

Both default `PRESIGN_TTL_SECONDS` to one hour. Video has no per-play re-mint, so
a video that outlives its link uses the reload-and-resume path instead.

Three more differences are worth stating plainly:

- **No HLS/DASH.** A manifest needs transcoded segments and a signature per
  segment; this app signs one object per URL.
- **The Worker never proxies bytes.** The browser fetches ranges from S3, so the
  Worker spends no CPU or request budget on streaming, and seeking is S3's job.
- **S3 calls per page.** A browse page is one listing call (up to five when it
  must skip other objects, or when filtering). A video page is one `HEAD` plus up
  to five listing pages, then two local signatures. Playback and download bytes
  never reach the Worker.

## Quick start

```bash
cd video-browser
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
# set BUCKETS ("tele=my-video-bucket"), DEFAULT_BUCKET_ALIAS, AWS_REGION and
# (for MinIO or a mock) S3_ENDPOINT, then provide your own AWS keys for the
# dev session
npm run dev                                        # http://127.0.0.1:8787
```

`src/dev-entry.mjs` injects a fixed local caller, refuses any non-loopback host,
and tags responses with `X-Video-Browser-Auth: disabled-local-development`. The
production entry (`src/worker.mjs`) never imports it, and a config test asserts
that `wrangler.example.jsonc` does not point at it.

## Configuration

All `vars` values are single JSON **strings** (a JSON array or object makes every
request fail with a validation error).

| Var | Purpose |
| --- | --- |
| `BUCKETS` | The only bucket setting: `alias=bucket,alias=bucket`, e.g. `tele=064592191516-tele,mov=064592191516-mov`. Required. It is also the allow-list, so a bucket that is not listed cannot be read. |
| `DEFAULT_BUCKET_ALIAS` | Alias the bare URL opens. Defaults to the first entry in `BUCKETS`, and must be one of its aliases. |
| `AWS_REGION` | S3 region. Default `us-east-1`. |
| `S3_ENDPOINT` | Optional S3-compatible endpoint; path-style requests are used when set. |
| `PAGE_SIZE` | Videos per page, default 24, clamped to 6..120. |
| `PRESIGN_TTL_SECONDS` | Lifetime of a playback/download URL, default 3600, clamped to 60..604800 (S3's maximum). |
| `ACCESS_TEAM_DOMAIN` | Your Access team domain. Empty fails closed with 503. |
| `ACCESS_AUD` | The Access application's AUD tag. Empty fails closed with 503. |

Secrets (never commit these):

```bash
npx wrangler secret put AWS_ACCESS_KEY_ID
npx wrangler secret put AWS_SECRET_ACCESS_KEY
```

### Choosing a bucket in the URL

| Request | Bucket opened |
| --- | --- |
| `/browse` | the default alias |
| `/browse?b=mov` | the `mov` alias |
| `/browse?b=tele` | the default alias, written out in full |

- Every generated link carries `b=` only when the alias is not the default, so
the bare URL stays short. Folder links, breadcrumbs, the pager, prev/next and
"Back to the folder" all stay inside the bucket you were looking at.
- Switching bucket keeps the folder, the filter and the sort, and starts a new
listing: the cursor of the other bucket is dropped, because a cursor from one
bucket means nothing in another.
- An unknown or malformed alias is a `400`. A malformed `BUCKETS` value is a
`503` and no page is served. Neither case falls back to another bucket.
- Pages show the alias label (`Tele`, `Mov`), never the bucket name. The bucket
name stays in the configuration.
- **Bookmarks.** A bookmark of the default bucket (`/browse`) follows whatever
`DEFAULT_BUCKET_ALIAS` says when it is opened. A bookmark of a non-default
bucket keeps pointing at that bucket after the default changes.

The bucket map is the only gate: `S3Adapter.resolveBucket` refuses any bucket
that is not in it, so a key that exists in the other bucket cannot be reached by
editing a URL.

### Why the playback URL carries a type and an expiry

- `response-content-type=video/mp4` (or the container's type) is added to the
  signed query, because a bucket frequently stores a video as
  `application/octet-stream` and browsers then refuse it. The override is part of
  the signature, not appended afterwards.
- The download link is a **separate** signature with an `attachment` disposition
  and no type override. Both are signed during the page render: presigning is
  local WebCrypto with one derived key, so it costs no S3 request, and the links
  must be in the HTML to work without JavaScript.
- A signed URL expires. The page prints the exact instant it expires, computed
  from the TTL it minted ("signed until 2026-12-02 16:00:00 UTC (60 minutes from
  now)"). Playback that already buffered keeps going; a seek after expiry fails
  until a new link is signed.
- **A temporary AWS session key can end before the signed URL does.** The Worker
  cannot read the credential's remaining lifetime, so a 403 before the stated
  expiry is possible. The player's message names both causes instead of guessing,
  and offers the download link and a reload.
- Recovery: the player shows the expiry and a **Reload and resume** control. It
  sets `#t=<seconds>` and reloads the document, so the Worker signs a new link and
  `player.js` restores the position on `loadedmetadata`. The fragment never
  reaches the Worker and no server state is kept.

## Deploy

For a **new** Worker:

```bash
cd video-browser
cp wrangler.example.jsonc wrangler.jsonc   # gitignored
# set BUCKETS to every bucket this deployment serves, and DEFAULT_BUCKET_ALIAS
npx wrangler login
npx wrangler deploy
npx wrangler secret put AWS_ACCESS_KEY_ID
npx wrangler secret put AWS_SECRET_ACCESS_KEY
```

One Worker, one Access application, one set of AWS secrets. Adding a bucket is a
change to `BUCKETS` and a redeploy; it is not a second deployment. The IAM key
needs `s3:ListBucket` on each listed bucket and `s3:GetObject` on
`<bucket>/*`.

### First deployment: Access and variables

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

That one application covers every bucket this deployment serves. A visitor who
is admitted once can open every alias, and a second bucket does not widen who can
reach the hostname. An earlier deployment served the second bucket from a
separate Worker, `video-browser-mov`, with its own AUD. It is deleted; only
`video-browser` answers.

Access protects the whole hostname once enabled, so `/api/health` is behind the
login too. The Worker still answers it without touching storage; it is simply not
reachable by an anonymous caller. This deployment keeps it behind Access: add a
Bypass policy for that path only if an external uptime check needs one, and
remember that a public `200` proves the Worker answers, not that S3 reads or
playback work.

### Redeploying a dashboard-configured Worker

This Worker's bucket, team domain and AUD may be dashboard variables, not values
in `wrangler.example.jsonc`. Do **not** copy the example over the live config and
run a plain `wrangler deploy`: the example's empty `ACCESS_AUD` and bucket would
be uploaded, taking the site down.

Use a gitignored `wrangler.jsonc` populated with the real non-secret vars, or
keep the dashboard values with:

```bash
npx wrangler deploy --keep-vars
```

`--keep-vars` only protects values the config does not set. With that flag, the
config must either omit `vars` or carry the real values; an example config whose
`ACCESS_AUD` and bucket are still empty will upload those empty values. Wrangler
never deletes secrets on deploy, with or without the flag.

Confirm the result and keep a known-good version for restores:

```bash
npx wrangler versions list --name video-browser
npx wrangler versions deploy <known-good-version-id>@100 --name video-browser
```

`wrangler rollback` is not equivalent: it restores the previous *deployment*,
which may itself be a partial or broken one. Deploy a known-good version id
instead.

Verify what will be uploaded before deploying:

```bash
npm run check:deploy     # wrangler deploy --dry-run; prints size, rejects dev code
```

## IAM: a dedicated least-privilege identity

video-browser needs exactly two actions, and no write permission at all:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListVideos",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::YOUR-BUCKET"
    },
    {
      "Sid": "ReadVideos",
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
`Referrer-Policy: no-referrer`, and the TTL defaults to an hour rather than a
week. API responses and static assets carry the same `no-store`, `no-referrer`
and `X-Content-Type-Options: nosniff` headers; assets are served through the
Worker so they cannot bypass that policy.

## Tests

```bash
npm test               # node --test: unit suites
npm run test:coverage  # same suite with the 80/80/80 gate
npm run test:e2e       # real Worker in workerd against a mock S3, two buckets
npm run test:browser   # headless Chrome: decode, play, seek, resume, switcher
npm run check:deploy   # real Wrangler bundle dry run
npm run check:syntax   # node --check over every .mjs/.js file
```

Everything runs offline. RSA keys for the Access suite are generated per run, the
JWKS endpoint is stubbed, and S3 is replaced by an in-memory implementation with
S3's delimiter and keyset semantics. `test:e2e` and `test:browser` both write
`wrangler.e2e.jsonc`, so do not run them at the same time.

### End-to-end against a local mock S3

`npm run test:e2e` proves browsing and playback through the real Worker bundle in
workerd, with no AWS account, credentials or network:

1. `scripts/mock-s3.mjs` starts an in-memory S3 endpoint on loopback, serving two
   buckets on one port. It
   implements `ListObjectsV2` with a delimiter and `StartAfter`, `HeadObject`,
   ranged `GetObject` with `206`/`Content-Range`/`416`, the `response-*`
   overrides, a denied object, signature expiry, and it **verifies SigV4 itself**
   — recomputing the canonical request and signature with `node:crypto` for both
   header-signed SDK calls and query-presigned GETs.
2. The script writes `wrangler.e2e.jsonc` (generated, gitignored) pointing the
   Worker at that endpoint through `S3_ENDPOINT`, then runs `wrangler dev`.
3. It asserts the browse labels and behaviours: folders, breadcrumbs, page 1 → 2
   → 3 by keyset cursor, an in-page sort, the matched-versus-examined filter, the
   1,000-object scan bound, the empty and non-video pages, a denied object and a
   missing object.
4. It fetches the **playback URL** through the whole range matrix: a full `200`
   with `Accept-Ranges: bytes` and the full length; `bytes=0-1023` → `206`;
   `bytes=<start>-` → `206`; `bytes=-1024` → `206`; a middle range on a 64 MB
   object → `206` with 1,024 bytes and far less than the object served; an
   unsatisfiable range → `416` with `Content-Range: bytes */<size>`. The object is
   stored as `application/octet-stream`, so the `video/mp4` assertion proves the
   signed type override works, including on a ranged request.
5. It asserts the download URL is a separate signature with an attachment
   disposition and no type override, and that both name the page's key.
6. It mints a URL in the past and asserts the mock refuses it with `403`.
7. It checks the navigation contract: the boundary video's continue link is
   exactly its `data-next`; the first video of page 2 has no previous video and
   keeps its cursor; the last video of the last page has neither.
8. A second phase runs the **production** entry (`src/worker.mjs`) against the
   same mock with Access configured and no token: `/api/health` answers 200,
   `/browse`, `/video`, `/styles.css` are `401` with `WWW-Authenticate: Bearer`,
   and the mock sees no storage request. A third phase runs it with no Access
   values and asserts `503` everywhere.
8b. A bucket-isolation table runs against the two mock buckets: each listing
   shows only its own bucket's objects, each video page signs a URL for its own
   bucket, a key that exists only in the other bucket is a `404` on this one, an
   unknown or malformed alias is a `400`, and each of those refusals is proven to
   have made no storage request at all. Previous/next and "Continue to the next
   page" stay in the selected bucket.

Substitutions, stated plainly: S3 is the mock, and the authenticated phase uses
`src/dev-entry.mjs`, which wraps the same `createHandler` as production — real
production JWT verification requires an Access tenant over HTTPS. Every other
layer (routing, validation, `S3Adapter`, XML parsing, presigning, rendering,
error mapping) is the code that ships.

### Real-browser check

`npm run test:browser` starts the same mock and the same Worker bundle, then
drives the Chrome already installed on the machine over the DevTools protocol.
It downloads one small real MP4 into the system temp directory and checks:

- the element decodes it (`readyState`, `videoWidth`, `duration`) and has native
  controls;
- `play()` advances the playhead, and seeking to the middle and near the end
  lands where it was asked to;
- the seeks arrive as range requests, and the file is not downloaded again;
- `#t=<seconds>` restores a position after a reload;
- previous/next and auto-advance follow the links the page rendered, inside the
  same bucket;
- the bucket switcher marks the current alias;
- an expired link shows the expiry message and a recovery control, and a file
  that cannot be decoded shows the codec message instead.

It reports `PASS`/`FAIL` per check and exits non-zero on any failure. This is
still the mock, not a live bucket: a live bucket, its IAM policy and the Access
tenant are yours to verify with the checklist below.

## Manual acceptance checklist

Run this against the real deployment once, with a scratch folder:

| Test | Expected result |
| --- | --- |
| Small MP4 | Plays normally |
| Large MP4 | Starts without downloading the whole file |
| Seeking (start, middle, end) | Works in both directions |
| WebM | Plays where the browser supports its codecs |
| Unsupported codec | The "could not be played" message, not a silent failure |
| Bucket switcher | Each alias opens its own bucket, and the folder, filter and sort are kept |
| Bucket isolation | A key from the other bucket is a 404, never a page from the wrong bucket |
| Expired link | The expiry message and a working Reload and resume |
| Download | Saves the original file, not a rewritten one |
| Access without a token | `401` (or the Access login) before any storage request |
| Non-video object | No player, a download link, and a stated reason |
| Folder with other files | "Not shown: N objects that are not playable video" |

## Cloudflare Workers Free

Hosting fits the Free plan as implemented: no KV, D1, R2, Durable Objects or
Queues. A browse page is one listing call (up to five when it must skip other
objects, or when filtering); a video page is one `HEAD` plus a bounded listing
scan (up to five pages) and two local signatures. Video bytes are fetched by the
browser directly from S3, so the bytes themselves cost no Worker request and none
of the Workers CPU budget is spent on streaming.

**AWS S3 still bills storage, requests and the data transfer for the video
bytes.** Cloudflare's free plan does not cover that bill, and video egress is much
larger than audio egress.

## Reused from its siblings

| File | Origin | Change |
| --- | --- | --- |
| `src/auth.mjs` | `s3-browser/cloudflare/auth.mjs` | None. Byte-identical, and `test/config.test.mjs` compares the two files: a divergent copy of an authentication boundary is a security risk. |
| `src/auth.mjs` tests | `s3-browser/cloudflare/auth.test.mjs` | None; the module path is identical. |
| `src/keys.mjs` | `audio-browser/src/keys.mjs` | None; a config test compares the two. |
| `src/presign/custom.mjs` | `photo-browser/src/presign/custom.mjs` via audio-browser | Header only; it already takes `responseContentType`. |
| `src/s3.mjs` validators, `S3Adapter` | `audio-browser/src/s3.mjs` | Bucket map instead of one bucket, no playlist read, no object-body read. |
| `src/videos.mjs` paging model | `audio-browser/src/tracks.mjs` | Video predicate instead of MP3, no playlists, plus the navigation contract. |
| `scripts/` | `audio-browser/scripts/` | Mock S3 counts ranged bytes; the e2e asserts the range matrix. |
| CSS design tokens | `s3-browser/index.html` | Visual language only. |

Not reused: audio-browser's list player, `/api/play`, playlist parsing and queue
UI — a video page needs none of it.

## Known limitations

- **Sorting is page-scoped.** S3 lists in ascending key order only, so "sort by
  size" reorders the videos on this page; the page says so.
- **Scanning is bounded, and the page names the bound it hit.** A filtered page
  examines at most 1,000 objects; an unfiltered page reads at most five listing
  pages. The notice states the real page/object count.
- **A long video can outlive its signed URL.** Seeking after
  `PRESIGN_TTL_SECONDS` fails until a new link is signed; the page says so and
  offers Reload and resume. Raise the value (up to S3's 604,800 seconds) only if
  the AWS credential outlives it.
- **A temporary AWS session key caps the URL lifetime.** The Worker cannot see
  the credential's expiry, so a `403` before the stated time is possible.
- **No thumbnails or posters.** The browser shows the first frame after it reads
  the file header; the list makes no per-video request.
- **No codec detection.** The allow-list is containers only; a file with an
  unsupported codec fails in the browser and the page explains both possible
  causes.
- **MP4 needs faststart for a quick start.** The Worker cannot inspect or rewrite
  the file.
- **No in-page list playback.** A row opens the video page; this is deliberate,
  and it keeps every row a plain link that works without JavaScript.
- **No HLS/DASH, playlists, subtitles or watch history.** Each would need
  transcoding, extra storage or state this app does not have.
- **No search across folders or buckets.** There is no index, and one listing
  covers one bucket at one prefix, by design.
- **No CI wiring.** `.github/workflows/quality.yml` still runs `s3-browser` only;
  `npm run verify`, `npm run test:e2e` and `npm run test:browser` are the gate for
  this app.
- **Live-bucket playback is not verified by this build.** The e2e and the browser
  check use the mock; run the manual checklist against the real bucket.
