import test from "node:test";
import assert from "node:assert/strict";

import { contentDisposition, extensionOf, filenameOf, folderOf, isInlineSafe, mimeFor, previewKindFor } from "../src/normalize.mjs";

test("extensions are lowercase, extensionless keys have none", () => {
  assert.equal(extensionOf("a/b/Report.PDF"), "pdf");
  assert.equal(extensionOf("a/.gitignore"), "");
  assert.equal(extensionOf("a/folder/"), "");
  assert.equal(extensionOf("a/archive.tar.gz"), "gz");
  assert.equal(extensionOf("a/weird.!"), "");
  assert.equal(extensionOf(""), "");
});

test("filenames and folders are derived from the key only", () => {
  assert.equal(filenameOf("School/2017/file.pdf"), "file.pdf");
  assert.equal(filenameOf("file.pdf"), "file.pdf");
  assert.equal(folderOf("School/2017/file.pdf"), "School/2017/");
  assert.equal(folderOf("file.pdf"), "");
});

test("MIME types come from the extension", () => {
  assert.equal(mimeFor("a.pdf"), "application/pdf");
  assert.equal(mimeFor("a.DOCX"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.equal(mimeFor("a.unknown"), "application/octet-stream");
  assert.equal(mimeFor("a.unknown", "text/plain"), "text/plain");
});

test("preview kinds separate what the browser can show from what it cannot", () => {
  assert.equal(previewKindFor("application/pdf", "pdf"), "pdf");
  assert.equal(previewKindFor("image/png", "png"), "image");
  assert.equal(previewKindFor("image/svg+xml", "svg"), "unsupported");
  assert.equal(previewKindFor("text/markdown", "md"), "markdown");
  assert.equal(previewKindFor("text/plain", "txt"), "text");
  assert.equal(previewKindFor("application/json", "json"), "text");
  assert.equal(previewKindFor("text/csv", "csv"), "text");
  assert.equal(previewKindFor("application/zip", "zip"), "unsupported");
  assert.equal(previewKindFor("application/msword", "doc"), "unsupported");
});

test("only PDF, raster images and text are served inline", () => {
  assert.equal(isInlineSafe("application/pdf", "pdf"), true);
  assert.equal(isInlineSafe("image/jpeg", "jpg"), true);
  assert.equal(isInlineSafe("text/plain", "txt"), true);
  assert.equal(isInlineSafe("image/svg+xml", "svg"), false);
  assert.equal(isInlineSafe("text/html", "html"), false);
  assert.equal(isInlineSafe("application/zip", "zip"), false);
});

test("Content-Disposition carries a safe ASCII fallback and RFC 5987 name", () => {
  const header = contentDisposition("attachment", 'Rechnung März "final".pdf');
  assert.match(header, /^attachment; filename="Rechnung M_rz _final_.pdf"; filename\*=UTF-8''/);
  assert.match(header, /Rechnung%20M%C3%A4rz/);
  assert.equal(contentDisposition("inline", ""), 'inline; filename="document"');
});
