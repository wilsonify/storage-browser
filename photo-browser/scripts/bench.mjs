// Runs the presigning benchmark inside workerd via `wrangler dev`.
//
// Usage: npm run bench:presign
//
// The development config is gitignored; it is created from the example if it is
// missing, because the benchmark only needs the dev entry, not real credentials.

import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const devConfig = join(root, "wrangler.dev.jsonc");
const devExample = join(root, "wrangler.dev.example.jsonc");
const logDir = join(root, ".wrangler");
const logPath = join(logDir, "bench.log");
const port = 8787;
const baseUrl = `http://127.0.0.1:${port}`;
const BUDGET_MS = 3;

// Presigning 48 URLs is the per-page cost this benchmark decides.
const SAMPLE_URL = `${baseUrl}/__bench/presign?n=48&runs=9`;

if (!existsSync(devConfig)) {
  copyFileSync(devExample, devConfig);
  console.log(`bench: created ${devConfig} from the example (gitignored).`);
}

mkdirSync(logDir, { recursive: true });
const logFd = openSync(logPath, "a");

const wranglerEntry = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
const child = spawn(
  process.execPath,
  [wranglerEntry, "dev", "--local", "--config", devConfig, "--port", String(port), "--ip", "127.0.0.1"],
  { cwd: root, stdio: ["ignore", logFd, logFd] },
);

let finished = false;

function stopChild() {
  if (finished) return;
  finished = true;
  if (child.exitCode !== null || child.killed) return;
  if (process.platform === "win32") {
    // PID-targeted, so no other process can be hit.
    spawn(join(process.env.SystemRoot || "C:\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
    });
  } else {
    child.kill("SIGTERM");
  }
}

async function waitForReady(timeoutMs = 90_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (child.exitCode !== null) {
      throw new Error(`wrangler dev exited with code ${child.exitCode}; see ${logPath}`);
    }
    try {
      const response = await fetch(`${baseUrl}/__bench/presign?n=1&runs=1`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error(`wrangler dev did not answer within ${timeoutMs}ms; see ${logPath}`);
}

try {
  await waitForReady();
  const response = await fetch(SAMPLE_URL, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`benchmark endpoint returned ${response.status}`);
  const results = await response.json();

  console.log(`\nworkerd presigning benchmark: ${results.count} URLs, ${results.runs} runs, median of runs\n`);
  for (const [name, stats] of Object.entries(results.implementations)) {
    const verdict = stats.medianMs <= BUDGET_MS ? "within budget" : "OVER budget";
    console.log(
      `  ${name.padEnd(7)} median ${String(stats.medianMs).padStart(6)} ms   min ${String(stats.minMs).padStart(6)} ms   max ${String(stats.maxMs).padStart(6)} ms   ${verdict}`,
    );
  }
  console.log(`\n  budget: ${BUDGET_MS} ms for ${results.count} URLs (30% of the 10 ms Workers Free CPU ceiling)\n`);
} catch (error) {
  console.error(`bench: ${error.message}`);
  process.exitCode = 1;
} finally {
  stopChild();
  setTimeout(() => process.exit(process.exitCode ?? 0), 800);
}
