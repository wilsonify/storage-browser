// Replays a PostgreSQL dump into D1 after a post-cutover write (rollback).
//
//   node scripts/import-d1.mjs --in rollback.json --sql-out replay.sql
//   node scripts/import-d1.mjs --in rollback.json --db path/to/local.sqlite
//   node scripts/import-d1.mjs --in rollback.json --remote --database document-browser --config wrangler.jsonc
//
// The SQL file is the durable artifact: `wrangler d1 execute --remote --file`
// runs it with writes frozen in the Worker, so no other writer can interleave.
// There is deliberately no automatic D1 write from this script: the operator
// runs the replay explicitly and then verifies with --db or `wrangler d1 execute`.

import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

import { importD1, toD1Statements } from "./lib/transfer.mjs";
import { sqliteD1 } from "./lib/d1.mjs";

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

const file = arg("in");
if (!file) {
  console.error("import-d1: --in <dump.json> is required");
  process.exit(2);
}
const dump = JSON.parse(readFileSync(file, "utf8"));
// `wrangler d1 execute --file` sends the file as one transaction, so the replay
// file must not carry its own BEGIN/COMMIT; the local shim wraps it instead.
const sql = `${toD1Statements(dump).join(";\n")};\n`;

const sqlOut = arg("sql-out") || (arg("remote") ? "d1-replay.sql" : null);
if (sqlOut) {
  writeFileSync(sqlOut, sql);
  console.log(`import-d1: replay SQL written to ${sqlOut}`);
}

const dbFile = arg("db");
if (dbFile) {
  const target = sqliteD1(dbFile, { migrate: true });
  try {
    await importD1(target, dump, { log: (line) => console.log(`import-d1: ${line}`) });
  } finally {
    target.close();
  }
}

if (arg("remote")) {
  const database = arg("database");
  if (!database) {
    console.error("import-d1: --remote needs --database <D1 database name>");
    process.exit(2);
  }
  const config = arg("config") || "wrangler.jsonc";
  const result = spawnSync(
    process.execPath,
    ["node_modules/wrangler/bin/wrangler.js", "d1", "execute", database, "--remote", "--yes", "--config", config, "--file", sqlOut],
    { stdio: "inherit" },
  );
  if (result.status !== 0) {
    console.error("import-d1: wrangler d1 execute failed; writes must stay frozen");
    process.exit(result.status ?? 1);
  }
}
