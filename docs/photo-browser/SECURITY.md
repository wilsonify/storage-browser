# Security model

Plan and acceptance criteria: [PLAN.md](PLAN.md).

Photo-browser is a private viewer for a private bucket. This document states what
protects it, what it deliberately does not do, and what you still own.

## Trust boundaries

```
Internet
  │
  ├─(1)─► Cloudflare Access ── login + policy ─┐ denies unauthenticated visitors
  │                                            │ adds Cf-Access-Jwt-Assertion
  │                                            ▼
  └─────────────────────────────────────► Cloudflare Worker
                                             ├─(2) verifies the Access JWT
                                             ├─(3) validates prefix/key/bucket
                                             ├─(4) mints presigned S3 URLs
                                             └─(5) calls S3 with Worker secrets
                                                        │
                                                        ▼
                                                   AWS S3 (private)
```

Four independent facts must hold:

1. **Access admits the person.** No policy match, no session.
2. **The Worker verifies the token.** A route without an Access policy is still
   unusable.
3. **Inputs are validated.** Prefixes, cursors and keys are checked before any S3
   client is constructed.
4. **IAM bounds the damage.** Phase 1's key can only list and read.

## Authentication

`src/auth.mjs` is copied verbatim from `s3-browser` and verifies the
`Cf-Access-Jwt-Assertion` header on **every** request except `/api/health` (a
Worker-level exception only: Access can still gate that path at the edge, and does
where Access covers the whole hostname):

- `alg` must be exactly `RS256`; `kid` must resolve to a published key
- signature verified with WebCrypto against `https://<team>/cdn-cgi/access/certs`
- `iss`, `aud`, `exp` and `nbf` are all checked, with 60 s of clock skew
- keys are cached for 5 minutes; an unknown `kid` triggers at most one refresh per
  30 seconds, so an unauthenticated caller cannot turn requests into JWKS fetches
- missing `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD`, or an unreachable key set, returns
  `503` and does no privileged work. There is no stale-key fallback and no bypass
  switch.

Because every request is authenticated first, static assets are gated too. That
costs one Worker request per asset and removes a class of "public path" mistakes.

### Local development

`src/dev-entry.mjs` injects a fixed local caller and exists only for loopback
development. It is reachable only through the gitignored `wrangler.dev.jsonc`,
refuses any non-loopback `Host` with `421`, and marks every response with
`X-Photo-Browser-Auth: disabled-local-development`. The production entry never
imports it, and `test/config.test.mjs` asserts that the production config does not
point at it.

## Authorization

There is **no per-user authorization**: everyone admitted by the Access policy sees
every bucket in `ALLOWED_BUCKETS` and every object the IAM key can read. There are
no roles, no sharing links and no per-prefix scoping. That matches the intended use
(a personal photo library), and it is the property to change first if more than one
person needs different views.

`ALLOWED_BUCKETS` is checked server-side on every request; an empty value means "no
allow-list", which is only safe when the IAM policy is already narrow.

## CSRF

Phase 1 has **no mutation endpoint**: every route is `GET`/`HEAD`, and anything else
returns `405`. There is therefore no request an attacker could forge that changes
state, and no CSRF token is issued.

Phase 2's edit form must add both: an `Origin` check and a signed token bound to the
Access `sub` claim, the target key and a short expiry. The Access cookie is sent by
the browser automatically, so an unprotected form POST would be a real forgery
vector. This is a requirement of that phase, not an optional hardening step.

## Presigned URLs

- Scope: one bucket, one object key, `GET` only, 15-minute expiry.
- The signature covers the canonical URI, so the path in the URL is exactly the
  path that was signed.
- The bucket stays private: no bucket policy, no ACL change, no public access is
  required or recommended. A presigned URL is a bearer credential for one object
  until it expires.
- Pages are `Cache-Control: no-store`, and every response carries
  `Referrer-Policy: no-referrer`; images and the viewer script set
  `referrerpolicy="no-referrer"`, so a signed URL cannot leak through a referrer
  header to a third party.
- URLs are short-lived by design. They do appear in the HTML of an authenticated
  page — that is the trade-off for keeping image bytes out of the Worker. Anyone
  with the page's HTML already had access to the page.

## Secrets and logging

- AWS keys live in Worker **secrets** only. They are never sent to the browser and
  never embedded in HTML or static assets.
- `Access_TEAM_DOMAIN`, `AUD`, bucket names and region are public identifiers and
  live in `vars`.
- The Worker logs only an error `name` and, when present, the S3 HTTP status. It
  never logs object keys, metadata values, GPS coordinates, presigned URLs or
  credentials. A test throws an error whose message contains all of those and
  asserts that none reach `console.error`.
- Errors returned to the browser are opaque ("Request failed"); validation errors
  say only what shape was wrong.

## Input validation

- Bucket names: S3 shape, no separators, checked against the allow-list.
- Prefixes: normalised, `..` rejected, reserved metadata prefix refused.
- Keys: normalised, `..`/NUL/`//` rejected.
- Cursors: must be a key inside the requested prefix, so pagination cannot jump
  into another prefix.
- Page size: clamped to 12..120. Filters: trimmed and capped at 100 characters.
- Rendered HTML escapes every value; the browser script uses `textContent` and
  never `innerHTML`.

## What is not protected

- **No rate limiting** beyond the platform's request ceiling and the Worker's own
  30-subrequest cap per invocation.
- **No audit trail.** Cloudflare logs requests; object-level history needs S3 server
  access logs or CloudTrail, both off by default.
- **No CSP header.** A strict policy is a reasonable future addition, but it is not
  shipped and was not faked with an untested header.
- **No protection against a hostile object name** beyond escaping at render time and
  key validation before the S3 call.
- **A compromised Access session** can read everything the IAM key can read, as fast
  as the plan allows.

## Hardening checklist

- [ ] Access is enabled on the exact route you use, with a policy listing only the
      intended people
- [ ] `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are set; `/browse` returns `401` signed
      out and the UI signed in
- [ ] The AWS key is a **dedicated** IAM user for photo-browser with only
      `s3:ListBucket` and `s3:GetObject` (see [README](../../photo-browser/README.md#iam-a-dedicated-least-privilege-identity))
- [ ] `ALLOWED_BUCKETS` matches the IAM scope
- [ ] No secrets in the gitignored `wrangler.jsonc`, in `.dev.vars`, or in the repo
- [ ] `npm run check:deploy` shows only expected bindings and two assets
- [ ] Someone knows how to rotate the AWS key and revoke an Access user
