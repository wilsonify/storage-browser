// Exports the D1 catalogue canonically, for the cutover import.
//
//   node scripts/export-d1.mjs --from-sql cutover.sql --out cutover.json
//   node scripts/export-d1.mjs --db path/to/local.sqlite --out cutover.json
//
// The remote source is `wrangler d1 export` output (`--from-sql`), because D1 has
// no JSON export and the SQL export is the supported, token-free read path. The
// file is not modified: `wrangler d1 export --remote` is the only command you
// run first, and it needs the D1 read quota (a 7500 error means the daily quota
// is exhausted; see docs/document-browser/OPERATIONS.md).
//
// `--db` reads a local Miniflare SQLite file directly, which is how the drill in
// test/transfer.test.mjs and the capacity spike exercise the same code path.

import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { dumpFromParsed, exportD1, parseD1Export, summarise } from "./lib/transfer.mjs";
import { sqliteD1 } from "./lib/d1.mjs";

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

const out = arg("out");
if (!out) {
  console.error("export-d1: --out <file.json> is required");
  process.exit(2);
}

let dump;
const sqlFile = arg("from-sql");

if (sqlFile) {
  const parsed = parseD1Export(readFileSync(sqlFile, "utf8"));
  dump = dumpFromParsed(parsed, { bucket: arg("bucket") });
} else {
  const dbFile = arg("db");
  if (!dbFile) {
    console.error("export-d1: pass --from-sql <wrangler d1 export file> or --db <local.sqlite>");
    process.exit(2);
  }
  if (!existsSync(dbFile)) {
    console.error(`export-d1: no such SQLite file: ${dbFile}`);
    process.exit(2);
  }
  const source = sqliteD1(dbFile, { migrate: false });
  try {
    dump = await exportD1(source);
  } finally {
    source.close();
  }
}

writeFileSync(out, `${JSON.stringify(dump, null, 2)}\n`);
const summary = summarise(dump);
const documents = summary.documents;
console.log(
  `export-d1: ${documents.rows} document(s), ${summary.notes.rows} note(s), ${summary.document_tags.rows} tag link(s) → ${out}`,
);
console.log(`export-d1: documents sha256 ${documents.sha256}`);
