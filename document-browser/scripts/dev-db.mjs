// A local PostgreSQL for `wrangler dev`, on the Hyperdrive local connection
// string in wrangler.dev.jsonc.
//
//   npm run dev:db          # foreground, Ctrl+C to stop
//   npm run dev             # same engine, then wrangler dev
//
// PGlite is PostgreSQL compiled to WebAssembly, served over the real wire
// protocol on 127.0.0.1:55432, so the Worker's `pg` client and its statements
// are exercised exactly as in production. The data directory is
// .wrangler/pglite (gitignored) and survives restarts; `--reset` starts clean.
//
// This is a development convenience only: production never loads PGlite.

import { existsSync, rmSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import pg from "pg";

import { runMigrations } from "./migrate.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const DEV_DB_PORT = Number(process.env.DEV_DB_PORT || 55432);
const DATA_DIR = join(ROOT, ".wrangler", "pglite");

export async function startDevDatabase({ port = DEV_DB_PORT, reset = false } = {}) {
  if (reset && existsSync(DATA_DIR)) rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });

  const pglite = await PGlite.create(DATA_DIR);
  const server = new PGLiteSocketServer({ db: pglite, port, host: "127.0.0.1", maxConnections: 10 });
  await server.start();
  const url = `postgresql://postgres:postgres@${server.getServerConn()}/postgres`;

  // Migrate through the socket, not through an in-process client: a `pg` client
  // attached to a PGlite instance opens a named database, while the socket serves
  // the instance's default one. Migrating in-process would leave the database
  // that `wrangler dev` reaches empty. This is also the real runner, so dev and
  // production cannot drift in how a migration is recorded.
  const migrationClient = new pg.Client({ connectionString: url });
  await migrationClient.connect();
  try {
    await runMigrations(migrationClient, { log: () => {} });
  } finally {
    await migrationClient.end();
  }
  return {
    url,
    async close() {
      await server.stop();
      await pglite.close();
    },
  };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const database = await startDevDatabase({ reset: process.argv.includes("--reset") });
  console.log(`dev-db: PostgreSQL listening on ${database.url}`);
  console.log("dev-db: data in .wrangler/pglite; Ctrl+C to stop");
  const stop = async () => {
    await database.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
