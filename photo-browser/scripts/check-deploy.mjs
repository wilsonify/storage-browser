// Bundles the Worker exactly as `wrangler deploy` would, without deploying.
//
// This is the only automated check that the Worker and its dependencies build
// for workerd. It prints the script size; the asset list is verified by
// test/config.test.mjs (assets.directory is ./public and holds two files).

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const localConfig = join(root, "wrangler.jsonc");
const exampleConfig = join(root, "wrangler.example.jsonc");

const hasLocalConfig = existsSync(localConfig);
console.log(
  hasLocalConfig
    ? "check:deploy: validating the local wrangler.jsonc."
    : "check:deploy: wrangler.jsonc not found; validating the committed wrangler.example.jsonc.",
);

// Invoke the CLI entry with Node directly: no shell wrapper, identical behaviour
// on Windows and POSIX.
const wranglerEntry = join(root, "node_modules", "wrangler", "bin", "wrangler.js");

const child = spawn(
  process.execPath,
  [
    wranglerEntry,
    "deploy",
    "--dry-run",
    "--outdir",
    ".wrangler/verify",
    "--config",
    hasLocalConfig ? localConfig : exampleConfig,
  ],
  { cwd: root, stdio: "inherit" },
);

child.on("error", (error) => {
  console.error(`check:deploy: could not run wrangler: ${error.message}`);
  process.exit(1);
});

child.on("close", (code) => {
  if (code !== 0) {
    process.exit(code ?? 1);
  }

  // The emitted bundle is the only proof of what a deploy would upload, so the
  // development harness and its test-only dependency are rejected here rather
  // than trusted to stay out of the import graph.
  const bundlePath = join(root, ".wrangler", "verify", "worker.js");
  if (!existsSync(bundlePath)) {
    console.error("check:deploy: wrangler did not write .wrangler/verify/worker.js");
    process.exit(1);
  }

  const source = readFileSync(bundlePath, "utf8");
  const leaked = ["@aws-sdk/s3-request-presigner", "bench-entry.mjs", "dev-entry.mjs"].filter((marker) =>
    source.includes(marker),
  );
  if (leaked.length) {
    console.error(`check:deploy: development-only code reached the production bundle: ${leaked.join(", ")}`);
    process.exit(1);
  }

  console.log(
    `check:deploy: bundle ${Buffer.byteLength(source)} bytes (${gzipSync(source).length} bytes gzip); development harness excluded`,
  );
  process.exit(0);
});
