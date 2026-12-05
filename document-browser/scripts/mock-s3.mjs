// Local S3 stand-in for the end-to-end run.
//
// Adapted from photo-browser/scripts/mock-s3.mjs (storage-browser); the SigV4
// verifier, canonicalisation helpers and range handling are that file's, with
// the ListObjectsV2 shape changed: the document catalog lists the whole bucket
// without a delimiter and pages with continuation tokens, so this responds to
// exactly those parameters.
//
// It verifies both request kinds the Worker makes:
//   * header-signed requests from the AWS SDK (list, head, ranged get)
//   * query-presigned GETs a browser follows (the download URL)
//
// The verifier is written independently of src/presign/custom.mjs: it recomputes
// the canonical request with node:crypto, so a signing bug cannot pass by
// comparing the implementation with itself. Credentials are fixed, fake, and
// only accepted by this process.

import { createServer } from "node:http";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const MOCK_ACCESS_KEY_ID = "document-browser-e2e-key";
export const MOCK_SECRET_ACCESS_KEY = "document-browser-e2e-secret-value";
export const MOCK_REGION = "us-east-1";

const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");
const ALGORITHM = "AWS4-HMAC-SHA256";

function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hmac(key, value) {
  return createHmac("sha256", key).update(value, "utf8").digest();
}

function signingKeyFor(dateStamp, region) {
  const kDate = hmac(`AWS4${MOCK_SECRET_ACCESS_KEY}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, "s3");
  return hmac(kService, "aws4_request");
}

function encodeRfc3986(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function decode(value) {
  try {
    return decodeURIComponent(value.replace(/\+/g, "%20"));
  } catch {
    return value;
  }
}

function xmlEscape(value) {
  return String(value).replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

function safeEqualHex(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left.length !== right.length) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

export function canonicalQueryString(rawQuery, excludeName = null) {
  const pairs = [];
  for (const part of String(rawQuery || "").split("&")) {
    if (!part) continue;
    const equals = part.indexOf("=");
    const name = decode(equals === -1 ? part : part.slice(0, equals));
    const value = decode(equals === -1 ? "" : part.slice(equals + 1));
    if (excludeName && name === excludeName) continue;
    pairs.push([name, value]);
  }
  pairs.sort((left, right) => {
    if (left[0] !== right[0]) return left[0] < right[0] ? -1 : 1;
    if (left[1] !== right[1]) return left[1] < right[1] ? -1 : 1;
    return 0;
  });
  return pairs.map(([name, value]) => `${encodeRfc3986(name)}=${encodeRfc3986(value)}`).join("&");
}

function canonicalHeadersFor(signedHeaders, headers) {
  return signedHeaders.map((name) => `${name}:${String(headers[name] ?? "").trim().replace(/\s+/g, " ")}\n`).join("");
}

function amzDateToEpoch(amzDate) {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(amzDate || "");
  if (!match) return Number.NaN;
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6]));
}

function verifyPresigned({ method, pathname, rawQuery, headers }) {
  const params = new Map();
  for (const part of String(rawQuery || "").split("&")) {
    if (!part) continue;
    const equals = part.indexOf("=");
    params.set(decode(equals === -1 ? part : part.slice(0, equals)), decode(equals === -1 ? "" : part.slice(equals + 1)));
  }

  const signature = params.get("X-Amz-Signature");
  if (!signature) return { ok: false, reason: "missing X-Amz-Signature" };

  const credential = params.get("X-Amz-Credential") || "";
  const [keyId, dateStamp, region, service] = credential.split("/");
  if (keyId !== MOCK_ACCESS_KEY_ID) return { ok: false, reason: "unknown access key id" };
  if (service !== "s3") return { ok: false, reason: `wrong service "${service}"` };
  if (params.get("X-Amz-Algorithm") !== ALGORITHM) return { ok: false, reason: "wrong algorithm" };

  const amzDate = params.get("X-Amz-Date");
  const expires = Number(params.get("X-Amz-Expires"));
  if (!amzDate || !Number.isFinite(expires)) return { ok: false, reason: "missing X-Amz-Date/X-Amz-Expires" };
  const signedAt = amzDateToEpoch(amzDate);
  if (Number.isNaN(signedAt)) return { ok: false, reason: "malformed X-Amz-Date" };
  if (signedAt + expires * 1000 < Date.now()) return { ok: false, reason: "expired signature" };
  if (signedAt - 5 * 60 * 1000 > Date.now()) return { ok: false, reason: "signature dated in the future" };

  const signedHeaders = String(params.get("X-Amz-SignedHeaders") || "host").split(";");
  const canonicalRequest = [
    method,
    pathname,
    canonicalQueryString(rawQuery, "X-Amz-Signature"),
    canonicalHeadersFor(signedHeaders, headers),
    signedHeaders.join(";"),
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [ALGORITHM, amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const expected = createHmac("sha256", signingKeyFor(dateStamp, region)).update(stringToSign, "utf8").digest("hex");

  if (!safeEqualHex(expected, signature)) return { ok: false, reason: "signature mismatch" };
  return { ok: true, signedHeaders };
}

function verifyHeaderAuth({ method, pathname, rawQuery, headers }) {
  const authorization = String(headers.authorization || "");
  const match = /^AWS4-HMAC-SHA256 Credential=([^,\s]+),\s*SignedHeaders=([^,\s]+),\s*Signature=([0-9a-f]{64})$/.exec(authorization);
  if (!match) return { ok: false, reason: "missing or malformed Authorization header" };

  const [, credential, signedHeaderNames, signature] = match;
  const [keyId, dateStamp, region, service] = credential.split("/");
  if (keyId !== MOCK_ACCESS_KEY_ID) return { ok: false, reason: "unknown access key id" };
  if (service !== "s3") return { ok: false, reason: `wrong service "${service}"` };

  const amzDate = String(headers["x-amz-date"] || "");
  if (!amzDate) return { ok: false, reason: "missing x-amz-date" };

  const signedHeaders = signedHeaderNames.split(";");
  const canonicalHeaders = canonicalHeadersFor(signedHeaders, headers);
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const key = signingKeyFor(dateStamp, region);

  // The SDK may sign either the empty-body hash or UNSIGNED-PAYLOAD depending on
  // the handler; a real bucket accepts exactly what was signed, so both are tried
  // and the one used is what gets verified.
  const declared = headers["x-amz-content-sha256"] ? String(headers["x-amz-content-sha256"]) : null;
  const payloadCandidates = declared ? [declared, EMPTY_SHA256, "UNSIGNED-PAYLOAD"] : [EMPTY_SHA256, "UNSIGNED-PAYLOAD"];

  for (const payload of payloadCandidates) {
    const canonicalRequest = [method, pathname, canonicalQueryString(rawQuery), canonicalHeaders, signedHeaders.join(";"), payload].join("\n");
    const stringToSign = [ALGORITHM, amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
    const expected = createHmac("sha256", key).update(stringToSign, "utf8").digest("hex");
    if (safeEqualHex(expected, signature)) return { ok: true, payload, signedHeaders };
  }

  return { ok: false, reason: "signature mismatch", signedHeaders };
}

function errorXml(code, message) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code><Message>${xmlEscape(message)}</Message></Error>`;
}

function listXml({ bucket, prefix, maxKeys, objects, truncated, nextToken }) {
  const contents = objects
    .map(
      (object) =>
        `<Contents><Key>${xmlEscape(object.key)}</Key><LastModified>${new Date(object.modified).toISOString()}</LastModified>` +
        `<ETag>${xmlEscape(object.etag)}</ETag><Size>${object.bytes.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`,
    )
    .join("");

  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
    `<Name>${xmlEscape(bucket)}</Name><Prefix>${xmlEscape(prefix)}</Prefix>` +
    `<KeyCount>${objects.length}</KeyCount><MaxKeys>${maxKeys}</MaxKeys>` +
    `<IsTruncated>${truncated}</IsTruncated>` +
    (nextToken ? `<NextContinuationToken>${xmlEscape(nextToken)}</NextContinuationToken>` : "") +
    contents +
    "</ListBucketResult>"
  );
}

/**
 * Starts the mock. `objects` items are `{ key, bytes, contentType, modified,
 * etag }`. `pageSize` caps how many keys one ListObjectsV2 response returns, so
 * a small fixture can still need several sync calls.
 */
export async function startMockS3({ bucket, objects, pageSize = 1000, port = 0, host = "127.0.0.1", log = null }) {
  const byKey = new Map(objects.map((object) => [object.key, object]));
  const sorted = [...objects].sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  const stats = { list: 0, head: 0, get: 0, presignedOk: 0, presignedBad: 0, headerAuthOk: 0, headerAuthBad: 0, rejected: [] };

  const server = createServer((request, response) => {
    const url = new URL(request.url, `http://${host}`);
    const pathname = url.pathname;
    const rawQuery = request.url.includes("?") ? request.url.slice(request.url.indexOf("?") + 1) : "";
    const method = request.method || "GET";
    const headers = request.headers;

    const send = (status, body, extraHeaders = {}) => {
      response.writeHead(status, { "Cache-Control": "no-store", ...extraHeaders });
      response.end(body);
    };
    const sendXmlError = (status, code, message) => send(status, errorXml(code, message), { "Content-Type": "application/xml" });

    const isPresigned = url.searchParams.has("X-Amz-Signature");
    const auth = isPresigned
      ? verifyPresigned({ method, pathname, rawQuery, headers })
      : verifyHeaderAuth({ method, pathname, rawQuery, headers });

    if (!auth.ok) {
      if (isPresigned) stats.presignedBad += 1;
      else stats.headerAuthBad += 1;
      stats.rejected.push({ method, pathname, isPresigned, reason: auth.reason });
      if (log) log(`mock-s3 rejected ${method} ${pathname}: ${auth.reason}`);
      return sendXmlError(403, "SignatureDoesNotMatch", auth.reason);
    }
    if (isPresigned) stats.presignedOk += 1;
    else stats.headerAuthOk += 1;

    const segments = pathname.split("/");
    const requestBucket = decode(segments[1] || "");
    if (requestBucket !== bucket) return sendXmlError(404, "NoSuchBucket", "Unknown bucket");

    const key = decode(segments.slice(2).join("/"));

    if (!key) {
      if (url.searchParams.get("list-type") !== "2") {
        return sendXmlError(400, "InvalidRequest", "Only ListObjectsV2 is supported");
      }
      stats.list += 1;
      const prefix = url.searchParams.get("prefix") || "";
      const token = url.searchParams.get("continuation-token") || "";
      const maxKeys = Math.min(1000, Math.max(1, Number(url.searchParams.get("max-keys")) || 1000));

      const matching = sorted.filter((object) => object.key.startsWith(prefix));
      const start = token ? matching.findIndex((object) => object.key === token) : 0;
      const from = start >= 0 ? start : 0;
      const page = matching.slice(from, from + Math.min(maxKeys, pageSize));
      const truncated = matching.length > from + page.length;

      return send(
        200,
        listXml({
          bucket,
          prefix,
          maxKeys,
          objects: page,
          truncated,
          nextToken: truncated ? matching[from + page.length].key : null,
        }),
        { "Content-Type": "application/xml" },
      );
    }

    const object = byKey.get(key);
    if (!object) return sendXmlError(404, "NoSuchKey", "The specified key does not exist.");

    const headersForObject = {
      "Content-Type": object.contentType || "application/octet-stream",
      ETag: object.etag,
      "Last-Modified": new Date(object.modified).toUTCString(),
      "Accept-Ranges": "bytes",
    };

    if (method === "HEAD") {
      stats.head += 1;
      response.writeHead(200, { ...headersForObject, "Content-Length": object.bytes.length });
      return response.end();
    }

    stats.get += 1;
    const disposition = url.searchParams.get("response-content-disposition");
    const range = String(headers.range || "");
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);

    let start = 0;
    let end = object.bytes.length - 1;
    let status = 200;
    if (match && (match[1] !== "" || match[2] !== "")) {
      if (match[1] === "") {
        start = Math.max(0, object.bytes.length - Number(match[2]));
      } else {
        start = Number(match[1]);
        if (match[2] !== "") end = Math.min(object.bytes.length - 1, Number(match[2]));
      }
      if (start >= object.bytes.length) {
        return send(416, "", { "Content-Range": `bytes */${object.bytes.length}` });
      }
      status = 206;
      headersForObject["Content-Range"] = `bytes ${start}-${end}/${object.bytes.length}`;
    }

    const body = object.bytes.subarray(start, end + 1);
    headersForObject["Content-Length"] = body.length;
    if (disposition) headersForObject["Content-Disposition"] = disposition;
    response.writeHead(status, headersForObject);
    return response.end(Buffer.from(body));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });

  const address = server.address();
  const origin = `http://${host}:${address.port}`;

  return {
    origin,
    bucket,
    stats,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
