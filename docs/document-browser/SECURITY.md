# Document Browser: security model

The application is a metadata catalogue for a private archive. It reads S3 and
writes only to its own D1 database. This document describes what protects the
bucket, what the exclusions do and do not guarantee, and what remains the
operator's responsibility.

## Trust boundaries

```
Internet
  │
  ├─(1)─► Cloudflare Access ── login + policy ─┐ denies unauthenticated visitors
  │                                            │ adds Cf-Access-Jwt-Assertion
  │                                            ▼
  └─────────────────────────────────────► Cloudflare Worker
                                             ├─(2) verifies the Access JWT first
                                             ├─(3) validates every input
                                             ├─(4) reads D1, streams S3
                                             └─(5) isolates served bytes
                                                        │
                                                        ▼
                                                   AWS S3 (private, read-only key)
```

Four independent facts must hold:

1. **Access admits the person.** Without a policy match there is no session.
2. **The Worker verifies the token.** A request without a valid, correctly
   audienced token is rejected before routing.
3. **Inputs are validated.** Bucket, key, filters, cursors and bodies are checked
   before use.
4. **IAM bounds the damage.** The Worker's key can only list and read.

## Layer 1: Cloudflare Access

Configured in the dashboard, not in this repository.

- One Access application per hostname, with its own policy and AUD.
- Start with an explicit email list or one-time PIN; add an identity provider when
  there is more than one person.
- Keep the session duration in hours, not weeks.
- Automation should use an Access service token, which is also a JWT and is
  verified the same way.
- Access protects routes, not the Worker: preview URLs and custom domains each
  need attention.

An AUD is bound to one application. Copying another app's AUD makes this Worker
reject valid tokens rather than accept the wrong ones.

## Layer 2: Worker JWT verification

`src/auth.mjs` is copied verbatim from `s3-browser/cloudflare/auth.mjs` with a
provenance header; the same tests run here.

| Check | Failure |
| --- | --- |
| `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` configured | `503`, no privileged work |
| `Cf-Access-Jwt-Assertion` present and a three-part JWT | `401` |
| Header `alg` is exactly `RS256`, `kid` present | `401` |
| Signing keys from `https://<team>/cdn-cgi/access/certs` | `503` — fail closed, no stale keys |
| `kid` matches a published RSA key (one rate-limited refresh) | `401` |
| RSASSA-PKCS1-v1_5 / SHA-256 over `header.payload` | `401` |
| `iss` equals `https://<team>` | `401` |
| `aud` contains `ACCESS_AUD` (string or array) | `401` |
| `exp` in the future (60 s skew), `nbf` not future | `401` |

Keys are cached five minutes; an unknown `kid` triggers at most one refresh per
30 seconds, so an unauthenticated caller cannot turn requests into subrequests.
The `CF_Authorization` cookie is ignored: the header is what Cloudflare
guarantees to forward. Tokens are never logged, echoed or stored. There is no
bypass variable and no development exemption in the production entry.

### Public surfaces

| Surface | Response | Why it is safe |
| --- | --- | --- |
| `OPTIONS` | `204`, `Allow` only, no CORS grant | Preflight carries no credentials |
| `GET /api/health` | `{ok:true, service}` | No configuration, region or credential state |

Everything else, including `/app.js` and `/styles.css`, requires a valid token
because `run_worker_first` routes assets through the Worker. `/api/health` is only
reachable without a token if Access does not cover the hostname; with Access
enabled even the health probe goes through the login.

## Layer 3: read-only storage and IAM

`src/s3.mjs` has no write method. It sends ListObjectsV2, HeadObject and GetObject
only; there is no put, copy, delete or multipart code path to misuse. The
dedicated IAM user needs:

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

`s3:GetObject` also authorises HeadObject and ranged reads. Do not grant
`s3:PutObject`, `s3:DeleteObject`, `s3:CopyObject` or `s3:ListAllMyBuckets`. Keep
`ALLOWED_BUCKETS` equal to the IAM scope so a crafted request cannot name another
bucket.

No bucket policy, ACL, CORS or public-access change is required or recommended.
The bucket has no CORS rule, which is why viewing streams through the Worker
instead of fetching presigned URLs from JavaScript.

## Layer 4: exclusions

Two rules are seeded: `.git` as any path segment and `keys/` at the root. Rules
are prefix, segment or suffix matches, literal (wildcards are rejected), capped at
10, and editable in Settings.

Enforcement is deliberately redundant:

1. **Sync** never inserts an excluded key; it only increments a counter.
2. **Every** listing, search, count, folder and stats query ANDs a generated SQL
   predicate, so a hidden row cannot appear in a page or a total.
3. **Direct reads** re-check the object key in JavaScript and return `404` for a
   hidden document, even if someone guesses its numeric id.

The predicate uses `substr()`/`instr()` and exact equality rather than `LIKE`,
both to dodge D1's 50-byte pattern limit and to keep the parameter count bounded
(one rule ≤ 6 parameters; ten rules = 60, under D1's 100).

What exclusions do **not** do:

- They do not delete or move anything in S3. A hidden object still exists and is
  still readable by anyone with the IAM key or another tool.
- They hide only what matches. A repository copied under a different name, a key
  outside `keys/`, or a file whose path changes stops being hidden.
- Removing a rule makes matching objects visible at the next sync; rows are not
  inserted retroactively.
- They are not a substitute for bucket-level access control.

## Layer 5: served bytes

Files come from an untrusted archive. The content route treats every object as
hostile:

- `Content-Type` is derived from the extension; anything not on the inline list
  is `application/octet-stream`.
- Inline is allowed only for PDF, raster images and plain text/Markdown. HTML,
  XHTML and SVG are attachments, so they never render in this origin.
- Every content response carries `X-Content-Type-Options: nosniff`,
  `Cache-Control: private, no-store`, `Content-Security-Policy: default-src
  'none'; sandbox` and an explicit `Content-Disposition`.
- Range requests are validated: only a single `bytes=` range is forwarded, and a
  malformed or reversed range is `416` rather than passed to S3.
- The application shell uses a strict CSP (`default-src 'self'`, `worker-src
  'self'`, `object-src 'none'`, `frame-ancestors 'none'`, no inline or eval
  script, no wasm), so PDF.js runs from a vendored same-origin build. Inline
  *styles* are allowed (`style-src 'self' 'unsafe-inline'`) because the viewer
  positions text highlights and the sync bar sets a width from live progress;
  script-src is unaffected.

Presigned download URLs are bearer credentials for one object for 15 minutes.
Anyone who obtains one can fetch that object until it expires, from any network.
They are minted per request and never logged.

## Input validation and CSRF

- Request bodies are capped at 256 KB, must be JSON objects and are checked
  against an allow-list of fields per route.
- Filters reject unknown keys; sort, status, dates, sizes, extensions, ids and
  cursors are validated before they reach SQL, and every value is bound.
- Bulk operations cap at 100 documents and 20 tags per request; tag assignment
  caps at 50 tags per document.
- SQL is built from fixed fragments with `?` parameters; no user string is
  interpolated into a statement.
- Mutations require the Access JWT header, which a browser does not attach
  automatically and a cross-site form cannot set. The app has no cookie-based
  session of its own, so there is no CSRF surface; `OPTIONS` grants no CORS
  origin either.
- The only untrusted HTML ever rendered is Markdown from notes, which is escaped
  before insertion; the UI uses `textContent` for all values.

## Logging

Failures log an error name, a bounded message and an S3 HTTP status. Signed query
parameters are replaced with `X-Amz-<redacted>`; object keys, note bodies,
credentials and tokens are never logged. `failSync` applies the same redaction
before storing a reason in D1.

## Local development

`src/dev-entry.mjs` injects a fixed local caller so a loopback browser can use the
app without an Access tenant. It refuses any request whose Host is not
`127.0.0.1`, `localhost` or `::1`, and the production entry never imports it.
`check:deploy` fails if development-only modules reach the production bundle, and
the e2e run's second phase proves the production entry returns `401` without a
token and touches no storage.

AWS credentials for local development belong in `.dev.vars` (gitignored), never in
`wrangler.dev.jsonc`, a committed file or the repository.

## What is not protected

- **No per-user authorisation.** Every admitted person can edit all metadata,
  delete tags and change exclusion rules. There are no roles.
- **No application audit trail.** Cloudflare logs requests; object-level access
  history needs S3 server access logs or CloudTrail.
- **No rate limiting** beyond the platform's free-tier ceiling and the Worker's
  own subrequest budget. A valid session can issue requests as fast as the plan
  allows.
- **No protection against a malicious *catalogued* file** beyond the delivery
  rules above; downloading and opening it is the user's decision.
- **No backup UI.** Metadata lives in D1; use `wrangler d1 export` before
  destructive rule changes.
- **Exclusions are not access control.** See above.

## Hardening checklist

- [ ] One Access application for this hostname, with an explicit policy
- [ ] `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` set for **this** application
- [ ] AWS key is a dedicated IAM user with only `s3:ListBucket` and `s3:GetObject`
- [ ] `ALLOWED_BUCKETS` equals the IAM scope
- [ ] No secrets in `wrangler.jsonc`, `.dev.vars` or the repository
- [ ] `npm run check:deploy` shows only the D1, ASSETS and variable bindings
- [ ] The CSP still has no `unsafe-inline` or `unsafe-eval` in `script-src`
- [ ] Exclusion rules reviewed; `.git` and `keys/` still present if wanted
- [ ] Someone knows how to rotate the AWS key and revoke an Access user
- [ ] `npm test` and `npm run test:e2e` pass after any change to auth, routing or
      exclusions
