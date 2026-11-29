// Server-rendered HTML.
//
// Every page is produced as a string with escaped values; nothing here builds
// markup from unescaped object keys, tags or metadata. That is why the UI needs
// no client framework and no innerHTML.

const IMAGE_EXTENSIONS = new Set(["jpg", "jpeg", "png", "gif", "webp", "avif", "bmp"]);

export function isPreviewable(name) {
  const extension = String(name || "").split(".").pop()?.toLowerCase() || "";
  return IMAGE_EXTENSIONS.has(extension);
}

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

export function formatBytes(size) {
  if (typeof size !== "number" || !Number.isFinite(size)) return "unavailable";
  if (size < 1024) return `${size} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = size / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

export function formatTimestamp(value) {
  if (!value) return "unavailable";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "unavailable";
  return `${date.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "")} UTC`;
}

function layout({ title, body, bodyClass = "" }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/styles.css">
</head>
<body${bodyClass ? ` class="${escapeHtml(bodyClass)}"` : ""}>
${body}
<script src="/viewer.js" defer></script>
</body>
</html>
`;
}

function breadcrumbNav(crumbs) {
  if (!crumbs?.length) return "";
  const items = crumbs
    .map((crumb, index) => {
      const label = escapeHtml(crumb.label);
      if (index === crumbs.length - 1) {
        return `<li aria-current="page">${label}</li>`;
      }
      return `<li><a href="${escapeHtml(crumb.href)}">${label}</a><span aria-hidden="true"> /</span></li>`;
    })
    .join("");
  return `<nav class="crumbs" aria-label="Location"><ol>${items}</ol></nav>`;
}

function header(crumbs) {
  return `<header class="app-header">
<a class="brand" href="/browse">Photo Browser</a>
${breadcrumbNav(crumbs)}
</header>`;
}

function toolbar({ action, prefix, q, sort, order, resetHref }) {
  const options = (values, selected) =>
    values
      .map(([value, label]) => `<option value="${escapeHtml(value)}"${value === selected ? " selected" : ""}>${escapeHtml(label)}</option>`)
      .join("");

  return `<form class="toolbar" method="get" action="${escapeHtml(action)}" role="search">
<input type="hidden" name="prefix" value="${escapeHtml(prefix)}">
<label for="filter">Filter filenames</label>
<input id="filter" name="q" type="search" value="${escapeHtml(q)}" maxlength="100" placeholder="part of a filename">
<label for="sort">Sort</label>
<select id="sort" name="sort">${options([["name", "Name"], ["modified", "Modified"], ["size", "Size"]], sort)}</select>
<select name="order" aria-label="Sort order">${options([["asc", "Ascending"], ["desc", "Descending"]], order)}</select>
<button type="submit">Apply</button>
<a class="reset" href="${escapeHtml(resetHref)}">Reset</a>
</form>`;
}

function browseDialog() {
  return `<dialog id="viewer" class="viewer-dialog" aria-label="Photo preview">
<form method="dialog"><button class="dialog-close" type="submit">Close</button></form>
<img id="viewer-image" alt="" referrerpolicy="no-referrer">
<p id="viewer-caption"></p>
<a id="viewer-details" href="/browse">Open details</a>
</dialog>`;
}

function tileMarkup(file) {
  const caption = `<span class="tile-name">${escapeHtml(file.name)}</span>
<span class="tile-meta">${escapeHtml(file.sizeLabel)} · ${escapeHtml(file.modifiedLabel)}</span>`;

  if (!file.previewUrl) {
    return `<li><a class="tile" href="${escapeHtml(file.href)}" data-name="${escapeHtml(file.name)}">
<span class="tile-media tile-placeholder" role="img" aria-label="No preview for this file type">no preview</span>
${caption}</a></li>`;
  }

  return `<li><a class="tile" href="${escapeHtml(file.href)}" data-preview="${escapeHtml(file.previewUrl)}"${
    file.fullUrl ? ` data-full-preview="${escapeHtml(file.fullUrl)}"` : ""
  } data-name="${escapeHtml(file.name)}">
<span class="tile-media"><img src="${escapeHtml(file.previewUrl)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer"></span>
${caption}</a></li>`;
}

export function renderBrowsePage(model) {
  const folders = model.folders.length
    ? `<ul class="folders">${model.folders
        .map((folder) => `<li><a href="${escapeHtml(folder.href)}">${escapeHtml(folder.name)}/</a></li>`)
        .join("")}</ul>`
    : "";

  const files = model.files.length
    ? `<ul class="grid">${model.files.map(tileMarkup).join("")}</ul>`
    : `<p class="empty">${escapeHtml(model.emptyMessage)}</p>`;

  const pager = `<nav class="pager" aria-label="Pages">
${model.nextHref ? `<a class="next" rel="next" href="${escapeHtml(model.nextHref)}">Next page</a>` : `<span class="muted">End of this listing</span>`}
${model.firstHref ? `<a class="first" href="${escapeHtml(model.firstHref)}">First page</a>` : ""}
</nav>`;

  const body = `${header(model.crumbs)}
<main>
<h1 class="page-title">${escapeHtml(model.title)}</h1>
${toolbar(model.toolbar)}
<p class="notice" role="status">${escapeHtml(model.notice)}</p>
${folders}
${files}
${pager}
</main>
${browseDialog()}`;

  return layout({ title: model.title, body });
}

function definitionRows(rows) {
  return `<dl class="kv">${rows
    .map((row) => `<dt>${escapeHtml(row.label)}</dt><dd>${escapeHtml(row.value)}</dd>`)
    .join("")}</dl>`;
}

export function renderPhotoPage(model) {
  const preview = model.imageUrl
    ? `<figure class="photo-figure"><img class="photo-image" src="${escapeHtml(model.imageUrl)}" alt="${escapeHtml(model.name)}" decoding="async" referrerpolicy="no-referrer"></figure>`
    : `<p class="unsupported">${escapeHtml(model.previewMessage)}</p>`;

  const navigation = `<nav class="photo-nav" aria-label="Photos">
${model.prevHref ? `<a rel="prev" href="${escapeHtml(model.prevHref)}">Previous photo</a>` : `<span class="muted">No previous photo on this page</span>`}
<a href="${escapeHtml(model.backHref)}">Back to the folder</a>
${model.nextHref ? `<a rel="next" href="${escapeHtml(model.nextHref)}">Next photo</a>` : `<span class="muted">No next photo on this page</span>`}
</nav>`;

  const imageSection = `<section class="panel" aria-labelledby="image-heading">
<h2 id="image-heading">Image metadata</h2>
<p class="status status-${escapeHtml(model.image.status)}">${escapeHtml(model.image.message)}</p>
${model.image.noted ? `<p class="muted small">${escapeHtml(model.image.noted)}</p>` : ""}
${definitionRows(model.image.rows)}
</section>`;

  const body = `${header(model.crumbs)}
<main class="photo">
<h1 class="page-title">${escapeHtml(model.name)}</h1>
<p class="position muted">${escapeHtml(model.positionLabel)}</p>
${preview}
${navigation}
<section class="panel" aria-labelledby="object-heading">
<h2 id="object-heading">Stored object</h2>
${definitionRows(model.objectRows)}
<p class="muted small">These values come from S3 object metadata, not from the image file.</p>
</section>
${imageSection}
<section class="panel" aria-labelledby="app-heading">
<h2 id="app-heading">Application metadata</h2>
<p class="muted">Descriptions, tags and favourites arrive in Phase 2. Nothing on this page writes to S3.</p>
</section>
<p class="download">${
    model.downloadUrl
      ? `<a href="${escapeHtml(model.downloadUrl)}" rel="nofollow">Download the original</a>`
      : `<span class="muted">No download link: this object could not be read from storage.</span>`
  }</p>
</main>`;

  return layout({ title: model.name, body });
}

export function renderErrorPage({ status, title, message, hint = "" }) {
  const body = `${header([{ label: "All photos", href: "/browse" }])}
<main>
<h1 class="page-title">${escapeHtml(title)}</h1>
<p class="notice error">${escapeHtml(message)}</p>
${hint ? `<p class="muted">${escapeHtml(hint)}</p>` : ""}
<p><a href="/browse">Back to photos</a></p>
</main>`;
  return { html: layout({ title, body }), status };
}

export function renderUnauthorizedPage({ status, message }) {
  const title = status === 503 ? "This deployment is not configured" : "Sign in required";
  const body = `${header([])}
<main>
<h1 class="page-title">${escapeHtml(title)}</h1>
<p class="notice error">${escapeHtml(message)}</p>
</main>`;
  return { html: layout({ title, body }), status };
}
