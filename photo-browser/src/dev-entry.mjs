// Development entry point.
//
// The production entry (`src/worker.mjs`) always verifies an Access JWT. This
// file is a separate Worker entry that injects a fixed local caller so the pages
// can be developed without a Cloudflare Access tenant. It is only reachable
// through the gitignored `wrangler.dev.jsonc` (copy of
// `wrangler.dev.example.jsonc`), refuses every non-loopback host, and marks each
// response so a screenshot or log cannot be mistaken for a deployed build.
//
// A config test asserts that `wrangler.example.jsonc` does not point at this file.

import { createHandler } from "./worker.mjs";
import { benchRequest, BENCH_PATH } from "./bench-entry.mjs";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(hostname) || hostname.endsWith(".localhost");
}

const handler = createHandler({
  authenticate: async () => ({ ok: true, claims: { sub: "local-development", email: "dev@localhost" } }),
});

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (!isLoopbackHost(url.hostname)) {
      return new Response("photo-browser development entry refuses non-loopback hosts\n", {
        status: 421,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }

    if (url.pathname === BENCH_PATH) return benchRequest(request, env);

    const response = await handler.fetch(request, env, ctx);
    const headers = new Headers(response.headers);
    headers.set("X-Photo-Browser-Auth", "disabled-local-development");
    return new Response(response.body, { status: response.status, headers });
  },
};
