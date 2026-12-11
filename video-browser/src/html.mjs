// Server-rendered HTML.
//
// Every page is produced as a string with escaped values; nothing here builds
// markup from unescaped object keys or metadata. That is why the UI needs no
// client framework and no innerHTML.

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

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
 * A compact date formatted from UTC parts rather than the viewer's locale, so
 * the short label always agrees with the full UTC timestamp behind it.
 */
export function formatShortDate(value) {
  if (!value) return "unavailable";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "unavailable";
  return `${date.getUTCDate()} ${MONTH_NAMES[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

function layout({ title, body, scripts = ["/player.js"] }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)} · Video Browser</title>
<link rel="stylesheet" href="/styles.css">
</head>
<body>
<a class="skip-link" href="#main">Skip to content</a>
${body}
${scripts.map((src) => `<script type="module" src="${escapeHtml(src)}"></script>`).join("\n")}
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

function bucketSwitcher(buckets) {
  if (!buckets?.length) return "";
  const items = buckets
    .map(
      (bucket) =>
        `<li><a class="bucket" href="${escapeHtml(bucket.href)}"${bucket.current ? ' aria-current="page"' : ""}>${escapeHtml(bucket.label)}</a></li>`,
    )
    .join("");
  return `<nav class="bucket-switch" aria-label="Buckets"><ul>${items}</ul></nav>`;
}

function header({ crumbs = [], buckets = [] } = {}) {
  return `<header class="app-header">
<div class="header-inner">
<a class="brand" href="/browse"><span class="brand-mark" aria-hidden="true"></span>Video Browser</a>
${bucketSwitcher(buckets)}
${breadcrumbNav(crumbs)}
</div>
</header>`;
}

function bucketScope(label) {
  if (!label) return "";
  return `<p class="bucket-scope">Bucket: <strong>${escapeHtml(label)}</strong></p>`;
}

function toolbar({ bucket, prefix, q, sort, order, resetHref }) {
  const options = (values, selected) =>
    values
      .map(([value, label]) => `<option value="${escapeHtml(value)}"${value === selected ? " selected" : ""}>${escapeHtml(label)}</option>`)
      .join("");

  // No `after` field: changing the filter or the sort starts a new listing
  // instead of carrying a cursor that belonged to the old order.
  return `<form class="toolbar" method="get" action="/browse" role="search">
${bucket ? `<input type="hidden" name="b" value="${escapeHtml(bucket)}">` : ""}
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

function folderSection(model) {
  if (!model.folders.length) return "";
  const list = model.folders
    .map((folder) => `<li><a href="${escapeHtml(folder.href)}">${escapeHtml(folder.name)}/</a></li>`)
    .join("");
  return `<section class="browse-section" aria-labelledby="folders-heading">
<h2 class="section-label" id="folders-heading">Folders</h2>
<ul class="folders">${list}</ul>
</section>`;
}

function videoRow(video) {
  return `<li class="video-row">
<a class="video" href="${escapeHtml(video.href)}">
<span class="video-text">
<span class="video-title" title="${escapeHtml(video.name)}">${escapeHtml(video.title)}</span>
<span class="video-meta" title="${escapeHtml(video.modifiedLabel)}">${escapeHtml(video.sizeLabel)} · ${escapeHtml(video.dateLabel)}</span>
</span>
</a></li>`;
}

function videoSection(model) {
  if (model.videos.length) {
    return `<section class="browse-section" aria-labelledby="videos-heading">
<h2 class="section-label" id="videos-heading">Videos</h2>
<ul class="videos">${model.videos.map(videoRow).join("")}</ul>
</section>`;
  }

  if (!model.emptyMessage) return "";

  return `<div class="empty">
<p>${escapeHtml(model.emptyMessage)}</p>
${model.filtered && model.clearHref ? `<a class="button" href="${escapeHtml(model.clearHref)}">Clear filter</a>` : ""}
</div>`;
}

function pager(model) {
  return `<nav class="pager" aria-label="Pages">
${model.firstHref ? `<a class="first" href="${escapeHtml(model.firstHref)}">First page</a>` : ""}
<div class="pager-links">
${model.nextHref ? `<a class="next" rel="next" href="${escapeHtml(model.nextHref)}">Next page</a>` : `<span class="pager-end muted">End of this listing</span>`}
</div>
</nav>`;
}

export function renderBrowsePage(model) {
  const body = `${header({ crumbs: model.crumbs, buckets: model.buckets })}
<main id="main">
<h1 class="page-title">${escapeHtml(model.title)}</h1>
${bucketScope(model.bucketLabel)}
${toolbar(model.toolbar)}
<p class="notice" role="status">${escapeHtml(model.notice)}</p>
${folderSection(model)}
${videoSection(model)}
${pager(model)}
</main>`;

  return layout({ title: model.title, body });
}

function definitionRows(rows) {
  return `<dl class="kv">${rows
    .map((row) => `<dt>${escapeHtml(row.label)}</dt><dd>${escapeHtml(row.value)}</dd>`)
    .join("")}</dl>`;
}

function player(model) {
  if (!model.playUrl) {
    return `<p class="unsupported">${escapeHtml(model.playbackMessage)}</p>`;
  }

  // Auto-advance follows the next video, or the next listing page when this is
  // the last video on the page. It is exactly the link the page renders.
  const advanceHref = model.nextHref || model.continueHref;
  const autoAdvance = advanceHref ? ` data-auto-advance data-next="${escapeHtml(advanceHref)}"` : " data-auto-advance";
  const fallback = model.downloadUrl
    ? ` <a href="${escapeHtml(model.downloadUrl)}" rel="nofollow">Download the video</a> instead.`
    : "";

  return `<video class="player" id="video-player" controls playsinline preload="metadata" aria-label="Player for ${escapeHtml(model.title)}" src="${escapeHtml(model.playUrl)}"${autoAdvance} data-expires-at="${escapeHtml(model.expiresAtIso)}" data-expires-label="${escapeHtml(model.expiresAtLabel)}">
<p class="player-fallback">This browser cannot play this video container inline.${fallback}</p>
</video>
<p class="player-note">Streaming straight from object storage. This link is signed until ${escapeHtml(model.expiresAtLabel)} (${escapeHtml(model.ttlMinutes)} minute${model.ttlMinutes === 1 ? "" : "s"} from now). A seek after that fails until a new link is signed; reload the page to sign one. Playback also depends on your browser supporting the file's codecs.</p>
<p class="player-expired" id="player-expired" hidden></p>
<p class="player-recovery" id="player-recovery" hidden><button class="button" type="button" id="player-reload">Reload and resume</button></p>`;
}

export function renderVideoPage(model) {
  const actions = `<div class="video-actions">
${model.downloadUrl ? `<a class="button" href="${escapeHtml(model.downloadUrl)}" rel="nofollow" aria-label="Download ${escapeHtml(model.name)}">Download the video</a>` : ""}
<a class="video-back" href="${escapeHtml(model.backHref)}">Back to the folder</a>
</div>`;

  const nextStep = model.nextHref
    ? `<a rel="next" href="${escapeHtml(model.nextHref)}">Next video</a>`
    : model.continueHref
      ? `<a rel="next" href="${escapeHtml(model.continueHref)}">Continue to the next page</a>`
      : `<span class="muted">No next video on this page</span>`;

  const navigation = `<nav class="video-nav" aria-label="Videos">
<div class="video-step">${
    model.prevHref
      ? `<a rel="prev" href="${escapeHtml(model.prevHref)}">Previous video</a>`
      : `<span class="muted">No previous video on this page</span>`
  }</div>
<div class="video-step">${nextStep}</div>
</nav>`;

  const objectSection = `<details class="panel disclosure">
<summary>Stored object</summary>
${definitionRows(model.objectRows)}
<p class="muted small">These values come from S3 object metadata, not from the video file.</p>
</details>`;

  const body = `${header({ crumbs: model.crumbs, buckets: model.buckets })}
<main class="video-page" id="main">
<div class="video-layout">
<section class="video-primary" aria-label="Playback">
<h1 class="page-title">${escapeHtml(model.title)}</h1>
${bucketScope(model.bucketLabel)}
<p class="position muted">${escapeHtml(model.positionLabel)}</p>
${player(model)}
${actions}
${navigation}
</section>
<aside class="video-meta-panel" aria-label="Video information">
${objectSection}
</aside>
</div>
</main>`;

  return layout({ title: model.title, body });
}

export function renderErrorPage({ status, title, message, hint = "", backHref = "/browse", backLabel = "Back to the videos", buckets = [] }) {
  const body = `${header({ crumbs: [{ label: "All videos", href: "/browse" }], buckets })}
<main id="main">
<h1 class="page-title">${escapeHtml(title)}</h1>
<p class="notice error">${escapeHtml(message)}</p>
${hint ? `<p class="muted">${escapeHtml(hint)}</p>` : ""}
<p class="error-back"><a class="button" href="${escapeHtml(backHref)}">${escapeHtml(backLabel)}</a></p>
</main>`;
  return { html: layout({ title, body }), status };
}

export function renderUnauthorizedPage({ status, message }) {
  const title = status === 503 ? "This deployment is not configured" : "Sign in required";
  const body = `${header({})}
<main id="main">
<h1 class="page-title">${escapeHtml(title)}</h1>
<p class="notice error">${escapeHtml(message)}</p>
</main>`;
  return { html: layout({ title, body }), status };
}
