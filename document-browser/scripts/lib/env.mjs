// Neon CLI environment helpers.
//
// `neon deploy` writes the linked branch's variables to `.env.local`, or to
// `.env` when that file already exists. Node's loadEnvFile does not override
// variables that are already set, so loading `.env` first preserves the CLI's
// choice when both files exist, and an explicit MIGRATE_DATABASE_URL still wins.
//
// Neon exposes two URLs for the same database: DATABASE_URL goes through
// PgBouncer, DATABASE_URL_UNPOOLED is direct. Migrations, advisory locks and
// the Hyperdrive origin need the direct one: PgBouncer's transaction pooling
// does not preserve session state.

import { existsSync } from "node:fs";
import { join } from "node:path";

export function loadLocalEnv(root) {
  for (const name of [".env", ".env.local"]) {
    const file = join(root, name);
    if (existsSync(file)) process.loadEnvFile(file);
  }
}

export function directDatabaseUrl() {
  return process.env.MIGRATE_DATABASE_URL || process.env.DATABASE_URL_UNPOOLED || "";
}

export function assertDirectDatabaseUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("The database URL is not a valid URL.");
  }
  if (parsed.hostname.includes("-pooler")) {
    throw new Error(
      "This command needs Neon's direct connection string (DATABASE_URL_UNPOOLED, whose host has no -pooler suffix), not the pooled one.",
    );
  }
}

export function requireDirectDatabaseUrl() {
  const url = process.env.DATABASE_URL_UNPOOLED || "";
  if (!url) {
    throw new Error(
      "DATABASE_URL_UNPOOLED (the direct Neon URL) is missing. Run `neon deploy` to pull the Neon environment, or set it explicitly.",
    );
  }
  assertDirectDatabaseUrl(url);
  return url;
}
