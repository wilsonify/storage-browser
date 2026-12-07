// Capacity spike against the real bucket, into a throwaway local PostgreSQL.
//
//   node scripts/capacity-spike.mjs        (npm run spike)
//
// It runs the same `advanceSync` the Worker runs, one 250-object page per call,
// and reports what the catalogue costs: rows, pages, elapsed time per page and
// the resulting database size. It never writes to S3 and never prints an object
// key.
//
// Credentials come from the standard AWS provider chain (environment or the
// shared credentials file). Nothing is stored or logged. PGlite runs PostgreSQL
// in-process and is discarded when the process exits.
//
// This is a sizing measurement, not a Hyperdrive measurement: statement counts
// are counted by the adapter, and the real network/runtime gate is
// `npm run test:e2e`.

import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { PGlite } from "@electric-sql/pglite";
import { createPgConfig } from "@electric-sql/pglite/node-postgres";
import pg from "pg";

import { advanceSync } from "../src/sync.mjs";
import { createDb } from "../src/db.mjs";
import { S3Adapter } from "../src/s3.mjs";
import { isExcludedKey } from "../src/exclusions.mjs";
import { loadMigrations } from "./migrate.mjs";

const BUCKET = process.env.DOCUMENT_BROWSER_BUCKET || "064592191516-docs";
const REGION = process.env.AWS_REGION || "us-east-1";
const pglite = new PGlite();
await pglite.waitReady;
const client = new pg.Client(createPgConfig({ db: pglite }));
await client.connect();
// Through the same connection the measurement uses: `pg` connects to a named
// database, which is not the PGlite instance's default one.
for (const file of loadMigrations()) await client.query(file.sql);
const db = createDb({ clientFactory: async () => client });

// The Worker deliberately refuses to fall back to an ambient credential chain,
// so the spike resolves the operator's own credentials here and hands them in.
// They are never printed and never leave this process.
const credentials = await defaultProvider()();
if (!credentials?.accessKeyId || !credentials?.secretAccessKey) {
  console.error("No AWS credentials available (configure the AWS CLI or environment).");
  process.exit(1);
}

const s3 = new S3Adapter({
  DOCUMENT_BROWSER_BUCKET: BUCKET,
  ALLOWED_BUCKETS: BUCKET,
  AWS_REGION: REGION,
  AWS_ACCESS_KEY_ID: credentials.accessKeyId,
  AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
  ...(credentials.sessionToken ? { AWS_SESSION_TOKEN: credentials.sessionToken } : {}),
});

async function databaseSize() {
  const row = await db.one("SELECT pg_database_size(current_database())::bigint AS size");
  return Number(row?.size ?? 0);
}

const startedAt = Date.now();
const sizeBefore = await databaseSize();
const pages = [];
let finished = false;
let last = null;

while (!finished) {
  const pageStarted = Date.now();
  last = await advanceSync({ db, s3, restart: pages.length === 0 });
  const elapsed = Date.now() - pageStarted;
  pages.push({ page: pages.length + 1, objects: last.page.objects, excluded: last.page.excluded, inserted: last.page.inserted, ms: elapsed });
  finished = last.page.finished;
  // 250 objects per page: allow a bucket of 100,000 objects before giving up.
  if (pages.length > 400) throw new Error("sync did not finish in 400 pages");
}

const elapsedMs = Date.now() - startedAt;
const sizeAfter = await databaseSize();
const totals = await db.one("SELECT COUNT(*)::int AS documents, COALESCE(SUM(size_bytes), 0)::bigint AS bytes FROM documents");

// A second read-only pass explains the excluded count without printing keys: a
// bucket can contain a whole repository, and ".git" then hides thousands of
// objects. Only per-rule counts leave this process.
const rules = await db.many("SELECT kind, pattern, pattern_norm FROM exclusion_rules ORDER BY id");
const excludedByRule = Object.fromEntries(rules.map((rule) => [`${rule.kind}:${rule.pattern}`, 0]));
let token = null;
let classified = 0;
do {
  const page = await s3.listPage({ continuationToken: token, maxKeys: 1000 });
  for (const object of page.objects) {
    const rule = rules.find((candidate) => isExcludedKey([candidate], object.key));
    if (rule) {
      excludedByRule[`${rule.kind}:${rule.pattern}`] += 1;
      classified += 1;
    }
  }
  token = page.nextToken;
} while (token);

const summary = {
  bucket: BUCKET,
  region: REGION,
  objectsSeen: last.sync.objectsSeen,
  objectsExcluded: last.sync.objectsExcluded,
  excludedByRule,
  excludedVerified: classified,
  catalogued: totals.documents,
  objectBytes: Number(totals.bytes),
  missing: last.sync.objectsMissing,
  pages: pages.length,
  elapsedMs,
  perPageMs: pages.map((page) => page.ms),
  databaseSizeBeforeBytes: sizeBefore,
  databaseSizeAfterBytes: sizeAfter,
  bytesPerDocument: Math.round(sizeAfter / Math.max(1, totals.documents)),
  statementModel: {
    perSyncPage: "5 (state, page, pre-count, upsert, state)",
    perListingBoot: "9",
    listingBootEquivalentsPerDay: 11_000,
  },
  limits: {
    hyperdriveStatementsPerDay: 100_000,
    neonComputeHoursPerProjectMonth: 100,
    neonStorageBytes: 1 * 1024 * 1024 * 1024,
    neonEgressBytes: 5 * 1024 * 1024 * 1024,
  },
  pagesDetail: pages,
};

console.log(JSON.stringify(summary, null, 2));

await client.end();
await pglite.close();
