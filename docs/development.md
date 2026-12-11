# Development

How to run, test and change the five browsers. Each app is a standalone npm
package; there is no shared workspace, build step for the UI, or frontend
framework.

## Prerequisites

- Node.js 22.8 or newer (the repository is developed on Node 24).
- `npm install` inside the app you are working on.
- For local S3 access: an AWS CLI profile, standard AWS environment variables, or
  an S3-compatible endpoint such as MinIO.
- For Worker work: Wrangler, installed locally by each app's `npm install`.

## Repository layout

| Path | What lives there |
| --- | --- |
| `s3-browser/index.html` | Single-file vanilla UI shared by the local and hosted backends |
| `s3-browser/server.mjs` | Local Node HTTP server and REST API |
| `s3-browser/cloudflare/` | Worker entry point, Access JWT verification, S3 adapter, tests |
| `s3-browser/operations-*.mjs`, `s3-ops.mjs` | File-backed operation queue and destructive-operation planning |
| `s3-browser/src-tauri/` | Tauri desktop shell |
| `photo-browser/src/` | Server-rendered Worker, auth copy, S3 adapter, EXIF, presigning |
| `photo-browser/public/` | Styles and viewer script served through the Worker |
| `audio-browser/src/` | Server-rendered Worker, auth copy, S3 adapter, MP3/playlist model |
| `audio-browser/public/` | Styles and the page-scoped queue player |
| `video-browser/src/` | Server-rendered Worker, auth copy, S3 adapter, video container model |
| `video-browser/public/` | Styles, the native-player enhancement and its pure rules |
| `helm/` | Helm chart for running S3 Browser on a local k3s cluster |
| `Dockerfile` | Container image for the S3 Browser Node backend |
| `docs/` | These documents |

The apps do not share `node_modules` or code at runtime. Authentication is copied
between them deliberately; see [Shared authentication](#shared-authentication).

## Commands by app

Run these from the app directory.

| Command | S3 Browser | Photo Browser | Audio Browser | Video Browser |
| --- | --- | --- | --- | --- |
| Install | `npm install` | `npm install` | `npm install` | `npm install` |
| Run locally | `npm start` (Node, port 3737) | `npm run dev` (Worker, port 8787) | `npm run dev` (Worker, port 8787) | `npm run dev` (Worker, port 8787) |
| Unit tests | `npm test` | `npm test` | `npm test` | `npm test` |
| Worker-side tests | `npm run test:cloudflare` | included in `npm test` | included in `npm test` | included in `npm test` |
| Coverage gate | `npm run test:coverage` | `npm run test:coverage` | `npm run test:coverage` | `npm run test:coverage` |
| End-to-end | — (Worker tests are the closest equivalent) | `npm run test:e2e` | `npm run test:e2e` | `npm run test:e2e` |
| Headless browser check | — | — | — | `npm run test:browser` |
| Syntax check | `npm run check:syntax` | `npm run check:syntax` | `npm run check:syntax` | `npm run check:syntax` |
| Deploy dry run | `npm run check:deploy` | `npm run check:deploy` | `npm run check:deploy` | `npm run check:deploy` |
| Full local gate | `npm run verify` | `npm run verify` | `npm run verify` | `npm run verify` |
| Production audit | `npm run audit:prod` | `npm run audit:prod` | `npm run audit:prod` | `npm run audit:prod` |
| Sonar gate | `npm run sonar:check` | — | — | — |
| Other | `npm run package:win`, `npm run tauri:dev` | `npm run bench:presign` | — | — |

`verify` runs syntax, the coverage gate and a real Wrangler bundle dry run. For
S3 Browser it also runs `audit:prod`. Photo, Audio and Video Browser require
`npm run test:e2e` separately for the full gate.

Audio and Video Browser's `npm run deploy` runs `wrangler deploy --keep-vars`.
Photo Browser's deploy does not pass the flag, so its config must carry the real
values.

## Local development

### S3 Browser

The Node backend is the normal way to develop against S3 locally:

```bash
cd s3-browser
npm install
npm start           # http://127.0.0.1:3737
npm test
```

| Variable | Default | Purpose |
| --- | --- | --- |
| `S3_BROWSER_PORT` | `3737` | Listen port |
| `S3_BROWSER_HOST` | `127.0.0.1` | Bind address; keep it on loopback unless you provide your own access control |
| `S3_BROWSER_NO_OPEN` | unset | Set to `1` to stop the automatic browser launch |
| `AWS_PROFILE` | unset | Profile to read from `~/.aws/credentials` |
| `AWS_REGION` | `us-east-1` | S3 region |
| `S3_ENDPOINT` | unset | S3-compatible endpoint (MinIO); enables path-style requests |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | unset | Used instead of the profile when set |

With no explicit profile or environment credentials, the server falls back to the
shared profile `personal`. The local server is loopback-oriented and does not
authenticate callers. Operation state is written to
`%LOCALAPPDATA%\s3-browser\operations.json` (or `%APPDATA%`, then
`~/.s3-browser`) and survives restarts.

To exercise the Worker locally, run `npx wrangler dev --local` (or
`npm run cf:dev`). Every privileged call returns `401`/`503` because a local
browser request carries no Access JWT. That is correct fail-closed behaviour; do
not add a development bypass.

### Photo Browser, Audio Browser and Video Browser

Photo, Audio and Video Browser are hosted-only Workers. The production entry
authenticates every request except `/api/health`, so local work uses a separate,
loopback-only entry point:

```bash
cd photo-browser            # or audio-browser, video-browser
cp wrangler.dev.example.jsonc wrangler.dev.jsonc   # gitignored
# fill in the bucket, region and optional S3_ENDPOINT
npm run dev                 # http://127.0.0.1:8787
```

The dev config points at `src/dev-entry.mjs`, which injects a fixed local caller,
refuses any non-loopback `Host` with `421`, and tags responses with
`X-Photo-Browser-Auth`, `X-Audio-Browser-Auth` or `X-Video-Browser-Auth:
disabled-local-development`. The production entry never imports it, and config
tests assert that the production template does not point at it.

Provide AWS credentials for the dev session the way Wrangler supplies local
secrets, usually a `.dev.vars` file. **The repository's `.gitignore` does not
currently list `.dev.vars`.** Add it to `.git/info/exclude` or your global ignore
before putting real keys in one, and never commit the file. The same applies to
`wrangler.dev.jsonc`: it is gitignored, but it is still a local file that should
not contain long-lived credentials.

## Architecture

### Shared authentication

All five Workers verify the `Cf-Access-Jwt-Assertion` header. The full check
list, key-cache behaviour and fail-closed rules are documented once in the
[security model](security.md#layer-2-worker-jwt-verification); treat that as the
canonical description.

Keys are cached for five minutes; an unknown `kid` triggers at most one refresh
per 30 seconds. There is no stale-key fallback, bypass switch or local-development
exemption in a production entry. Tokens are never logged, echoed or stored.

The implementation is copied, not shared: `s3-browser/cloudflare/auth.mjs`,
`photo-browser/src/auth.mjs`, `audio-browser/src/auth.mjs` and
`video-browser/src/auth.mjs`. Audio's and Video's copies are byte-identical to S3
Browser's and a config test compares each; Photo Browser records its provenance in
the file header. Do not fork the logic — a divergent copy of an authentication
boundary is a security risk. Fix the original and copy it across with provenance.

### S3 Browser

```
index.html (vanilla SPA) ──► Node server or Worker ──► AWS SDK ──► S3
```

The hosted variant is a Worker that serves the static UI and runs `/api/*`.
`OPTIONS` and `/api/health` are the only public API surfaces. All other routes
authenticate before routing, then use `getAdapter()` so routes that do not need S3
never construct a client. The hosted operation queue is module-local memory; the
local queue is file-backed. Downloads stream through the Worker.

Static assets are whitelisted by `.assetsignore` (UI and icons only), and
`nodejs_compat` plus the `@aws-sdk/xml-builder` alias are required by the AWS SDK
in workerd.

### Photo Browser

```
Browser ──► Access ──► Worker (HTML, auth, EXIF, presigning) ──► S3
   └── presigned image URL ──► S3 directly
```

Routes are server-rendered: `/`, `/browse`, `/photo`, `/styles.css`,
`/viewer.js` and `/api/health`; anything else is `404`, and non-GET/HEAD is `405`.
Authentication runs before routing and before static assets, because
`run_worker_first` is enabled. Images are presigned for 15 minutes and fetched
directly from S3, so image bytes never pass through the Worker. EXIF inspection is
one ranged read of at most 128 KiB. The Worker caps itself at 30 subrequests.

### Audio Browser

```
Browser ──► Access ──► Worker (HTML, auth, playlists, presigning) ──► S3
   └── presigned audio URL ──► S3 directly
```

Routes are server-rendered: `/`, `/browse`, `/track`, `/playlist`, `/api/play`,
static assets and `/api/health`. Playback and seeking go straight to S3 through a
presigned URL (one hour by default), so no audio byte passes through the Worker.
Playlist mode re-reads a bounded `.m3u` file on every play and signs only an exact
resolved entry; the read is one ranged GET capped at 64 KiB, 500 entries and
1,024-byte keys. The page-scoped queue lives in `public/player.js`.

### Video Browser

```
Browser ──► Access ──► Worker (HTML, auth, listing, presigning) ──► S3
   └── presigned video URL ──► S3 directly (Range requests)
```

Routes are server-rendered: `/`, `/browse`, `/video`, the three static assets and
`/api/health`. `BUCKETS` is the alias map and the only allow-list, `?b=<alias>`
selects the bucket, and the header switcher links to each alias. A video page is
one `HEAD` plus a bounded listing scan, then two WebCrypto signatures: one
playback URL carrying the container's type, one download URL carrying an
attachment disposition. Playback and seeking go straight to S3, so no video
byte passes through the Worker and there is no `/api/play` route.
`public/player.js` adds auto-advance and the expiry message; its rules live in
`public/player-state.mjs` so they are unit-tested.

## Adding and changing code

Shared rules:

1. Authenticate every privileged route before routing and before constructing
   an S3 client. Never add a public API exception other than `/api/health`; the
   `OPTIONS` preflight S3 Browser needs is public and grants nothing. Photo,
   Audio and Video Browser authenticate their assets too, while S3 Browser's
   static UI is intentionally public at the Worker level and gated by Access.
2. Validate bucket, prefix, key and cursor inputs before they reach S3.
3. Never log object keys, metadata values, signed URLs or credentials.
4. Escape every value rendered into HTML; keep `Cache-Control: no-store` on
   authenticated responses.
5. Keep Photo, Audio and Video Browser read-only. A write path is a design change,
   not a small feature.

App-specific habits:

- **S3 Browser:** add routes inside the authenticated API handler, use
  `getAdapter()` and the shared `json()` helper, and add tests for the happy path,
  `401`, and adapter-not-constructed. The local Node server and the Worker share
  `index.html`, so a UI change may need both backends or a capability check.
- **Photo Browser:** keep pages server-rendered and stateless; new reads need a
  validation test and a subrequest-budget check. The reserved `.photo-browser/`
  prefix must stay hidden.
- **Audio Browser:** keep playlist parsing bounded and deterministic; new entry
  shapes need valid and invalid fixtures, and playback must never require the
  Worker to stream audio.
- **Video Browser:** a new container is one entry in `src/names.mjs` plus its
  content type, and the README's codec caveat still applies. Playback must never
  require the Worker to stream video, and the range matrix in `npm run test:e2e`
  must keep passing.

## Testing and gates

| App | Gate | What it proves |
| --- | --- | --- |
| S3 Browser | `npm test` | Full discovery: local server, operations, Worker, auth |
| | `npm run test:cloudflare` | Worker-side suites: auth, routes, operations, adapter |
| | `npm run test:coverage` | Scope A at 80/80/80, printed by `scripts/coverage.mjs` every run |
| | `npm run check:deploy` | Real Wrangler bundle dry run |
| | `npm run verify` | Syntax + coverage + bundle + production audit |
| | `npm run sonar:check` | Optional Sonar gate; needs `SONAR_TOKEN` and a server |
| Photo Browser | `npm test` | Unit suites, including auth and EXIF |
| | `npm run test:e2e` | Real Worker in workerd against a SigV4-verifying mock S3 |
| | `npm run verify` | Syntax + coverage + bundle dry run |
| | `npm run bench:presign` | Presigning CPU measurement in workerd |
| Audio Browser | `npm test` | Unit suites, including auth, playlists and paging |
| | `npm run test:e2e` | Real Worker in workerd against a SigV4-verifying mock S3 |
| | `npm run verify` | Syntax + coverage + bundle dry run |
| Video Browser | `npm test` | Unit suites, including auth, the bucket map, paging, navigation and player rules |
| | `npm run test:e2e` | Real Worker in workerd against a SigV4-verifying mock S3: two buckets, isolation, the range matrix |
| | `npm run test:browser` | Headless Chrome: decode, play, seek, resume and the bucket switcher |
| | `npm run verify` | Syntax + coverage + bundle dry run |

Everything runs offline. RSA keys are generated per run, the JWKS endpoint is
stubbed, and S3 is replaced by an in-memory implementation with delimiter and
keyset semantics. The Photo, Audio and Video e2e suites recompute SigV4
themselves, so a broken presigned URL fails the run. Passing tests prove behaviour, not that a live
Access tenant, IAM policy or bucket is configured correctly.

Video Browser's `test:e2e` and `test:browser` both write the generated
`wrangler.e2e.jsonc`, so run them one at a time.

`.github/workflows/quality.yml` currently runs only the S3 Browser gate, on Node 22
and 24; the optional Sonar job is S3-specific. Photo, Audio and Video Browser have
no CI wiring, so run `npm run verify`, `npm run test:e2e` and (for Video)
`npm run test:browser` locally. S3 Browser's coverage scope and thresholds live in
[`scripts/coverage.mjs`](../s3-browser/scripts/coverage.mjs), which prints them on
every run; the other apps keep their own local gates.

## Packaging and other run modes (S3 Browser only)

```bash
cd s3-browser
npm run package:win     # dist/s3-browser.exe (Node SEA)
npm run tauri:dev       # desktop shell, development
npm run tauri:build     # desktop shell, release
```

The Docker and Helm path at the repository root runs the Node backend:

```bash
docker build -t s3-browser:latest .
helm upgrade --install s3-browser ./helm \
  --set aws.accessKeyId=... \
  --set aws.secretAccessKey=... \
  --set aws.region=us-east-1
```

See the [root README](../README.md) and [`helm/values.yaml`](../helm/values.yaml)
for the available values. Packaging and Helm are unrelated to the hosted Worker.

## Known gaps

- **S3 Browser hosted:** no local-file upload UI (the Worker accepts
  `POST /api/upload`, but the shipped UI does not call it), a non-durable
  in-memory queue, full-object downloads with no range requests, and no CSP or
  other security headers.
- **Photo Browser:** page-scoped sorting/filtering, no folder-wide search, no
  generated thumbnails, no writes or metadata editing, JPEG-only EXIF, a 128 KiB
  inspection window, and no object tags.
- **Audio Browser:** page-scoped sorting/filtering, MP3 only, no ID3 tags, no
  playlists beyond plain `.m3u`, page-scoped playback that does not survive
  navigation, and presigned URLs that can expire mid-track.
- **Video Browser:** page-scoped sorting/filtering, four container extensions
  only, no codec detection, no thumbnails or HLS, no in-page list player, and
  presigned URLs that can expire mid-video (reload and resume recovers).

Each app's README has the complete limitations and security notes.

## Where to read more

- [S3 Browser README](../s3-browser/README.md) — local, desktop and Worker
  details, configuration and troubleshooting.
- [Root README](../README.md) and [`helm/values.yaml`](../helm/values.yaml) —
  Docker and Helm deployment for S3 Browser.
- [Photo Browser README](../photo-browser/README.md) — photo flows, EXIF model,
  IAM and the e2e matrix.
- [Audio Browser README](../audio-browser/README.md) — playback, playlist syntax,
  IAM and the e2e matrix.
- [Video Browser README](../video-browser/README.md) — video page, container and
  codec caveats, expiry recovery, IAM and the range matrix.