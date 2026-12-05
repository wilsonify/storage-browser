// Adapted from photo-browser/test/auth.test.mjs, which was copied from
// s3-browser/cloudflare/auth.test.mjs. src/auth.mjs is the sibling's file
// verbatim; these tests exist so a re-copy that breaks the boundary fails here.

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";

import { authenticate, getAccessConfig, __resetCaches } from "../src/auth.mjs";

const TEAM_DOMAIN = "test-team.cloudflareaccess.com";
const ISSUER = `https://${TEAM_DOMAIN}`;
const AUDIENCE = "test-aud-tag";
const NOW = Date.UTC(2026, 10, 21, 12, 0, 0);

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const { privateKey: otherPrivateKey, publicKey: otherPublicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

const KEY_ID = "kid-1";
const ROTATED_KEY_ID = "kid-2";

function publicJwk(key, kid) {
  return { ...key.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" };
}

const KEY_SET = [publicJwk(publicKey, KEY_ID)];

function base64Url(value) {
  return Buffer.from(value).toString("base64url");
}

function createToken({ kid = KEY_ID, alg = "RS256", iss = ISSUER, aud = AUDIENCE, exp = Math.floor(NOW / 1000) + 3600, nbf, sub = "user-1", signingKey = privateKey, omit = [] } = {}) {
  const header = { alg, kid, typ: "JWT" };
  const payload = { iss, aud, exp, iat: Math.floor(NOW / 1000), sub, type: "app" };
  if (nbf !== undefined) payload.nbf = nbf;
  for (const claim of omit) delete payload[claim];

  const encodedHeader = base64Url(JSON.stringify(header));
  const encodedPayload = base64Url(JSON.stringify(payload));
  const signature = sign("RSA-SHA256", Buffer.from(`${encodedHeader}.${encodedPayload}`), signingKey);
  return `${encodedHeader}.${encodedPayload}.${signature.toString("base64url")}`;
}

function stubJwks({ keys = KEY_SET, fail = false } = {}) {
  const state = { calls: 0 };
  const fetchImpl = async () => {
    state.calls += 1;
    if (fail) throw new Error("network unreachable");
    return new Response(JSON.stringify({ keys }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetchImpl, state };
}

const env = { ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD: AUDIENCE };

beforeEach(() => __resetCaches());

test("configuration is required and validated", () => {
  assert.equal(getAccessConfig({}), null);
  assert.equal(getAccessConfig({ ACCESS_TEAM_DOMAIN: TEAM_DOMAIN }), null);
  assert.equal(getAccessConfig({ ACCESS_AUD: AUDIENCE }), null);
  assert.equal(getAccessConfig({ ACCESS_TEAM_DOMAIN: "not a domain", ACCESS_AUD: AUDIENCE }), null);
  for (const invalid of ["a", "a..b", "-a.b", "a-.b"]) {
    assert.equal(getAccessConfig({ ACCESS_TEAM_DOMAIN: invalid, ACCESS_AUD: AUDIENCE }), null);
  }
  const config = getAccessConfig({ ACCESS_TEAM_DOMAIN: `https://${TEAM_DOMAIN}/`, ACCESS_AUD: AUDIENCE });
  assert.equal(config.issuer, ISSUER);
  assert.equal(config.certsUrl, `https://${TEAM_DOMAIN}/cdn-cgi/access/certs`);
});

test("unconfigured authentication fails closed with 503", async () => {
  const result = await authenticate({ token: createToken(), env: {}, fetchImpl: stubJwks().fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.status, 503);
});

test("missing, malformed and weak tokens are rejected with 401", async () => {
  const { fetchImpl } = stubJwks();
  for (const token of [null, "", "not-a-jwt", "a.b", "a.b.c.d", ".."]) {
    const result = await authenticate({ token, env, fetchImpl });
    assert.equal(result.status, 401, `token ${String(token)}`);
  }

  const unsigned = await authenticate({ token: createToken({ alg: "HS256" }), env, fetchImpl });
  assert.equal(unsigned.status, 401);

  const anonymousHeader = `${base64Url(JSON.stringify({ alg: "RS256" }))}.${base64Url("{}")}.sig`;
  assert.equal((await authenticate({ token: anonymousHeader, env, fetchImpl })).status, 401);
});

test("an unavailable key set is a 503, never a bypass", async () => {
  const { fetchImpl } = stubJwks({ fail: true });
  const result = await authenticate({ token: createToken(), env, fetchImpl });
  assert.equal(result.status, 503);
});

test("a valid token is accepted and carries its claims", async () => {
  const { fetchImpl, state } = stubJwks();
  const result = await authenticate({ token: createToken(), env, fetchImpl, now: () => NOW });
  assert.equal(result.ok, true);
  assert.equal(result.claims.sub, "user-1");
  assert.equal(state.calls, 1);

  // Keys are cached for five minutes: a second request does not refetch them.
  await authenticate({ token: createToken(), env, fetchImpl, now: () => NOW + 1000 });
  assert.equal(state.calls, 1);
});

test("issuer, audience, expiry and not-before are all enforced", async () => {
  const { fetchImpl } = stubJwks();

  assert.equal((await authenticate({ token: createToken({ iss: "https://evil.example.com" }), env, fetchImpl, now: () => NOW })).status, 401);
  assert.equal((await authenticate({ token: createToken({ aud: "other-aud" }), env, fetchImpl, now: () => NOW })).status, 401);
  assert.equal((await authenticate({ token: createToken({ aud: [AUDIENCE, "other"] }), env, fetchImpl, now: () => NOW })).ok, true);
  assert.equal((await authenticate({ token: createToken({ exp: Math.floor(NOW / 1000) - 300 }), env, fetchImpl, now: () => NOW })).status, 401);
  assert.equal((await authenticate({ token: createToken({ omit: ["exp"] }), env, fetchImpl, now: () => NOW })).status, 401);
  assert.equal((await authenticate({ token: createToken({ nbf: Math.floor(NOW / 1000) + 300 }), env, fetchImpl, now: () => NOW })).status, 401);
  assert.equal((await authenticate({ token: createToken({ nbf: "soon" }), env, fetchImpl, now: () => NOW })).status, 401);
});

test("a signature from another key is rejected", async () => {
  const { fetchImpl } = stubJwks();
  const result = await authenticate({ token: createToken({ signingKey: otherPrivateKey }), env, fetchImpl, now: () => NOW });
  assert.equal(result.status, 401);
});

test("an unknown key id triggers one rate-limited refresh for rotation", async () => {
  const state = { calls: 0 };
  const fetchImpl = async () => {
    state.calls += 1;
    const keys = state.calls === 1 ? KEY_SET : [...KEY_SET, publicJwk(otherPublicKey, ROTATED_KEY_ID)];
    return new Response(JSON.stringify({ keys }), { status: 200, headers: { "content-type": "application/json" } });
  };

  // Warm the cache, wait past the forced-refresh window, then present a token
  // signed by the newly published key.
  await authenticate({ token: createToken(), env, fetchImpl, now: () => NOW });
  assert.equal(state.calls, 1);

  const rotated = await authenticate({ token: createToken({ kid: ROTATED_KEY_ID, signingKey: otherPrivateKey }), env, fetchImpl, now: () => NOW + 31_000 });
  assert.equal(rotated.ok, true);
  assert.equal(state.calls, 2);

  // A second unknown kid inside the refresh window does not hit the network again.
  const unknown = await authenticate({ token: createToken({ kid: "kid-unknown" }), env, fetchImpl, now: () => NOW + 32_000 });
  assert.equal(unknown.status, 401);
  assert.equal(state.calls, 2);
});
