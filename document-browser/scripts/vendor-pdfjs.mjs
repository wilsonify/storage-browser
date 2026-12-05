// Vendors the pinned PDF.js viewer build into public/vendor/pdfjs.
//
// The browser must not depend on a third-party CDN, and the deployed Worker must
// serve exactly the reviewed bytes. The manifest records the package version and
// a SHA-256 for each copied file; test/vendor.test.mjs re-hashes them so an
// accidental edit is caught.

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourceRoot = join(root, "node_modules", "pdfjs-dist");
const targetRoot = join(root, "public", "vendor", "pdfjs");

const pkgFile = join(sourceRoot, "package.json");
if (!existsSync(pkgFile)) {
  console.error("vendor:pdfjs: pdfjs-dist is not installed. Run `npm install` first.");
  process.exit(1);
}

const pdfjsVersion = JSON.parse(readFileSync(pkgFile, "utf8")).version;

const FILES = [
  { from: "build/pdf.min.mjs", to: "pdf.min.mjs" },
  { from: "build/pdf.worker.min.mjs", to: "pdf.worker.min.mjs" },
  { from: "LICENSE", to: "LICENSE" },
];

mkdirSync(targetRoot, { recursive: true });

const files = {};
for (const file of FILES) {
  const source = join(sourceRoot, file.from);
  if (!existsSync(source)) {
    console.error(`vendor:pdfjs: missing ${file.from} in pdfjs-dist@${pdfjsVersion}`);
    process.exit(1);
  }
  const target = join(targetRoot, file.to);
  copyFileSync(source, target);
  const bytes = readFileSync(target);
  files[file.to] = { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
}

writeFileSync(
  join(targetRoot, "manifest.json"),
  `${JSON.stringify({ package: "pdfjs-dist", version: pdfjsVersion, files }, null, 2)}\n`,
);

console.log(`vendor:pdfjs: copied pdfjs-dist@${pdfjsVersion} into ${relative(root, targetRoot)}`);
for (const [name, meta] of Object.entries(files)) console.log(`  ${name}  ${meta.bytes} bytes  sha256:${meta.sha256.slice(0, 16)}…`);
