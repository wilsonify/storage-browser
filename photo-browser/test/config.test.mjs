import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function readJsonc(relativePath) {
  const raw = readFileSync(join(root, relativePath), "utf8");
  const withoutComments = raw
    .split("\n")
    .filter((line) => !/^\s*\/\//.test(line))
    .join("\n");
  return JSON.parse(withoutComments);
}

function walk(relativeDirectory) {
  const files = [];
  for (const entry of readdirSync(join(root, relativeDirectory), { withFileTypes: true })) {
    const relative = `${relativeDirectory}/${entry.name}`;
    if (entry.isDirectory()) files.push(...walk(relative));
    else files.push(relative);
  }
  return files;
}

const production = readJsonc("wrangler.example.jsonc");
const development = readJsonc("wrangler.dev.example.jsonc");

test("the production config points at the authenticated entry", () => {
  assert.equal(production.main, "./src/worker.mjs");
  assert.notEqual(production.main, "./src/dev-entry.mjs");
  assert.equal(production.name, "photo-browser");
  assert.equal(production.compatibility_flags.includes("nodejs_compat"), true);
  assert.equal(production.compatibility_date, "2025-09-24");
});

test("static assets are confined to public/ and reach the Worker first", () => {
  assert.deepEqual(production.assets, { directory: "./public", binding: "ASSETS", run_worker_first: true });
  assert.deepEqual(readdirSync(join(root, "public")).sort(), ["styles.css", "viewer.js"]);
});

test("every Worker variable is a string", () => {
  for (const [name, value] of Object.entries(production.vars)) {
    assert.equal(typeof value, "string", `${name} must be a string var`);
  }
  for (const [name, value] of Object.entries(development.vars)) {
    assert.equal(typeof value, "string", `${name} must be a string var`);
  }
});

test("no extra Cloudflare services are configured", () => {
  const forbidden = [
    "kv_namespaces",
    "d1_databases",
    "r2_buckets",
    "durable_objects",
    "queues",
    "vectorize",
    "hyperdrive",
    "services",
    "analytics_engine_datasets",
  ];
  for (const config of [production, development]) {
    for (const key of forbidden) {
      assert.equal(key in config, false, `${key} must not be configured`);
    }
  }
});

test("the development config uses the separate development entry", () => {
  assert.equal(development.main, "./src/dev-entry.mjs");
  assert.equal(development.dev.ip, "127.0.0.1", "the development server is loopback-only");
});

test("the production entry keeps the fail-closed authenticator", () => {
  const worker = readFileSync(join(root, "src/worker.mjs"), "utf8");
  const auth = readFileSync(join(root, "src/auth.mjs"), "utf8");

  assert.match(worker, /import \{ authenticate as verifyAccessToken \} from "\.\/auth\.mjs";/);
  assert.match(worker, /authenticate: authenticateCaller = verifyAccessToken/);
  assert.equal(worker.includes("dev-entry"), false, "the production entry must not import the development entry");
  assert.equal(auth.includes("DISABLE_AUTH"), false, "the auth module has no bypass switch");
  assert.equal(auth.includes("process.env"), false);
});

test("the development entry is loopback-only and marks its responses", () => {
  const devEntry = readFileSync(join(root, "src/dev-entry.mjs"), "utf8");
  assert.match(devEntry, /isLoopbackHost/);
  assert.match(devEntry, /X-Photo-Browser-Auth/);
  assert.match(devEntry, /421/);
});

test("Phase 1 source contains no write operation against S3", () => {
  const forbidden = [
    "PutObjectCommand",
    "CopyObjectCommand",
    "DeleteObjectCommand",
    "DeleteObjectsCommand",
    ".putObject(",
    "copyObject",
    "deleteObject",
    "uploadObject",
  ];
  const sources = walk("src").filter((path) => path.endsWith(".mjs"));
  assert.ok(sources.length >= 8, "the source tree was found");

  for (const path of sources) {
    const contents = readFileSync(join(root, path), "utf8");
    for (const token of forbidden) {
      assert.equal(contents.includes(token), false, `${path} must not contain ${token}`);
    }
  }
});

test("runtime dependencies stay minimal", () => {
  const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(packageJson.dependencies), ["@aws-sdk/client-s3"]);
  assert.equal(packageJson.engines.node, ">=22.8.0");
  assert.match(packageJson.scripts.verify, /check:syntax/);
  assert.match(packageJson.scripts.verify, /test:coverage/);
  assert.match(packageJson.scripts.verify, /check:deploy/);
});

test("the copied authentication module keeps its provenance note", () => {
  const auth = readFileSync(join(root, "src/auth.mjs"), "utf8");
  assert.match(auth, /Copied verbatim from s3-browser\/cloudflare\/auth\.mjs/);
});

test("the SDK presigner stays in the development benchmark", () => {
  const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal("@aws-sdk/s3-request-presigner" in packageJson.dependencies, false, "it is not a runtime dependency");
  assert.equal("@aws-sdk/s3-request-presigner" in packageJson.devDependencies, true);

  const importers = walk("src")
    .filter((path) => path.endsWith(".mjs"))
    .filter((path) => readFileSync(join(root, path), "utf8").includes("@aws-sdk/s3-request-presigner"));
  assert.deepEqual(importers, ["src/bench-entry.mjs"], "only the benchmark may import the SDK presigner");

  const devEntry = readFileSync(join(root, "src/dev-entry.mjs"), "utf8");
  assert.match(devEntry, /from "\.\/bench-entry\.mjs"/);
  assert.equal(production.main, "./src/worker.mjs");
});
