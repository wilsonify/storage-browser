// Server-rendered HTML.
//
// Every page is produced as a string with escaped values; nothing here builds
// markup from unescaped object keys, tags or metadata. That is why the UI needs
// no client framework and no innerHTML.

const IMAGE_EXTENSIONS = new Set(["jpg", "jpeg", "png", "gif", "webp", "avif", "bmp"]);
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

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

/**
 * A compact date for tile captions. It is formatted from UTC parts rather than
 * the viewer's locale, so the caption always agrees with the full UTC timestamp
 * on the photo page instead of silently shifting to another day.
 */
export function formatShortDate(value) {
  if (!value) return "unavailable";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "unavailable";
  return `${date.getUTCDate()} ${MONTH_NAMES[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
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
<a class="skip-link" href="#main">Skip to content</a>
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
<div class="header-inner">
<a class="brand" href="/browse"><span class="brand-mark" aria-hidden="true"></span>Photo Browser</a>
${breadcrumbNav(crumbs)}
</div>
</header>`;
}

function toolbar({ action, prefix, q, sort, order, resetHref }) {
  const options = (values, selected) =>
    values
      .map(([value, label]) => `<option value="${escapeHtml(value)}"${value === selected ? " selected" : ""}>${escapeHtml(label)}</option>`)
      .join("");

  return `<form class="toolbar" method="get" action="${escapeHtml(action)}" role="search">
<input type="hidden" name="prefix" value="${escapeHtml(prefix)}">
<div class="field field-search">
<label for="filter">Filter filenames</label>
<input id="filter" name="q" type="search" value="${escapeHtml(q)}" maxlength="100" placeholder="part of a filename">
</div>
<div class="field">
<label for="sort">Sort</label>
<div class="select-row">
<select id="sort" name="sort">${options([["name", "Name"], ["modified", "Modified"], ["size", "Size"]], sort)}</select>
<select name="order" aria-label="Sort order">${options([["asc", "Ascending"], ["desc", "Descending"]], order)}</select>
</div>
</div>
<div class="toolbar-actions">
<button class="button-primary" type="submit">Apply</button>
${resetHref ? `<a class="reset" href="${escapeHtml(resetHref)}">Reset</a>` : ""}
</div>
</form>`;
}

function browseDialog() {
  return `<dialog id="viewer" class="viewer-dialog" aria-label="Photo viewer">
<div class="viewer-shell">
<div class="viewer-bar">
<p id="viewer-counter" class="viewer-counter"></p>
<form method="dialog"><button class="dialog-close" type="submit" aria-label="Close viewer" aria-keyshortcuts="Escape">Close</button></form>
</div>
<div class="viewer-stage">
<button id="viewer-prev" class="viewer-step viewer-prev" type="button" aria-label="Previous photo" aria-keyshortcuts="ArrowLeft" disabled><span aria-hidden="true">‹</span></button>
<img id="viewer-image" alt="" referrerpolicy="no-referrer">
<p id="viewer-fallback" class="viewer-fallback" hidden>Preview unavailable for this file.</p>
<button id="viewer-next" class="viewer-step viewer-next" type="button" aria-label="Next photo" aria-keyshortcuts="ArrowRight" disabled><span aria-hidden="true">›</span></button>
</div>
<div class="viewer-foot">
<p id="viewer-caption" class="viewer-caption" aria-live="polite"></p>
<a id="viewer-details" class="viewer-details" href="/browse">Open details</a>
</div>
</div>
</dialog>`;
}

function tileMarkup(file) {
  const caption = `<span class="tile-caption"><span class="tile-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</span>
<span class="tile-meta" title="${escapeHtml(file.modifiedLabel)}">${escapeHtml(file.sizeLabel)} · ${escapeHtml(file.shortDateLabel)}</span></span>`;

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

function folderSection(model) {
  if (!model.folders.length && !model.folderNotice) return "";
  const notice = model.folderNotice
    ? `<p class="section-note">${escapeHtml(model.folderNotice)}</p>`
    : "";
  const list = model.folders.length
    ? `<ul class="folders">${model.folders
        .map((folder) => `<li><a href="${escapeHtml(folder.href)}">${escapeHtml(folder.name)}/</a></li>`)
        .join("")}</ul>`
    : "";
  return `<section class="browse-section" aria-labelledby="folders-heading">
<h2 class="section-label" id="folders-heading">Folders</h2>
${notice}
${list}
</section>`;
}

export function renderBrowsePage(model) {
  const folders = folderSection(model);

  const empty = `<div class="empty">
<p>${escapeHtml(model.emptyMessage)}</p>
${model.filtered && model.clearHref ? `<a class="button" href="${escapeHtml(model.clearHref)}">Clear filter</a>` : ""}
</div>`;

  const files = model.files.length
    ? `<section class="browse-section" aria-labelledby="photos-heading">
<h2 class="section-label" id="photos-heading">Photos</h2>
<ul class="grid">${model.files.map(tileMarkup).join("")}</ul>
</section>`
    : empty;

  const pager = `<nav class="pager" aria-label="Pages">
${model.firstHref ? `<a class="first" href="${escapeHtml(model.firstHref)}">First page</a>` : ""}
<div class="pager-links">
${model.nextHref ? `<a class="next" rel="next" href="${escapeHtml(model.nextHref)}">Next page</a>` : `<span class="pager-end muted">End of this listing</span>`}
</div>
</nav>`;

  const body = `${header(model.crumbs)}
<main id="main">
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

  const actions =
    model.imageUrl || model.downloadUrl
      ? `<div class="photo-actions">
${model.imageUrl ? `<a href="${escapeHtml(model.imageUrl)}" target="_blank" rel="noopener noreferrer">Open original</a>` : ""}
${model.downloadUrl ? `<a href="${escapeHtml(model.downloadUrl)}" rel="nofollow">Download the original</a>` : ""}
</div>`
      : `<p class="photo-actions-empty muted small">No download link: this object could not be read from storage.</p>`;

  const navigation = `<nav class="photo-nav" aria-label="Photos">
<div class="photo-step">${
    model.prevHref
      ? `<a rel="prev" href="${escapeHtml(model.prevHref)}" data-photo-nav aria-keyshortcuts="ArrowLeft">Previous photo</a>`
      : `<span class="muted">No previous photo on this page</span>`
  }</div>
<a class="photo-back" href="${escapeHtml(model.backHref)}">Back to the folder</a>
<div class="photo-step">${
    model.nextHref
      ? `<a rel="next" href="${escapeHtml(model.nextHref)}" data-photo-nav aria-keyshortcuts="ArrowRight">Next photo</a>`
      : `<span class="muted">No next photo on this page</span>`
  }</div>
</nav>
<p class="photo-hint"><kbd>←</kbd> <kbd>→</kbd> to move between photos</p>`;

  const imageSection = `<section class="panel" aria-labelledby="image-heading">
<h2 id="image-heading">Image metadata</h2>
<p class="status status-${escapeHtml(model.image.status)}">${escapeHtml(model.image.message)}</p>
${model.image.noted ? `<p class="muted small">${escapeHtml(model.image.noted)}</p>` : ""}
${definitionRows(model.image.rows)}
</section>`;

  const objectSection = `<details class="panel disclosure">
<summary>Stored object</summary>
${definitionRows(model.objectRows)}
<p class="muted small">These values come from S3 object metadata, not from the image file.</p>
</details>`;

  const body = `${header(model.crumbs)}
<main class="photo" id="main">
<div class="photo-layout">
<section class="photo-primary" aria-label="Photo">
<h1 class="page-title">${escapeHtml(model.name)}</h1>
<p class="position muted">${escapeHtml(model.positionLabel)}</p>
${preview}
${actions}
${navigation}
</section>
<aside class="photo-meta" aria-label="Photo information">
${imageSection}
${objectSection}
<section class="panel panel-note" aria-labelledby="app-heading">
<h2 id="app-heading">Application metadata</h2>
<p class="muted small">Descriptions, tags and favourites arrive in Phase 2. This page only reads; nothing here writes to S3.</p>
</section>
</aside>
</div>
</main>`;

  return layout({ title: model.name, body });
}

export function renderErrorPage({ status, title, message, hint = "" }) {
  const body = `${header([{ label: "All photos", href: "/browse" }])}
<main id="main">
<h1 class="page-title">${escapeHtml(title)}</h1>
<p class="notice error">${escapeHtml(message)}</p>
${hint ? `<p class="muted">${escapeHtml(hint)}</p>` : ""}
<p class="error-back"><a class="button" href="/browse">Back to photos</a></p>
</main>`;
  return { html: layout({ title, body }), status };
}

export function renderUnauthorizedPage({ status, message }) {
  const title = status === 503 ? "This deployment is not configured" : "Sign in required";
  const body = `${header([])}
<main id="main">
<h1 class="page-title">${escapeHtml(title)}</h1>
<p class="notice error">${escapeHtml(message)}</p>
</main>`;
  return { html: layout({ title, body }), status };
}
