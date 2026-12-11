# Security model (admins and developers)

The five browsers have different blast radii. S3 Browser performs destructive
operations with a real AWS identity. Photo, Audio, Video and Document Browser are
read-only. Treat every deployment as an admin console for the bucket it can
reach, not as a public file viewer.

This document describes the shared model, what differs per app, and what you still
own.

## Trust boundaries

```
Internet
  │
  ├─(1)─► Cloudflare Access ── login + policy ─┐ denies unauthenticated visitors
  │                                            │ adds Cf-Access-Jwt-Assertion
  │                                            ▼
  └─────────────────────────────────────► Cloudflare Worker
                                             ├─(2) verifies the Access JWT
                                             ├─(3) validates inputs / CORS
                                             └─(4) calls S3 with Worker secrets
                                                        │
                                                        ▼
                                                   AWS S3 (private)
```

Four independent facts must hold:

1. **Access admits the person.** Without a policy match there is no session.
2. **The Worker verifies the token.** A request that did not come through Access
   with a valid, correctly-audienced token is rejected.
3. **Inputs are validated.** Bucket, prefix, key and cursor are checked before S3.
4. **IAM limits the damage.** The key in Worker secrets is the final bound on what
   an admitted user can do.

Photo, Audio and Video Browser add a fifth exposure: their pages contain
short-lived presigned S3 URLs. Each URL is a bearer credential for one object until
it expires. A video page holds two such URLs, and they stay valid for the whole
time someone watches the file, so this matters most there.

## Layer 1: Cloudflare Access

Configured in the dashboard, not in this repository. Recommended:

- One **Access application per hostname**, each with its own policy and AUD. The
  team domain can be shared.
- Start with an explicit email list or a one-time-PIN rule; add an identity
  provider when there is more than one person.
- Keep the session duration sane (hours, not weeks) — the Worker accepts a token
  only while it is valid.
- For automation, use an Access **service token** rather than sharing a human
  session. Service tokens are also JWTs, so the Worker verifies them the same way.
- Remember Access protects **routes**, not the Worker. Preview URLs, custom
  domains and additional routes each need attention.

An AUD is bound to one Access application. Copying Photo Browser's AUD into Audio
Browser does not grant access; it makes Audio Browser reject valid Audio tokens.

## Layer 2: Worker JWT verification

The same verification runs in all five Workers; the module is copied, not shared:

| Check | Failure |
| --- | --- |
| `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are configured | `503`, no privileged work |
| `Cf-Access-Jwt-Assertion` is present and a 3-part JWT | `401` |
| Header `alg` is exactly `RS256`; `kid` present | `401` |
| Signing keys fetched from `https://<team>/cdn-cgi/access/certs` | `503` — fail closed, no stale-key fallback |
| `kid` matches a published RSA key (one rate-limited refresh for rotation) | `401` |
| RSASSA-PKCS1-v1_5 / SHA-256 signature over `header.payload` | `401` |
| `iss` equals `https://<team>` | `401` |
| `aud` contains `ACCESS_AUD` (string or array form) | `401` |
| `exp` in the future (60 s clock skew allowed) | `401` |
| `nbf`, when present, not in the future | `401` |

Implementation notes:

- Keys are cached in memory for five minutes. An unknown key id triggers at most
  one refresh per 30 seconds, so an unauthenticated caller cannot turn every
  request into a subrequest.
- The `CF_Authorization` cookie is deliberately ignored; the header is the value
  Cloudflare guarantees to forward.
- Tokens are never logged, echoed or stored.
- There is no bypass switch, no `DISABLE_AUTH` variable, and no
  local-development exemption in a production entry. Photo, Audio and Video Browser
  use a separate, loopback-only `dev-entry` for local work.

### Public surfaces

| App | Surface | Response | Why it is safe |
| --- | --- | --- | --- |
| S3 Browser | `OPTIONS` on `/api/*` | `204`, CORS headers only for configured origins | Preflight carries no credentials and grants nothing |
| All | `GET /api/health` | `{"ok":true}` | No region, configuration, credential state or timestamp is disclosed |
| Photo, Audio, Video, Document | Everything else | `401`, then `404`/`405` | Authentication runs before routing and before assets; non-GET/HEAD is `405` |

`/api/health` skips JWT verification at the Worker level. That is not a promise of
public reachability: where Access covers the hostname — the recommended
configuration — an anonymous external request is redirected to the Access login
before it reaches the Worker. The route answers only to a caller Access has
already admitted.

Photo, Audio and Video Browser authenticate **every other request**, including
`/styles.css` and `/viewer.js` or `/player.js`, because `run_worker_first` is
enabled. Their assets carry `401` rather than being served as public static files.
Video Browser answers `/api/health` without a storage call, so a `200` there proves
the Worker runs, not that S3 reads or playback work.

S3 Browser's UI is served as Workers static assets and is not individually
authenticated by the Worker; Access is the gate for the hostname. Its API fails
closed even if the static UI is reachable.

## Layer 3: Input validation, CORS and CSRF

### S3 Browser

- `ALLOWED_ORIGINS` unset or empty ⇒ no `Access-Control-Allow-Origin` on any
  response, and none on preflight.
- Only exact configured origins are echoed. Wildcards are never emitted;
  `Vary: Origin` is always set.
- Allowed request headers are limited to `Content-Type`. The browser cannot and
  does not set `Cf-Access-Jwt-Assertion`.
- Bucket and key inputs are validated for shape and traversal before reaching S3.
- The local Node server does **not** authenticate callers. It is loopback-oriented;
  keep `S3_BROWSER_HOST` on `127.0.0.1` unless you put your own verified access
  control in front of it.
- In hosted mode, the app has no cookie-based authentication of its own, and
  mutations require a valid Access JWT. The local server is unauthenticated and
  must stay on loopback. If you add a custom domain or a second Access
  application, re-check that assumption.

### Photo, Audio, Video and Document Browser

- Pages allow `GET`/`HEAD`; API routes are `GET`-only. Anything else is `405`,
  with `Allow: GET, HEAD` for pages and `Allow: GET` for API paths. There is no
  mutation endpoint and therefore no CSRF surface in this release.
- Bucket names, prefixes, cursors and keys are validated before an S3 client is
  constructed. Cursors must stay inside the requested prefix.
- Photo Browser hides and refuses the reserved `.photo-browser/` prefix.
- Audio Browser caps playlist reads at 64 KiB, 500 entries and 1,024-byte keys,
  rejects HLS, traversal, schemes and control characters, and signs only an exact
  resolved entry.
- Video Browser reads `?b=` as an alias and resolves it through its `BUCKETS` map.
  A bucket outside that map is refused before an S3 client is built, so editing the
  URL cannot reach another bucket. A malformed map is a `503`.
- A video page signs one playback URL with a type override and one download URL
  with an attachment disposition. Neither grants listing or write access.
- Rendered HTML escapes every value; the viewer/player scripts use `textContent`
  and never `innerHTML`.
- There is no CORS surface: pages and assets are same-origin.

## Layer 4: IAM

### IAM by app

| App | Required S3 actions | Damage if the key leaks |
| --- | --- | --- |
| **S3 Browser** | `s3:ListAllMyBuckets`, `s3:ListBucket`, `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` | Read, overwrite and delete every object the key can reach |
| **Photo Browser** | `s3:ListBucket`, `s3:GetObject` | Read every object the key can reach |
| **Audio Browser** | `s3:ListBucket`, `s3:GetObject` | Read every object the key can reach |
| **Video Browser** | `s3:ListBucket`, `s3:GetObject` | Read every object in every bucket in its `BUCKETS` map |

Use a **dedicated IAM user per app**. Photo, Audio and Video can use the same
policy shape, but separate keys keep one app's leak from affecting the other.
Video Browser's key must cover every bucket in its map.

### S3 Browser policy

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListVisibleBuckets",
      "Effect": "Allow",
      "Action": "s3:ListAllMyBuckets",
      "Resource": "*"
    },
    {
      "Sid": "BrowseAndRead",
      "Effect": "Allow",
      "Action": ["s3:ListBucket", "s3:GetObject"],
      "Resource": [
        "arn:aws:s3:::YOUR-BUCKET",
        "arn:aws:s3:::YOUR-BUCKET/*"
      ]
    },
    {
      "Sid": "WriteAndDeleteForMovesAndUploads",
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::YOUR-BUCKET/*"
    }
  ]
}
```

For a read-only S3 Browser deployment, remove the third statement. The UI still
offers delete and move; those operations fail with S3 permission errors.

### Photo, Audio and Video Browser policy

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListObjects",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::YOUR-BUCKET"
    },
    {
      "Sid": "ReadObjects",
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::YOUR-BUCKET/*"
    }
  ]
}
```

`s3:GetObject` also authorises `HeadObject` and the ranged `GetObject` requests the
browser makes. Do **not** grant `s3:PutObject`, `s3:DeleteObject` or
`s3:CopyObject`. Photo Browser's future metadata phase would add `s3:PutObject`
scoped to `.photo-browser/*` only; it is not part of this release.

For Video Browser, repeat the two statements once per bucket in `BUCKETS`. That map
is the only gate: a bucket that is not in it cannot be listed, read or signed,
whatever the key allows.

## Media exposure: proxied vs presigned

| App | How bytes reach the browser | Credential lifetime |
| --- | --- | --- |
| S3 Browser | Streamed through the Worker after authentication | Worker session only |
| Photo Browser | Presigned S3 URL per tile/full image/download | 15 minutes |
| Audio Browser | Presigned S3 URL per play/download | 60 minutes by default (`PRESIGN_TTL_SECONDS`, 60..604800) |
| Video Browser | Two presigned S3 URLs per video page: playback with the container's type, download as an attachment | 60 minutes by default (`PRESIGN_TTL_SECONDS`, 60..604800) |

S3 Browser's downloads do not create a shareable URL, but they do pass through the
Worker and are limited by its response handling. Photo, Audio and Video keep bytes
out of the Worker, at the cost of a bearer URL appearing in an authenticated page's
HTML.

Photo, Audio and Video pages are `Cache-Control: no-store` and
`Referrer-Policy: no-referrer`; Photo Browser's images and viewer also set
`referrerpolicy`, while Audio and Video Browser rely on the page-level header. A
presigned URL cannot leak through a referrer header to a third party. Anyone who
already has the page's HTML already had access to the page.

The bucket stays private: no bucket policy, ACL change or public access is
required or recommended.

## Public assets

- **S3 Browser:** [`s3-browser/.assetsignore`](../s3-browser/.assetsignore) is a
  whitelist. It publishes exactly `index.html` and the two icons under `assets/`.
  Everything else — `node_modules`, `src-tauri`, `dist`, tests, Worker code,
  `package.json`, `wrangler.jsonc`, docs — is excluded. Keep it a whitelist.
- **Photo Browser:** `public/` is served through the Worker after authentication.
  `check:deploy` fails if the development harness or benchmark code reaches the
  bundle.
- **Audio Browser:** `public/` is served through the Worker after authentication.
  `check:deploy` fails if development code reaches the bundle.
- **Video Browser:** `public/` is served through the Worker after authentication.
  `check:deploy` fails if development code reaches the bundle.

## Secrets, logging and rotation

- `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` are Worker **secrets** in all
  five apps. They are never sent to the browser, embedded in assets or returned in
  API responses.
- `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `ALLOWED_ORIGINS`, bucket names and region
  are public identifiers and belong in vars.
- Errors returned to the browser are generic. Workers log only an error name and,
  where useful, an S3 HTTP status — never object keys, metadata values, GPS
  coordinates, signed URLs or credentials. Tests assert this.
- Rotate a key with `npx wrangler secret put`; it takes effect immediately. Revoke
  a person in the Access policy; their session lasts until the token expires.
- A signed media URL lives for `PRESIGN_TTL_SECONDS`, but a temporary AWS session
  key can end first. The Worker cannot read the credential's remaining lifetime, so
  a `403` before the printed expiry is possible.

## What is not protected

- **No per-user authorization.** Every admitted user can do everything the IAM
  key allows on every bucket in the allow-list (for Video Browser, every alias in
  `BUCKETS`). There are no roles, read-only users, sharing links or per-prefix
  scoping.
- **No audit trail in the application.** Cloudflare logs requests; object-level
  history requires S3 server access logs or CloudTrail, both off by default and
  potentially billable.
- **No rate limiting** beyond the platform's free-tier request ceiling and each
  Worker's own subrequest cap. A compromised Access session can issue requests as
  fast as the plan allows.
- **No CSP is shipped.** The UIs escape object names before inserting them into
  HTML; a Content-Security-Policy remains a reasonable future hardening step.
- **No backup or versioning UI.** Deleting a prefix is immediate.
- **No protection against a hostile object name** beyond escaping at render time
  and key validation before the S3 call.
- **S3 Browser's local server is unauthenticated.** Keep it on loopback.
- **Presigned URLs are bearer credentials.** Anyone with the URL can fetch the
  object until it expires.

## Hardening checklist

Shared:

- [ ] One Access application per hostname, with a policy listing only intended
      people
- [ ] `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` set correctly for **that** Worker
- [ ] AWS key is a dedicated IAM user, scoped to the intended buckets and actions
- [ ] The bucket setting matches the IAM scope: `ALLOWED_BUCKETS` for S3, Photo
      and Audio Browser, `BUCKETS` for Video Browser
- [ ] No secrets in the gitignored `wrangler.jsonc`, a committed `.dev.vars`, or
      the repository
- [ ] `npm run check:deploy` shows only expected bindings and assets
- [ ] Someone knows how to rotate the AWS key and revoke an Access user

S3 Browser additionally:

- [ ] `ALLOWED_ORIGINS` empty, or exactly the origins you mean to allow
- [ ] `.assetsignore` intact; dry run shows three assets
- [ ] The local Node server is not exposed beyond loopback
- [ ] Read-only IAM if the deployment should not mutate objects

Photo Browser additionally:

- [ ] IAM policy has no write action
- [ ] `.photo-browser/` is reserved and not browsable
- [ ] `THUMB_PREFIX`, if set, points at a tree you control
- [ ] Presigned URLs are short-lived (15 minutes) and pages are `no-store`

Audio Browser additionally:

- [ ] IAM policy has no write action
- [ ] `PRESIGN_TTL_SECONDS` is appropriate for the longest track
- [ ] Playlist files are treated as untrusted text (the Worker already bounds and
      validates them)
- [ ] Signed-out `/browse`, `/track`, `/playlist` and `/api/play` return `401`

Video Browser additionally:

- [ ] `BUCKETS` lists every bucket you mean to serve, and no other
- [ ] One Access application covers the hostname, so every alias has the same
      audience
- [ ] `PRESIGN_TTL_SECONDS` covers the longest video you expect people to watch
- [ ] `?b=` with an unknown alias returns `400` and never opens another bucket
- [ ] `/api/health` has no Access **Bypass** policy unless an uptime check needs it
