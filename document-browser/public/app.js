// Document Browser single-page application.
//
// Vanilla ES modules, hash routing, DOM built with createElement/textContent (no
// innerHTML anywhere). Every view is a thin layer over the catalog API: the
// browser holds no document content and no credentials, and the Worker
// authenticates each request through Cloudflare Access.
//
// The listing and document screens are URL-driven. The inbox review queue is the
// one in-memory exception: entering review snapshots the loaded ids and the
// originating URL, each document is re-read by id, and the snapshot is dropped on
// leaving the document route. Purely presentational URL/selection rules live in
// ui.js so they can be unit-tested in Node.

import { ApiError, api, contentUrl, downloadDocument, fetchText } from "./api.js";
import { formatBytes, formatDate, formatTimestamp, kindLabel, kindOf, plural, typeLabel } from "./format.js";
import { renderMarkdown } from "./markdown.js";
import { mountPdfViewer } from "./viewer.js";
import {
  FILTER_FORM_KEYS,
  MAX_BULK_SELECTION,
  NO_EXTENSION,
  SORT_OPTIONS,
  applySelection,
  describeActiveFilters,
  filterParamsFromEntries,
  reviewProgress,
  reviewShortcutFor,
  sortParams,
  withoutFilter,
} from "./ui.js";

const view = document.querySelector("#view");
const navList = document.querySelector("#nav-list");
const headerStatus = document.querySelector("#header-status");
const bulkBar = document.querySelector("#bulk-bar");
const toastEl = document.querySelector("#toast");

// The fixed bulk bar wraps to different heights on narrow screens; toasts
// offset themselves from its measured height so the two never overlap.
const bulkBarObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => syncBulkHeight()) : null;
bulkBarObserver?.observe(bulkBar);
const toastMessage = document.querySelector("#toast-message");
const toastClose = document.querySelector("#toast-close");
const modalRoot = document.querySelector("#modal-root");
const searchForm = document.querySelector("#search-form");
const searchInput = document.querySelector("#search-input");
const searchClear = document.querySelector("#search-clear");
const searchKbd = document.querySelector("#search-kbd");
const routeProgress = document.querySelector("#route-progress");
const routeStatus = document.querySelector("#route-status");

const SITE_TITLE = "Document Browser";
const FILTERS_OPEN_KEY = "document-browser:filters-open";
const NARROW_QUERY = "(max-width: 720px)";

function filtersOpenKey(narrow = window.matchMedia(NARROW_QUERY).matches) {
  return `${FILTERS_OPEN_KEY}:${narrow ? "narrow" : "wide"}`;
}

const state = {
  taxonomy: { tags: [], correspondents: [], documentTypes: [] },
  taxonomyLoaded: false,
  stats: null,
  rows: new Map(),
  selection: new Set(),
  nextCursor: null,
  renderToken: 0,
  viewer: null,
  lastListing: null,
  restoreScroll: null,
  bulkPending: false,
  inboxCount: null,
  inboxReview: null,
  reviewPrefetch: null,
  reviewActions: null,
};

let routeTimer = null;
let modalSequence = 0;

/* ------------------------------------------------------------------- DOM ---- */

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key === "attrs") {
      for (const [name, attrValue] of Object.entries(value)) node.setAttribute(name, String(attrValue));
    } else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (value === true) node.setAttribute(key, "");
    else node.setAttribute(key, String(value));
  }
  for (const child of children.flat(4)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

/**
 * Replaces a button's label with a progress label and disables it. The idle
 * label is remembered on the element so nested operations cannot lose it.
 */
function setPending(button, pendingLabel, pending) {
  if (!button) return;
  if (pending) {
    if (!button.dataset.idleLabel) button.dataset.idleLabel = button.textContent;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.textContent = pendingLabel;
  } else {
    button.disabled = false;
    button.removeAttribute("aria-busy");
    button.textContent = button.dataset.idleLabel || pendingLabel;
    delete button.dataset.idleLabel;
  }
}

/* ---------------------------------------------------------------- feedback ---- */

function hideToast() {
  toastEl.hidden = true;
}

function toast(message, { error = false, duration } = {}) {
  toastMessage.textContent = message;
  toastEl.className = error ? "toast error" : "toast";
  toastEl.hidden = false;
  toastEl.setAttribute("role", error ? "alert" : "status");
  toastEl.setAttribute("aria-live", error ? "assertive" : "polite");
  clearTimeout(toastEl._timer);
  toastEl._timer = setTimeout(hideToast, duration ?? (error ? 7000 : 3500));
}

toastClose.addEventListener("click", hideToast);

function reportError(error) {
  const message = error instanceof ApiError || error instanceof Error ? error.message : "Something went wrong";
  toast(message, { error: true });
}

function setPageMeta(title, announcement) {
  document.title = title ? `${title} · ${SITE_TITLE}` : SITE_TITLE;
  if (announcement) routeStatus.textContent = announcement;
}

function applyMeta(node) {
  const meta = node?._meta;
  setPageMeta(meta?.title || "", meta?.announcement || meta?.title || "");
}

function skeletonView() {
  return el(
    "div",
    { class: "skeleton-page", "aria-hidden": "true" },
    el("div", { class: "skeleton-block skeleton-head" }),
    el("div", { class: "skeleton-block skeleton-panel" }),
    Array.from({ length: 6 }, () => el("div", { class: "skeleton-block skeleton-row" })),
  );
}

let routeFocusActive = false;

function focusRoute() {
  // Moving focus to main is for screen-reader orientation. The huge container
  // must not paint a focus ring on every navigation, but a real skip-link focus
  // still should. Keep the class until the view loses focus.
  if (!routeFocusActive) {
    routeFocusActive = true;
    view.classList.add("programmatic-focus");
    view.addEventListener(
      "blur",
      () => {
        routeFocusActive = false;
        view.classList.remove("programmatic-focus");
      },
      { once: true },
    );
  }
  view.focus({ preventScroll: true });
}

function beginRoute() {
  routeProgress.classList.add("is-active");
  view.setAttribute("aria-busy", "true");
  clearTimeout(routeTimer);
  routeTimer = setTimeout(() => {
    if (!view.childElementCount) view.replaceChildren(skeletonView());
    else view.classList.add("is-stale");
  }, 150);
}

function endRoute() {
  clearTimeout(routeTimer);
  routeTimer = null;
  routeProgress.classList.remove("is-active");
  view.removeAttribute("aria-busy");
  view.classList.remove("is-stale");
}

/* ---------------------------------------------------------------- modal ----- */

function focusableIn(container) {
  return [...container.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter(
    (node) => node.offsetParent !== null,
  );
}

function openModal({ title, description, fields = [], submitLabel = "Save" }) {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement;
    const prefix = `modal-${++modalSequence}-`;
    const titleId = `${prefix}title`;
    const errorId = `${prefix}error`;
    const descriptionId = description ? `${prefix}description` : null;
    const error = el("p", { class: "modal-error", id: errorId, role: "alert", hidden: true });

    const inputs = new Map();
    const formId = `${prefix}form`;
    // Custom validation below owns the error text and focus; native constraint
    // validation would block submit before that code can run.
    const form = el("form", { class: "meta-form", id: formId, novalidate: true });

    for (const field of fields) {
      const id = `${prefix}${field.name}`;
      let input;
      if (field.type === "select") {
        input = el(
          "select",
          { id, name: field.name },
          (field.options || []).map((option) =>
            el("option", { value: String(option.value), selected: String(option.value) === String(field.value ?? "") }, option.label),
          ),
        );
      } else if (field.type === "textarea") {
        input = el("textarea", { id, name: field.name, placeholder: field.placeholder || "" });
        input.value = field.value || "";
      } else {
        input = el("input", {
          id,
          type: field.type || "text",
          name: field.name,
          value: field.value ?? "",
          placeholder: field.placeholder || "",
          autocomplete: "off",
        });
      }
      if (field.required) input.required = true;
      input.addEventListener("input", () => input.removeAttribute("aria-invalid"));
      inputs.set(field.name, input);
      form.append(el("div", { class: "field" }, el("label", { for: id }, field.label), input));
    }

    // The action row sits outside the form for layout, so bind the button to
    // the form explicitly; otherwise clicking Save/Add never submits it.
    const submit = el("button", { type: "submit", class: "primary", form: formId }, submitLabel);
    const cancel = el("button", { type: "button" }, "Cancel");

    const dialog = el(
      "div",
      {
        class: "modal",
        role: "dialog",
        "aria-modal": "true",
        "aria-labelledby": titleId,
        "aria-describedby": [descriptionId, errorId].filter(Boolean).join(" "),
      },
      el("h2", { id: titleId, text: title }),
      description ? el("p", { class: "muted small", id: descriptionId }, description) : null,
      form,
      error,
      el("div", { class: "modal-actions" }, cancel, submit),
    );
    const backdrop = el("div", { class: "modal-backdrop" }, dialog);

    function close(value) {
      document.removeEventListener("keydown", onKey);
      backdrop.remove();
      if (previousFocus?.isConnected) previousFocus.focus?.();
      resolve(value);
    }

    function onKey(event) {
      if (event.key === "Escape") {
        event.preventDefault();
        close(null);
        return;
      }
      if (event.key !== "Tab") return;
      const items = focusableIn(dialog);
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (!dialog.contains(active)) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    }

    cancel.addEventListener("click", () => close(null));
    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop) close(null);
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const values = {};
      for (const [name, input] of inputs) values[name] = input.value;
      const missing = fields.filter((field) => field.required && !String(values[field.name] || "").trim());
      if (missing.length) {
        for (const field of missing) inputs.get(field.name)?.setAttribute("aria-invalid", "true");
        error.textContent = "Please fill in the required fields.";
        error.hidden = false;
        inputs.get(missing[0].name)?.focus();
        return;
      }
      close(values);
    });

    document.addEventListener("keydown", onKey);
    modalRoot.append(backdrop);
    const first = inputs.values().next().value;
    first?.focus();
  });
}

/* --------------------------------------------------------------- routing ---- */

function parseHash() {
  const raw = window.location.hash.replace(/^#/, "") || "/documents";
  const [pathPart, queryPart = ""] = raw.split("?");
  const segments = pathPart.split("/").filter(Boolean);
  return { segments, path: pathPart || "/", query: new URLSearchParams(queryPart) };
}

function navigate(path, query) {
  const params = query instanceof URLSearchParams ? query.toString() : new URLSearchParams(query || {}).toString();
  window.location.hash = `#${path}${params ? `?${params}` : ""}`;
}

function queryObject(params) {
  const object = {};
  for (const [key, value] of params) object[key] = value;
  return object;
}

function setActive(section) {
  for (const link of navList.querySelectorAll("a[data-nav]")) {
    if (link.dataset.nav === section) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
}

function rememberListingOrigin() {
  const hash = window.location.hash || "#/documents";
  if (/^#\/(documents|inbox|folders)(\/|\?|$)/.test(hash)) state.lastListing = { hash, scrollY: window.scrollY };
}

/**
 * Remembers the loaded inbox page as a review queue. The ids and the originating
 * URL are a snapshot: each document is fetched fresh when it is displayed, and
 * the inbox is reloaded from its first page when the queue ends.
 */
function rememberInboxReview(id) {
  if (!/^#\/inbox(\/|\?|$)/.test(window.location.hash || "")) return;
  const ids = [...state.rows.keys()];
  if (!ids.includes(Number(id))) return;
  state.inboxReview = {
    ids,
    total: Number.isFinite(state.inboxCount) ? state.inboxCount : ids.length,
    adjusted: new Set(),
    originHash: window.location.hash || "#/inbox",
  };
}

/* ------------------------------------------------------------- taxonomy ----- */

async function ensureTaxonomy(force = false) {
  if (state.taxonomyLoaded && !force) return state.taxonomy;
  const [tags, correspondents, types] = await Promise.all([
    api("/api/tags"),
    api("/api/correspondents"),
    api("/api/document-types"),
  ]);
  state.taxonomy = {
    tags: tags.tags || [],
    correspondents: correspondents.correspondents || [],
    documentTypes: types.documentTypes || [],
  };
  state.taxonomyLoaded = true;
  return state.taxonomy;
}

async function refreshStats() {
  try {
    const { stats } = await api("/api/stats");
    state.stats = stats;
    renderHeader();
    return stats;
  } catch (error) {
    reportError(error);
    return null;
  }
}

function renderHeader() {
  const stats = state.stats;
  if (!stats) {
    headerStatus.textContent = "";
    return;
  }
  const total = stats.documents.total;
  const sync = stats.sync;
  const syncLabel = sync ? `sync ${sync.status}` : "never synced";
  headerStatus.textContent = `${plural(total, "document")} · ${syncLabel}`;

  const foot = document.querySelector("#sidebar-foot");
  if (!foot) return;
  foot.replaceChildren(
    el("div", null, el("strong", null, String(total)), " catalogued"),
    el("div", null, sync?.finishedAt ? `Synced ${formatTimestamp(sync.finishedAt)}` : "Not synced yet"),
    stats.storage?.databaseSizeBytes ? el("div", null, `Catalogue ${formatBytes(stats.storage.databaseSizeBytes)}`) : null,
  );
}

/* --------------------------------------------------------------- listing ---- */

function extensionOptions(selected, id) {
  const extensions = state.stats?.documents?.byExtension || [];
  return el(
    "select",
    { name: "extensions", id },
    el("option", { value: "" }, "Any type"),
    extensions.map((row) =>
      el(
        "option",
        // The empty value belongs to “Any type”; extensionless files need their
        // own sentinel or the two options would be indistinguishable.
        { value: row.extension || NO_EXTENSION, selected: (row.extension || NO_EXTENSION) === selected },
        row.extension ? `.${row.extension} (${row.count})` : `no extension (${row.count})`,
      ),
    ),
  );
}

function tagOptions(selected, id) {
  return el(
    "select",
    { name: "tagIds", id },
    el("option", { value: "" }, "Any tag"),
    state.taxonomy.tags.map((tag) => el("option", { value: String(tag.id), selected: String(tag.id) === String(selected) }, `#${tag.name}`)),
  );
}

function normalizedRouteFilter(params, key) {
  const value = params.get(key) || "";
  return key === "status" && value === "catalogued" ? "" : value;
}

function formFiltersChanged(form, route) {
  const current = filterParamsFromEntries(new FormData(form).entries());
  const inbox = route.path === "/inbox";
  return FILTER_FORM_KEYS.some((key) => {
    // The inbox hides the catalog-state control because the queue is always
    // catalogued; an old status parameter must not leave the form dirty.
    if (inbox && key === "status") return false;
    return (current.get(key) || "") !== normalizedRouteFilter(route.query, key);
  });
}

function clearFilters(route) {
  const next = new URLSearchParams();
  const sort = route.query.get("sort");
  const direction = route.query.get("direction");
  if (sort) next.set("sort", sort);
  if (direction) next.set("direction", direction);
  navigate(route.path, next);
}

function removeFilter(route, chip) {
  navigate(route.path, withoutFilter(route.query, chip.key));
}

function activeFiltersRow(route) {
  const filters = describeActiveFilters(route.query, state.taxonomy, { inbox: route.path === "/inbox" });
  if (!filters.length) return null;
  return el(
    "div",
    { class: "active-filters", role: "group", "aria-label": `${filters.length} active filter${filters.length === 1 ? "" : "s"}` },
    filters.map((chip) =>
      el(
        "span",
        { class: "filter-chip" },
        el("span", { class: "filter-chip-label" }, chip.label),
        el("span", { class: "filter-chip-value" }, chip.value),
        el("button", { type: "button", "aria-label": `Remove filter: ${chip.label} ${chip.value}`, onclick: () => removeFilter(route, chip) }, "×"),
      ),
    ),
    el("button", { type: "button", class: "ghost small clear-filters", onclick: () => clearFilters(route) }, "Clear all"),
  );
}

function filterPanel(route, { reminder, inbox = false } = {}) {
  const params = route.query;
  const form = el("form", { class: "filters", role: "search", "aria-label": "Filter documents" });

  const qField = el(
    "div",
    { class: "field" },
    el("label", { for: "f-q" }, "Text"),
    el("input", { id: "f-q", name: "q", type: "search", value: params.get("q") || "", placeholder: "filename, path, notes" }),
  );
  const extField = el("div", { class: "field" }, el("label", { for: "f-ext" }, "File type"), extensionOptions(params.get("extensions") || "", "f-ext"));
  const tagField = el("div", { class: "field" }, el("label", { for: "f-tag" }, "Tag"), tagOptions(params.get("tagIds") || "", "f-tag"));
  const correspondentField = el(
    "div",
    { class: "field" },
    el("label", { for: "f-correspondent" }, "Correspondent"),
    el(
      "select",
      { name: "correspondentId", id: "f-correspondent" },
      el("option", { value: "" }, "Any"),
      state.taxonomy.correspondents.map((row) => el("option", { value: String(row.id), selected: String(row.id) === params.get("correspondentId") }, row.name)),
    ),
  );
  const typeField = el(
    "div",
    { class: "field" },
    el("label", { for: "f-type" }, "Document type"),
    el(
      "select",
      { name: "documentTypeId", id: "f-type" },
      el("option", { value: "" }, "Any"),
      state.taxonomy.documentTypes.map((row) => el("option", { value: String(row.id), selected: String(row.id) === params.get("documentTypeId") }, row.name)),
    ),
  );
  const dateField = el(
    "div",
    { class: "field" },
    el("label", { for: "f-date-from" }, "Document date from"),
    el("input", { id: "f-date-from", name: "docDateFrom", type: "date", value: params.get("docDateFrom") || "" }),
  );
  const sizeField = el(
    "div",
    { class: "field" },
    el("label", { for: "f-size" }, "Min size (KB)"),
    el("input", {
      id: "f-size",
      name: "minSizeKb",
      type: "number",
      min: "0",
      value: params.get("minSize") ? String(Math.round(Number(params.get("minSize")) / 1024)) : "",
    }),
  );
  // The inbox only contains catalogued documents, so its state is fixed. Hide
  // the control rather than offering a filter that cannot change the queue.
  const statusField = inbox
    ? null
    : el(
        "div",
        { class: "field" },
        el("label", { for: "f-status" }, "Catalog state"),
        el(
          "select",
          { name: "status", id: "f-status" },
          [
            ["catalogued", "In the bucket"],
            ["missing", "Missing from the bucket"],
            ["all", "Any"],
          ].map(([value, label]) => el("option", { value, selected: (params.get("status") || "catalogued") === value }, label)),
        ),
      );

  const apply = el("button", { type: "submit", class: "primary" }, "Apply filters");
  const clear = el("button", { type: "button" }, "Clear");
  clear.addEventListener("click", () => clearFilters(route));

  const dirty = el("span", { class: "filter-dirty", role: "status", hidden: true }, "Filters changed — apply to update the results.");

  const save = el("button", { type: "button" }, "Save search");
  save.addEventListener("click", async () => {
    const values = await openModal({
      title: "Save this search",
      fields: [{ name: "name", label: "Name", required: true, value: params.get("q") || "Saved search" }],
      submitLabel: "Save",
    });
    if (!values) return;
    try {
      const saved = new URLSearchParams(params);
      saved.delete("limit");
      saved.delete("cursor");
      await api("/api/saved-searches", { method: "POST", body: { name: values.name, filters: queryObject(saved) } });
      toast("Search saved.");
    } catch (error) {
      reportError(error);
    }
  });

  function updateDirty() {
    const changed = formFiltersChanged(form, route);
    dirty.hidden = !changed;
    apply.classList.toggle("attention", changed);
  }

  const fields = [qField, extField, tagField, correspondentField, typeField, dateField, sizeField];
  if (statusField) fields.push(statusField);
  form.append(...fields);
  form.append(el("div", { class: "filter-actions" }, apply, clear, save, dirty));

  form.addEventListener("input", updateDirty);
  form.addEventListener("change", updateDirty);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    // On a narrow screen, applying filters should reveal the results rather
    // than leave the form open over them; the chips above the results are the
    // persistent summary of what is active.
    if (window.matchMedia(NARROW_QUERY).matches) {
      try {
        window.sessionStorage.setItem(filtersOpenKey(true), "false");
      } catch {
        /* session storage is optional */
      }
    }
    // Preserve filters the form does not own (folder, MIME, notes, S3 dates)
    // instead of silently dropping them when the form is applied.
    const next = new URLSearchParams(route.query);
    for (const key of FILTER_FORM_KEYS) next.delete(key);
    for (const [key, value] of filterParamsFromEntries(new FormData(form).entries())) next.set(key, value);
    next.delete("cursor");
    navigate(route.path, next);
  });

  const active = describeActiveFilters(params, state.taxonomy, { inbox });
  const narrow = window.matchMedia(NARROW_QUERY).matches;
  let stored = null;
  try {
    stored = window.sessionStorage.getItem(filtersOpenKey(narrow));
  } catch {
    stored = null;
  }
  // Wide screens keep active filters visible; narrow screens start with the
  // results and rely on the summary badge and chips. An explicit session
  // choice wins on narrow screens.
  const open = !narrow && active.length > 0 ? true : stored === null ? !narrow : stored === "true";

  const details = el(
    "details",
    { class: "panel filter-panel", open },
    el(
      "summary",
      { class: "filter-summary" },
      el("span", { class: "filter-summary-title" }, "Filters"),
      active.length ? el("span", { class: "badge accent" }, String(active.length)) : null,
      el("span", { class: "filter-summary-hint" }, active.length ? "Active — refine the catalog" : "Narrow the catalog"),
    ),
    reminder ? el("p", { class: "notice" }, reminder) : null,
    form,
  );
  // Persist only a user-driven summary click. The initial/forced open state
  // must not overwrite a collapsed preference for the session.
  details.querySelector("summary").addEventListener("click", () => {
    setTimeout(() => {
      try {
        window.sessionStorage.setItem(filtersOpenKey(), details.open ? "true" : "false");
      } catch {
        /* session storage is optional */
      }
    }, 0);
  });

  return details;
}

function sortHeader(column, label, { sort, direction, onSort }) {
  const active = sort === column;
  const ariaSort = active ? (direction === "asc" ? "ascending" : "descending") : "none";
  const content = onSort
    ? el(
        "button",
        {
          type: "button",
          class: "sort-button",
          onclick: () => onSort(column),
          "aria-label": `Sort by ${label}${active ? `, currently ${ariaSort}` : ""}`,
        },
        label,
        el("span", { class: `sort-arrow${active ? "" : " muted"}`, "aria-hidden": "true" }, active ? (direction === "asc" ? "↑" : "↓") : "↕"),
      )
    : label;
  return el("th", { scope: "col", role: "columnheader", "aria-sort": onSort ? ariaSort : null }, content);
}

function labeledCell(label, content, props = {}) {
  return el("td", { ...props, role: "cell" }, el("span", { class: "cell-label" }, label), content);
}

function typePill(document) {
  const kind = kindOf(document.extension, document.mimeType);
  return el("span", { class: `type-pill kind-${kind}` }, document.extension ? document.extension.slice(0, 5) : kindLabel(kind).slice(0, 4));
}

function documentRow(document, { selectable = true } = {}) {
  const kind = kindOf(document.extension, document.mimeType);
  const row = el("tr", { dataset: { id: String(document.id) }, role: "row" });
  if (state.selection.has(document.id)) row.classList.add("is-selected");

  if (selectable) {
    const checkbox = el("input", { type: "checkbox", "aria-label": `Select ${document.filename}` });
    checkbox.checked = state.selection.has(document.id);
    checkbox.addEventListener("change", () => {
      const accepted = toggleSelection(document.id, checkbox.checked);
      if (!accepted) checkbox.checked = false;
      row.classList.toggle("is-selected", checkbox.checked);
      updateBulkBar();
      syncSelectionControls();
    });
    // A wrapping label makes the whole 28 px target clickable, not just the
    // browser's small default checkbox glyph.
    row.append(el("td", { class: "select-cell", role: "cell" }, el("label", { class: "checkbox-target" }, checkbox)));
  }

  const folderPath = document.folder || "";
  row.append(
    el(
      "td",
      { role: "cell" },
      el(
        "div",
        { class: "doc-name" },
        typePill(document),
        el(
          "div",
          { style: "min-width:0" },
          el(
            "a",
            {
              href: `#/doc/${document.id}`,
              onclick: () => {
                rememberListingOrigin();
                rememberInboxReview(document.id);
              },
            },
            document.filename,
          ),
          el(
            "span",
            { class: "doc-sub" },
            folderPath ? el("a", { href: `#/folders?folder=${encodeURIComponent(folderPath)}`, class: "muted" }, folderPath) : el("span", { class: "muted" }, "bucket root"),
            document.status === "missing" ? el("span", { class: "badge warn", style: "margin-left:6px" }, "missing") : null,
            document.reviewedAt ? null : el("span", { class: "badge", style: "margin-left:6px" }, "unreviewed"),
          ),
        ),
      ),
    ),
    labeledCell("Size", formatBytes(document.size), { class: "small" }),
    labeledCell("Type", typeLabel(document.extension, document.mimeType), { class: "small", title: document.mimeType }),
    labeledCell("Modified", formatDate(document.s3LastModified), { class: "small" }),
    labeledCell("Doc date", document.documentDate || "—", { class: "small" }),
    labeledCell(
      "Labels",
      el(
        "span",
        null,
        tagChips(document.tags),
        document.correspondentName ? el("span", { class: "chip" }, document.correspondentName) : null,
      ),
    ),
  );

  return row;
}

function documentTable(documents, { selectable = true, sortable = false, sort = "path", direction = "asc", onSort = null } = {}) {
  const body = el("tbody", { role: "rowgroup" });
  for (const document of documents) body.append(documentRow(document, { selectable }));

  return el(
    "table",
    { class: "doc-table", role: "table", "aria-label": "Catalogued documents" },
    el("caption", { class: "visually-hidden" }, "Documents in the catalog"),
    el(
      "thead",
      { role: "rowgroup" },
      el(
        "tr",
        { role: "row" },
        selectable ? el("th", { scope: "col", role: "columnheader" }, el("span", { class: "visually-hidden" }, "Select")) : null,
        sortHeader("name", "Document", { sort, direction, onSort: sortable ? onSort : null }),
        sortHeader("size", "Size", { sort, direction, onSort: sortable ? onSort : null }),
        el("th", { scope: "col", role: "columnheader" }, "Type"),
        sortHeader("modified", "S3 modified", { sort, direction, onSort: sortable ? onSort : null }),
        sortHeader("doc_date", "Doc date", { sort, direction, onSort: sortable ? onSort : null }),
        el("th", { scope: "col", role: "columnheader" }, "Labels"),
      ),
    ),
    body,
  );
}

function toggleSelection(id, checked) {
  if (state.bulkPending) return !checked;
  const result = applySelection(state.selection, id, checked);
  if (result.capped) {
    toast(`Bulk actions cover up to ${MAX_BULK_SELECTION} documents at a time.`);
    return false;
  }
  state.selection = result.selection;
  return true;
}

function syncSelectionControls() {
  const ids = [...state.rows.keys()];
  const shownSelected = ids.filter((id) => state.selection.has(id)).length;
  for (const box of view.querySelectorAll(".select-shown")) {
    box.checked = ids.length > 0 && shownSelected === ids.length;
    box.indeterminate = shownSelected > 0 && shownSelected < ids.length;
    box.disabled = ids.length === 0 || state.bulkPending;
  }
  for (const node of view.querySelectorAll(".selection-count")) {
    node.textContent = ids.length ? `${state.selection.size} of ${ids.length} shown selected` : "";
  }
  document.body.classList.toggle("has-bulk", state.selection.size > 0);
}

function selectShownControl() {
  const box = el("input", { type: "checkbox", class: "select-shown", "aria-label": "Select all shown documents" });
  box.addEventListener("change", () => {
    if (state.bulkPending) {
      box.checked = false;
      return;
    }
    if (box.checked) {
      let capped = false;
      for (const id of state.rows.keys()) {
        if (state.selection.has(id)) continue;
        if (state.selection.size >= MAX_BULK_SELECTION) {
          capped = true;
          break;
        }
        state.selection.add(id);
      }
      if (capped) toast(`Selected ${MAX_BULK_SELECTION} documents; bulk actions cover up to ${MAX_BULK_SELECTION} at a time.`);
    } else {
      state.selection.clear();
    }
    for (const row of view.querySelectorAll(".doc-table tbody tr")) {
      const checkbox = row.querySelector("input[type=checkbox]");
      if (!checkbox) continue;
      checkbox.checked = state.selection.has(Number(row.dataset.id));
      row.classList.toggle("is-selected", checkbox.checked);
    }
    updateBulkBar();
    syncSelectionControls();
  });
  return el("label", { class: "select-shown-label" }, el("span", { class: "checkbox-target" }, box), "Select shown");
}

function sortControl(route, sort, direction) {
  const select = el(
    "select",
    {
      class: "sort-select",
      "aria-label": "Sort by",
      onchange: (event) => {
        const next = new URLSearchParams(route.query);
        next.set("sort", event.target.value);
        next.set("direction", direction);
        next.delete("cursor");
        navigate(route.path, next);
      },
    },
    SORT_OPTIONS.map((option) => el("option", { value: option.value, selected: option.value === sort }, option.label)),
  );
  const toggle = el(
    "button",
    {
      type: "button",
      class: "small",
      // The visible state is the accessible name; the tooltip names the action.
      title: direction === "asc" ? "Reverse to descending" : "Reverse to ascending",
      onclick: () => {
        const next = new URLSearchParams(route.query);
        next.set("sort", sort);
        next.set("direction", direction === "asc" ? "desc" : "asc");
        next.delete("cursor");
        navigate(route.path, next);
      },
    },
    direction === "asc" ? "Ascending ↑" : "Descending ↓",
  );
  return el("div", { class: "sort-control" }, el("span", { class: "small muted" }, "Sort"), select, toggle);
}

function resultBar(route, { total, sort, direction, sortable = true } = {}) {
  return el(
    "div",
    { class: "result-bar" },
    el(
      "div",
      { class: "result-summary" },
      selectShownControl(),
      el("span", { class: "result-count" }, `${plural(state.rows.size, "document")} shown of ${total} matching`),
      el("span", { class: "selection-count small muted", role: "status", "aria-live": "polite" }),
    ),
    sortable ? sortControl(route, sort, direction) : null,
  );
}

function inboxZeroState() {
  return el(
    "div",
    { class: "empty" },
    el("h2", null, "Inbox zero"),
    el("p", null, "Every catalogued document has been reviewed."),
    el("div", { class: "empty-actions" }, el("a", { class: "button", href: "#/documents" }, "Browse all documents")),
  );
}

function emptyListingState(route, { inbox, filters, unreviewed = null }) {
  // A filtered view with zero matches is not necessarily an empty inbox. If the
  // whole inbox is empty, say so; otherwise keep the filter-specific message.
  if (inbox && unreviewed === 0) return inboxZeroState();
  if (filters.length) {
    return el(
      "div",
      { class: "empty" },
      el("h2", null, "No documents match these filters"),
      el("p", null, "Remove a filter or clear them all to see the catalog again."),
      el("div", { class: "empty-actions" }, el("button", { type: "button", class: "primary", onclick: () => clearFilters(route) }, "Clear filters")),
    );
  }
  if (inbox) return inboxZeroState();
  return el(
    "div",
    { class: "empty" },
    el("h2", null, "The catalog is empty"),
    el("p", null, "Open Settings and run a sync to read the bucket into the catalog."),
    el("div", { class: "empty-actions" }, el("a", { class: "button primary", href: "#/settings" }, "Open Settings")),
  );
}

function inboxProgress(total, unreviewed) {
  if (!total) return null;
  const progress = reviewProgress(total, unreviewed);
  return el(
    "div",
    { class: "inbox-progress" },
    el(
      "div",
      {
        class: "progress",
        role: "progressbar",
        "aria-valuemin": "0",
        "aria-valuemax": String(progress.total),
        "aria-valuenow": String(progress.reviewed),
        "aria-label": progress.label,
      },
      el("div", { style: `width:${progress.percent}%` }),
    ),
    el("p", { class: "small muted" }, progress.label),
  );
}

async function buildListing(route, { inbox = false } = {}) {
  setActive(inbox ? "inbox" : "documents");
  await ensureTaxonomy();
  if (!state.stats) await refreshStats();

  const params = new URLSearchParams(route.query);
  params.set("limit", "50");
  params.delete("cursor");

  const endpoint = inbox ? "/api/inbox" : "/api/documents";
  const data = await api(endpoint, { query: queryObject(params) });

  state.rows = new Map(data.documents.map((document) => [document.id, document]));
  state.selection = new Set();
  state.nextCursor = data.nextCursor;
  state.inboxCount = inbox ? Number(data.inboxCount ?? data.total) : null;

  const heading = inbox ? "Inbox" : "All documents";
  const q = route.query.get("q") || "";
  const sort = data.sort || params.get("sort") || "path";
  const direction = data.direction || (sort === "name" || sort === "path" ? "asc" : "desc");
  const filters = describeActiveFilters(route.query, state.taxonomy, { inbox });
  const total = Number(state.stats?.documents?.total ?? 0);
  const unreviewed = inbox ? Number(data.inboxCount ?? data.total) : null;
  const startDocument = inbox ? data.documents[0] : null;

  const container = el("div");
  container._meta = {
    title: heading,
    announcement: `${heading}${q ? `, search “${q}”` : ""}. ${plural(data.total, "match", "matches")}.${inbox ? ` ${plural(unreviewed, "document")} unreviewed in the catalogue.` : ""}`,
  };

  container.append(
    el(
      "div",
      { class: "page-head" },
      el(
        "div",
        null,
        el("h1", null, heading),
        el(
          "p",
          null,
          inbox
            ? "Documents you have not reviewed yet. Marking one reviewed removes it from the inbox. Tags, correspondent, type, date and notes are optional and can be added later."
            : "The catalog mirrors the bucket. Nothing here renames or moves an original object.",
        ),
        inbox ? inboxProgress(total, unreviewed) : null,
      ),
      el(
        "div",
        { class: "page-actions" },
        el("span", { class: "badge accent" }, inbox ? `${unreviewed} unreviewed` : plural(data.total, "match", "matches")),
        inbox && startDocument
          ? el(
              "a",
              {
                class: "button primary",
                href: `#/doc/${startDocument.id}`,
                onclick: () => {
                  rememberListingOrigin();
                  rememberInboxReview(startDocument.id);
                },
              },
              "Start reviewing",
            )
          : null,
      ),
    ),
    filterPanel(route, {
      reminder: "Search covers filenames, object paths, tags, correspondents, types and notes. Document contents are not indexed.",
      inbox,
    }),
  );

  const chips = activeFiltersRow(route);
  if (chips) container.append(chips);

  if (!data.documents.length) {
    container.append(emptyListingState(route, { inbox, filters, unreviewed }));
    return container;
  }

  const table = documentTable(data.documents, {
    sort,
    direction,
    sortable: true,
    onSort: (column) => navigate(route.path, sortParams(route.query, column, sort, direction)),
  });
  const tableBody = table.querySelector("tbody");
  container.append(resultBar(route, { total: data.total, sort, direction }), table);

  if (data.nextCursor) {
    let cursor = data.nextCursor;
    const loadMore = el("button", { type: "button" }, "Load more");
    const moreWrap = el("div", { class: "load-more" }, loadMore);
    loadMore.addEventListener("click", async () => {
      if (loadMore.disabled) return;
      setPending(loadMore, "Loading…", true);
      try {
        const nextParams = new URLSearchParams(params);
        nextParams.set("cursor", cursor);
        const next = await api(endpoint, { query: queryObject(nextParams) });
        for (const document of next.documents) {
          state.rows.set(document.id, document);
          tableBody.append(documentRow(document));
        }
        cursor = next.nextCursor;
        state.nextCursor = cursor;
        const countNode = container.querySelector(".result-count");
        if (countNode) countNode.textContent = `${plural(state.rows.size, "document")} shown of ${data.total} matching`;
        syncSelectionControls();
        if (!cursor) moreWrap.remove();
        else setPending(loadMore, "Load more", false);
      } catch (error) {
        setPending(loadMore, "Load more", false);
        reportError(error);
      }
    });
    container.append(moreWrap);
  }

  return container;
}

/* --------------------------------------------------------------- folders ---- */

function breadcrumbsFor(path) {
  const crumbs = [el("a", { href: "#/folders" }, "Bucket root")];
  const parts = String(path || "").split("/").filter(Boolean);
  let accumulated = "";
  for (const part of parts) {
    accumulated += `${part}/`;
    crumbs.push(el("span", { class: "sep" }, "/"));
    crumbs.push(el("a", { href: `#/folders?folder=${encodeURIComponent(accumulated)}` }, part));
  }
  return el("nav", { class: "crumbs", "aria-label": "Folder path" }, crumbs);
}

async function buildFolders(route) {
  setActive("folders");
  await ensureTaxonomy();
  const folder = route.query.get("folder") || "";
  const includeSubfolders = route.query.get("includeSubfolders") === "true";

  const [folderData, documents] = await Promise.all([
    api("/api/folders", { query: { path: folder } }),
    api("/api/documents", { query: { folder, includeSubfolders: includeSubfolders ? "true" : "", limit: "50", sort: "name" } }),
  ]);

  state.rows = new Map(documents.documents.map((document) => [document.id, document]));
  state.selection = new Set();

  const title = folder ? folder.split("/").filter(Boolean).pop() : "Folders";
  const container = el("div");
  container._meta = {
    title,
    announcement: `${title}. ${plural(folderData.fileCount, "file")} directly here. ${plural(folderData.folders.length, "subfolder")}.`,
  };

  container.append(
    el(
      "div",
      { class: "page-head" },
      el(
        "div",
        null,
        el("h1", null, title),
        el("p", null, "The bucket's own prefix structure, read from the catalog. Tags never change a path."),
      ),
      el("span", { class: "badge" }, plural(folderData.totalCount, "object")),
    ),
    breadcrumbsFor(folder),
  );

  if (folderData.folders.length) {
    container.append(
      el(
        "div",
        { class: "folder-grid" },
        folderData.folders.map((child) =>
          el(
            "a",
            { class: "folder-card", href: `#/folders?folder=${encodeURIComponent(child.path)}` },
            el("span", { class: "name" }, child.name),
            el("span", { class: "count" }, plural(child.count, "file")),
          ),
        ),
      ),
    );
  }

  container.append(
    el(
      "div",
      { class: "result-bar" },
      el(
        "div",
        { class: "result-summary" },
        selectShownControl(),
        el("span", { class: "result-count" }, `${plural(documents.documents.length, "file")} shown${includeSubfolders ? " including subfolders" : ""}`),
        el("span", { class: "selection-count small muted", role: "status", "aria-live": "polite" }),
      ),
      el(
        "label",
        { class: "small muted" },
        el("input", {
          type: "checkbox",
          checked: includeSubfolders,
          onchange: (event) => {
            const next = new URLSearchParams(route.query);
            if (event.target.checked) next.set("includeSubfolders", "true");
            else next.delete("includeSubfolders");
            navigate("/folders", next);
          },
        }),
        " include subfolders",
      ),
    ),
  );

  if (!documents.documents.length) {
    container.append(
      el(
        "div",
        { class: "empty" },
        el("h2", null, folderData.folders.length ? "No files directly in this folder" : "This folder is empty"),
        el("p", null, folderData.folders.length ? "Choose a subfolder above, or include subfolders." : "Nothing has been catalogued under this prefix."),
      ),
    );
  } else {
    container.append(documentTable(documents.documents, { sortable: false }));
  }

  return container;
}

/* -------------------------------------------------------------- document ---- */

function selectWithNew(name, label, options, value, onChange, onNew) {
  const select = el("select", {
    name,
    "aria-label": label,
    onchange: (event) => onChange(event.target.value === "" ? null : Number(event.target.value), event.target),
  });
  for (const option of options) {
    select.append(el("option", { value: String(option.id), selected: Number(value) === option.id }, option.name));
  }
  select.prepend(el("option", { value: "", selected: value === null || value === undefined }, `No ${label.toLowerCase()}`));
  const add = el("button", { type: "button", class: "small", title: `New ${label.toLowerCase()}`, "aria-label": `New ${label.toLowerCase()}` }, "+");
  add.addEventListener("click", () => onNew(select));
  return el("div", { class: "row" }, select, add);
}

async function buildDocument(route) {
  const id = route.segments[1];
  // A queue step prefetches its target before changing the route, so a failed
  // read can leave the current document on screen. Consume that response here;
  // every document is still read exactly once through the existing GET.
  const prefetched = state.reviewPrefetch?.id === String(id) ? state.reviewPrefetch.document : null;
  state.reviewPrefetch = null;
  const [{ document: doc }, taxonomy] = prefetched
    ? [{ document: prefetched }, await ensureTaxonomy()]
    : await Promise.all([api(`/api/documents/${encodeURIComponent(id)}`), ensureTaxonomy()]);

  const review = state.inboxReview && state.inboxReview.ids.includes(doc.id) ? state.inboxReview : null;
  if (review) {
    // The queue count is a snapshot. Reconcile an item a fresh read shows was
    // reviewed (or unreviewed) elsewhere, without writing it again.
    if (doc.reviewedAt && !review.adjusted.has(doc.id)) {
      review.total = Math.max(0, review.total - 1);
      review.adjusted.add(doc.id);
    } else if (!doc.reviewedAt && review.adjusted.has(doc.id)) {
      review.total += 1;
      review.adjusted.delete(doc.id);
    }
  }
  const reviewPosition = review ? review.ids.indexOf(doc.id) + 1 : 0;
  setActive(review ? "inbox" : "documents");

  const kind = kindOf(doc.extension, doc.mimeType);
  const viewerHost = el("div", { class: "viewer" });
  const container = el("div");
  container._meta = {
    title: doc.filename,
    announcement: `${doc.filename}. ${kindLabel(kind)} document, ${formatBytes(doc.size)}.${review ? ` Inbox review, document ${reviewPosition} of ${review.ids.length}.` : ""}`,
  };

  const saveStatus = el("p", { class: "save-status", role: "status", "aria-live": "polite" });
  let saveToken = 0;
  function paintSave(tone, text) {
    saveStatus.className = `save-status ${tone}`;
    saveStatus.textContent = text;
  }
  async function save(patch, onFailure) {
    const token = ++saveToken;
    const wasReviewed = !!doc.reviewedAt;
    paintSave("saving", "Saving…");
    try {
      const { document: updated } = await api(`/api/documents/${doc.id}`, { method: "PATCH", body: patch });
      Object.assign(doc, updated);
      // A manual Reviewed toggle changes the catalogue's unreviewed count too.
      if (patch.reviewed !== undefined && wasReviewed !== !!doc.reviewedAt && reviewState) {
        // reviewState is the queue snapshot itself, so the next document sees
        // this update without a second copy to keep in sync.
        reviewState.total = Math.max(0, reviewState.total + (doc.reviewedAt ? -1 : 1));
        if (doc.reviewedAt) reviewState.adjusted.add(doc.id);
        else reviewState.adjusted.delete(doc.id);
      }
      if (token === saveToken) paintSave("saved", "Saved");
      toast("Saved.");
      void refreshStats();
      return true;
    } catch (error) {
      if (token === saveToken) paintSave("error", "Could not save");
      reportError(error);
      onFailure?.(error);
      return false;
    }
  }

  // The snapshot is the single source of truth for the queue's total: save()
  // updates this object in place so every subsequent document sees the count.
  const reviewState = review;
  let markButton = null;
  let previousButton = null;
  let nextButton = null;
  let reviewStatusBadge = null;
  let reviewRemaining = null;
  let docStatusBadge = null;
  let reviewBusy = false;

  function reviewIndex() {
    return reviewState ? reviewState.ids.indexOf(doc.id) : -1;
  }
  function reviewIsLast() {
    const index = reviewIndex();
    return Boolean(reviewState && index === reviewState.ids.length - 1);
  }
  function syncReviewControls() {
    // The document header exists even when this page is not part of a queue.
    if (docStatusBadge) docStatusBadge.hidden = !!doc.reviewedAt;
    if (!reviewState) return;
    if (reviewStatusBadge) reviewStatusBadge.textContent = doc.reviewedAt ? "Reviewed" : "Unreviewed";
    if (reviewRemaining) reviewRemaining.textContent = `${plural(reviewState.total, "document")} unreviewed in the catalogue`;
    if (markButton) {
      const last = reviewIsLast();
      markButton.textContent = doc.reviewedAt
        ? last
          ? "Finish page"
          : "Next document"
        : last
          ? "Mark reviewed & finish"
          : "Mark reviewed & next";
    }
  }
  async function leaveReview(step) {
    if (!reviewState || reviewBusy) return;
    // A save may finish after the user has already navigated elsewhere; never
    // let that late result pull them onto a different document.
    const stillHere = () =>
      container.isConnected && parseHash().segments[0] === "doc" && parseHash().segments[1] === String(doc.id);
    if (!stillHere()) return;
    const index = reviewIndex();
    const nextId = reviewState.ids[index + step];
    if (nextId) {
      // Fetch before navigating. If the read fails, stay on this document and
      // give the existing error feedback instead of replacing the viewer.
      const trigger = step > 0 ? nextButton : previousButton;
      const other = step > 0 ? previousButton : nextButton;
      reviewBusy = true;
      if (trigger) setPending(trigger, "Loading…", true);
      if (other) other.disabled = true;
      if (markButton) markButton.disabled = true;
      try {
        const [{ document: nextDoc }] = await Promise.all([
          api(`/api/documents/${encodeURIComponent(nextId)}`),
          ensureTaxonomy(),
        ]);
        if (!stillHere()) return;
        state.reviewPrefetch = { id: String(nextId), document: nextDoc };
        navigate(`/doc/${nextId}`);
      } catch (error) {
        if (!stillHere()) return;
        reportError(error);
        reviewBusy = false;
        if (trigger?.isConnected) setPending(trigger, step > 0 ? "Next" : "Previous", false);
        if (other?.isConnected) other.disabled = step > 0 ? reviewIndex() === 0 : false;
        if (markButton?.isConnected) markButton.disabled = false;
      }
      return;
    }
    if (step > 0) {
      // The empty state is the only Inbox-zero message. At zero, returning to
      // the inbox is enough; no alternate toast competes with it.
      if (reviewState.total > 0) toast("End of this inbox page. Loading the next batch.");
      // The inbox reloads from its first page, so reviewed rows cannot shift a
      // cursor and no offset paging is involved.
      window.location.hash = reviewState.originHash || "#/inbox";
    }
  }
  async function markReviewedAndAdvance() {
    if (!reviewState || markButton?.disabled || reviewBusy) return;
    // The document was re-read when this page opened, so an item reviewed in
    // another tab is already handled: advance without issuing another write.
    if (doc.reviewedAt) {
      void leaveReview(1);
      return;
    }
    reviewBusy = true;
    if (previousButton) previousButton.disabled = true;
    if (nextButton) nextButton.disabled = true;
    setPending(markButton, "Saving…", true);
    const saved = await save({ reviewed: true });
    if (!saved) {
      reviewBusy = false;
      if (previousButton?.isConnected) previousButton.disabled = reviewIndex() === 0;
      if (nextButton?.isConnected) nextButton.disabled = false;
      if (markButton?.isConnected) setPending(markButton, "Mark reviewed & next", false);
      return;
    }
    reviewBusy = false;
    syncReviewControls();
    void leaveReview(1);
  }

  function reviewAction(button, key) {
    return el("span", { class: "review-action" }, button, el("kbd", { class: "review-key", "aria-hidden": "true" }, key));
  }

  function reviewBar() {
    const index = reviewIndex();
    if (!reviewState || index < 0) return null;
    const last = reviewIsLast();
    previousButton = el(
      "button",
      { type: "button", class: "button small", disabled: index === 0, onclick: () => void leaveReview(-1) },
      "Previous",
    );
    nextButton = el(
      "button",
      { type: "button", class: "button small", onclick: () => void leaveReview(1) },
      last ? "Finish page" : "Next",
    );
    markButton = el(
      "button",
      { type: "button", class: "primary", onclick: () => void markReviewedAndAdvance() },
      doc.reviewedAt ? (last ? "Finish page" : "Next document") : last ? "Mark reviewed & finish" : "Mark reviewed & next",
    );
    reviewStatusBadge = el("span", { class: "badge" }, doc.reviewedAt ? "Reviewed" : "Unreviewed");
    reviewRemaining = el("span", null, `${plural(reviewState.total, "document")} unreviewed in the catalogue`);
    return el(
      "section",
      { class: "review-bar", "aria-label": "Inbox review" },
      el(
        "div",
        { class: "review-copy" },
        el(
          "div",
          { class: "review-title" },
          el("span", { class: "badge accent" }, "Inbox review"),
          el("strong", { class: "review-filename", title: doc.filename }, doc.filename),
        ),
        el(
          "p",
          { class: "review-meta small muted" },
          el("span", null, `Document ${index + 1} of ${reviewState.ids.length} on this page`),
          el("span", { "aria-hidden": "true" }, " · "),
          reviewStatusBadge,
          el("span", { "aria-hidden": "true" }, " · "),
          reviewRemaining,
        ),
      ),
      el(
        "div",
        { class: "review-actions" },
        reviewAction(previousButton, "K"),
        reviewAction(nextButton, "J"),
        reviewAction(markButton, "R"),
      ),
      el("p", { class: "review-help small muted" }, "Shortcuts work outside fields and dialogs."),
    );
  }

  const tagsHost = el("div", { class: "tag-editor" });
  const tagInput = el("input", {
    type: "text",
    placeholder: "Add a tag…",
    list: "tag-options",
    "aria-label": "Add a tag",
    onkeydown: (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      void commitTag();
    },
  });
  const tagList = el("datalist", { id: "tag-options" });
  function updateTagOptions() {
    tagList.replaceChildren(...taxonomy.tags.map((tag) => el("option", { value: tag.name })));
  }
  updateTagOptions();
  const addTag = el("button", { type: "button", class: "small", "aria-label": "Add tag" }, "Add");
  let tagPending = false;

  async function commitTag() {
    if (tagPending) return;
    const name = tagInput.value.trim();
    if (!name) return;
    let tag = taxonomy.tags.find((candidate) => candidate.name.toLowerCase() === name.toLowerCase());
    tagPending = true;
    setPending(addTag, "Adding…", true);
    tagInput.disabled = true;
    try {
      if (!tag) {
        const created = await api("/api/tags", { method: "POST", body: { name } });
        tag = created.tag;
        Object.assign(taxonomy, await ensureTaxonomy(true));
        updateTagOptions();
      }
      if (doc.tags.some((existing) => existing.id === tag.id)) {
        tagInput.value = "";
        toast(`Already tagged “${tag.name}”.`);
        return;
      }
      const tagIds = [...new Set([...doc.tags.map((existing) => existing.id), tag.id])];
      await api(`/api/documents/${doc.id}/tags`, { method: "PUT", body: { tagIds } });
      doc.tags = [...doc.tags, { id: tag.id, name: tag.name, color: tag.color }];
      tagInput.value = "";
      renderTags();
      void refreshStats();
      toast(`Tagged “${tag.name}”.`);
    } catch (error) {
      reportError(error);
    } finally {
      tagPending = false;
      setPending(addTag, "Add", false);
      tagInput.disabled = false;
    }
  }
  addTag.addEventListener("click", () => void commitTag());

  function renderTags() {
    tagsHost.replaceChildren(
      tagChips(doc.tags, {
        removable: true,
        onRemove: async (tag, button) => {
          setPending(button, "…", true);
          try {
            await api(`/api/documents/${doc.id}/tags`, {
              method: "PUT",
              body: { tagIds: doc.tags.filter((existing) => existing.id !== tag.id).map((existing) => existing.id) },
            });
            doc.tags = doc.tags.filter((existing) => existing.id !== tag.id);
            renderTags();
            void refreshStats();
          } catch (error) {
            reportError(error);
            if (button?.isConnected) setPending(button, "×", false);
          }
        },
      }),
      tagList,
      el("div", { class: "row" }, tagInput, addTag),
    );
  }
  renderTags();

  const notesHost = el("ul", { class: "notes-list" });
  const noteInput = el("textarea", { placeholder: "Add a note about this document…", "aria-label": "New note" });

  function renderNotes() {
    notesHost.replaceChildren();
    for (const note of doc.notes || []) {
      const remove = el("button", { type: "button", class: "small danger" }, "Delete");
      remove.addEventListener("click", async () => {
        if (!confirm("Delete this note?")) return;
        setPending(remove, "Deleting…", true);
        try {
          await api(`/api/notes/${note.id}`, { method: "DELETE" });
          doc.notes = doc.notes.filter((candidate) => candidate.id !== note.id);
          renderNotes();
          toast("Note deleted.");
        } catch (error) {
          reportError(error);
          if (remove.isConnected) setPending(remove, "Delete", false);
        }
      });
      notesHost.append(
        el(
          "li",
          null,
          el("div", { class: "note-body" }, note.body),
          el("div", { class: "note-meta" }, el("span", null, `${note.createdBy || "unknown"} · ${formatTimestamp(note.updatedAt || note.createdAt)}`), remove),
        ),
      );
    }
    if (!(doc.notes || []).length) notesHost.append(el("li", { class: "muted" }, "No notes yet."));
  }
  renderNotes();

  const addNote = el("button", { type: "button", class: "small" }, "Add note");
  addNote.addEventListener("click", async () => {
    const body = noteInput.value.trim();
    if (!body || addNote.disabled) return;
    setPending(addNote, "Adding…", true);
    noteInput.disabled = true;
    try {
      await api(`/api/documents/${doc.id}/notes`, { method: "POST", body: { body } });
      noteInput.value = "";
      const { notes } = await api(`/api/documents/${doc.id}/notes`);
      doc.notes = notes;
      renderNotes();
      noteInput.focus();
    } catch (error) {
      reportError(error);
    } finally {
      setPending(addNote, "Add note", false);
      noteInput.disabled = false;
    }
  });

  async function downloadOriginal(button) {
    if (button?.disabled) return;
    if (button) setPending(button, "Preparing…", true);
    try {
      await downloadDocument(doc.id);
      toast("Download started. Check your browser's downloads.");
    } catch (error) {
      reportError(error);
    } finally {
      if (button?.isConnected) setPending(button, "Download original", false);
    }
  }

  function downloadButton(label = "Download original") {
    const button = el("button", { type: "button", class: "button small" }, label);
    button.addEventListener("click", () => void downloadOriginal(button));
    return button;
  }

  const dateInput = el("input", {
    id: "doc-date",
    type: "date",
    value: doc.documentDate || "",
    onchange: (event) => {
      const value = event.target.value || null;
      void save({ documentDate: value }, () => {
        event.target.value = doc.documentDate || "";
      });
    },
  });

  const reviewedInput = el("input", {
    type: "checkbox",
    checked: !!doc.reviewedAt,
    onchange: (event) => {
      // A queue navigation while this PATCH is in flight would render the next
      // bar with the pre-save remaining count. Hold Previous/Next until it ends.
      if (reviewBusy) {
        event.target.checked = !!doc.reviewedAt;
        return;
      }
      const value = event.target.checked;
      const queue = Boolean(reviewState);
      if (queue) {
        reviewBusy = true;
        if (previousButton) previousButton.disabled = true;
        if (nextButton) nextButton.disabled = true;
        if (markButton) setPending(markButton, "Saving…", true);
      }
      event.target.disabled = true;
      void save({ reviewed: value }, () => {
        event.target.checked = !!doc.reviewedAt;
      }).then((saved) => {
        event.target.disabled = false;
        if (queue) {
          reviewBusy = false;
          if (previousButton?.isConnected) previousButton.disabled = reviewIndex() === 0;
          if (nextButton?.isConnected) nextButton.disabled = false;
          if (markButton?.isConnected) setPending(markButton, "", false);
        }
        if (saved) syncReviewControls();
      });
    },
  });

  const metaButton = downloadButton();
  const meta = el(
    "aside",
    { class: "meta-panel", "aria-label": "Document metadata" },
    el("div", { class: "meta-heading" }, el("h2", null, "Metadata"), saveStatus),
    doc.status === "missing" ? el("p", { class: "notice" }, "This object is no longer in the bucket. Metadata and labels are kept.") : null,
    el("h3", null, "Organise"),
    el(
      "div",
      { class: "meta-form" },
      el("div", { class: "field" }, el("span", { class: "label" }, "Tags"), tagsHost),
      el(
        "div",
        { class: "field" },
        el("span", { class: "label" }, "Correspondent"),
        selectWithNew(
          "correspondent",
          "Correspondent",
          taxonomy.correspondents,
          doc.correspondentId,
          (value, select) =>
            void save({ correspondentId: value }, () => {
              select.value = doc.correspondentId == null ? "" : String(doc.correspondentId);
            }),
          async (select) => {
            const values = await openModal({ title: "New correspondent", fields: [{ name: "name", label: "Name", required: true }] });
            if (!values) return;
            try {
              const created = await api("/api/correspondents", { method: "POST", body: { name: values.name } });
              Object.assign(taxonomy, await ensureTaxonomy(true));
              select.append(el("option", { value: String(created.correspondent.id) }, created.correspondent.name));
              select.value = String(created.correspondent.id);
              await save({ correspondentId: created.correspondent.id }, () => {
                select.value = doc.correspondentId == null ? "" : String(doc.correspondentId);
              });
            } catch (error) {
              reportError(error);
            }
          },
        ),
      ),
      el(
        "div",
        { class: "field" },
        el("span", { class: "label" }, "Document type"),
        selectWithNew(
          "documentType",
          "Document type",
          taxonomy.documentTypes,
          doc.documentTypeId,
          (value, select) =>
            void save({ documentTypeId: value }, () => {
              select.value = doc.documentTypeId == null ? "" : String(doc.documentTypeId);
            }),
          async (select) => {
            const values = await openModal({ title: "New document type", fields: [{ name: "name", label: "Name", required: true }] });
            if (!values) return;
            try {
              const created = await api("/api/document-types", { method: "POST", body: { name: values.name } });
              Object.assign(taxonomy, await ensureTaxonomy(true));
              select.append(el("option", { value: String(created.documentType.id) }, created.documentType.name));
              select.value = String(created.documentType.id);
              await save({ documentTypeId: created.documentType.id }, () => {
                select.value = doc.documentTypeId == null ? "" : String(doc.documentTypeId);
              });
            } catch (error) {
              reportError(error);
            }
          },
        ),
      ),
      el("div", { class: "field" }, el("label", { for: "doc-date" }, "Document date"), dateInput),
      el("label", { class: "small" }, reviewedInput, " Reviewed"),
    ),
    el("h3", null, "Notes"),
    notesHost,
    noteInput,
    el("div", { class: "filter-actions" }, addNote),
    el("h3", null, "Bucket object"),
    el(
      "dl",
      null,
      el("dt", null, "Path"),
      el("dd", { class: "mono" }, doc.objectKey),
      el("dt", null, "Size"),
      el("dd", null, formatBytes(doc.size)),
      el("dt", null, "Content type"),
      el("dd", null, doc.mimeType),
      el("dt", null, "ETag"),
      el("dd", { class: "mono" }, doc.etag || "—"),
      el("dt", null, "S3 modified"),
      el("dd", null, formatTimestamp(doc.s3LastModified)),
      el("dt", null, "First seen"),
      el("dd", null, formatTimestamp(doc.firstSeenAt)),
    ),
    el("div", { class: "filter-actions" }, metaButton),
  );

  const viewerPanel = el("div", null, viewerHost);
  const origin = state.lastListing;
  // The queue already owns the exact filtered/sorted inbox URL; use it even if
  // the listing snapshot is missing or stale.
  const reviewOrigin = reviewState ? reviewState.originHash || origin?.hash || "#/inbox" : null;
  const back = el(
    "a",
    { class: "button small back-link", href: reviewOrigin || origin?.hash || "#/documents" },
    reviewState ? "← Back to inbox" : origin ? "← Back to results" : "← All documents",
  );
  back.addEventListener("click", (event) => {
    if (reviewState) {
      event.preventDefault();
      if (reviewBusy) return;
      state.inboxReview = null;
      window.location.hash = reviewOrigin;
      return;
    }
    if (!origin) return;
    event.preventDefault();
    state.restoreScroll = { hash: origin.hash, y: origin.scrollY };
    if (window.location.hash === origin.hash) {
      void render();
      return;
    }
    history.back();
    setTimeout(() => {
      if (window.location.hash !== origin.hash) {
        // If history landed somewhere else, make the fallback a fresh restore
        // rather than losing the remembered scroll position.
        state.restoreScroll = { hash: origin.hash, y: origin.scrollY };
        window.location.hash = origin.hash;
      }
    }, 300);
  });

  const bar = reviewState ? reviewBar() : null;
  if (reviewState) {
    state.reviewActions = {
      markReviewed: () => void markReviewedAndAdvance(),
      next: () => void leaveReview(1),
      previous: () => void leaveReview(-1),
    };
  }
  docStatusBadge = el("span", { class: "badge", hidden: !!doc.reviewedAt }, "unreviewed");

  container.append(
    el(
      "div",
      { class: "page-head doc-head" },
      el(
        "div",
        { class: "doc-head-main" },
        back,
        el(
          "div",
          { class: "doc-title-row" },
          el("h1", null, doc.filename),
          doc.status === "missing" ? el("span", { class: "badge warn" }, "missing") : null,
          docStatusBadge,
        ),
        el(
          "p",
          { class: "doc-subtitle small muted" },
          doc.folder ? el("a", { href: `#/folders?folder=${encodeURIComponent(doc.folder)}` }, doc.folder) : "Bucket root",
          ` · ${kindLabel(kind)} · ${formatBytes(doc.size)}`,
        ),
      ),
    ),
  );
  if (bar) container.append(bar);
  container.append(el("div", { class: "doc-layout" }, viewerPanel, meta));

  if (kind === "pdf") {
    container._afterAppend = () => {
      void mountPdfViewer(viewerHost, {
        documentId: doc.id,
        onDownload: () => downloadOriginal(null),
      }).then((handle) => {
        state.viewer = handle;
      });
    };
  } else if (kind === "image") {
    viewerHost.append(
      el("div", { class: "viewer-toolbar" }, el("span", { class: "small muted" }, doc.filename), el("span", { class: "spacer" }), downloadButton()),
      el("div", { class: "image-preview" }, el("img", { src: contentUrl(doc.id), alt: doc.filename, loading: "eager" })),
    );
  } else if (kind === "text" || kind === "markdown") {
    const previewBody = el("div", { class: kind === "markdown" ? "markdown-preview" : "text-preview" }, el("p", { class: "muted" }, "Loading…"));
    viewerHost.append(
      el("div", { class: "viewer-toolbar" }, el("span", { class: "small muted" }, doc.filename), el("span", { class: "spacer" }), downloadButton()),
      previewBody,
    );
    container._afterAppend = async () => {
      try {
        const text = await fetchText(doc.id);
        if (kind === "markdown") renderMarkdown(text, previewBody);
        else previewBody.textContent = text || "This file is empty.";
      } catch (error) {
        previewBody.replaceChildren(el("p", { class: "muted" }, error.message));
      }
    };
  } else {
    viewerHost.append(
      el(
        "div",
        { class: "fallback" },
        el("span", { class: `type-pill kind-${kind}` }, doc.extension || kindLabel(kind)),
        el("h2", null, "Preview is not available for this format"),
        el("p", { class: "muted" }, `${doc.mimeType} · ${formatBytes(doc.size)}. The original file downloads unchanged from S3.`),
        downloadButton(),
      ),
    );
  }

  return container;
}

/* --------------------------------------------------------------- taxonomy UI ---- */

function tagChips(tags, { removable = false, onRemove = null } = {}) {
  if (!tags || !tags.length) return el("span", { class: "muted small" }, "—");
  return el(
    "span",
    null,
    tags.map((tag) => {
      const remove = removable
        ? el("button", { type: "button", "aria-label": `Remove tag ${tag.name}`, onclick: () => onRemove?.(tag, remove) }, "×")
        : null;
      return el("span", { class: "chip", title: tag.description || tag.name }, el("span", { class: "dot", style: tag.color ? `background:${tag.color}` : "" }), tag.name, remove);
    }),
  );
}

function tagTree(tags) {
  const byId = new Map(tags.map((tag) => [tag.id, tag]));
  const depthOf = (tag) => {
    let depth = 0;
    let current = tag;
    const seen = new Set();
    while (current?.parentId && byId.has(current.parentId) && !seen.has(current.id)) {
      seen.add(current.id);
      current = byId.get(current.parentId);
      depth += 1;
      if (depth > 20) break;
    }
    return depth;
  };
  return [...tags]
    .map((tag) => ({ ...tag, depth: depthOf(tag) }))
    .sort((left, right) => (left.depth === right.depth ? left.name.localeCompare(right.name) : left.depth - right.depth));
}

async function buildTags() {
  setActive("tags");
  const tags = (await ensureTaxonomy(true)).tags;
  const rows = tagTree(tags);

  const container = el("div");
  container._meta = { title: "Tags", announcement: `${tags.length} tags. Hierarchical labels for the catalog.` };
  container.append(
    el(
      "div",
      { class: "page-head" },
      el("div", null, el("h1", null, "Tags"), el("p", null, "Hierarchical labels. Renaming or merging a tag never touches an S3 object.")),
      el("button", { class: "primary", type: "button", onclick: () => void createTag(null) }, "New tag"),
    ),
  );

  const list = el("ul", { class: "simple-list" });
  if (!rows.length) list.append(el("li", { class: "muted" }, "No tags yet."));

  for (const tag of rows) {
    const move = el(
      "select",
      {
        "aria-label": `Move ${tag.name}`,
        onchange: async (event) => {
          event.target.disabled = true;
          try {
            await api(`/api/tags/${tag.id}`, { method: "PATCH", body: { parentId: event.target.value ? Number(event.target.value) : null } });
            await render();
          } catch (error) {
            reportError(error);
            event.target.value = tag.parentId ? String(tag.parentId) : "";
            event.target.disabled = false;
          }
        },
      },
      el("option", { value: "" }, "Root"),
      tags.filter((candidate) => candidate.id !== tag.id).map((candidate) => el("option", { value: String(candidate.id), selected: candidate.id === tag.parentId }, candidate.name)),
    );

    list.append(
      el(
        "li",
        null,
        el(
          "div",
          { class: "grow tag-row" },
          el("span", { class: "tree-indent", style: `width:${tag.depth * 16 + 2}px` }),
          el("span", { class: "tag-swatch", style: tag.color ? `background:${tag.color}` : "" }),
          el("span", null, el("strong", null, tag.name), tag.description ? el("span", { class: "small muted" }, ` — ${tag.description}`) : null),
          el("span", { class: "badge" }, plural(tag.documentCount || 0, "doc")),
        ),
        el("div", { class: "row" }, el("span", { class: "small muted" }, "Parent"), move),
        el("button", { type: "button", class: "small", onclick: () => void createTag(tag) }, "Edit"),
        el("button", { type: "button", class: "small", onclick: () => void mergeTag(tag, tags) }, "Merge"),
        el("button", { type: "button", class: "small danger", onclick: () => void removeTag(tag) }, "Delete"),
      ),
    );
  }

  async function createTag(parent) {
    const values = await openModal({
      title: parent ? `Edit “${parent.name}”` : "New tag",
      fields: [
        { name: "name", label: "Name", required: true, value: parent?.name || "" },
        {
          name: "parentId",
          label: "Parent",
          type: "select",
          value: parent?.parentId ?? "",
          options: [{ value: "", label: "Root" }, ...tags.filter((tag) => tag.id !== parent?.id).map((tag) => ({ value: String(tag.id), label: tag.name }))],
        },
        { name: "color", label: "Colour (hex)", value: parent?.color || "", placeholder: "#2f5d46" },
        { name: "description", label: "Description", value: parent?.description || "" },
      ],
      submitLabel: parent ? "Save" : "Create",
    });
    if (!values) return;
    try {
      const body = { name: values.name, parentId: values.parentId ? Number(values.parentId) : null, color: values.color || null, description: values.description || null };
      if (parent) await api(`/api/tags/${parent.id}`, { method: "PATCH", body });
      else await api("/api/tags", { method: "POST", body });
      await render();
    } catch (error) {
      reportError(error);
    }
  }

  async function mergeTag(tag, all) {
    const values = await openModal({
      title: `Merge “${tag.name}” into another tag`,
      description: "Documents keep their labels; the merged tag is removed and its children move under the target.",
      fields: [
        {
          name: "intoId",
          label: "Target tag",
          type: "select",
          required: true,
          options: [{ value: "", label: "Choose…" }, ...all.filter((candidate) => candidate.id !== tag.id).map((candidate) => ({ value: String(candidate.id), label: candidate.name }))],
        },
      ],
      submitLabel: "Merge",
    });
    if (!values?.intoId) return;
    try {
      await api(`/api/tags/${tag.id}/merge`, { method: "POST", body: { intoId: Number(values.intoId) } });
      await render();
    } catch (error) {
      reportError(error);
    }
  }

  async function removeTag(tag) {
    if (!confirm(`Delete the tag “${tag.name}”? Documents and objects are not affected.`)) return;
    try {
      await api(`/api/tags/${tag.id}`, { method: "DELETE" });
      await render();
    } catch (error) {
      reportError(error);
    }
  }

  container.append(list);
  return container;
}

async function buildSimpleTaxonomy(kind) {
  const config = {
    correspondents: { title: "Correspondents", path: "/api/correspondents", key: "correspondents", label: "correspondent", nav: "correspondents" },
    types: { title: "Document types", path: "/api/document-types", key: "documentTypes", label: "document type", nav: "types" },
  }[kind];

  setActive(config.nav);
  const taxonomy = await ensureTaxonomy(true);
  const rows = kind === "correspondents" ? taxonomy.correspondents : taxonomy.documentTypes;

  async function create() {
    const values = await openModal({
      title: `New ${config.label}`,
      fields: [{ name: "name", label: "Name", required: true }],
      submitLabel: "Create",
    });
    if (!values) return;
    try {
      await api(config.path, { method: "POST", body: { name: values.name } });
      await render();
    } catch (error) {
      reportError(error);
    }
  }

  const list = el("ul", { class: "simple-list" });
  if (!rows.length) list.append(el("li", { class: "muted" }, `No ${config.title.toLowerCase()} yet.`));
  for (const row of rows) {
    list.append(
      el(
        "li",
        null,
        el("span", { class: "grow" }, el("strong", null, row.name), el("span", { class: "small muted" }, ` · ${plural(row.documentCount || 0, "document")}`)),
        el(
          "button",
          {
            type: "button",
            class: "small",
            onclick: async () => {
              const values = await openModal({ title: `Rename ${config.label}`, fields: [{ name: "name", label: "Name", required: true, value: row.name }] });
              if (!values) return;
              try {
                await api(`${config.path}/${row.id}`, { method: "PATCH", body: { name: values.name } });
                await render();
              } catch (error) {
                reportError(error);
              }
            },
          },
          "Rename",
        ),
        el(
          "button",
          {
            type: "button",
            class: "small danger",
            onclick: async () => {
              if (!confirm(`Delete the ${config.label} “${row.name}”? Documents keep their metadata but lose this link.`)) return;
              try {
                await api(`${config.path}/${row.id}`, { method: "DELETE" });
                await render();
              } catch (error) {
                reportError(error);
              }
            },
          },
          "Delete",
        ),
      ),
    );
  }

  const container = el("div");
  container._meta = { title: config.title, announcement: `${rows.length} ${config.title.toLowerCase()}.` };
  container.append(
    el(
      "div",
      { class: "page-head" },
      el("div", null, el("h1", null, config.title), el("p", null, "Optional metadata used for filtering. Values apply to catalog rows, never to S3 objects.")),
      el("button", { class: "primary", type: "button", onclick: () => void create() }, `New ${config.label}`),
    ),
    list,
  );
  return container;
}

async function buildSaved() {
  setActive("saved");
  const { savedSearches } = await api("/api/saved-searches");
  const list = el("ul", { class: "simple-list" });
  if (!savedSearches.length) list.append(el("li", { class: "muted" }, "No saved searches yet. Apply filters, then choose “Save search”."));

  for (const search of savedSearches) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(search.filters || {})) {
      if (value === null || value === undefined || value === "" || value === false) continue;
      query.set(key, Array.isArray(value) ? value.join(",") : String(value));
    }
    list.append(
      el(
        "li",
        null,
        el("span", { class: "grow" }, el("a", { href: `#/documents?${query.toString()}` }, el("strong", null, search.name)), el("span", { class: "small muted" }, ` · ${search.filters?.q ? `“${search.filters.q}”` : "filters"}`)),
        el(
          "button",
          {
            type: "button",
            class: "small",
            onclick: async () => {
              if (!confirm(`Delete the saved search “${search.name}”?`)) return;
              try {
                await api(`/api/saved-searches/${search.id}`, { method: "DELETE" });
                await render();
              } catch (error) {
                reportError(error);
              }
            },
          },
          "Delete",
        ),
      ),
    );
  }

  const container = el("div");
  container._meta = { title: "Saved searches", announcement: `${savedSearches.length} saved searches.` };
  container.append(
    el("div", { class: "page-head" }, el("div", null, el("h1", null, "Saved searches"), el("p", null, "Stored filter definitions, re-run against the live catalog."))),
    list,
  );
  return container;
}

/* --------------------------------------------------------------- settings ---- */

async function buildSettings() {
  setActive("settings");
  const [status, stats, exclusions] = await Promise.all([api("/api/bucket/status"), api("/api/stats"), api("/api/exclusions")]);
  state.stats = stats.stats;

  const syncInfo = el("p", { class: "small muted" });
  const progress = el("div", { class: "progress", role: "progressbar", "aria-label": "Sync progress", "aria-valuemin": "0", "aria-valuemax": "100" });
  progress.append(el("div", { style: "width:0%" }));

  function paintSync(sync) {
    if (!sync) {
      syncInfo.textContent = "Never synced.";
      progress.firstChild.style.width = "0%";
      progress.setAttribute("aria-valuenow", "0");
      progress.setAttribute("aria-valuetext", "Never synced");
      return;
    }
    // Page counts vary with bucket size and the 250-object page size, so the bar
    // is an indicator: it fills by pages and only reaches 100% when the pass ends.
    const width = sync.status === "completed" ? 100 : Math.min(95, sync.pagesCompleted * 4);
    progress.firstChild.style.width = `${width}%`;
    progress.setAttribute("aria-valuenow", String(width));
    syncInfo.textContent = `${sync.status} · generation ${sync.generation} · ${sync.objectsSeen} seen, ${sync.objectsExcluded} excluded, ${sync.objectsInserted} added, ${sync.objectsUpdated} refreshed, ${sync.objectsMissing} missing · ${sync.pagesCompleted} pages${sync.error ? ` · error: ${sync.error}` : ""}`;
    progress.setAttribute("aria-valuetext", syncInfo.textContent);
  }
  paintSync(status.sync);

  const SYNC_RETRY_STATUSES = new Set([429, 502, 503]);
  const SYNC_MAX_ATTEMPTS = 4;

  async function syncPage(restart = false) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const result = await api("/api/bucket/sync", { method: "POST", body: restart ? { restart: true } : {} });
        paintSync(result.sync);
        return result;
      } catch (error) {
        // A restart is never retried blindly: a second request could open another
        // generation. Ordinary pages are safe because the cursor only advances
        // after the page's work commits.
        if (restart || !SYNC_RETRY_STATUSES.has(error?.status) || attempt >= SYNC_MAX_ATTEMPTS) throw error;
        toast(`The catalog database is busy; retrying page (attempt ${attempt + 1} of ${SYNC_MAX_ATTEMPTS})…`);
        await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
      }
    }
  }

  const syncNext = el("button", { type: "button", class: "primary" }, "Sync next page");
  const syncAll = el("button", { type: "button" }, "Sync whole bucket");
  const restart = el("button", { type: "button" }, "Restart sync");

  function setSyncBusy(busy) {
    for (const button of [syncNext, syncAll, restart]) button.disabled = busy;
  }

  syncNext.addEventListener("click", async () => {
    if (syncNext.disabled) return;
    setSyncBusy(true);
    setPending(syncNext, "Syncing…", true);
    try {
      const result = await syncPage(false);
      toast(result.page.finished ? "Sync complete." : `Page synced: ${result.page.objects} objects.`);
      await refreshStats();
      await render();
    } catch (error) {
      reportError(error);
    } finally {
      setSyncBusy(false);
      if (syncNext.isConnected) setPending(syncNext, "Sync next page", false);
    }
  });

  syncAll.addEventListener("click", async () => {
    if (syncAll.disabled) return;
    setSyncBusy(true);
    let pages = 0;
    try {
      let finished = false;
      while (!finished && pages < 120) {
        syncAll.textContent = `Syncing page ${pages + 1}…`;
        syncAll.setAttribute("aria-busy", "true");
        const result = await syncPage(false);
        paintSync(result.sync);
        pages += 1;
        finished = result.page.finished;
        toast(`Synced page ${pages}: ${result.page.objects} objects…`);
        // Space page requests out: a full pass is many requests, and the cursor
        // makes a pause free.
        if (!finished) await new Promise((resolve) => setTimeout(resolve, 250));
      }
      toast(finished ? `Catalog sync complete after ${pages} page(s).` : "Stopped after 120 pages; run again to continue.");
      await refreshStats();
      await render();
    } catch (error) {
      reportError(error);
    } finally {
      setSyncBusy(false);
      if (syncAll.isConnected) {
        syncAll.textContent = "Sync whole bucket";
        syncAll.removeAttribute("aria-busy");
      }
    }
  });

  restart.addEventListener("click", async () => {
    if (!confirm("Restart from the first object? Progress counters reset; catalog rows are kept.")) return;
    setSyncBusy(true);
    restart.textContent = "Restarting…";
    try {
      await syncPage(true);
      toast("New sync generation started.");
      await render();
    } catch (error) {
      reportError(error);
    } finally {
      setSyncBusy(false);
      if (restart.isConnected) restart.textContent = "Restart sync";
    }
  });

  const exclusionList = el("ul", { class: "simple-list" });
  if (!exclusions.exclusions.length) exclusionList.append(el("li", { class: "muted" }, "No exclusion rules."));
  for (const rule of exclusions.exclusions) {
    exclusionList.append(
      el(
        "li",
        null,
        el("span", { class: "grow" }, el("span", { class: "badge" }, rule.kind), " ", el("span", { class: "mono" }, rule.pattern), rule.note ? el("span", { class: "small muted" }, ` — ${rule.note}`) : null),
        el(
          "button",
          {
            type: "button",
            class: "small danger",
            onclick: async () => {
              if (!confirm(`Remove the exclusion “${rule.pattern}”? Previously hidden objects become visible on the next sync.`)) return;
              try {
                await api(`/api/exclusions/${rule.id}`, { method: "DELETE" });
                await render();
              } catch (error) {
                reportError(error);
              }
            },
          },
          "Remove",
        ),
      ),
    );
  }

  const addRuleForm = el(
    "form",
    { class: "filters" },
    el(
      "div",
      { class: "field" },
      el("label", { for: "rule-kind" }, "Kind"),
      el(
        "select",
        { id: "rule-kind", name: "kind" },
        ["prefix", "segment", "suffix"].map((kind) => el("option", { value: kind }, kind)),
      ),
    ),
    el("div", { class: "field" }, el("label", { for: "rule-pattern" }, "Pattern"), el("input", { id: "rule-pattern", name: "pattern", placeholder: "keys/", required: true })),
    el("div", { class: "field" }, el("label", { for: "rule-note" }, "Note"), el("input", { id: "rule-note", name: "note", placeholder: "Why this is hidden" })),
    el("div", { class: "filter-actions", style: "grid-column:1/-1" }, el("button", { type: "submit", class: "primary" }, "Add rule")),
  );
  const addRuleButton = addRuleForm.querySelector('button[type="submit"]');
  addRuleForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (addRuleButton.disabled) return;
    const data = new FormData(addRuleForm);
    setPending(addRuleButton, "Adding…", true);
    try {
      await api("/api/exclusions", { method: "POST", body: { kind: data.get("kind"), pattern: data.get("pattern"), note: data.get("note") || null } });
      await render();
    } catch (error) {
      reportError(error);
      if (addRuleButton.isConnected) setPending(addRuleButton, "Add rule", false);
    }
  });

  const extensionRows = (stats.stats.documents.byExtension || []).map((row) =>
    el("tr", null, el("td", null, row.extension ? `.${row.extension}` : "(none)"), el("td", null, String(row.count)), el("td", null, formatBytes(row.bytes))),
  );

  const container = el("div");
  container._meta = { title: "Settings", announcement: "Settings. Catalog synchronization, sensitive prefixes, and capacity." };
  container.append(
    el("div", { class: "page-head" }, el("div", null, el("h1", null, "Settings"), el("p", null, "Catalog synchronisation, sensitive prefixes and capacity measurements."))),
    el(
      "section",
      { class: "panel" },
      el("h2", null, "Synchronisation"),
      el("p", { class: "small muted" }, "One request reads one S3 listing page (up to 250 objects). The cursor is stored in the catalogue database, so the run survives a closed tab."),
      progress,
      syncInfo,
      el("div", { class: "filter-actions" }, syncNext, syncAll, restart),
      el("p", { class: "small muted" }, `Bucket: ${status.bucket || "not configured"} · region ${status.region} · read-only`),
    ),
    el(
      "section",
      { class: "panel" },
      el("h2", null, "Sensitive prefixes"),
      el("p", { class: "small muted" }, "Excluded keys are never catalogued, listed, counted or downloadable. Defaults cover `.git` directories and the `keys/` prefix."),
      exclusionList,
      addRuleForm,
    ),
    el(
      "section",
      { class: "panel" },
      el("h2", null, "Catalog and capacity"),
      el(
        "div",
        { class: "stat-grid" },
        el("div", { class: "stat" }, el("div", { class: "value" }, String(stats.stats.documents.total)), el("div", { class: "label" }, "documents")),
        el("div", { class: "stat" }, el("div", { class: "value" }, String(stats.stats.taxonomy.tags)), el("div", { class: "label" }, "tags")),
        el("div", { class: "stat" }, el("div", { class: "value" }, String(stats.stats.documents.missing)), el("div", { class: "label" }, "missing objects")),
        el("div", { class: "stat" }, el("div", { class: "value" }, formatBytes(stats.stats.storage.databaseSizeBytes || 0)), el("div", { class: "label" }, "Catalogue size")),
      ),
      el(
        "table",
        { class: "doc-table" },
        el("thead", null, el("tr", null, el("th", null, "Type"), el("th", null, "Documents"), el("th", null, "Bytes"))),
        el("tbody", null, extensionRows.length ? extensionRows : el("tr", null, el("td", { colspan: "3", class: "muted" }, "Nothing catalogued yet."))),
      ),
    ),
    el(
      "section",
      { class: "panel" },
      el("h2", null, "What this catalog does not do"),
      el(
        "ul",
        { class: "small muted" },
        el("li", null, "No full-text or content search: the catalog indexes filenames, paths, tags, metadata and notes only."),
        el("li", null, "No OCR or text extraction, and no preview for Office, ZIP or email formats — those download unchanged."),
        el("li", null, "Nothing is written to S3: no rename, move, copy, delete or overwrite."),
        el("li", null, "The catalog reflects the last sync; an object uploaded after it will not appear until the next run."),
        el("li", null, "Single-tenant: everyone admitted by the Access policy can do everything this UI offers."),
      ),
    ),
  );
  return container;
}

/* ----------------------------------------------------------------- bulk ----- */

function setBulkBusy(busy) {
  for (const button of bulkBar.querySelectorAll("button")) button.disabled = busy;
  // Selection must not change while the bulk request owns it.
  for (const box of view.querySelectorAll(".doc-table input[type=checkbox], .select-shown")) box.disabled = busy;
  if (busy) bulkBar.setAttribute("aria-busy", "true");
  else bulkBar.removeAttribute("aria-busy");
}

function clearSelection() {
  state.selection.clear();
  for (const row of view.querySelectorAll(".doc-table tbody tr")) {
    const checkbox = row.querySelector("input[type=checkbox]");
    if (!checkbox) continue;
    checkbox.checked = false;
    row.classList.remove("is-selected");
  }
  updateBulkBar();
  syncSelectionControls();
}

function syncBulkHeight() {
  document.documentElement.style.setProperty("--bulk-height", `${bulkBar.hidden ? 0 : bulkBar.offsetHeight}px`);
}

function updateBulkBar() {
  if (!state.selection.size) {
    bulkBar.hidden = true;
    bulkBar.replaceChildren();
    bulkBar.removeAttribute("aria-busy");
    document.body.classList.remove("has-bulk");
    syncBulkHeight();
    return;
  }

  const count = el("span", { class: "count", role: "status", "aria-live": "polite" }, `${state.selection.size} selected${state.selection.size >= MAX_BULK_SELECTION ? " (max)" : ""}`);
  const addTag = el("button", { type: "button", disabled: state.bulkPending, onclick: () => void bulkTag(true) }, "Add tag");
  const removeTag = el("button", { type: "button", disabled: state.bulkPending, onclick: () => void bulkTag(false) }, "Remove tag");
  const correspondent = el("button", { type: "button", disabled: state.bulkPending, onclick: () => void bulkField("correspondentId", "Correspondent", state.taxonomy.correspondents) }, "Correspondent");
  const type = el("button", { type: "button", disabled: state.bulkPending, onclick: () => void bulkField("documentTypeId", "Document type", state.taxonomy.documentTypes) }, "Type");
  const reviewed = el("button", { type: "button", disabled: state.bulkPending, onclick: () => void runBulk({ reviewed: true }) }, "Mark reviewed");
  const clear = el("button", { type: "button", disabled: state.bulkPending, onclick: clearSelection }, "Clear");

  bulkBar.replaceChildren(count, addTag, removeTag, correspondent, type, reviewed, clear);
  bulkBar.hidden = false;
  if (state.bulkPending) bulkBar.setAttribute("aria-busy", "true");
  else bulkBar.removeAttribute("aria-busy");
  document.body.classList.add("has-bulk");
  syncBulkHeight();
}

async function runBulk(patch) {
  if (state.bulkPending || !state.selection.size) return;
  const selectedCount = state.selection.size;
  const wasInbox = parseHash().segments[0] === "inbox";
  state.bulkPending = true;
  setBulkBusy(true);
  const countLabel = bulkBar.querySelector(".count");
  if (countLabel) countLabel.textContent = `Updating ${plural(selectedCount, "document")}…`;
  try {
    const summary = await api("/api/documents/bulk", { method: "PATCH", body: { ids: [...state.selection], ...patch } });
    // The server reports how many visible documents it actually updated; never
    // claim more than that. The selection is cleared only after a success, so a
    // failed request leaves both the selection and the rows in place.
    const count = Number(summary?.documents ?? 0);
    state.selection.clear();
    await refreshStats();
    await render();
    if (patch.reviewed === true && wasInbox) {
      // Keep the approved wording and the progress line's raw number format:
      // no thousands separator, no period, and no special zero-case message.
      const left = Number.isFinite(state.inboxCount) ? state.inboxCount : 0;
      toast(`${count} marked reviewed · ${left} to go`);
    } else {
      toast(`${plural(count, "document")} updated.`);
    }
  } catch (error) {
    reportError(error);
  } finally {
    state.bulkPending = false;
    setBulkBusy(false);
    updateBulkBar();
  }
}

async function bulkTag(add) {
  try {
    await ensureTaxonomy(true);
  } catch (error) {
    reportError(error);
    return;
  }
  const values = await openModal({
    title: add ? "Add a tag to the selection" : "Remove a tag from the selection",
    fields: [
      {
        name: "tagId",
        label: "Tag",
        type: "select",
        required: true,
        options: [{ value: "", label: "Choose…" }, ...state.taxonomy.tags.map((tag) => ({ value: String(tag.id), label: tag.name }))],
      },
    ],
    submitLabel: add ? "Add" : "Remove",
  });
  if (!values?.tagId) return;
  await runBulk(add ? { addTagIds: [Number(values.tagId)] } : { removeTagIds: [Number(values.tagId)] });
}

async function bulkField(field, label, options) {
  try {
    await ensureTaxonomy(true);
  } catch (error) {
    reportError(error);
    return;
  }
  const values = await openModal({
    title: `Set ${label.toLowerCase()}`,
    fields: [
      {
        name: "value",
        label,
        type: "select",
        options: [{ value: "", label: "Clear" }, ...options.map((option) => ({ value: String(option.id), label: option.name }))],
      },
    ],
    submitLabel: "Apply",
  });
  if (!values) return;
  await runBulk({ [field]: values.value ? Number(values.value) : null });
}

/* ------------------------------------------------------------------ error ---- */

function errorPane(error) {
  const status = Number(error?.status);
  const route = parseHash();
  const docRoute = route.segments[0] === "doc";
  const inboxReview = docRoute && state.inboxReview ? state.inboxReview : null;
  let title = "This view could not load";
  let message = error?.message || "Something went wrong.";
  let retry = true;
  let back = docRoute
    ? { href: inboxReview?.originHash || "#/documents", label: inboxReview ? "Back to inbox" : "All documents" }
    : null;

  if (status === 404) {
    title = docRoute ? "Document not found" : "Page not found";
    message = docRoute
      ? "This document is not in the catalog, or its object is hidden by an exclusion rule."
      : "That address does not match a view in this catalog.";
    retry = false;
  } else if (status === 503 || status === 429) {
    title = "The catalog is busy";
    message = "The database is handling another request. Try again in a moment.";
  } else if (status === 401 || status === 403) {
    title = "Your session may have expired";
    message = "Reload the page to sign in through Cloudflare Access again.";
    retry = false;
    back = null;
  } else if (error instanceof TypeError) {
    title = "Could not reach the catalog";
    message = "Check your connection and try again.";
  } else if (Number.isFinite(status) && status >= 500) {
    title = "The catalog hit a problem";
    message = "Try again; if it keeps failing, check the Worker logs.";
  }

  const actions = [];
  if (retry) actions.push(el("button", { type: "button", class: "primary", onclick: () => void render() }, "Try again"));
  if (status === 401 || status === 403) actions.push(el("button", { type: "button", class: "primary", onclick: () => window.location.reload() }, "Reload"));
  if (back) actions.push(el("a", { class: "button", href: back.href }, back.label));

  const pane = el(
    "div",
    { class: "empty", role: "alert" },
    el("h2", null, title),
    el("p", null, message),
    actions.length ? el("div", { class: "empty-actions" }, actions) : null,
  );
  pane._meta = { title, announcement: `${title}. ${message}` };
  return pane;
}

/* ----------------------------------------------------------------- router ---- */

async function buildView(route) {
  const [section, param] = route.segments;
  switch (section) {
    case undefined:
    case "documents":
      return buildListing(route);
    case "inbox":
      return buildListing(route, { inbox: true });
    case "folders":
      return buildFolders(route);
    case "doc":
      return buildDocument(route);
    case "tags":
      return buildTags();
    case "correspondents":
      return buildSimpleTaxonomy("correspondents");
    case "types":
      return buildSimpleTaxonomy("types");
    case "saved":
      return buildSaved();
    case "settings":
      return buildSettings();
    default: {
      const pane = el(
        "div",
        { class: "empty" },
        el("h2", null, "Page not found"),
        el("p", null, `No view for “${param || section}”.`),
        el("div", { class: "empty-actions" }, el("a", { class: "button", href: "#/documents" }, "Back to documents")),
      );
      pane._meta = { title: "Page not found", announcement: "Page not found." };
      return pane;
    }
  }
}

async function render() {
  const token = ++state.renderToken;
  state.selection = new Set();
  state.reviewActions = null;
  updateBulkBar();
  if (state.viewer) {
    try {
      state.viewer.destroy();
    } catch {
      /* viewer teardown is best-effort */
    }
    state.viewer = null;
  }

  const route = parseHash();
  if (route.segments[0] !== "doc") {
    state.lastListing = null;
    state.inboxReview = null;
    state.inboxCount = null;
    state.reviewPrefetch = null;
  }
  searchInput.value = route.query.get("q") || "";
  updateSearchClear();

  beginRoute();
  try {
    const node = await buildView(route);
    if (token !== state.renderToken) return;
    view.replaceChildren(node);
    syncSelectionControls();
    applyMeta(node);
    endRoute();
    if (typeof node._afterAppend === "function") node._afterAppend();
    focusRoute();
    const restore = state.restoreScroll;
    state.restoreScroll = null;
    if (restore && restore.hash === window.location.hash) window.scrollTo({ top: restore.y, behavior: "instant" });
    else window.scrollTo({ top: 0, behavior: "instant" });
  } catch (error) {
    if (token !== state.renderToken) return;
    const pane = errorPane(error);
    view.replaceChildren(pane);
    syncSelectionControls();
    applyMeta(pane);
    endRoute();
    focusRoute();
    window.scrollTo({ top: 0, behavior: "instant" });
  }
}

/* ------------------------------------------------------------------ boot ----- */

function updateSearchClear() {
  searchClear.hidden = !searchInput.value;
}

function clearSearch({ navigateToList = true } = {}) {
  searchInput.value = "";
  updateSearchClear();
  const route = parseHash();
  if (navigateToList && (route.segments[0] === "documents" || route.segments[0] === "inbox")) {
    const next = new URLSearchParams(route.query);
    next.delete("q");
    next.delete("cursor");
    navigate(route.path, next);
  } else {
    searchInput.focus();
  }
}

searchForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const term = searchInput.value.trim();
  const route = parseHash();
  const section = route.segments[0];
  const listing = section === undefined || section === "documents" || section === "inbox";
  // A folder view keeps its folder and subfolder filters by moving to the
  // listing, where those filters are visible as chips.
  const keepFilters = listing || section === "folders";
  const next = keepFilters ? new URLSearchParams(route.query) : new URLSearchParams();
  next.delete("cursor");
  next.delete("limit");
  // Folder browsing is recursive; the listing's folder filter is exact unless
  // this is set, so keep the results equivalent when searching from a folder.
  if (section === "folders") next.set("includeSubfolders", "true");
  if (term) next.set("q", term);
  else next.delete("q");
  navigate(listing ? route.path : "/documents", next);
});

searchInput.addEventListener("input", updateSearchClear);
searchClear.addEventListener("click", () => clearSearch());

document.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    searchInput.focus();
    searchInput.select();
  }
  if (event.key === "Escape" && document.activeElement === searchInput) {
    if (searchInput.value) {
      event.preventDefault();
      clearSearch();
    } else {
      searchInput.blur();
    }
  } else if (event.key === "Escape" && !event.defaultPrevented) {
    const target = event.target;
    const typing = target instanceof HTMLElement && target.closest("input[type=search], input[type=text], input[type=date], textarea, select, [contenteditable=true]");
    const current = parseHash();
    if (!typing && !document.querySelector("[role=dialog]") && current.query.has("q")) {
      event.preventDefault();
      clearSearch();
    }
  }
});

// Inbox review shortcuts. The buttons in the review bar are the accessible
// path; these only fire when focus is not in a field or dialog, no modifier is
// held, and the PDF viewer has not already handled the key.
document.addEventListener("keydown", (event) => {
  if (!state.reviewActions) return;
  if (parseHash().segments[0] !== "doc") return;
  if (document.querySelector("[role=dialog]")) return;
  const target = event.target;
  if (target instanceof HTMLElement && target.closest("input, textarea, select, [contenteditable=true]")) return;
  const shortcut = reviewShortcutFor(event.key, event);
  if (!shortcut) return;
  event.preventDefault();
  if (shortcut === "r") state.reviewActions.markReviewed();
  else if (shortcut === "j") state.reviewActions.next();
  else state.reviewActions.previous();
});

window.addEventListener("hashchange", () => void render());

function start() {
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  searchKbd.textContent = isMac ? "⌘ K" : "Ctrl K";
  if (!window.location.hash) history.replaceState(null, "", "#/documents");
  // Paint the first-load skeleton before the header stats request, not only
  // once the listing request starts.
  if (!view.childElementCount) view.replaceChildren(skeletonView());
  view.setAttribute("aria-busy", "true");
  void refreshStats().finally(() => void render());
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
else start();
