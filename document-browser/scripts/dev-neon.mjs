// `npm run dev:neon`: wrangler dev against the Neon branch linked by the CLI.
//
// `npm run dev` stays the offline PGlite workflow. This command reads the direct
// Neon URL from .env or .env.local, writes a gitignored wrangler config whose Hyperdrive
// `localConnectionString` is that URL, and starts the loopback-only development
// entry. Hyperdrive is not involved locally: the Worker talks to Neon directly,
// exactly as the deployed Worker does through Hyperdrive. The URL is never
// printed.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadLocalEnv, requireDirectDatabaseUrl } from "./lib/env.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const source = [join(ROOT, "wrangler.dev.jsonc"), join(ROOT, "wrangler.dev.example.jsonc")].find((file) =>
  existsSync(file),
);
if (!source) {
  console.error("dev:neon: wrangler.dev.jsonc and wrangler.dev.example.jsonc are both missing.");
  process.exit(1);
}

loadLocalEnv(ROOT);
let url;
try {
  url = new URL(requireDirectDatabaseUrl());
} catch (error) {
  console.error(`dev:neon: ${error.message}`);
  process.exit(2);
}
// Cloudflare's local Hyperdrive connection requires an explicit TLS mode.
if (!url.searchParams.has("sslmode")) url.searchParams.set("sslmode", "require");

// The generated config lives in .wrangler/, so every relative path in it would
// resolve against that directory. Make the entry point and assets absolute.
function replaceOnce(text, pattern, value, label) {
  const next = text.replace(pattern, value);
  if (next === text) {
    console.error(`dev:neon: could not find ${label} in the wrangler dev config.`);
    process.exit(1);
  }
  return next;
}

let patched = readFileSync(source, "utf8");
patched = replaceOnce(
  patched,
  /("main"\s*:\s*)"[^"]*"/,
  `$1${JSON.stringify(join(ROOT, "src", "dev-entry.mjs"))}`,
  "main",
);
patched = replaceOnce(
  patched,
  /("directory"\s*:\s*)"[^"]*"/,
  `$1${JSON.stringify(join(ROOT, "public"))}`,
  "assets.directory",
);
patched = replaceOnce(
  patched,
  /("localConnectionString"\s*:\s*)"[^"]*"/,
  `$1${JSON.stringify(url.toString())}`,
  "localConnectionString",
);

mkdirSync(join(ROOT, ".wrangler"), { recursive: true });
const configPath = join(ROOT, ".wrangler", "neon-dev.jsonc");
writeFileSync(configPath, patched);

const wrangler = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
console.log("dev:neon: starting wrangler dev against the linked Neon branch (connection details stay in .wrangler/neon-dev.jsonc)");
const child = spawn(process.execPath, [wrangler, "dev", "--local", "--config", configPath], {
  cwd: ROOT,
  stdio: "inherit",
});

child.on("error", (error) => {
  console.error(`dev:neon: could not start wrangler: ${error.message}`);
  process.exit(1);
});
child.on("exit", (code) => process.exit(code ?? 0));

const stop = () => {
  if (child.exitCode === null) child.kill("SIGTERM");
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
