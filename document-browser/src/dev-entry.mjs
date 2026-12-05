// Loopback-only development entry.
//
// The production entry verifies a Cloudflare Access JWT on every request and
// fails closed, which is exactly what should happen locally too — but a local
// browser cannot obtain a real Access token. This entry therefore injects a
// fixed development caller and refuses to answer any non-loopback Host, so it can
// never be deployed as a public bypass.
//
// `wrangler.jsonc` points at src/worker.mjs; only `wrangler.dev.jsonc` uses this
// file, and test/config.test.mjs asserts that the production template does not.

import { createHandler } from "./worker.mjs";

export class DevelopmentAuthError extends Error {
  constructor() {
    super("Development authentication must not be wired into the production entry");
    this.name = "DevelopmentAuthError";
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname || "").toLowerCase());
}

const developmentCaller = async ({ request }) => {
  const url = new URL(request.url);
  if (!isLoopbackHost(url.hostname)) {
    return { ok: false, status: 503, reason: "development_only" };
  }
  return { ok: true, claims: { sub: "local-development", email: "local-development@localhost", type: "dev" } };
};

const handler = createHandler({ authenticate: developmentCaller });

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!isLoopbackHost(url.hostname)) {
      return new Response("This development entry only answers on loopback addresses.", { status: 421 });
    }

    const response = await handler.fetch(request, env, ctx);
    const headers = new Headers(response.headers);
    headers.set("X-Document-Browser-Auth", "disabled-local-development");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  },
};
