// Bundles the Worker exactly as `wrangler deploy` would, without deploying.
//
// This is the only automated check that the Worker, the vendored assets and the
// AWS SDK dependency build for workerd. It also fails when development-only
// modules reach the production bundle.

import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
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

if (hasLocalConfig && /"id"\s*:\s*"00000000-0000-0000-0000-000000000000"/.test(readFileSync(localConfig, "utf8"))) {
  console.warn(
    "check:deploy: WARNING the Hyperdrive id is the placeholder: a deploy would serve 503 database_not_configured on every API route. Create the config and paste its id first.",
  );
}

const wranglerEntry = join(root, "node_modules", "wrangler", "bin", "wrangler.js");

const child = spawn(
  process.execPath,
  [wranglerEntry, "deploy", "--dry-run", "--outdir", ".wrangler/verify", "--config", hasLocalConfig ? localConfig : exampleConfig],
  { cwd: root, stdio: "inherit" },
);

child.on("error", (error) => {
  console.error(`check:deploy: could not run wrangler: ${error.message}`);
  process.exit(1);
});

child.on("close", (code) => {
  if (code !== 0) process.exit(code ?? 1);

  const bundlePath = join(root, ".wrangler", "verify", "worker.js");
  if (!existsSync(bundlePath)) {
    console.error("check:deploy: wrangler did not write .wrangler/verify/worker.js");
    process.exit(1);
  }

  const source = readFileSync(bundlePath, "utf8");
  const leaked = ["dev-entry.mjs", "mock-s3.mjs", "scripts/e2e.mjs", "hyperdrive-harness.mjs"].filter((marker) => source.includes(marker));
  if (leaked.length) {
    console.error(`check:deploy: development-only code reached the production bundle: ${leaked.join(", ")}`);
    process.exit(1);
  }

  // Cutover gate 5: the production path must not speak D1. The source scan also
  // catches a file the bundler tree-shook out, which the bundle alone would hide.
  const d1Markers = ["d1_databases", "D1Database"];
  const d1InBundle = d1Markers.filter((marker) => source.includes(marker));
  const d1InSource = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else if (entry.name.endsWith(".mjs")) {
        const text = readFileSync(fullPath, "utf8");
        if (/\.prepare\s*\(|D1Database|d1_databases/.test(text)) d1InSource.push(fullPath);
      }
    }
  };
  walk(join(root, "src"));
  if (d1InBundle.length || d1InSource.length) {
    console.error(`check:deploy: D1 usage found (bundle: ${d1InBundle.join(", ") || "none"}; source: ${d1InSource.join(", ") || "none"})`);
    process.exit(1);
  }

  for (const asset of ["index.html", "app.js", "styles.css", "vendor/pdfjs/pdf.min.mjs"]) {
    if (!existsSync(join(root, "public", asset))) {
      console.error(`check:deploy: missing public asset ${asset}; run \`npm run vendor:pdfjs\` if it is a vendored file`);
      process.exit(1);
    }
  }

  console.log(
    `check:deploy: bundle ${Buffer.byteLength(source)} bytes (${gzipSync(source).length} bytes gzip); development harness excluded`,
  );
  process.exit(0);
});
