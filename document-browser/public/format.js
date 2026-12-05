// Display helpers. Pure functions so they can be reasoned about without a DOM.

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"];

export function formatBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < BYTE_UNITS.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size >= 10 ? size.toFixed(0) : size.toFixed(1)} ${BYTE_UNITS[unit]}`;
}

export function formatDate(value) {
  if (!value) return "—";
  const text = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return "—";
  return parsed.toISOString().slice(0, 10);
}

export function formatTimestamp(value) {
  if (!value) return "—";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "—";
  return parsed.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

export function extensionOf(key) {
  const name = String(key || "").split("/").pop() || "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

const KIND_BY_EXTENSION = {
  pdf: "pdf",
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  bmp: "image",
  tif: "image",
  tiff: "image",
  txt: "text",
  log: "text",
  md: "markdown",
  markdown: "markdown",
  csv: "text",
  tsv: "text",
  json: "text",
  xml: "text",
  yml: "text",
  yaml: "text",
  sql: "text",
  py: "text",
  r: "text",
  rmd: "markdown",
  ipynb: "text",
  htm: "text",
  html: "text",
  doc: "office",
  docx: "office",
  xls: "office",
  xlsx: "office",
  ppt: "office",
  pptx: "office",
  zip: "archive",
  gz: "archive",
  tar: "archive",
  "7z": "archive",
  eml: "mail",
  msg: "mail",
};

export function kindOf(extension, mimeType = "") {
  const ext = String(extension || "").toLowerCase();
  if (KIND_BY_EXTENSION[ext]) return KIND_BY_EXTENSION[ext];
  const mime = String(mimeType || "");
  if (mime === "application/pdf") return "pdf";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("text/")) return "text";
  return "other";
}

export function kindLabel(kind) {
  return (
    {
      pdf: "PDF",
      image: "Image",
      text: "Text",
      markdown: "Markdown",
      office: "Office",
      archive: "Archive",
      mail: "Email",
      other: "File",
    }[kind] || "File"
  );
}

export function shortPath(path, max = 64) {
  const text = String(path || "");
  if (text.length <= max) return text;
  return `${text.slice(0, max / 2)}…${text.slice(-max / 2)}`;
}

export function plural(count, singular, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

export function debounce(fn, delay = 250) {
  let timer = null;
  return (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => fn(...args), delay);
  };
}
