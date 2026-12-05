// Capacity spike against the real bucket, into a throwaway local SQLite database.
//
//   node scripts/capacity-spike.mjs        (npm run spike)
//
// It runs the same `advanceSync` the Worker runs, one 1,000-object page per
// call, and reports what the catalog costs: rows, pages, elapsed time per page
// and the resulting database size. It never writes to S3 and never prints an
// object key.
//
// Credentials come from the standard AWS provider chain (environment or the
// shared credentials file). Nothing is stored or logged. The database lives in
// memory and is discarded when the process exits.

import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { defaultProvider } from "@aws-sdk/credential-provider-node";

import { advanceSync } from "../src/sync.mjs";
import { S3Adapter } from "../src/s3.mjs";
import { isExcludedKey } from "../src/exclusions.mjs";
import { createD1 } from "../test/helpers.mjs";

const BUCKET = process.env.DOCUMENT_BROWSER_BUCKET || "064592191516-docs";
const REGION = process.env.AWS_REGION || "us-east-1";
const migration = readFileSync(fileURLToPath(new URL("../migrations/0001_init.sql", import.meta.url)), "utf8");

const raw = new DatabaseSync(":memory:");
raw.exec("PRAGMA foreign_keys = ON");
raw.exec(migration);

// The Worker deliberately refuses to fall back to an ambient credential chain,
// so the spike resolves the operator's own credentials here and hands them in.
// They are never printed and never leave this process.
const credentials = await defaultProvider()();
if (!credentials?.accessKeyId || !credentials?.secretAccessKey) {
  console.error("No AWS credentials available (configure the AWS CLI or environment).");
  process.exit(1);
}

const db = createD1(raw);
const s3 = new S3Adapter({
  DOCUMENT_BROWSER_BUCKET: BUCKET,
  ALLOWED_BUCKETS: BUCKET,
  AWS_REGION: REGION,
  AWS_ACCESS_KEY_ID: credentials.accessKeyId,
  AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
  ...(credentials.sessionToken ? { AWS_SESSION_TOKEN: credentials.sessionToken } : {}),
});

function databaseSize() {
  return raw.prepare("SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()").get().bytes;
}

const startedAt = Date.now();
const sizeBefore = databaseSize();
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
const sizeAfter = databaseSize();
const totals = raw
  .prepare("SELECT COUNT(*) AS documents, COALESCE(SUM(size_bytes), 0) AS bytes FROM documents")
  .get();

// A second read-only pass explains the excluded count without printing keys: a
// bucket can contain a whole repository, and ".git" then hides thousands of
// objects. Only per-rule counts leave this process.
const rules = raw.prepare("SELECT kind, pattern, pattern_norm FROM exclusion_rules ORDER BY id").all();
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
  objectBytes: totals.bytes,
  missing: last.sync.objectsMissing,
  pages: pages.length,
  elapsedMs,
  perPageMs: pages.map((page) => page.ms),
  databaseSizeBeforeBytes: sizeBefore,
  databaseSizeAfterBytes: sizeAfter,
  bytesPerDocument: Math.round(sizeAfter / Math.max(1, totals.documents)),
  limits: {
    d1DatabaseBytes: 500 * 1024 * 1024,
    d1RowsWrittenPerDay: 100_000,
    d1QueriesPerInvocation: 50,
    workersSubrequestsPerInvocation: 50,
  },
  pagesDetail: pages,
};

console.log(JSON.stringify(summary, null, 2));
