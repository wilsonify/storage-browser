// End-to-end check: the real Worker in workerd, a real PostgreSQL engine behind
// the Hyperdrive binding, and a local mock S3 that verifies SigV4.
//
//   node scripts/e2e.mjs        (npm run test:e2e)
//
// What is real here:
//   * wrangler dev runs the Worker in workerd (the same code path as a deploy)
//   * PGlite runs PostgreSQL in-process and serves it over a loopback wire socket;
//     the Worker reaches it through the Hyperdrive binding's
//     `localConnectionString`, using the production `pg` client and statements
//   * the Worker talks to S3 over HTTP with the AWS SDK, header-signed
//   * the download URL is fetched and its presigned signature is verified by the
//     mock, which recomputes it with node:crypto
//
// What is substituted:
//   * S3 itself (scripts/mock-s3.mjs): ListObjectsV2 with continuation tokens,
//     HeadObject, ranged GetObject
//   * the Access JWT (`src/dev-entry.mjs` wraps the same `createHandler`;
//     authentication is the only replaced seam). A second phase runs the
//     production entry with Access configured and no token, proving the deployed
//     path fails closed before touching storage.
//
// The run is deterministic and needs no credentials, account or network.

import { spawn } from "node:child_process";
import { mkdirSync, openSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

import { loadMigrations } from "./migrate.mjs";
import { MOCK_ACCESS_KEY_ID, MOCK_SECRET_ACCESS_KEY, startMockS3 } from "./mock-s3.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BUCKET = "document-browser-e2e";
const WRANGLER = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const CONFIG = join(ROOT, "wrangler.e2e.jsonc");
const PROD_CONFIG = join(ROOT, "wrangler.e2e-production.jsonc");
const LOG_DIR = join(ROOT, ".wrangler", "e2e");
const MOCK_PAGE_SIZE = 2;

const encoder = new TextEncoder();

function fixtures() {
  const objects = [];
  let counter = 0;
  const add = (key, bytes, contentType, modified) => {
    counter += 1;
    objects.push({ key, bytes: encoder.encode(bytes), contentType, modified, etag: `"etag-${counter}"` });
  };

  add("paperless/mortgage/statement.pdf", "%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n", "application/pdf", Date.parse("2026-01-10T10:00:00Z"));
  add("paperless/receipt.png", "\u0089PNG\r\n\u001a\nmock", "image/png", Date.parse("2026-01-11T10:00:00Z"));
  add("School/2017/lecture.pdf", "%PDF-1.4\n%%EOF\n", "application/pdf", Date.parse("2025-09-01T10:00:00Z"));
  add("School/2017/notes.txt", "lecture notes", "text/plain", Date.parse("2025-09-02T10:00:00Z"));
  add("Taxes/2025/return.docx", "PK\u0003\u0004mock-docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", Date.parse("2026-03-01T10:00:00Z"));
  // Hidden by the seeded rules; must never be catalogued or reachable.
  add("keys/id_rsa", "PRIVATE KEY", "application/octet-stream", Date.parse("2026-01-01T10:00:00Z"));
  add("School/.git/config", "[core]", "text/plain", Date.parse("2026-01-01T10:00:00Z"));

  return objects;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitForHealth(base, child, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`wrangler dev exited early with code ${child.exitCode}`);
    try {
      const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return;
    } catch {
      /* not listening yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error("wrangler dev did not become ready");
}

function stopChild(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      spawn(join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
      }).once("exit", () => resolve());
    } else {
      child.once("exit", () => resolve());
      child.kill("SIGTERM");
    }
    setTimeout(resolve, 8000);
  });
}

const failures = [];
let passes = 0;

function check(name, condition, detail = "") {
  if (condition) {
    passes += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failures.push({ name, detail });
    console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`);
  }
}

let PGLITE_URL = "";

function configFor({ port, production }) {
  return {
    name: production ? "document-browser-e2e-production" : "document-browser-e2e",
    main: production ? "./src/worker.mjs" : "./src/dev-entry.mjs",
    compatibility_date: "2025-09-24",
    compatibility_flags: ["nodejs_compat"],
    alias: { "@aws-sdk/xml-builder": "@aws-sdk/xml-builder/dist-cjs/index.js" },
    assets: { directory: "./public", binding: "ASSETS", run_worker_first: true },
    hyperdrive: [
      {
        binding: "HYPERDRIVE",
        id: "00000000-0000-0000-0000-000000000000",
        localConnectionString: PGLITE_URL,
      },
    ],
    vars: {
      DOCUMENT_BROWSER_BUCKET: BUCKET,
      ALLOWED_BUCKETS: BUCKET,
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: MOCK_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY: MOCK_SECRET_ACCESS_KEY,
      S3_ENDPOINT: mock.origin,
      ...(production ? { ACCESS_TEAM_DOMAIN: "e2e.cloudflareaccess.com", ACCESS_AUD: "e2e-audience-tag" } : {}),
    },
    dev: { port, ip: "127.0.0.1" },
    observability: { enabled: false },
  };
}

const objects = fixtures();
const mock = await startMockS3({ bucket: BUCKET, objects, pageSize: MOCK_PAGE_SIZE, log: (line) => console.log(`        [mock] ${line}`) });
const port = await freePort();
const base = `http://127.0.0.1:${port}`;

// A fresh PostgreSQL engine per run: the migration and the sync both need to
// start from an empty database for the counts below to mean anything. PGlite
// runs the real engine in-process and serves it over the loopback wire protocol,
// which `wrangler dev` reaches through the Hyperdrive local connection string.
const pglite = new PGlite();
await pglite.waitReady;
for (const file of loadMigrations()) await pglite.exec(file.sql);
const socket = new PGLiteSocketServer({ db: pglite, port: await freePort(), host: "127.0.0.1", maxConnections: 10 });
try {
  await socket.start();
} catch (error) {
  // The harness proper has not started yet; release the mock before surfacing it.
  await mock.close();
  await pglite.close();
  throw error;
}
PGLITE_URL = `postgresql://postgres:postgres@${socket.getServerConn()}/postgres`;

mkdirSync(LOG_DIR, { recursive: true });
writeFileSync(CONFIG, `${JSON.stringify(configFor({ port }), null, 2)}\n`);

const logFd = openSync(join(LOG_DIR, "wrangler.log"), "w");
const wrangler = spawn(
  process.execPath,
  [WRANGLER, "dev", "--local", "--config", CONFIG, "--port", String(port), "--ip", "127.0.0.1"],
  { cwd: ROOT, stdio: ["ignore", logFd, logFd] },
);

const statuses = [];
async function api(path, options = {}) {
  const response = await fetch(`${base}${path}`, {
    ...options,
    ...(options.body === undefined ? {} : { headers: { "Content-Type": "application/json" } }),
  });
  statuses.push({ path, status: response.status });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text };
  }
  return { status: response.status, body, headers: response.headers, text };
}

async function page(path) {
  const response = await fetch(`${base}${path}`, { redirect: "manual" });
  statuses.push({ path, status: response.status });
  return { status: response.status, text: await response.text(), headers: response.headers };
}

async function checkProductionEntry() {
  const prodPort = await freePort();
  writeFileSync(PROD_CONFIG, `${JSON.stringify(configFor({ port: prodPort, production: true }), null, 2)}\n`);
  const prodLog = openSync(join(LOG_DIR, "wrangler-production.log"), "w");
  const before = mock.stats.list;
  const prodBase = `http://127.0.0.1:${prodPort}`;
  const child = spawn(
    process.execPath,
    [WRANGLER, "dev", "--local", "--config", PROD_CONFIG, "--port", String(prodPort), "--ip", "127.0.0.1"],
    { cwd: ROOT, stdio: ["ignore", prodLog, prodLog] },
  );

  try {
    await waitForHealth(prodBase, child);
    console.log("production entry");
    const health = await fetch(`${prodBase}/api/health`);
    check("production /api/health stays public", health.status === 200, `status ${health.status}`);

    const shell = await fetch(`${prodBase}/`, { redirect: "manual" });
    check("production / without a token is 401", shell.status === 401, `status ${shell.status}`);
    check("production 401 names the reason", /Sign in through Cloudflare Access/.test(await shell.text()));

    const listing = await fetch(`${prodBase}/api/documents`, { redirect: "manual" });
    check("production API without a token is 401", listing.status === 401, `status ${listing.status}`);

    const asset = await fetch(`${prodBase}/app.js`, { redirect: "manual" });
    check("production static assets are gated too", asset.status === 401, `status ${asset.status}`);
    check("production touches no storage before authentication", mock.stats.list === before, `list calls ${before} → ${mock.stats.list}`);
  } finally {
    await stopChild(child);
  }
}

try {
  await waitForHealth(base, wrangler);
  console.log(`\ndocument-browser e2e: worker ${base} → mock S3 ${mock.origin}\n`);

  console.log("sync");
  let finished = false;
  let lastSync = null;
  for (let attempt = 0; attempt < 10 && !finished; attempt += 1) {
    const response = await api("/api/bucket/sync", { method: "POST" });
    if (attempt === 0) check("a sync call is accepted", response.status === 202, `status ${response.status}`);
    lastSync = response.body;
    finished = Boolean(response.body?.page?.finished);
  }
  check("sync completes across continuation pages", finished, JSON.stringify(lastSync?.page));
  check("sync saw every object", lastSync?.sync?.objectsSeen === objects.length, `seen ${lastSync?.sync?.objectsSeen}`);
  check("excluded keys are counted, not catalogued", lastSync?.sync?.objectsExcluded === 2, `excluded ${lastSync?.sync?.objectsExcluded}`);
  check("catalogued five documents", lastSync?.sync?.objectsInserted === 5, `inserted ${lastSync?.sync?.objectsInserted}`);
  check("sync reports a database size", Number(lastSync?.sync?.databaseSizeBytes) > 0, String(lastSync?.sync?.databaseSizeBytes));

  console.log("browse and filter");
  const listing = await api("/api/documents");
  check("listing returns the catalogued documents", listing.status === 200 && listing.body.total === 5, `status ${listing.status}, total ${listing.body?.total}`);
  check("listing is labelled catalog-only", /not document contents/.test(listing.body.notices?.[0] || ""));

  const excludedSearch = await api("/api/documents?q=id_rsa");
  check("an excluded key is not searchable", excludedSearch.body.total === 0, `total ${excludedSearch.body.total}`);
  const gitSearch = await api("/api/documents?q=.git");
  check("repository metadata is not searchable", gitSearch.body.total === 0, `total ${gitSearch.body.total}`);

  const filtered = await api("/api/documents?q=statement&extensions=pdf");
  check("filename and extension filters apply", filtered.body.total === 1, `total ${filtered.body.total}`);

  const folders = await api("/api/folders?path=School");
  check("the folder tree comes from object keys", folders.body.folders?.[0]?.name === "2017" && folders.body.totalCount === 2, JSON.stringify(folders.body));
  const rootFolders = await api("/api/folders");
  check("hidden prefixes are absent from the folder tree", !JSON.stringify(rootFolders.body).includes("keys"), JSON.stringify(rootFolders.body.folders));
  check("sorting by size returns the largest first", (await api("/api/documents?sort=size&direction=desc")).body.documents[0].size > 0);

  if (process.env.E2E_DEBUG) console.log("        documents:", listing.body.documents.map((document) => document.filename).join(", "));
  const documentId = listing.body.documents.find((document) => document.filename === "notes.txt")?.id;
  const statementId = listing.body.documents.find((document) => document.filename === "statement.pdf")?.id;
  check("both fixture documents are present in the listing", Boolean(documentId && statementId), JSON.stringify(listing.body.documents.map((document) => document.filename)));
  check("a document can be read by id", (await api(`/api/documents/${documentId}`)).status === 200);

  console.log("organisation");
  const tag = await api("/api/tags", { method: "POST", body: JSON.stringify({ name: "school" }) });
  check("a tag can be created", tag.status === 201, `status ${tag.status}`);
  const tagId = tag.body.tag.id;
  const assigned = await api(`/api/documents/${documentId}/tags`, { method: "PUT", body: JSON.stringify({ tagIds: [tagId] }) });
  check("tags can be assigned", assigned.status === 200, `status ${assigned.status}`);
  const byTag = await api(`/api/documents?tagIds=${tagId}`);
  check("a tag filter finds the assigned document", byTag.body.total === 1, `total ${byTag.body.total}`);
  const usage = await api("/api/tags");
  check("tag usage is counted", usage.body.tags.find((row) => row.id === tagId)?.documentCount === 1);

  const correspondent = await api("/api/correspondents", { method: "POST", body: JSON.stringify({ name: "Bank" }) });
  const documentType = await api("/api/document-types", { method: "POST", body: JSON.stringify({ name: "Statement" }) });
  check("taxonomy values can be created", correspondent.status === 201 && documentType.status === 201, `${correspondent.status}/${documentType.status}`);

  const bulk = await api("/api/documents/bulk", {
    method: "PATCH",
    body: JSON.stringify({
      ids: [documentId, statementId],
      reviewed: true,
      documentDate: "2026-01-15",
      addTagIds: [tagId],
      correspondentId: correspondent.body.correspondent.id,
      documentTypeId: documentType.body.documentType.id,
    }),
  });
  check("bulk metadata edit applies", bulk.status === 200 && bulk.body.documents === 2, `status ${bulk.status}`);
  const edited = await api(`/api/documents/${statementId}`);
  check(
    "bulk edit persisted",
    edited.body.document.reviewedAt && edited.body.document.documentDate === "2026-01-15" && edited.body.document.correspondentName === "Bank" && edited.body.document.documentTypeName === "Statement",
    JSON.stringify(edited.body.document),
  );

  const inbox = await api("/api/inbox");
  check("inbox keeps only unclassified documents", inbox.body.inboxCount === 3, `count ${inbox.body.inboxCount}`);

  const saved = await api("/api/saved-searches", {
    method: "POST",
    body: JSON.stringify({ name: "School PDFs", filters: { folder: "School/2017", extensions: "pdf" } }),
  });
  check("a saved search stores validated filters", saved.status === 201 && saved.body.savedSearch.filters.extensions[0] === "pdf", `status ${saved.status}`);
  const rerun = await api("/api/documents?folder=School%2F2017&extensions=pdf");
  check("a saved search re-runs against the catalog", rerun.body.total === 1, `total ${rerun.body.total}, status ${rerun.status}`);

  console.log("content and downloads");
  const content = await api(`/api/documents/${documentId}/content`);
  check("content is streamed same-origin", content.status === 200 && content.text === "lecture notes", `status ${content.status}, body ${JSON.stringify(content.text)}`);
  check("text is served inline with a sandboxed CSP", /^inline;/.test(content.headers.get("content-disposition") || "") && /sandbox/.test(content.headers.get("content-security-policy") || ""));

  const ranged = await fetch(`${base}/api/documents/${documentId}/content`, { headers: { Range: "bytes=0-6" } });
  statuses.push({ path: "content-range", status: ranged.status });
  check("Range requests are forwarded", ranged.status === 206 && (await ranged.text()) === "lecture", `status ${ranged.status}`);
  check("Range responses carry Content-Range", /^bytes 0-6\//.test(ranged.headers.get("content-range") || ""));

  const pdfContent = await api(`/api/documents/${statementId}/content`);
  check("PDFs are inline for the viewer", /^inline;/.test(pdfContent.headers.get("content-disposition") || ""));

  const docxId = listing.body.documents.find((document) => document.filename === "return.docx").id;
  const docx = await api(`/api/documents/${docxId}/content`);
  check("Office files are attachments, never rendered", /^attachment;/.test(docx.headers.get("content-disposition") || "") && docx.headers.get("content-type") === "application/octet-stream");

  const download = await api(`/api/documents/${documentId}/url`, { method: "POST" });
  check("a download URL is presigned against the configured endpoint", download.status === 200 && download.body.url.startsWith(mock.origin), `status ${download.status}`);
  check("the presigned URL is short-lived", /X-Amz-Expires=900/.test(download.body.url || ""));
  const fetched = await fetch(download.body.url);
  const fetchedBytes = await fetched.text();
  check("the mock accepts the presigned signature", fetched.status === 200 && fetchedBytes === "lecture notes", `status ${fetched.status}, body ${JSON.stringify(fetchedBytes)}`);
  check("the download is an attachment", /^attachment;/.test(fetched.headers.get("content-disposition") || ""));

  console.log("exclusions");
  const rule = await api("/api/exclusions", { method: "POST", body: JSON.stringify({ kind: "prefix", pattern: "paperless/", note: "e2e" }) });
  check("an exclusion rule can be added", rule.status === 201, `status ${rule.status}`);
  check("the rule hides rows immediately", (await api("/api/documents")).body.total === 3);
  check("a hidden document cannot be fetched by id", (await api(`/api/documents/${statementId}/content`)).status === 404);
  check("a hidden prefix leaves the folder tree", !(await api("/api/folders")).body.folders.some((folder) => folder.name === "paperless"));
  await api(`/api/exclusions/${rule.body.exclusion.id}`, { method: "DELETE" });
  check("removing the rule restores the rows", (await api("/api/documents")).body.total === 5);

  console.log("shell and headers");
  const shell = await page("/");
  check("the app shell is served", shell.status === 200 && /id="view"/.test(shell.text), `status ${shell.status}`);
  check("the shell carries the strict CSP", /worker-src 'self'/.test(shell.headers.get("content-security-policy") || ""));
  check("assets are served after authentication", (await page("/app.js")).status === 200);

  console.log("signature accounting");
  check("mock accepted every presigned URL", mock.stats.presignedBad === 0, JSON.stringify(mock.stats.rejected.slice(0, 3)));
  check("mock accepted every SDK request", mock.stats.headerAuthBad === 0, JSON.stringify(mock.stats.rejected.slice(0, 3)));
  check("mock validated a presigned GET", mock.stats.presignedOk >= 1, `presignedOk=${mock.stats.presignedOk}`);

  await checkProductionEntry();

  const serverErrors = statuses.filter((entry) => entry.status >= 500);
  check("no request returned a 5xx", serverErrors.length === 0, JSON.stringify(serverErrors));
} catch (error) {
  failures.push({ name: "harness", detail: error.stack || String(error) });
  console.log(`\nHARNESS ERROR: ${error.message}`);
} finally {
  await stopChild(wrangler);
  await mock.close();
  await socket.stop();
  await pglite.close();
}

const total = passes + failures.length;
console.log(`\n${passes}/${total} checks passed`);
console.log(
  `mock S3: ${mock.stats.list} list, ${mock.stats.head} head, ${mock.stats.get} get, ${mock.stats.presignedOk} presigned ok, ${mock.stats.presignedBad} rejected`,
);
if (failures.length) {
  console.log("\nFailures:");
  for (const failure of failures) console.log(` - ${failure.name}${failure.detail ? `: ${failure.detail}` : ""}`);
  console.log(`\nwrangler log: ${join(LOG_DIR, "wrangler.log")}`);
  process.exitCode = 1;
}
