// `npm run dev`: start the local PostgreSQL, then wrangler dev.
//
// The Worker is started as a child with inherited stdio, so wrangler's own
// reload and log output stay visible. Ctrl+C stops both.
//
// If you prefer two terminals, `npm run dev:db` and `npx wrangler dev --local
// --config wrangler.dev.jsonc` are exactly the same steps.

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { startDevDatabase } from "./dev-db.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const WRANGLER = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");

const database = await startDevDatabase({ reset: process.argv.includes("--reset") });
console.log(`dev: PostgreSQL on ${database.url}`);

const child = spawn(process.execPath, [WRANGLER, "dev", "--local", "--config", "wrangler.dev.jsonc"], {
  cwd: ROOT,
  stdio: "inherit",
});

let stopping = false;
async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  if (child.exitCode === null) child.kill("SIGTERM");
  await database.close();
  process.exit(code);
}

child.on("exit", (code) => stop(code ?? 0));
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
