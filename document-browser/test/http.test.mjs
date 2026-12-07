// HTTP helpers: validation, body limits, range parsing and the one place an
// unexpected error becomes a status code.

import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_JSON_BODY_BYTES,
  ValidationError,
  errorResponse,
  json,
  notFound,
  optionalBoolean,
  optionalDate,
  optionalId,
  optionalInteger,
  optionalString,
  optionalTimestamp,
  parseRangeHeader,
  rangeNotSatisfiable,
  readJson,
  rejectUnknownKeys,
  requireId,
  requireString,
} from "../src/http.mjs";

function request(body, headers = {}) {
  return new Request("https://example.com/api", { method: "POST", body, headers });
}

test("string, id and number validators reject the wrong shape", () => {
  assert.equal(requireString("  a  ", "name"), "a");
  assert.throws(() => requireString(7, "name"), /must be a string/);
  assert.throws(() => requireString("  ", "name"), /required/);
  assert.throws(() => requireString("x".repeat(5), "name", { max: 3 }), /at most 3/);
  assert.equal(optionalString("", "x"), null);
  assert.equal(optionalString(null, "x"), null);

  assert.equal(requireId("7"), 7);
  for (const value of [0, -1, "1.5", "abc", null]) assert.throws(() => requireId(value), /positive integer/);
  assert.equal(optionalId(""), null);
  assert.equal(optionalId(null), null);
  assert.equal(optionalId(3), 3);

  assert.equal(optionalInteger("10", "size"), 10);
  assert.equal(optionalInteger(null, "size"), null);
  assert.throws(() => optionalInteger("-1", "size"), /integer between/);
  assert.throws(() => optionalInteger("1.5", "size"), /integer between/);
  assert.throws(() => optionalInteger("11", "size", { max: 10 }), /integer between/);
});

test("dates are calendar dates, timestamps are instants", () => {
  assert.equal(optionalDate("2026-02-28", "date"), "2026-02-28");
  assert.equal(optionalDate("", "date"), null);
  assert.throws(() => optionalDate("28/02/2026", "date"), /must be a date/);
  assert.throws(() => optionalDate("2026-13-01", "date"), /not a real date/);

  assert.equal(optionalTimestamp("2026-02-28", "at"), "2026-02-28T00:00:00.000Z");
  assert.equal(optionalTimestamp("2026-02-28T10:30:00Z", "at"), "2026-02-28T10:30:00.000Z");
  assert.equal(optionalTimestamp("2026-02-28T10:30:00.123Z", "at"), "2026-02-28T10:30:00.123Z");
  assert.equal(optionalTimestamp(null, "at"), null);
  assert.throws(() => optionalTimestamp("yesterday", "at"), /ISO-8601/);
  assert.throws(() => optionalTimestamp("2026-13-01T00:00:00Z", "at"), /not a real date/);
});

test("booleans accept the documented spellings only", () => {
  assert.equal(optionalBoolean("true", "flag"), true);
  assert.equal(optionalBoolean("1", "flag"), true);
  assert.equal(optionalBoolean("false", "flag"), false);
  assert.equal(optionalBoolean("0", "flag"), false);
  assert.equal(optionalBoolean(true, "flag"), true);
  assert.equal(optionalBoolean(undefined, "flag"), null);
  assert.throws(() => optionalBoolean("yes", "flag"), /must be a boolean/);
});

test("readJson bounds the body and refuses arrays and non-objects", async () => {
  assert.deepEqual(await readJson(request("")), {});
  assert.deepEqual(await readJson(request('{"a":1}')), { a: 1 });
  await assert.rejects(() => readJson(request("{oops")), /valid JSON/);
  await assert.rejects(() => readJson(request("[1,2]")), /JSON object/);
  await assert.rejects(() => readJson(request('"text"')), /JSON object/);
  await assert.rejects(() => readJson(request('{"a":"' + "x".repeat(200) + '"}'), { maxBytes: 50 }), /larger than/);
  await assert.rejects(() => readJson(request("{}", { "content-length": String(MAX_JSON_BODY_BYTES + 1) })), /larger than 256 KiB/);
});

test("unknown body fields are refused by name", () => {
  assert.doesNotThrow(() => rejectUnknownKeys({ name: "x" }, ["name"]));
  assert.throws(() => rejectUnknownKeys({ name: "x", admin: true }, ["name"]), /Unknown field\(s\): admin/);
});

test("Range parsing accepts only a single, ordered byte range", () => {
  assert.equal(parseRangeHeader(null), null);
  assert.deepEqual(parseRangeHeader("bytes=0-99"), { header: "bytes=0-99", start: 0, end: 99 });
  assert.deepEqual(parseRangeHeader("bytes=-50"), { header: "bytes=-50", start: null, end: 50 });
  assert.deepEqual(parseRangeHeader("bytes=100-"), { header: "bytes=100-", start: 100, end: null });
  for (const value of ["items=0-1", "bytes=", "bytes=-", "bytes=5-1", "bytes=6000000000-", "bytes=0-1,3-4"]) {
    assert.deepEqual(parseRangeHeader(value), { invalid: true }, value);
  }
});

test("json responses are no-store and carry the security headers", async () => {
  const response = json({ ok: true }, 201, { Allow: "GET" });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("allow"), "GET");
  assert.deepEqual(await response.json(), { ok: true });

  const missing = notFound();
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, "not_found");

  const unsatisfiable = rangeNotSatisfiable(42);
  assert.equal(unsatisfiable.status, 416);
  assert.equal(unsatisfiable.headers.get("content-range"), "bytes */42");
});

test("errors map to statuses without leaking internals", async () => {
  const validation = await errorResponse(new ValidationError("bad field")).json();
  assert.equal(validation.error, "invalid_request");

  const budget = await errorResponse(Object.assign(new Error("x"), { name: "BudgetExhaustedError" })).json();
  assert.equal(budget.error, "busy");

  const storage = await errorResponse(Object.assign(new Error("x"), { name: "StorageNotConfiguredError" })).json();
  assert.equal(storage.error, "storage_not_configured");

  const invalidKey = await errorResponse(new Error("Invalid key: ../x")).json();
  assert.equal(invalidKey.error, "invalid_request");
  assert.equal(invalidKey.message, "Invalid key: ../x");

  // src/db.mjs translates 40001/40P01 into this name; the mapper must not need a
  // driver message to recognise a retryable conflict.
  const busy = await errorResponse(Object.assign(new Error("could not serialize access"), { name: "DatabaseBusyError" }));
  assert.equal(busy.status, 503);
  assert.equal(busy.headers.get("retry-after"), "2");
  assert.equal((await busy.json()).error, "database_busy");

  const original = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try {
    const unknown = await errorResponse(new Error("boom X-Amz-Signature=secret"));
    assert.equal(unknown.status, 500);
    assert.equal((await unknown.json()).message, "The request failed. Check the Worker logs.");
    assert.equal(logged.length, 1);
    assert.doesNotMatch(JSON.stringify(logged), /secret/);
  } finally {
    console.error = original;
  }
});
