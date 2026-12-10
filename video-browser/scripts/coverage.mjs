// Runs the suite with the repository's coverage gate: lines, branches and
// functions each at 80% over everything the Worker executes.
//
// The measured scope and the exclusions are printed on every run, so a
// percentage is never read without knowing what it left out.

import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const INCLUDED = ["src/**/*.mjs"];

const EXCLUDED = [
  "src/dev-entry.mjs - local development harness, never deployed by wrangler.example.jsonc",
  "public/player.js - browser-only progressive enhancement, parsed by check:syntax but not loadable by Node",
  "public/player-state.mjs - imported by player.js, covered by test/player-state.test.mjs outside this scope",
  "test/**, scripts/** - test and tooling code",
  "node_modules, .wrangler, coverage - generated or vendored",
];

const output = join(root, "coverage", "lcov.info");
mkdirSync(dirname(output), { recursive: true });

console.log("Coverage scope:");
for (const pattern of INCLUDED) console.log(`  include ${pattern}`);
console.log("Not measured (reported, not hidden):");
for (const reason of EXCLUDED) console.log(`  exclude ${reason}`);
console.log("Thresholds: lines 80, branches 80, functions 80\n");

const args = [
  "--test",
  "--experimental-test-coverage",
  "--test-coverage-lines=80",
  "--test-coverage-branches=80",
  "--test-coverage-functions=80",
  ...INCLUDED.flatMap((pattern) => ["--test-coverage-include", pattern]),
  "--test-reporter=spec",
  "--test-reporter-destination=stdout",
  "--test-reporter=lcov",
  "--test-reporter-destination=coverage/lcov.info",
];

const child = spawn(process.execPath, args, { cwd: root, stdio: "inherit" });

child.on("error", (error) => {
  console.error(`coverage: failed to start the test runner: ${error.message}`);
  process.exit(1);
});

child.on("close", (code) => {
  if (code === 0) console.log(`\nlcov written to ${output}`);
  process.exit(code ?? 1);
});
