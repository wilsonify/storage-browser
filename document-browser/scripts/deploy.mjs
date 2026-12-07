// `npm run deploy`, with the one check that matters before the first deploy:
// a placeholder Hyperdrive id would publish a Worker whose every API route
// returns 503 database_not_configured. It deploys exactly what `wrangler deploy`
// would, and nothing else.

import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const config = "wrangler.jsonc";
if (!existsSync(config)) {
  console.error("deploy: wrangler.jsonc is missing; copy wrangler.example.jsonc and fill it in.");
  process.exit(1);
}

const text = readFileSync(config, "utf8");
if (/"id"\s*:\s*"00000000-0000-0000-0000-000000000000"/.test(text)) {
  console.error(
    "deploy: the Hyperdrive id is still the placeholder.\n" +
      '  npx wrangler hyperdrive create document-browser --connection-string="<Neon direct URL>"\n' +
      "then paste the returned id into the hyperdrive block of wrangler.jsonc.",
  );
  process.exit(1);
}

const result = spawnSync("npx", ["wrangler", "deploy", "--config", config], {
  stdio: "inherit",
  // npx is a .cmd shim on Windows; a shell resolves it.
  shell: process.platform === "win32",
});
process.exit(result.status ?? 1);
