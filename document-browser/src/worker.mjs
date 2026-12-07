// document-browser Worker.
//
// Request flow:
//   1. OPTIONS            -> 204, no CORS grant (this app is same-origin only)
//   2. GET /api/health    -> public `{ok:true}`, no storage or database access
//   3. /api/*             -> Cloudflare Access JWT verified first, then routed
//   4. everything else    -> Access JWT verified first, then static assets
//   5. unknown methods    -> 405; unknown paths -> 404
//
// Authentication runs before routing and before the asset binding, so a request
// without a valid token reaches neither the database nor S3 nor the UI. This mirrors the
// sibling Workers in this repository; see docs/security.md for the shared model.

import { authenticate as verifyAccessToken } from "./auth.mjs";
import { handleApi } from "./api.mjs";
import { createDb } from "./db.mjs";
import { createPgConfig } from "./pg.mjs";
import { CONTENT_SECURITY_POLICY, SECURITY_HEADERS, errorResponse, json } from "./http.mjs";
import { S3Adapter } from "./s3.mjs";

const ALLOWED_METHODS = "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS";
const API_PREFIX = "/api/";

function withSecurityHeaders(response, { csp = CONTENT_SECURITY_POLICY } = {}) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  headers.set("Content-Security-Policy", csp);
  headers.set("X-Robots-Tag", "noindex, nofollow");
  if (!headers.has("Cache-Control")) headers.set("Cache-Control", "private, no-store");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function unavailable(message) {
  return json({ error: "assets_unavailable", message }, 503);
}

function unauthorized(status = 401) {
  return json({ error: status === 503 ? "auth_not_configured" : "unauthorized", message: status === 503 ? "Authentication is not configured." : "Sign in through Cloudflare Access." }, status, {
    ...(status === 401 ? { "WWW-Authenticate": "Bearer" } : {}),
  });
}

/**
 * Builds the Worker handler.
 *
 * `authenticate` and `createAdapter` are injectable so tests can prove that an
 * unauthenticated request never constructs an S3 client or a database client, and the
 * local development entry can supply a loopback-only caller without weakening
 * the production path.
 */
export function createHandler({
  authenticate = verifyAccessToken,
  createAdapter = (env) => new S3Adapter(env),
  createDatabase = (env) => createDb(createPgConfig(env.HYPERDRIVE)),
  now = () => new Date().toISOString(),
} = {}) {
  async function handle(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: { Allow: ALLOWED_METHODS, "Cache-Control": "no-store", ...SECURITY_HEADERS, "Content-Security-Policy": CONTENT_SECURITY_POLICY },
      });
    }

    if (path === "/api/health") {
      return json({ ok: true, service: "document-browser" });
    }

    // One lazy S3 handle per request: routes that only read the catalogue never build one.
    let adapter = null;
    const getS3 = () => {
      if (!adapter) adapter = createAdapter(env);
      return adapter;
    };

    if (path.startsWith(API_PREFIX)) {
      let auth;
      try {
        auth = await authenticate({ token: request.headers.get("Cf-Access-Jwt-Assertion"), env, request });
      } catch {
        return unauthorized(503);
      }
      if (!auth?.ok) return unauthorized(auth?.status === 503 ? 503 : 401);

      // One lazy database handle per API request. A route that never queries
      // (and every unauthenticated request) never opens a connection, and the
      // handle is closed whatever the outcome.
      let database = null;
      const getDb = () => {
        if (!database) database = createDatabase(env);
        return database;
      };

      let response;
      try {
        response = await handleApi({ request, env, url, path, claims: auth.claims, getS3, getDb, now });
      } catch (error) {
        response = errorResponse(error);
      }

      if (database) {
        const summary = database.summary();
        const route = path.replace(/\/\d+/g, "/:id");
        console.log(
          JSON.stringify({
            event: "db_request",
            route,
            method: request.method,
            statements: summary.statements,
            dbMs: summary.ms,
            status: response.status,
          }),
        );
        if (summary.statements > 25) {
          console.warn(JSON.stringify({ event: "db_statement_budget", route, statements: summary.statements }));
        }
        await database.close();
      }

      return response;
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return json({ error: "method_not_allowed", message: "Assets are read-only." }, 405, { Allow: "GET, HEAD" });
    }

    let auth;
    try {
      auth = await authenticate({ token: request.headers.get("Cf-Access-Jwt-Assertion"), env, request });
    } catch {
      return unauthorized(503);
    }
    if (!auth?.ok) return unauthorized(auth?.status === 503 ? 503 : 401);

    if (!env.ASSETS?.fetch) return unavailable("The ASSETS binding is missing.");

    const asset = await env.ASSETS.fetch(request);
    if (asset.status === 404 && !path.includes(".")) {
      // Hash routing means every view is served from `/`; a typed path such as
      // /documents still gets the shell instead of a bare 404.
      const shellUrl = new URL("/index.html", url);
      const shell = await env.ASSETS.fetch(new Request(shellUrl, { method: "GET", headers: request.headers }));
      return withSecurityHeaders(shell);
    }

    return withSecurityHeaders(asset);
  }

  return {
    async fetch(request, env, ctx) {
      try {
        const response = await handle(request, env, ctx);
        if (response.headers.has("Content-Security-Policy")) return response;
        return withSecurityHeaders(response);
      } catch (error) {
        return withSecurityHeaders(errorResponse(error));
      }
    },
  };
}

export default createHandler();
