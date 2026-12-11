# Cloudflare deployment (admins)

A complete runbook for putting any of the five browsers on Cloudflare's free
plan, privately, behind Cloudflare Access. Budget about 20 minutes per Worker.

The apps are **independent Workers** with independent hostnames, Access
applications and bucket settings. Deploy one, several or all five; deploying
one does not deploy the others.

| App | Worker entry | Public assets | Config template | Deploy command |
| --- | --- | --- | --- | --- |
| **S3 Browser** | `cloudflare/worker.mjs` | `index.html` + `assets/` (static) | `s3-browser/wrangler.example.jsonc` | `npx wrangler deploy` |
| **Photo Browser** | `src/worker.mjs` | `public/` through the Worker | `photo-browser/wrangler.example.jsonc` | `npm run deploy` |
| **Audio Browser** | `src/worker.mjs` | `public/` through the Worker | `audio-browser/wrangler.example.jsonc` | `npm run deploy` |
| **Video Browser** | `src/worker.mjs` | `public/` through the Worker | `video-browser/wrangler.example.jsonc` | `npm run deploy` |

Hosting cost target: **$0** inside Cloudflare's free allowances. AWS S3 is paid:
storage, requests and the data transfer AWS charges when objects are read. Read
[costs and limits](costs-and-limits.md) before you start and
[security](security.md) before you hand out access.

S3 Browser can also run locally, as a Windows executable, as a Tauri desktop app,
in Docker, or on k3s with Helm. This guide covers only its hosted Worker; see the [root README](../README.md) for
Docker and Helm (chart values in [`helm/values.yaml`](../helm/values.yaml)) and
the [S3 Browser README](../s3-browser/README.md) for local, Windows and desktop
modes.

## Prerequisites

| Requirement | Notes |
| --- | --- |
| Cloudflare account on the Workers **Free** plan | The default for new accounts |
| Node.js 22.8 or newer | The repository is developed on Node 24 |
| AWS credentials per app | Use a dedicated least-privilege IAM user for each ([policies](security.md#iam-by-app)), not your root key |
| Wrangler | Installed by each app's `npm install`; run it with `npx wrangler` |
| A domain | **Not required** — `workers.dev` is enough and supports one-click Access |

You do **not** need a database, KV namespace, R2 bucket, Durable Object,
Cloudflare Queue service, container or custom domain for any of the five.

## 1. Configure the Worker

Every app uses the same pattern: a committed `wrangler.example.jsonc` template,
copied to a **gitignored** `wrangler.jsonc` that holds deployment-specific bucket
names and Access values. All `vars` values must be JSON **strings**; arrays and
objects are passed through and fail validation.

### S3 Browser

```bash
cd s3-browser
npm install
cp wrangler.example.jsonc wrangler.jsonc
```

| Var | What to set |
| --- | --- |
| `S3_BROWSER_BUCKET` | Bucket the UI opens. A single name string. |
| `ALLOWED_BUCKETS` | Comma-separated allow-list string. Empty exposes every bucket the IAM key can reach. |
| `ACCESS_TEAM_DOMAIN` | Your Access team domain, e.g. `my-team.cloudflareaccess.com`. Empty fails closed with `503`. |
| `ACCESS_AUD` | The Access application's Application Audience (AUD) tag. Empty fails closed. |
| `ALLOWED_ORIGINS` | Comma-separated exact origins. Leave empty unless a separate origin must call the API; the bundled UI is same-origin. |
| `AWS_REGION` | Optional; defaults to `us-east-1`. |

Keep `compatibility_flags: ["nodejs_compat"]`, the `@aws-sdk/xml-builder` alias
and `assets.directory: "./"`. [`.assetsignore`](../s3-browser/.assetsignore) is a
whitelist that publishes only `index.html` and `assets/`; do not replace it with
an ignore-list.

### Photo Browser

```bash
cd photo-browser
npm install
cp wrangler.example.jsonc wrangler.jsonc
```

| Var | What to set |
| --- | --- |
| `PHOTO_BROWSER_BUCKET` | Bucket the UI opens. Required. |
| `ALLOWED_BUCKETS` | Comma-separated allow-list string; empty exposes every bucket the key can reach. |
| `AWS_REGION` | S3 region. Default `us-east-1`. |
| `S3_ENDPOINT` | Optional S3-compatible endpoint; path-style requests are used when set. |
| `PAGE_SIZE` | Photos per page; default 48, clamped to 12..120. |
| `METADATA_PREFIX` | Reserved application-metadata prefix; default `.photo-browser/`. Hidden and never browsable. |
| `THUMB_PREFIX` | Optional pre-generated thumbnail tree. Empty disables it. |
| `ACCESS_TEAM_DOMAIN` | Access team domain. Empty fails closed with `503`. |
| `ACCESS_AUD` | This Worker's Access AUD tag. Empty fails closed. |

### Audio Browser

```bash
cd audio-browser
npm install
cp wrangler.example.jsonc wrangler.jsonc
```

| Var | What to set |
| --- | --- |
| `AUDIO_BROWSER_BUCKET` | Bucket the UI opens. Required. |
| `ALLOWED_BUCKETS` | Comma-separated allow-list string; empty exposes every bucket the key can reach. |
| `AWS_REGION` | S3 region. Default `us-east-1`. |
| `S3_ENDPOINT` | Optional S3-compatible endpoint; path-style requests are used when set. |
| `PAGE_SIZE` | Tracks per page; default 24, clamped to 6..120. |
| `PRESIGN_TTL_SECONDS` | Playback/download URL lifetime; default 3600, clamped to 60..604800. |
| `ACCESS_TEAM_DOMAIN` | Access team domain. Empty fails closed with `503`. |
| `ACCESS_AUD` | This Worker's Access AUD tag. Empty fails closed. |

### Video Browser

```bash
cd video-browser
npm install
cp wrangler.example.jsonc wrangler.jsonc
```

| Var | What to set |
| --- | --- |
| `BUCKETS` | The only bucket setting: `alias=bucket,alias=bucket`. Required. It is also the allow-list, so a bucket that is not listed cannot be read. |
| `DEFAULT_BUCKET_ALIAS` | Alias the bare URL opens. Defaults to the first entry in `BUCKETS`; must be one of its aliases. |
| `AWS_REGION` | S3 region. Default `us-east-1`. |
| `S3_ENDPOINT` | Optional S3-compatible endpoint; path-style requests are used when set. |
| `PAGE_SIZE` | Videos per page; default 24, clamped to 6..120. |
| `PRESIGN_TTL_SECONDS` | Playback/download URL lifetime; default 3600, clamped to 60..604800. |
| `ACCESS_TEAM_DOMAIN` | Access team domain. Empty fails closed with `503`. |
| `ACCESS_AUD` | This Worker's Access AUD tag. Empty fails closed. |

#### Video Browser: several buckets in one deployment

One Worker serves every bucket in `BUCKETS`, for example:

```jsonc
"vars": {
  "BUCKETS": "tele=064592191516-tele,mov=064592191516-mov",
  "DEFAULT_BUCKET_ALIAS": "tele"
}
```

One URL then selects an alias:

| Request | Bucket opened |
| --- | --- |
| `/browse` | the default alias |
| `/browse?b=mov` | the `mov` alias |

- Links carry `b=` only for a non-default alias. Folder links, breadcrumbs, the
  pager and prev/next stay in the bucket in view.
- Switching bucket keeps the folder, filter and sort and drops the cursor: a
  cursor from one bucket is meaningless in another.
- An unknown or malformed alias is a `400`. A malformed `BUCKETS` value
  (duplicate alias, duplicate bucket, empty entry, default alias not listed) is a
  `503` and no page is served. Neither case falls back to another bucket.
- Pages show the alias label (`Tele`, `Mov`), never the bucket name.
- The IAM key needs `s3:ListBucket` on each listed bucket and `s3:GetObject` on
  `<bucket>/*`.

One hostname means **one Access application and one AUD** for all of these
buckets. Adding a bucket is a `BUCKETS` change and a redeploy, not a second
Access application. Every alias is served by the same Worker, so there is nothing
else to deploy. An earlier second Worker, `video-browser-mov`, served one bucket
on its own hostname; it is deleted and its host returns `404`. Ignore any AUD
that belonged to it.

## 2. Deploy once and set AWS secrets

Deploy before Access is configured; privileged routes fail closed until Access
values are set, which is intentional.

```bash
# S3 Browser
cd s3-browser
npx wrangler login
npx wrangler deploy
npx wrangler secret put AWS_ACCESS_KEY_ID
npx wrangler secret put AWS_SECRET_ACCESS_KEY

# Photo Browser
cd ../photo-browser
npx wrangler login
npm run deploy
npx wrangler secret put AWS_ACCESS_KEY_ID
npx wrangler secret put AWS_SECRET_ACCESS_KEY

# Audio Browser
cd ../audio-browser
npx wrangler login
npm run deploy
npx wrangler secret put AWS_ACCESS_KEY_ID
npx wrangler secret put AWS_SECRET_ACCESS_KEY

# Video Browser
cd ../video-browser
npx wrangler login
npm run deploy
npx wrangler secret put AWS_ACCESS_KEY_ID
npx wrangler secret put AWS_SECRET_ACCESS_KEY
```

Use a dedicated IAM user per app: read/write for S3 Browser, read-only for Photo,
Audio and Video. Secrets are never sent to the browser or embedded in assets.
Rotating a key takes effect when you run `wrangler secret put` again.

The Worker names become `https://<name>.<subdomain>.workers.dev`. Keep the five
names distinct.

## 3. Put Cloudflare Access in front

Repeat for **each Worker**:

1. Cloudflare dashboard → **Workers & Pages** → the Worker.
2. **Settings → Domains & Routes** → next to the `workers.dev` route, click
   **Enable Cloudflare Access**.
3. **Manage Cloudflare Access** and create a policy that matches reality: a
   one-time-PIN rule for your email, or your identity provider. Add only the
   people who should have access.
4. In the Access application, copy:
   - the **team domain**, e.g. `my-team.cloudflareaccess.com`
   - the **Application Audience (AUD) tag**
5. Put them in `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` — in `wrangler.jsonc` or in
   the dashboard under **Settings → Variables and Secrets** — then redeploy.

Each hostname needs its **own Access application and AUD**. An AUD is bound to one
application, so Photo Browser's AUD cannot be reused for Audio Browser, Video
Browser or S3 Browser. The team domain can be shared. Both values are public
identifiers, not secrets; leaving either empty keeps the Worker closed. One
application covers everything on its hostname: adding a bucket to Video
Browser's `BUCKETS` does not need a new application.

> **Why the Worker verifies the token too.** Access only guards the routes it is
> attached to. Preview URLs, a second route, or a future misconfiguration can
> expose the Worker without an Access policy. The Worker therefore validates the
> `Cf-Access-Jwt-Assertion` header itself and refuses anything it cannot verify.

### Vars set in the dashboard

If you set `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, bucket or region values **only in
the dashboard**, do not redeploy the copied template with empty values: Wrangler
uploads the config's `vars` and replaces those names. Either put the real values
in `wrangler.jsonc`, or deploy with `--keep-vars` and leave those names out of the
config. `--keep-vars` does not protect a name the config still sets.

## 4. Verify each app

Work through these in order; each step isolates one layer.

### S3 Browser

1. Open the `workers.dev` URL in a private window. You should be redirected to
   Access, and after signing in see the bucket sidebar.
2. `/api/health` is public at the Worker level and returns `{"ok":true}`. If
   Access covers the whole hostname, an anonymous external request is redirected
   to the login instead.
3. The sidebar lists buckets. Failure here means the Worker rejected the token or
   the AWS secrets are missing.
4. Use a harmless test object in a scratch prefix: rename it, watch the
   operation reach **completed**, then rename it back. This proves the IAM key can
   read and write.
5. Open the same URL from a session not in the policy. You should be blocked
   before the app loads.

### Photo Browser

1. Sign in and open `/browse`; folders and a thumbnail grid should render.
2. Open a photo; the lightbox, previous/next and `/photo` page should work. Image
   requests go directly to S3 through 15-minute presigned URLs.
3. Check `/api/health`. It skips JWT verification at the Worker level, but Access
   still gates the hostname, so an anonymous external request is redirected to the
   login.
4. Signed out, `/browse`, `/styles.css` and `/viewer.js` must return `401` (or the
   Access login), and no storage request should be made first.
5. Try a write method: it must return `405`. The app has no write path.

### Audio Browser

1. Sign in and browse to a folder with tracks; open a track page and play it.
2. Seek in the player. The browser fetches a `206` range directly from S3; audio
   bytes never pass through the Worker.
3. Open a playlist from a folder page and play it. The queue is page-scoped; the
   bar shows the title and "n of m".
4. Signed out, `/browse`, `/track`, `/playlist`, `/styles.css` and `/api/play`
   must return `401` (or the Access login), with no storage request first.
5. `/api/health` is gated by Access at the edge even though the Worker route skips
   JWT verification.

### Video Browser

1. Sign in and browse to a folder with videos; open a video page and play it.
2. Seek in the player. The browser fetches a `206` range directly from S3; video
   bytes never pass through the Worker. A seek near the end must also work.
3. Let a video end; the next video on the page loads. At the last video of a page,
   "Continue to the next page" appears and auto-advance follows it.
4. Use the header switcher. Each alias lists its own bucket, the folder, filter
   and sort are kept, and the other alias's link is `/browse?b=<alias>`.
5. Open a stale or edited URL: `?b=nope` must be a `400`, and a key that exists in
   the other bucket must be a `404` on this one, never a page from the wrong
   bucket.
6. Signed out, `/browse`, `/video`, `/styles.css` and `/player.js` must return
   `401` (or the Access login), with no storage request first.
7. `/api/health` skips JWT verification and makes no storage call, so `200`
   `{"ok":true}` proves the Worker answers — not that S3 reads or playback work.
   Access still gates the hostname, so an anonymous external request is redirected
   to the login. This deployment leaves it that way on purpose; add an Access
   **Bypass** policy on `/api/health` only if an external uptime check needs it.

## Multi-app isolation

| App | Worker name (default) | Bucket var | IAM scope | Access |
| --- | --- | --- | --- | --- |
| S3 Browser | `s3-browser` | `S3_BROWSER_BUCKET` | List, read, write, delete on intended buckets | Own application/AUD |
| Photo Browser | `photo-browser` | `PHOTO_BROWSER_BUCKET` | List + read only | Own application/AUD |
| Audio Browser | `audio-browser` | `AUDIO_BROWSER_BUCKET` | List + read only | Own application/AUD |
| Video Browser | `video-browser` | `BUCKETS` (alias map) | List + read only, on each listed bucket | Own application/AUD |

The apps may point at the same bucket and different prefixes, or at separate
buckets. Prefer separate buckets or prefixes and separate IAM keys: a bug or a
compromised session in one app should not widen another's reach. Never reuse
Photo Browser's read-only key for S3 Browser's write deployment.

## Updating and rolling back

```bash
# S3 Browser
cd s3-browser
npx wrangler deploy

# Photo Browser
cd ../photo-browser
npm run deploy

# Audio Browser
cd ../audio-browser
npm run deploy   # wrangler deploy --keep-vars

# Video Browser
cd ../video-browser
npm run deploy   # wrangler deploy --keep-vars
```

Rollback commands:

```bash
# S3 Browser: recent deployments and rollback
cd s3-browser
npx wrangler deployments list
npx wrangler rollback

# Photo Browser
npx wrangler rollback --name photo-browser
```

A rollback restores the selected version's code, assets, bindings and `vars`.
Secret values are not stored in versions: the current secret values remain, and
Wrangler may refuse a rollback (or require explicit confirmation) if secrets
changed since the target version. Verify `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`
after any rollback. A redeploy resets S3 Browser's in-memory operation queue, so
do not deploy while someone is waiting on a long move.

Audio and Video Browser's `npm run deploy` uses `wrangler deploy --keep-vars`. That
protects dashboard-set values only when the config does not set them: never copy
the empty example over a live `wrangler.jsonc` and deploy, or you will upload
empty bucket and Access values. To restore a known-good version:

```bash
npx wrangler versions list --name audio-browser
npx wrangler versions deploy <known-good-version-id>@100 --name audio-browser

npx wrangler versions list --name video-browser
npx wrangler versions deploy <known-good-version-id>@100 --name video-browser
```

`wrangler rollback` restores the previous deployment, which may itself be broken;
deploying a known-good version id is safer for Audio and Video Browser.

## Free-plan guardrails

- Stay on the **Workers Free** plan. Do not add a payment method for Workers.
- Do not add KV, D1, R2, Queues or Durable Objects. None of the apps need them.
- Enable Access only on the routes you use; remember preview URLs.
- **S3 Browser polls** `/api/operations` every 1.2 seconds while a tab is open —
  roughly 72,000 requests/day for one idle tab against 100,000/day. Close tabs.
- Photo, Audio and Video Browser do not poll, but their CSS/JS and pages pass
  through the authenticated Worker. Media bytes go directly to S3.
- If you approach the request ceiling, fix usage or batching, not the plan.

## Pre-deploy verification

```bash
# Each app
npm run check:deploy

# S3 Browser: confirm only the UI and icons are published
cd s3-browser
WRANGLER_LOG=debug npx wrangler deploy --dry-run --outdir .wrangler/dry-run
```

For S3 Browser, the debug log prints an `Ignoring asset:` line for each excluded
path; only `index.html` and the two icons under `assets/` should remain. Photo,
Audio and Video `check:deploy` reject a bundle that contains the development
harness; Photo Browser also rejects the benchmark entry.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| Login page never appears | Access not enabled for the route you opened | Step 3; confirm you are on the `workers.dev` hostname, not a preview URL |
| UI loads, API returns `401` | No valid Access JWT reached the Worker | Confirm Access is enabled on the same route; check that `ACCESS_AUD` matches the application hosting that route |
| `503 Authentication is not available` | `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` empty or wrong, or JWKS unreachable | Set both vars and redeploy; the team domain is `<team>.cloudflareaccess.com` |
| `503 Object storage is not configured` | AWS secrets missing | Step 2 |
| `403` from S3 | IAM policy too narrow, wrong region, or bucket outside the allow-list | Check the policy and `AWS_REGION` |
| `400 Invalid bucket` | The URL names a bucket alias that `BUCKETS` does not define | Use an alias from `BUCKETS`, or drop `?b=` for the default |
| `503` "bucket configuration is not valid" | `BUCKETS` or `DEFAULT_BUCKET_ALIAS` is malformed | Use `alias=bucket` pairs, unique aliases and buckets, and a default that is listed |
| One alias works, another returns `400` | The URL names an alias that `BUCKETS` does not define, or a deploy uploaded an older `BUCKETS` value | Compare `BUCKETS` with the URL and redeploy; confirm the live value in the Cloudflare dashboard |
| Photo, Audio or Video assets return `401` | Expected: assets are authenticated through the Worker | Sign in; this is not a static-hosting bug |
| S3 Browser operations vanish | Non-durable module-local queue | Known limitation |
| S3 Browser rejects a local-file drop | Hosted Workers cannot read your filesystem | Use local/desktop S3 Browser |
| `Error 1027` | 100,000 requests/day exceeded on Free | Wait for the UTC reset; reduce polling |
| Audio playback stops seeking | The presigned URL expired | Reload; raise `PRESIGN_TTL_SECONDS` if tracks are longer |
| Video playback stops seeking | The presigned URL expired, or a temporary AWS session key ended early | Reload and resume; raise `PRESIGN_TTL_SECONDS` only if the credential outlives it |
| Video shows "could not be played" | The container's codec is not supported by the browser, or the link was refused | Use the download link; try another browser; reload to sign a new link |
| One app returns `401` after sign-in while a sibling works | `ACCESS_AUD` was copied from the sibling Worker; the shared team login succeeds, then this Worker rejects the token | Give each Worker its own Access application and AUD |

## What is not handled for you

- No uptime monitoring, alerting or log shipping.
- No audit log of who viewed, moved or deleted what. Cloudflare logs requests;
  object-level history needs S3 server access logs or CloudTrail, both off by
  default.
- No backup or versioning. Deleting a prefix is immediate.
- No per-user authorization. Everyone admitted by a policy can do everything the
  IAM key allows.
- No rate limiting beyond the platform's free-tier ceiling.

See [security](security.md) for the full model and remaining risks.
