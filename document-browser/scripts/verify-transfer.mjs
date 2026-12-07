// Compares two canonical dumps, or a dump against a live PostgreSQL database.
//
//   node scripts/verify-transfer.mjs --dump a.json --dump b.json
//   MIGRATE_DATABASE_URL=postgres://… node scripts/verify-transfer.mjs --dump d1.json --pg
//
// This is the cutover gate: per-table SHA-256, row counts, NULL census, id
// bounds, SUM(size_bytes) and foreign-key orphans. A row count that happens to
// match is reported as just that, never as success.

import { readFileSync } from "node:fs";

import { createDb } from "../src/db.mjs";
import { compareSummaries, exportPg, foreignKeyOrphans, summarise } from "./lib/transfer.mjs";

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

const files = process.argv.reduce((all, value, index) => (value === "--dump" ? [...all, process.argv[index + 1]] : all), []);
const usePg = process.argv.includes("--pg");
const url = arg("url") || process.env.MIGRATE_DATABASE_URL;

let left;
let right;
if (files.length === 2) {
  left = JSON.parse(readFileSync(files[0], "utf8"));
  right = JSON.parse(readFileSync(files[1], "utf8"));
} else if (files.length === 1 && usePg) {
  if (!url) {
    console.error("verify-transfer: --pg needs MIGRATE_DATABASE_URL");
    process.exit(2);
  }
  left = JSON.parse(readFileSync(files[0], "utf8"));
  const db = createDb({ connectionString: url });
  try {
    right = await exportPg(db);
    const orphans = await foreignKeyOrphans(db);
    const dangling = Object.entries(orphans).filter(([, count]) => count > 0);
    if (dangling.length) {
      console.error(`verify-transfer: foreign-key orphans ${JSON.stringify(orphans)}`);
      process.exitCode = 1;
    }
  } finally {
    await db.close();
  }
} else {
  console.error("verify-transfer: pass --dump a --dump b, or --dump a --pg");
  process.exit(2);
}

const leftSummary = summarise(left);
const rightSummary = summarise(right);
for (const [table, summary] of Object.entries(leftSummary)) {
  console.log(
    `${table.padEnd(15)} rows ${String(summary.rows ?? "").padEnd(6)} sha256 ${(summary.sha256 || "").slice(0, 16)}  ${rightSummary[table]?.sha256 === summary.sha256 ? "match" : "DIFFERS"}`,
  );
}

const problems = compareSummaries(leftSummary, rightSummary);
if (problems.length) {
  console.error(`\nverify-transfer: ${problems.length} difference(s)`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exitCode = 1;
} else {
  console.log("\nverify-transfer: every table matches by digest, NULL census, id bounds and byte sum");
}
