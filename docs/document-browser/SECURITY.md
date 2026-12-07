# Security

The Worker is the only thing that can read the catalogue database and the only
thing that can read S3. This document describes the boundary, what protects it, and
what an attacker would still be able to do after getting past Cloudflare Access.

## Threat model

| Asset | Exposure | Control |
| --- | --- | --- |
| Document bytes in S3 | Private bucket, no public access, no CORS | Worker signs every request; browser never holds AWS keys |
| Catalogue metadata | Neon database, no public endpoint | Hyperdrive holds the connection string; Worker has no DB secret |
| User identity | Cloudflare Access JWT | Worker verifies signature, issuer, audience and expiry itself |
| Presigned URLs | Bearer credential for one object | 15-minute expiry, response-content-disposition pinned |
| Admin actions | Any admitted user | No per-user roles by design; Access is the gate |

Out of scope: a compromised Cloudflare account, a compromised Neon account, a
malicious person who already has valid Access credentials, and S3 bucket policy
changes (this app never makes any).

## Authentication and authorisation

- Access runs in front of the hostname; the Worker **also** verifies the
  `Cf-Access-Jwt-Assertion` header against the team's JWKS, issuer and audience.
  A request without a valid token never reaches routing, S3 or the database.
- `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` empty ⇒ every privileged route is `503
  auth_not_configured`; there is no open fallback.
- The public surface is exactly `GET /api/health` (and `OPTIONS`, which grants no
  CORS). Everything else, including static assets, is authenticated.
- There are no per-user permissions. Every admitted person can edit all metadata;
  `updated_by` records who did. This is a deliberate single-tenant design.

## Database credentials

- The Worker has **no database secret**. It receives a `HYPERDRIVE` binding whose
  connection string is held by Cloudflare. The Neon password lives in the
  Hyperdrive configuration, not in `wrangler.jsonc`, Worker vars, secrets, the
  repository or Terraform state.
- The origin is the **direct** Neon host with `sslmode=require`; TLS is mandatory
  and certificate verification is left to the driver's defaults.
- The role owns exactly one database in one project. It has no access to HatShop's
  database, and Neon projects are separate by construction.
- The Worker connects as that owner role (`database_user`), because the Terraform
  root creates the role with the project. A dedicated least-privilege app role (no
  DDL) is a documented follow-up; migrations already run only from the operator's
  direct connection, never from the Worker.
- Operator commands (`db:migrate`, `db:import:*`, `db:export:*`) take
  `MIGRATE_DATABASE_URL` from the environment. The scripts never print it and
  `--status` prints names/timestamps only.
- Rotation: create the new password in Neon, update the Hyperdrive configuration
  (`wrangler hyperdrive update`), redeploy, confirm with `/api/db/health`, then
  revoke the old credential. No Worker secret is involved, so no second deploy is
  needed for a secret binding.
- Hyperdrive caches nothing (`caching.disabled: true`): a cached page could show a
  document after its exclusion rule was added.

## SQL and injection

- Every value is a bound parameter. The adapter renumbers `?` to `$n` in one
  place; no query concatenates user input.
- Identifiers (table and column names) come from fixed literals in the source or
  from the migration filenames. The transfer scripts use a fixed table list.
- `ORDER BY` and cursor clauses are generated from a closed set of sort keys and
  directions; an unknown sort is rejected during filter parsing.
- JSON bodies are capped at 256 KiB, unknown keys are rejected per route, and bulk
  ids are capped at 100.
- Driver errors are translated: `23505` → 409, unavailable → 503, everything else
  → a generic 500. Raw SQL, constraint names and database messages never reach the
  client.

## Exclusion rules

Sensitive prefixes (`.git/` anywhere, `keys/` at the root by default) are hidden by
three independent mechanisms, so one failure does not leak:

1. **Sync** does not insert excluded objects.
2. **`documents.is_excluded`** hides them from every list, count, folder, search
   and stats query. The flag is recalculated in the same transaction as a rule
   change, with the SQL function as the single implementation.
3. **Direct reads** re-check the key with the JavaScript matcher before streaming
   or presigning, using the rules as they are at that moment.

Per-id access to a document, its content, its download URL, its tags and its notes
returns 404 when the row is excluded — whether the flag is stale or not. Tests cover
both the flag-true and flag-false cases and assert that the SQL and JS matchers
agree on tricky keys.

## Egress and content

- Document content is streamed same-origin through the Worker (`/content`) because
  the bucket has no CORS rule. Range requests are forwarded; responses are
  `no-store`.
- Text and Markdown are inline only with `Content-Security-Policy: sandbox` and a
  nosniff type; PDFs are inline for the viewer; everything else is `attachment`.
- Downloads use a 15-minute SigV4 presigned GET generated with WebCrypto. The URL
  is a bearer credential for that object and is never logged. The response pins
  `response-content-disposition=attachment`.
- Static responses carry: strict CSP (`default-src 'self'`, no `unsafe-inline` or
  `unsafe-eval` in `script-src`), `nosniff`, `no-referrer`, `DENY` framing,
  same-origin COOP/CORP, `noindex`, `private, no-store`.

## Logging and error bodies

- `db_request` carries exactly `route` (ids replaced by `:id`), `method`,
  `statements`, `dbMs`, `status`. No SQL, parameter, object key, user, host or
  credential.
- The sync failure reason is bounded and redacted: signed query strings and
  credential-looking substrings are removed before it is stored in `sync_state`.
- Error bodies are fixed strings. A driver diagnostic, stack or connection string
  never reaches the client.
- The AWS secret never appears in a presigned URL, a response body or a log.

## Availability and integrity controls

- **Write freeze.** `WRITE_FREEZE=true` makes every non-GET/HEAD API call return
  `503 write_freeze` with `Retry-After: 60`, before the database handle is even
  constructed. It exists so the cutover export/import cannot race a write; it is
  also the safe switch during a rollback.
- **Transactions.** Every mutation is one transaction; serialization failures and
  deadlocks are retried once and then surface as a retryable 503.
- **Foreign keys and checks** constrain the data (`status`, rule kinds, non-negative
  sizes, unique names), and the import verifies FK orphans and `is_excluded`
  agreement before committing.
- **Cold start** is retried once; a second failure is a 503, never a misleading
  500.

## Supply chain

- `pg` is pinned at `>= 8.16.3`, the first line that supports Workers/Hyperdrive.
- PGlite, the socket server and wrangler are devDependencies; `check:deploy`
  proves the production bundle excludes `dev-entry.mjs`, the mock S3 and the e2e
  scripts, and that no D1 API remains in `src/`.
- PDF.js is vendored and verified against a SHA-256 manifest
  (`npm run vendor:pdfjs`).
- The AWS SDK is used only for list/get; presigning uses WebCrypto, so the signing
  path has no dependency on the SDK's credential providers.

## Deploy checklist

- [ ] `npm run verify` passes (syntax, coverage, deploy dry run, D1-free).
- [ ] `npm test` and `npm run test:e2e` pass.
- [ ] `test:pg` and `test:e2e:hyperdrive` pass against the Neon branch.
- [ ] `check:deploy` shows only `HYPERDRIVE`, `ASSETS` and the variable bindings.
- [ ] `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` set; `/api/health` is the only public
      route.
- [ ] `WRITE_FREEZE` is `"false"` in steady state.
- [ ] No database password or connection string in the repository, the Worker
      configuration or the Terraform state.
- [ ] Cloudflare Access policy still covers the hostname and the Worker.
