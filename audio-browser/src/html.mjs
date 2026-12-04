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
<title>${escapeHtml(title)} · Audio Browser</title>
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

function header(crumbs) {
  return `<header class="app-header">
<div class="header-inner">
<a class="brand" href="/browse"><span class="brand-mark" aria-hidden="true"></span>Audio Browser</a>
${breadcrumbNav(crumbs)}
</div>
</header>`;
}

function toolbar({ prefix, q, sort, order, resetHref }) {
  const options = (values, selected) =>
    values
      .map(([value, label]) => `<option value="${escapeHtml(value)}"${value === selected ? " selected" : ""}>${escapeHtml(label)}</option>`)
      .join("");

  return `<form class="toolbar" method="get" action="/browse" role="search">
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

function trackRow(track) {
  // The button is hidden until player.js reveals it, so a browser without
  // JavaScript keeps the plain link to the track page and never sees a dead
  // control. The signed URL is fetched per play from /api/play, not put here.
  return `<li class="track-row">
<button class="track-play" type="button" hidden aria-pressed="false" aria-label="Play ${escapeHtml(track.title)}" data-play-key="${escapeHtml(track.key)}"><span class="track-play-glyph" aria-hidden="true">▶</span></button>
<a class="track" href="${escapeHtml(track.href)}">
<span class="track-text">
<span class="track-title" title="${escapeHtml(track.name)}">${escapeHtml(track.title)}</span>
<span class="track-meta" title="${escapeHtml(track.modifiedLabel)}">${escapeHtml(track.sizeLabel)} · ${escapeHtml(track.dateLabel)}</span>
</span>
</a></li>`;
}

function trackSection(model) {
  if (model.tracks.length) {
    return `<section class="browse-section" aria-labelledby="tracks-heading">
<h2 class="section-label" id="tracks-heading">Tracks</h2>
<ul class="tracks">${model.tracks.map(trackRow).join("")}</ul>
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

function playlistSection(model) {
  if (!model.playlists?.length) return "";
  const rows = model.playlists
    .map(
      (playlist) => `<li class="playlist-row">
<div class="playlist-text">
<a class="playlist-name" href="${escapeHtml(playlist.href)}">${escapeHtml(playlist.name)}</a>
<span class="playlist-meta">${escapeHtml(playlist.fileName)} · ${escapeHtml(playlist.countLabel)}</span>
</div>
<a class="button playlist-open" href="${escapeHtml(playlist.href)}">Open playlist</a>
</li>`,
    )
    .join("");
  return `<section class="browse-section" aria-labelledby="playlists-heading">
<h2 class="section-label" id="playlists-heading">Playlists</h2>
<ul class="playlists">${rows}</ul>
${model.playlistCountsNote ? `<p class="playlist-note muted small">${escapeHtml(model.playlistCountsNote)}</p>` : ""}
</section>`;
}

function nowPlayingBar(model) {
  // Shown by player.js only when the last row on this page is selected and a
  // later page exists, so list playback never dead-ends silently.
  const continueLink = model.nextHref
    ? `<a class="now-playing-continue" id="now-playing-continue" href="${escapeHtml(model.nextHref)}" hidden>Continue to the next page</a>`
    : "";
  const playlistKey = model.playlistKey ? ` data-playlist-key="${escapeHtml(model.playlistKey)}"` : "";
  const titleContent = model.playlistKey
    ? `<span class="now-playing-name" id="now-playing-name"></span><span class="now-playing-position" id="now-playing-position"></span>`
    : "";
  const titleClass = model.playlistKey ? "now-playing-title now-playing-title-playlist" : "now-playing-title";

  return `<section class="now-playing" id="now-playing" aria-label="Now playing" data-play-prefix="${escapeHtml(model.playPrefix)}"${playlistKey} hidden>
<div class="now-playing-head">
<p class="${titleClass}" id="now-playing-title" role="status" aria-live="polite" aria-atomic="true">${titleContent}</p>
<p class="now-playing-error" id="now-playing-error" role="status" hidden></p>
</div>
<audio class="now-playing-audio" id="list-player" controls preload="metadata" aria-label="${model.playlistKey ? "Playlist player" : "Track player"}"></audio>
<div class="now-playing-controls">
<button type="button" class="now-playing-step" data-player-prev disabled>Previous</button>
<button type="button" class="now-playing-step" data-player-next disabled>Next</button>
${continueLink}
</div>
</section>`;
}

export function renderBrowsePage(model) {
  const body = `${header(model.crumbs)}
<main id="main">
<h1 class="page-title">${escapeHtml(model.title)}</h1>
${toolbar(model.toolbar)}
<p class="notice" role="status">${escapeHtml(model.notice)}</p>
${folderSection(model)}
${playlistSection(model)}
${trackSection(model)}
${pager(model)}
</main>
${nowPlayingBar(model)}`;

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

  const autoAdvance = model.nextHref ? ` data-auto-advance data-next="${escapeHtml(model.nextHref)}"` : " data-auto-advance";
  const fallback = model.downloadUrl
    ? ` <a href="${escapeHtml(model.downloadUrl)}" rel="nofollow">Download the track</a> instead.`
    : "";

  return `<audio class="player" controls preload="metadata" aria-label="Player for ${escapeHtml(model.title)}" src="${escapeHtml(model.playUrl)}"${autoAdvance}>
<p class="player-fallback">This browser cannot play MP3 audio inline.${fallback}</p>
</audio>
<p class="player-note">Streaming straight from object storage. This link is signed until ${escapeHtml(model.expiresAtLabel)} (${escapeHtml(model.ttlMinutes)} minutes from now); a seek after that fails until the page is reloaded.</p>
<p class="player-expired" id="player-expired" hidden>This link may have expired — it was signed until ${escapeHtml(model.expiresAtLabel)}. Reload the page to sign a new one.</p>`;
}

export function renderTrackPage(model) {
  const actions = `<div class="track-actions">
${model.downloadUrl ? `<a class="button" href="${escapeHtml(model.downloadUrl)}" rel="nofollow" aria-label="Download ${escapeHtml(model.name)}">Download the track</a>` : ""}
<a class="track-back" href="${escapeHtml(model.backHref)}">Back to the folder</a>
</div>`;

  const nextStep = model.nextHref
    ? `<a rel="next" href="${escapeHtml(model.nextHref)}">Next track</a>`
    : model.continueHref
      ? `<a rel="next" href="${escapeHtml(model.continueHref)}">Continue to the next page</a>`
      : `<span class="muted">No next track on this page</span>`;

  const navigation = `<nav class="track-nav" aria-label="Tracks">
<div class="track-step">${
    model.prevHref
      ? `<a rel="prev" href="${escapeHtml(model.prevHref)}">Previous track</a>`
      : `<span class="muted">No previous track on this page</span>`
  }</div>
<div class="track-step">${nextStep}</div>
</nav>`;

  const objectSection = `<details class="panel disclosure">
<summary>Stored object</summary>
${definitionRows(model.objectRows)}
<p class="muted small">These values come from S3 object metadata, not from the audio file.</p>
</details>`;

  const body = `${header(model.crumbs)}
<main class="track-page" id="main">
<div class="track-layout">
<section class="track-primary" aria-label="Playback">
<h1 class="page-title">${escapeHtml(model.title)}</h1>
<p class="position muted">${escapeHtml(model.positionLabel)}</p>
${player(model)}
${actions}
${navigation}
</section>
<aside class="track-meta-panel" aria-label="Track information">
${objectSection}
</aside>
</div>
</main>`;

  return layout({ title: model.title, body });
}

function playlistQueueRow(entry) {
  const meta = entry.durationLabel ? `${entry.path} · ${entry.durationLabel}` : entry.path;
  return `<li class="track-row" data-playlist-entry data-entry-path="${escapeHtml(entry.path)}">
<button class="track-play" type="button" hidden aria-pressed="false" aria-label="Play ${escapeHtml(entry.title)}" data-play-key="${escapeHtml(entry.key)}"><span class="track-play-glyph" aria-hidden="true">▶</span></button>
<span class="track-index" aria-hidden="true">${entry.position}</span>
<a class="track" href="${escapeHtml(entry.href)}">
<span class="track-text">
<span class="track-title" title="${escapeHtml(entry.path)}">${escapeHtml(entry.title)}</span>
<span class="track-meta">${escapeHtml(meta)}</span>
<code class="playlist-entry-key">${escapeHtml(entry.key)}</code>
</span>
</a></li>`;
}

function playlistInvalidSection(entries) {
  if (!entries.length) return "";
  const items = entries
    .map((entry) => `<li><code>${escapeHtml(entry.path)}</code> — ${escapeHtml(entry.reason)}</li>`)
    .join("");
  return `<details class="panel disclosure playlist-invalid">
<summary>${entries.length} ${entries.length === 1 ? "entry" : "entries"} not playable</summary>
<ul>${items}</ul>
</details>`;
}

export function renderPlaylistPage(model) {
  const counts = [
    `${model.sourceCount} ${model.sourceCount === 1 ? "entry" : "entries"} in the file`,
    `${model.queuedCount} queued for playback`,
    `${model.invalidCount} ${model.invalidCount === 1 ? "entry" : "entries"} not playable`,
  ];

  const queue = model.queue.length
    ? `<section class="browse-section" aria-labelledby="queue-heading">
<h2 class="section-label" id="queue-heading">Queue</h2>
<ol class="tracks playlist-queue">${model.queue.map(playlistQueueRow).join("")}</ol>
</section>`
    : "";

  const empty =
    model.sourceCount === 0
      ? `<div class="empty"><p>This playlist has no entries.</p></div>`
      : model.queue.length === 0
        ? `<div class="empty"><p>No entry in this playlist can be played.</p></div>`
        : "";

  const playAll = model.queue.length
    ? `<button class="button-primary" type="button" data-play-playlist aria-controls="now-playing" hidden>Play playlist</button>`
    : "";

  // The download is the original file from the Worker, not a signed S3 URL, and
  // the copy control is revealed by playlist.js so it is never a dead button.
  const actions = `<div class="playlist-actions">
${playAll}
<a class="button" href="${escapeHtml(model.downloadHref)}">Download playlist</a>
<button class="button" type="button" data-copy-playlist-paths data-copy-paths="${escapeHtml(JSON.stringify(model.sourcePaths))}" hidden>Copy all paths</button>
<a class="track-back" href="${escapeHtml(model.backHref)}">Back to the folder</a>
</div>
<p class="copy-status muted small" role="status" aria-live="polite" data-copy-status></p>`;

  const body = `${header(model.crumbs)}
<main class="playlist-page" id="main">
<h1 class="page-title">${escapeHtml(model.title)}</h1>
<p class="playlist-file muted small">Playlist: ${escapeHtml(model.fileName)}${model.fileSizeLabel ? ` · ${escapeHtml(model.fileSizeLabel)}` : ""}</p>
<p class="playlist-counts">${escapeHtml(counts.join(" · "))}</p>
<p class="notice">Entries play in the order listed in the file. Playback is tied to this page; opening another page stops it. Queued entries are resolved from the file, and S3 is asked for each object only when it plays, so a missing object fails at that point rather than before.</p>
${actions}
${queue}
${empty}
${playlistInvalidSection(model.invalid)}
</main>
${model.queue.length ? nowPlayingBar({ playPrefix: model.playPrefix, playlistKey: model.playlistKey }) : ""}`;

  return layout({ title: model.title, body, scripts: ["/player.js", "/playlist.js"] });
}

export function renderErrorPage({ status, title, message, hint = "", backHref = "/browse", backLabel = "Back to the tracks" }) {
  const body = `${header([{ label: "All tracks", href: "/browse" }])}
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
  const body = `${header([])}
<main id="main">
<h1 class="page-title">${escapeHtml(title)}</h1>
<p class="notice error">${escapeHtml(message)}</p>
</main>`;
  return { html: layout({ title, body }), status };
}
