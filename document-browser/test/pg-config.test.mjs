import test from "node:test";
import assert from "node:assert/strict";

import { createPgConfig } from "../src/pg.mjs";

const URL = "postgres://user:secret@db.example.com:5432/catalogue?sslmode=require";

test("a Hyperdrive binding becomes one-connection pg options", () => {
  const config = createPgConfig({ connectionString: URL });
  assert.equal(config.connectionString, URL);
  assert.equal(config.application_name, "document-browser");
});

test("a bare connection string and a custom application name are accepted", () => {
  const config = createPgConfig(URL, { applicationName: "document-browser-e2e" });
  assert.equal(config.application_name, "document-browser-e2e");
});

test("a missing binding is a database_not_configured error, not a crash", () => {
  for (const binding of [undefined, null, {}, { connectionString: "" }, { connectionString: "   " }]) {
    assert.throws(
      () => createPgConfig(binding),
      (error) => error.name === "DatabaseNotConfiguredError" && error.status === 503,
    );
  }
});

test("a malformed connection string is rejected before it is dialled", () => {
  assert.throws(
    () => createPgConfig({ connectionString: "not a url" }),
    (error) => error.name === "DatabaseNotConfiguredError" && /not a valid URL/.test(error.message),
  );
});
