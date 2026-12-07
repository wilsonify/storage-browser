// Imports a canonical D1 dump into PostgreSQL (the cutover step).
//
//   MIGRATE_DATABASE_URL=postgres://… node scripts/import-pg.mjs --in cutover.json
//
// One transaction: truncate, insert in FK order, rebuild is_excluded from the
// SQL rule function, advance every identity sequence, then verify row counts,
// exclusion agreement, table digests, the NULL census, bounds and foreign keys
// inside the same transaction. On any mismatch the transaction rolls back and
// the database keeps its previous contents.
//
// The URL must be the direct Neon connection string (not Hyperdrive): this runs
// from an operator machine, and the Worker never sees a migration credential.

import { readFileSync } from "node:fs";

import { createDb } from "../src/db.mjs";
import { importPg, summarise } from "./lib/transfer.mjs";

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

const file = arg("in");
const url = arg("url") || process.env.MIGRATE_DATABASE_URL;
if (!file || !url) {
  console.error("import-pg: --in <dump.json> and MIGRATE_DATABASE_URL are required. Nothing was changed.");
  process.exit(2);
}

const dump = JSON.parse(readFileSync(file, "utf8"));
const db = createDb({ connectionString: url });
try {
  await importPg(db, dump, { log: (line) => console.log(`import-pg: ${line}`) });
  console.log(`import-pg: ${summarise(dump).documents.rows} document(s) verified by digest, NULL census, bounds and FK checks inside the transaction`);
} catch (error) {
  console.error(`import-pg: ${error.message}`);
  process.exitCode = 1;
} finally {
  await db.close();
}
