// Copied verbatim from photo-browser/src/presign/custom.mjs (storage-browser),
// which is itself measured against AWS's own signer in test/presign.test.mjs.
// Provenance: a single presigned URL per download does not justify a divergent
// signing implementation, so this file is re-copied rather than edited.
//
// AWS Signature Version 4 presigned GET URLs, computed with WebCrypto.
//
// Only one thing in this application needs signing: the browser reads image
// bytes straight from S3, so the Worker mints a short-lived URL per object. A
// page mints one per visible tile, so the per-URL cost matters against the
// Workers Free 10 ms CPU budget.
//
// The credential scope (date/region/service) is identical for every URL in a
// batch, so the four-step key derivation is computed once and the resulting
// signing key is reused. Each URL then costs one SHA-256 of the canonical
// request plus one HMAC of the string to sign.

const ALGORITHM = "AWS4-HMAC-SHA256";
const SERVICE = "s3";
const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";
export const DEFAULT_PRESIGN_TTL_SECONDS = 900;
export const MAX_PRESIGN_TTL_SECONDS = 604800;

const encoder = new TextEncoder();

function toHex(buffer) {
  const bytes = new Uint8Array(buffer);
  let output = "";
  for (const byte of bytes) output += byte.toString(16).padStart(2, "0");
  return output;
}

function encodeRfc3986(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Encodes an object key as a canonical URI path, preserving `/` separators. */
export function canonicalUriFor(key) {
  const normalized = String(key).replace(/^\/+/, "");
  return `/${normalized.split("/").map(encodeRfc3986).join("/")}`;
}

/** `2026-11-29T12:34:56.789Z` -> `20261129T123456Z`. */
export function formatAmzDate(epochMs) {
  return new Date(epochMs).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/** Strips trailing `/` characters in one pass; a run of slashes costs O(n). */
function withoutTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

/**
 * Resolves the request scheme, host and base path for a bucket.
 * Virtual-hosted style is the default; a custom endpoint (S3-compatible
 * providers, or a local mock) uses path style, which is the only form MinIO and
 * friends serve. The endpoint's own scheme is preserved: a plain-HTTP endpoint
 * must produce a plain-HTTP presigned URL, or the browser cannot fetch it and
 * the signature would be computed over a URL nobody can reach.
 */
export function resolveEndpoint({ bucket, region, endpoint }) {
  if (endpoint) {
    const url = new URL(endpoint);
    const basePath = withoutTrailingSlashes(url.pathname);
    return {
      scheme: url.protocol.replace(/:$/, ""),
      host: url.host,
      basePath: `${basePath}/${bucket}`,
    };
  }
  return { scheme: "https", host: `${bucket}.s3.${region}.amazonaws.com`, basePath: "" };
}

async function hmac(keyBytes, data) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
}

async function deriveSigningKey({ credentials, region, dateStamp }) {
  const kDate = await hmac(encoder.encode(`AWS4${credentials.secretAccessKey}`), encoder.encode(dateStamp));
  const kRegion = await hmac(kDate, encoder.encode(region));
  const kService = await hmac(kRegion, encoder.encode(SERVICE));
  const kSigning = await hmac(kService, encoder.encode("aws4_request"));
  // Imported once per credential scope: each subsequent URL is one HMAC call.
  const signingKey = await crypto.subtle.importKey("raw", kSigning, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return {
    signingKey,
    dateStamp,
    scope: `${dateStamp}/${region}/${SERVICE}/aws4_request`,
  };
}

export function createCustomPresigner({ bucket, region, credentials, endpoint = null, now = Date.now }) {
  if (!bucket) throw new Error("Missing bucket for presigning");
  if (!credentials?.accessKeyId || !credentials?.secretAccessKey) {
    throw new Error("Missing AWS credentials");
  }

  let cachedScope = null;

  async function signingScope(amzDate) {
    const dateStamp = amzDate.slice(0, 8);
    if (cachedScope && cachedScope.dateStamp === dateStamp) return cachedScope;
    cachedScope = await deriveSigningKey({ credentials, region, dateStamp });
    return cachedScope;
  }

  async function presignGet(key, options = {}) {
    const ttl = Math.min(MAX_PRESIGN_TTL_SECONDS, Math.max(1, Number(options.expiresIn) || DEFAULT_PRESIGN_TTL_SECONDS));
    const amzDate = formatAmzDate(now());
    const { signingKey, scope } = await signingScope(amzDate);
    const { scheme, host, basePath } = resolveEndpoint({ bucket, region, endpoint });

    const canonicalUri = `${basePath}${canonicalUriFor(key)}`;
    const query = [
      ["X-Amz-Algorithm", ALGORITHM],
      ["X-Amz-Credential", `${credentials.accessKeyId}/${scope}`],
      ["X-Amz-Date", amzDate],
      ["X-Amz-Expires", String(ttl)],
      ["X-Amz-SignedHeaders", "host"],
    ];
    if (options.responseContentDisposition) {
      query.push(["response-content-disposition", options.responseContentDisposition]);
    }

    const canonicalQuery = query
      .map(([name, value]) => [encodeRfc3986(name), encodeRfc3986(value)])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, value]) => `${name}=${value}`)
      .join("&");

    const canonicalRequest = [
      "GET",
      canonicalUri,
      canonicalQuery,
      `host:${host}\n`,
      "host",
      UNSIGNED_PAYLOAD,
    ].join("\n");

    const hashedRequest = toHex(await crypto.subtle.digest("SHA-256", encoder.encode(canonicalRequest)));
    const stringToSign = [ALGORITHM, amzDate, scope, hashedRequest].join("\n");
    const signature = toHex(await crypto.subtle.sign("HMAC", signingKey, encoder.encode(stringToSign)));

    return `${scheme}://${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
  }

  return { presignGet };
}
