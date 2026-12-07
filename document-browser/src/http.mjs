// Shared HTTP helpers: JSON responses, bounded body reads, input validation and
// the single place where an unexpected error becomes a status code.
//
// Rules kept from the sibling apps: no secret, object key or signed URL ever
// reaches a log line or an error body; every authenticated response is
// `no-store`; request bodies are read with a hard byte ceiling.

export const MAX_JSON_BODY_BYTES = 256 * 1024;
export const MAX_BULK_DOCUMENTS = 100;
const MAX_LOG_MESSAGE = 200;

export const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  // Inline styles are permitted because the PDF viewer positions its text
  // highlights and the sync bar sets a width from live progress. Scripts stay
  // strict: there is no 'unsafe-inline' or 'unsafe-eval' in script-src.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "worker-src 'self'",
  "frame-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * A serialization failure or deadlock is retryable, and the sync client
 * understands the specific `database_busy` response. It must not fall through
 * to the opaque 500 path.
 */
export function isDatabaseBusy(error) {
  // src/db.mjs translates 40001/40P01 into DatabaseBusyError, so the adapter's
  // name is the whole contract; no driver message is matched here.
  return error?.name === "DatabaseBusyError";
}

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

export function notFound(message = "Not found") {
  return json({ error: "not_found", message }, 404);
}

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ValidationError";
  }
}

export function requireString(value, field, { max = 500, min = 1 } = {}) {
  if (typeof value !== "string") throw new ValidationError(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length < min) throw new ValidationError(`${field} is required`);
  if (trimmed.length > max) throw new ValidationError(`${field} must be at most ${max} characters`);
  return trimmed;
}

export function optionalString(value, field, options = {}) {
  if (value === undefined || value === null || value === "") return null;
  return requireString(value, field, options);
}

export function requireId(value, field = "id") {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new ValidationError(`${field} must be a positive integer`);
  return parsed;
}

export function optionalId(value, field = "id") {
  if (value === undefined || value === null || value === "") return null;
  return requireId(value, field);
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/;

/** A calendar date, stored as `YYYY-MM-DD` so string comparison is chronological. */
export function optionalDate(value, field) {
  if (value === undefined || value === null || value === "") return null;
  const text = String(value).trim();
  if (!ISO_DATE.test(text)) throw new ValidationError(`${field} must be a date (YYYY-MM-DD)`);
  const parsed = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) throw new ValidationError(`${field} is not a real date`);
  return text;
}

/** An instant, stored as ISO-8601 UTC. Accepts a bare date for convenience. */
export function optionalTimestamp(value, field) {
  if (value === undefined || value === null || value === "") return null;
  const text = String(value).trim();
  if (ISO_DATE.test(text)) {
    const parsed = new Date(`${text}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime())) throw new ValidationError(`${field} is not a real date`);
    return parsed.toISOString();
  }
  if (!ISO_DATE_TIME.test(text)) throw new ValidationError(`${field} must be an ISO-8601 timestamp`);
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) throw new ValidationError(`${field} is not a real date`);
  return parsed.toISOString();
}

export function optionalInteger(value, field, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new ValidationError(`${field} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

export function optionalBoolean(value, field) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "boolean") return value;
  if (value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  throw new ValidationError(`${field} must be a boolean`);
}

/** Reads a JSON body with a hard ceiling, cancelling the stream once passed. */
export async function readJson(request, { maxBytes = MAX_JSON_BODY_BYTES } = {}) {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new ValidationError(`Request body is larger than ${Math.floor(maxBytes / 1024)} KiB`);
  }

  const text = await request.text();
  if (text.length > maxBytes) throw new ValidationError(`Request body is larger than ${Math.floor(maxBytes / 1024)} KiB`);
  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ValidationError("Body must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ValidationError("Body must be a JSON object");
  }
  return parsed;
}

/** Rejects a body that carries fields this API does not accept. */
export function rejectUnknownKeys(body, allowed) {
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new ValidationError(`Unknown field(s): ${unknown.slice(0, 8).join(", ")}`);
}

/**
 * Validates a `Range` header. Only a single byte range is forwarded to S3; a
 * multi-range or otherwise odd request is answered with 416 instead of being
 * passed through.
 */
export function parseRangeHeader(value) {
  if (!value) return null;
  const text = String(value).trim();
  const match = /^bytes=(\d*)-(\d*)$/.exec(text);
  if (!match) return { invalid: true };
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return { invalid: true };
  const start = rawStart ? Number(rawStart) : null;
  const end = rawEnd ? Number(rawEnd) : null;
  if (start !== null && end !== null && end < start) return { invalid: true };
  if (start !== null && start > 5_000_000_000) return { invalid: true };
  return { header: `bytes=${rawStart}-${rawEnd}`, start, end };
}

export function rangeNotSatisfiable(size) {
  return new Response(null, {
    status: 416,
    headers: { "Content-Range": `bytes */${size ?? "*"}`, "Cache-Control": "no-store", ...SECURITY_HEADERS },
  });
}

/**
 * Maps a thrown error to a response. Unknown failures keep an opaque body while
 * a bounded, key-free description goes to the log.
 */
export function errorResponse(error) {
  if (error instanceof ValidationError) return json({ error: "invalid_request", message: error.message }, 400);
  if (error?.name === "DatabaseNotConfiguredError") {
    return json({ error: "database_not_configured", message: "The catalogue database is not configured." }, 503);
  }
  if (error?.name === "DatabaseUnavailableError") {
    return json(
      { error: "database_unavailable", message: "The catalogue database is unavailable; retry in a moment." },
      503,
      { "Retry-After": String(error.retryAfterSeconds || 5) },
    );
  }
  if (isDatabaseBusy(error)) {
    return json({ error: "database_busy", message: "The catalog database is busy; retry in a moment." }, 503, { "Retry-After": "2" });
  }
  if (error?.code === "23505") {
    return json({ error: "conflict", message: "A record with that value already exists." }, 409);
  }
  // Uniqueness conflicts raised by the catalog carry their own status.
  if (error?.status === 409) return json({ error: "conflict", message: String(error.message).slice(0, MAX_LOG_MESSAGE) }, 409);

  if (error?.name === "BudgetExhaustedError") {
    return json({ error: "busy", message: "The request needed more storage calls than one invocation allows." }, 503);
  }
  if (error?.name === "StorageNotConfiguredError") {
    return json({ error: "storage_not_configured", message: "Object storage is not configured." }, 503);
  }

  const message = error instanceof Error ? error.message : "";
  if (/^(Invalid (bucket|key|cursor|prefix|range)|Bucket .* is not allowed|Missing bucket)/.test(message)) {
    return json({ error: "invalid_request", message }, 400);
  }

  console.error(
    "document-browser request failed:",
    JSON.stringify({
      name: String(error?.name || "Error").slice(0, 64),
      message: String(message).slice(0, MAX_LOG_MESSAGE).replace(/X-Amz-[A-Za-z]+=[^&\s]+/g, "X-Amz-<redacted>"),
      status: Number.isInteger(error?.$metadata?.httpStatusCode) ? error.$metadata.httpStatusCode : undefined,
    }),
  );
  return json({ error: "internal_error", message: "The request failed. Check the Worker logs." }, 500);
}
