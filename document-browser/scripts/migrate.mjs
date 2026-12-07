// Applies the numbered PostgreSQL migrations.
//
//   npm run db:migrate           (loads .env/.env.local; uses DATABASE_URL_UNPOOLED)
//   MIGRATE_DATABASE_URL=postgres://… node scripts/migrate.mjs [--status]
//
// The URL must be Neon's direct connection string (DATABASE_URL_UNPOOLED, no
// -pooler host). The session advisory lock below is not safe through PgBouncer.
//
// Rules, because this runs against the cutover database:
//   * files are applied in filename order, never edited after they ship;
//   * one transaction per file, so a failure leaves that file unapplied;
//   * a session advisory lock makes two concurrent runs a no-op instead of a
//     race (the second waits, then sees the file recorded);
//   * applied versions are recorded in `schema_migrations` in the same
//     transaction as the statements they cover;
//   * the URL comes from the environment, never from a checked-in file, and is
//     not printed. `--status` prints names and timestamps only.
//
// Migrations are plain SQL and use no `?` placeholders, so they run through a
// direct node-postgres client rather than the Worker adapter.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";

import { assertDirectDatabaseUrl, directDatabaseUrl, loadLocalEnv } from "./lib/env.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const MIGRATIONS_DIR = join(ROOT, "migrations", "postgres");
const LOCK_KEY = 8_551_034_181; // arbitrary, stable across deployments

export function loadMigrations(directory = MIGRATIONS_DIR) {
  return readdirSync(directory)
    .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
    .sort()
    .map((name) => ({
      version: Number(name.slice(0, 4)),
      name,
      sql: readFileSync(join(directory, name), "utf8"),
    }));
}

export async function runMigrations(client, { log = () => {}, directory = MIGRATIONS_DIR } = {}) {
  const files = loadMigrations(directory);
  if (!files.length) throw new Error(`no migrations in ${directory}`);

  await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version integer PRIMARY KEY,
      name text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const { rows } = await client.query("SELECT version FROM schema_migrations");
    const appliedVersions = new Set(rows.map((row) => row.version));
    let applied = 0;

    for (const file of files) {
      if (appliedVersions.has(file.version)) {
        log(`skip ${file.name}`);
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(file.sql);
        await client.query("INSERT INTO schema_migrations (version, name) VALUES ($1, $2)", [file.version, file.name]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`${file.name} failed: ${error.message}`, { cause: error });
      }
      applied += 1;
      log(`apply ${file.name}`);
    }
    return { files: files.length, applied };
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]);
  }
}

export async function migrationStatus(client) {
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version integer PRIMARY KEY,
    name text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const { rows } = await client.query("SELECT version, name, applied_at FROM schema_migrations ORDER BY version");
  const known = new Map(loadMigrations().map((file) => [file.version, file.name]));
  return rows.map((row) => ({ ...row, current: known.get(row.version) === row.name }));
}

async function main() {
  loadLocalEnv(ROOT);
  const url = directDatabaseUrl();
  if (!url) {
    console.error(
      "migrate: set DATABASE_URL_UNPOOLED (the direct Neon URL) or MIGRATE_DATABASE_URL. Nothing was changed.",
    );
    process.exit(2);
  }
  try {
    assertDirectDatabaseUrl(url);
  } catch (error) {
    console.error(`migrate: ${error.message} Nothing was changed.`);
    process.exit(2);
  }
  const client = new pg.Client({ connectionString: url, application_name: "document-browser-migrate" });
  await client.connect();
  try {
    if (process.argv.includes("--status")) {
      const rows = await migrationStatus(client);
      for (const row of rows) console.log(`${row.applied_at.toISOString()}  ${row.name}  ${row.current ? "ok" : "DRIFTED"}`);
      if (!rows.length) console.log("no migrations applied");
      return;
    }
    const result = await runMigrations(client, { log: (line) => console.log(line) });
    console.log(`migrate: ${result.applied} applied, ${result.files} known`);
  } finally {
    await client.end();
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((error) => {
    console.error(`migrate: ${error.message}`);
    process.exitCode = 1;
  });
}
