import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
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
  assert.equal(production.name, "audio-browser");
  assert.equal(production.compatibility_flags.includes("nodejs_compat"), true);
  assert.equal(production.compatibility_date, "2025-09-24");
});

test("static assets are confined to public/ and reach the Worker first", () => {
  assert.deepEqual(production.assets, { directory: "./public", binding: "ASSETS", run_worker_first: true });
  assert.deepEqual(readdirSync(join(root, "public")).sort(), ["player-state.mjs", "player.js", "playlist.js", "styles.css"]);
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
  assert.match(devEntry, /X-Audio-Browser-Auth/);
  assert.match(devEntry, /421/);
});

test("the source contains no write operation against S3", () => {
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
  assert.ok(sources.length >= 7, "the source tree was found");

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

test("the SDK presigner is not a dependency anywhere", () => {
  const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal("@aws-sdk/s3-request-presigner" in packageJson.dependencies, false);
  assert.equal("@aws-sdk/s3-request-presigner" in packageJson.devDependencies, false);

  const importers = walk("src")
    .filter((path) => path.endsWith(".mjs"))
    .filter((path) => readFileSync(join(root, path), "utf8").includes("@aws-sdk/s3-request-presigner"));
  assert.deepEqual(importers, [], "signing stays in the WebCrypto presigner");
  assert.equal("@smithy/signature-v4" in packageJson.devDependencies, true, "the reference signer is test-only");
});

test("the authentication module is byte-identical to the s3-browser original", () => {
  const ours = readFileSync(join(root, "src/auth.mjs"));
  const original = readFileSync(join(root, "..", "s3-browser", "cloudflare", "auth.mjs"));
  assert.ok(ours.equals(original), "src/auth.mjs must be an untouched copy, never an edited one");
});

test("deployment stays a keep-vars wrangler deploy with no Sites wiring", () => {
  const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(packageJson.scripts.deploy, "wrangler deploy --keep-vars");

  for (const relative of ["sites.json", "deploy.json", "sites.config.json", ".freebuff/project-id"]) {
    assert.equal(existsSync(join(root, relative)), false, `${relative} must not exist`);
  }

  const example = readFileSync(join(root, "wrangler.example.jsonc"), "utf8");
  assert.equal(/sites/i.test(example), false, "the deploy config must not mention Sites");
  assert.ok(example.includes('"name": "audio-browser"'));
});

test("the audio source never asks S3 for audio bytes", () => {
  // Streaming is the point: the browser fetches ranges from S3 with a signed
  // URL, so no source file may hold a GetObject call.
  const sources = walk("src").filter((path) => path.endsWith(".mjs"));
  for (const path of sources) {
    const contents = readFileSync(join(root, path), "utf8");
    assert.equal(contents.includes("GetObjectCommand"), false, `${path} must not fetch object bytes`);
  }
});

test("the only object body read is the bounded playlist text read", () => {
  // A playlist is small text, and even that read is capped and cancelled while
  // streaming. No other module may read an object body; in particular the
  // audio path has no body-reading helper at all.
  const sources = walk("src").filter((path) => path.endsWith(".mjs"));
  const bodyReaders = sources.filter((path) => readFileSync(join(root, path), "utf8").includes("readBoundedBody"));
  assert.deepEqual(bodyReaders, ["src/s3.mjs"], "only the S3 adapter reads an object body");

  const s3 = readFileSync(join(root, "src/s3.mjs"), "utf8");
  assert.match(s3, /MAX_PLAYLIST_BYTES = 65536/);
  assert.match(s3, /Range: `bytes=0-\$\{MAX_PLAYLIST_BYTES\}`/);
  assert.match(s3, /readBoundedBody\(response, MAX_PLAYLIST_BYTES\)/);
  assert.match(s3, /reader\.cancel\(\)/);

  const format = readFileSync(join(root, "src/playlist-format.mjs"), "utf8");
  assert.match(format, /MAX_PLAYLIST_ENTRIES = 500/);
  assert.match(format, /MAX_KEY_BYTES/);
});

test("the playlist format is a pure module reusable outside the Worker", () => {
  const format = readFileSync(join(root, "src/playlist-format.mjs"), "utf8");
  for (const forbidden of ["@aws-sdk", "./s3.mjs", "./worker.mjs", "env.ASSETS", "fetch("]) {
    assert.equal(format.includes(forbidden), false, `playlist-format.mjs must not depend on ${forbidden}`);
  }
  assert.match(format, /from "\.\/keys\.mjs"/);
  assert.match(format, /from "\.\/names\.mjs"/);
});

test("playlist root entries are configured by a string var with a safe default", () => {
  assert.equal(typeof production.vars.PLAYLIST_ROOT_PREFIX, "string");
  assert.equal(production.vars.PLAYLIST_ROOT_PREFIX, "music/");
  assert.equal(development.vars.PLAYLIST_ROOT_PREFIX, "music/");
});
