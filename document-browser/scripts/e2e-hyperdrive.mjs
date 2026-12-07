// The mandatory pre-cutover gate: real workerd, real Hyperdrive, real Neon.
//
//   HYPERDRIVE_ID=… E2E_TOKEN=… TEST_DATABASE_URL=… npm run test:e2e:hyperdrive
//   … npm run test:e2e:hyperdrive -- --cold-start
//
// `wrangler dev --remote` runs test/hyperdrive-harness.mjs on Cloudflare's edge,
// so the connection goes Worker → Hyperdrive → Neon with real TLS and pooling.
// The harness runs the production src/db.mjs adapter: two transactions (one
// committed, one rolled back), identity sequences, and a schema it creates and
// drops.
//
// HYPERDRIVE_ID must be a Hyperdrive config that already points at the Neon test
// branch. TEST_DATABASE_URL is read only to count sessions from the operator's
// side and prove they do not accumulate. `--cold-start` waits six minutes, then
// samples three requests and fails over two seconds.
//
// The script exits 2, with instructions, when a precondition is missing: a gate
// that silently skips is worse than no gate.

import { spawn } from "node:child_process";
import { mkdirSync, openSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const WRANGLER = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const CONFIG = join(ROOT, ".wrangler", "hyperdrive-e2e.jsonc");
const LOG_DIR = join(ROOT, ".wrangler", "e2e");

const hyperdriveId = process.env.HYPERDRIVE_ID;
const token = process.env.E2E_TOKEN;
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const coldStart = process.argv.includes("--cold-start");

if (!hyperdriveId || !token || !testDatabaseUrl) {
  console.error(
    [
      "test:e2e:hyperdrive needs a real Hyperdrive config and a Neon test branch:",
      "  HYPERDRIVE_ID        id from `wrangler hyperdrive create` (origin = Neon test branch)",
      "  E2E_TOKEN            any long random string; it only guards the harness routes",
      "  TEST_DATABASE_URL    direct URL of the same branch, for the session-count check",
      "",
      "Without them this gate cannot run, and it refuses to pass. The cutover runbook",
      "in docs/document-browser/OPERATIONS.md lists the full sequence.",
    ].join("\n"),
  );
  process.exit(2);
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
      const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return;
    } catch {
      /* not listening yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("wrangler dev --remote did not become ready");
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
function check(name, condition, detail = "") {
  console.log(`  ${condition ? "PASS" : "FAIL"}  ${name}${detail && !condition ? `\n        ${detail}` : ""}`);
  if (!condition) failures.push(name);
}

mkdirSync(LOG_DIR, { recursive: true });
writeFileSync(
  CONFIG,
  `${JSON.stringify(
    {
      name: "document-browser-hyperdrive-e2e",
      main: join(ROOT, "test", "hyperdrive-harness.mjs"),
      compatibility_date: "2025-09-24",
      compatibility_flags: ["nodejs_compat"],
      hyperdrive: [{ binding: "HYPERDRIVE", id: hyperdriveId }],
      vars: { E2E_TOKEN: token },
      observability: { enabled: false },
    },
    null,
    2,
  )}\n`,
);

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const logFd = openSync(join(LOG_DIR, "wrangler-hyperdrive.log"), "w");

const wrangler = spawn(
  process.execPath,
  [WRANGLER, "dev", "--remote", "--config", CONFIG, "--port", String(port), "--ip", "127.0.0.1"],
  { cwd: ROOT, stdio: ["ignore", logFd, logFd] },
);

const call = async (path, options = {}) => {
  const started = performance.now();
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) },
  });
  return { status: response.status, body: await response.json().catch(() => null), ms: Math.round(performance.now() - started) };
};

let admin = null;
try {
  await waitForHealth(base, wrangler);
  console.log(`\nHyperdrive e2e: worker ${base} → config ${hyperdriveId}\n`);

  const scenario = await call("/scenario", { method: "POST" });
  check("the harness answers through Hyperdrive", scenario.status === 200, JSON.stringify(scenario.body));
  check("the committed transaction wrote both rows", JSON.stringify(scenario.body?.rows) === JSON.stringify(["a!", "b!"]), JSON.stringify(scenario.body?.rows));
  check("the failed transaction rolled back", scenario.body?.rolledBack === true);
  check("identity sequences start above zero", scenario.body?.identity === true);
  check("the adapter counted its statements", Number(scenario.body?.statements) >= 8, String(scenario.body?.statements));

  admin = new pg.Client({ connectionString: testDatabaseUrl, application_name: "document-browser-e2e-admin" });
  await admin.connect();
  const sessions = async () =>
    Number((await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'document-browser-e2e'")).rows[0].n);

  const burst = async (count, label) => {
    for (let index = 0; index < count; index += 1) {
      const response = await call("/scenario", { method: "POST" });
      if (response.status !== 200) {
        check(`${label} ${index + 1} stays healthy`, false, JSON.stringify({ status: response.status, body: response.body }));
        return false;
      }
    }
    return true;
  };

  const before = await sessions();
  const firstBurstOk = await burst(20, "request");
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const afterFirstBurst = await sessions();
  check("twenty requests keep the origin pool below the cap", firstBurstOk && afterFirstBurst <= 10, `baseline ${before}, after ${afterFirstBurst}`);

  const secondBurstOk = await burst(20, "second request");
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const afterSecondBurst = await sessions();
  check("a second twenty requests reuse the pool", secondBurstOk && afterSecondBurst - afterFirstBurst <= 1, `first burst ${afterFirstBurst}, second burst ${afterSecondBurst}`);
  console.log(`        sessions: baseline ${before}, first burst ${afterFirstBurst}, second burst ${afterSecondBurst}`);

  if (coldStart) {
    console.log("        cold start: waiting six minutes for Neon to suspend…");
    await new Promise((resolve) => setTimeout(resolve, 6 * 60 * 1000));
    const samples = [];
    for (let index = 0; index < 3; index += 1) {
      const sample = await call("/scenario", { method: "POST" });
      samples.push(sample.ms);
      check(`cold sample ${index + 1} succeeds`, sample.status === 200, JSON.stringify(sample.body));
    }
    console.log(`        cold samples (ms): ${samples.join(", ")}`);
    check("cold start stays under two seconds", Math.max(...samples) < 2000, samples.join(", "));
  }
} catch (error) {
  console.error(`\nHARNESS ERROR: ${error.message}`);
  failures.push("harness");
} finally {
  if (admin) await admin.end().catch(() => {});
  await stopChild(wrangler);
  console.log(`\nwrangler log: ${join(LOG_DIR, "wrangler-hyperdrive.log")}`);
}

if (failures.length) {
  console.error(`\nHyperdrive gate failed: ${failures.join(", ")}`);
  process.exitCode = 1;
} else {
  console.log("\nHyperdrive gate passed");
}
