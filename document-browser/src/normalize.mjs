// Filename, folder and MIME helpers.
//
// The catalog is derived entirely from an S3 key, so these functions are the
// single definition of what a filename, a folder and a MIME type mean. They are
// pure so the sync and the Worker cannot disagree about a key.

const MIME_BY_EXTENSION = {
  pdf: "application/pdf",
  txt: "text/plain",
  text: "text/plain",
  log: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  htm: "text/html",
  html: "text/html",
  xml: "application/xml",
  json: "application/json",
  yml: "text/yaml",
  yaml: "text/yaml",
  rtf: "application/rtf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  tif: "image/tiff",
  tiff: "image/tiff",
  svg: "image/svg+xml",
  heic: "image/heic",
  eml: "message/rfc822",
  msg: "application/vnd.ms-outlook",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  "7z": "application/x-7z-compressed",
  ipynb: "application/x-ipynb+json",
  py: "text/x-python",
  r: "text/x-r-source",
  rmd: "text/markdown",
  sql: "application/sql",
  epub: "application/epub+zip",
  mobi: "application/x-mobipocket-ebook",
};

export const PREVIEW_KINDS = {
  pdf: "pdf",
  image: "image",
  text: "text",
  markdown: "markdown",
  unsupported: "unsupported",
};

/** Lowercase extension without the dot, or "" when the key has none. */
export function extensionOf(key) {
  const name = String(key ?? "").split("/").pop() || "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  const extension = name.slice(dot + 1).toLowerCase();
  return /^[a-z0-9+_-]{1,16}$/.test(extension) ? extension : "";
}

export function filenameOf(key) {
  const name = String(key ?? "").split("/").pop();
  return name && name.length > 0 ? name : String(key ?? "");
}

/** Parent prefix including its trailing slash, or "" at the bucket root. */
export function folderOf(key) {
  const text = String(key ?? "");
  const slash = text.lastIndexOf("/");
  return slash >= 0 ? text.slice(0, slash + 1) : "";
}

export function mimeFor(key, fallback = "application/octet-stream") {
  return MIME_BY_EXTENSION[extensionOf(key)] || fallback;
}

/**
 * What the viewer can show inline. Everything else gets an explicit download
 * fallback rather than an attempt to render bytes the browser cannot.
 */
export function previewKindFor(mimeType, extension = "") {
  const mime = String(mimeType || "");
  if (mime === "application/pdf" || extension === "pdf") return PREVIEW_KINDS.pdf;
  // HTML, XHTML and SVG can carry script. They are treated like any other
  // unsupported file: download only, never rendered from our own origin.
  if (mime === "text/html" || mime === "application/xhtml+xml" || extension === "html" || extension === "htm") {
    return PREVIEW_KINDS.unsupported;
  }
  if (mime.startsWith("image/") && mime !== "image/svg+xml") return PREVIEW_KINDS.image;
  if (mime === "text/markdown" || extension === "md" || extension === "markdown") return PREVIEW_KINDS.markdown;
  if (mime.startsWith("text/") || ["json", "xml", "sql", "py", "r", "yml", "yaml", "ipynb"].includes(extension)) {
    return PREVIEW_KINDS.text;
  }
  return PREVIEW_KINDS.unsupported;
}

/** Content types safe to serve inline from our own origin. */
export function isInlineSafe(mimeType, extension = "") {
  const kind = previewKindFor(mimeType, extension);
  if (kind === PREVIEW_KINDS.pdf) return true;
  if (kind === PREVIEW_KINDS.image) return true;
  if (kind === PREVIEW_KINDS.text || kind === PREVIEW_KINDS.markdown) return true;
  return false;
}

/** RFC 5987-safe Content-Disposition with an ASCII fallback. */
export function contentDisposition(type, filename) {
  const name = String(filename ?? "document");
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_").slice(0, 150) || "document";
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${ascii}"${encoded ? `; filename*=UTF-8''${encoded}` : ""}`;
}
