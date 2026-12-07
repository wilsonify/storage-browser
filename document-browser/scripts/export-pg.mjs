// Exports the PostgreSQL catalogue canonically, for a rollback replay into D1.
//
//   MIGRATE_DATABASE_URL=postgres://… node scripts/export-pg.mjs --out rollback.json
//
// This is only needed after the first post-cutover Neon write: before that, D1
// is untouched and re-enabling writes on it is lossless by definition.

import { writeFileSync } from "node:fs";

import { createDb } from "../src/db.mjs";
import { exportPg, summarise } from "./lib/transfer.mjs";

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

const out = arg("out");
const url = arg("url") || process.env.MIGRATE_DATABASE_URL;
if (!out || !url) {
  console.error("export-pg: --out <file.json> and MIGRATE_DATABASE_URL are required");
  process.exit(2);
}

const db = createDb({ connectionString: url });
try {
  const dump = await exportPg(db);
  writeFileSync(out, `${JSON.stringify(dump, null, 2)}\n`);
  const summary = summarise(dump);
  console.log(`export-pg: ${summary.documents.rows} document(s) → ${out}`);
  console.log(`export-pg: documents sha256 ${summary.documents.sha256}`);
} finally {
  await db.close();
}
