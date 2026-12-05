// Parses every JavaScript file in the project without running it.
//
// `node --check` is used as a child process so a parse error is reported the way
// Node itself would report it. Browser scripts under public/ are included
// because several of them are loadable by no test.

import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set(["node_modules", ".wrangler", "coverage", ".git", "vendor"]);
const CHECKED_EXTENSIONS = new Set([".mjs", ".js"]);

function walk(directory, files = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(fullPath, files);
      continue;
    }
    if (entry.isFile() && CHECKED_EXTENSIONS.has(extname(entry.name))) files.push(fullPath);
  }
  return files;
}

let failures = 0;
const files = walk(root);

for (const file of files) {
  const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf-8" });
  if (result.status !== 0) {
    failures += 1;
    console.error(`syntax error: ${relative(root, file)}`);
    console.error((result.stderr || result.stdout || "").trim());
  }
}

if (failures > 0) {
  console.error(`\nSyntax check failed: ${failures} problem(s).`);
  process.exit(1);
}

console.log(`Syntax OK: ${files.length} file(s) parsed.`);
