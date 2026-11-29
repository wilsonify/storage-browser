// Bundles the Worker exactly as `wrangler deploy` would, without deploying.
//
// This is the only automated check that the Worker and its dependencies build
// for workerd. It prints the script size; the asset list is verified by
// test/config.test.mjs (assets.directory is ./public and holds two files).

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
  process.exit(code ?? 1);
});
