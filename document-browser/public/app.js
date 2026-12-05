// Document Browser single-page application.
//
// Vanilla ES modules, hash routing, DOM built with createElement/textContent (no
// innerHTML anywhere). Every view is a thin layer over the catalog API: the
// browser holds no document content and no credentials, and the Worker
// authenticates each request through Cloudflare Access.

import { ApiError, api, contentUrl, downloadDocument, fetchText } from "./api.js";
import { formatBytes, formatDate, formatTimestamp, kindLabel, kindOf, plural } from "./format.js";
import { renderMarkdown } from "./markdown.js";
import { mountPdfViewer } from "./viewer.js";

const view = document.querySelector("#view");
const navList = document.querySelector("#nav-list");
const headerStatus = document.querySelector("#header-status");
const bulkBar = document.querySelector("#bulk-bar");
const toastEl = document.querySelector("#toast");
const modalRoot = document.querySelector("#modal-root");
const searchForm = document.querySelector("#search-form");
const searchInput = document.querySelector("#search-input");

// Must match NO_EXTENSION in src/filters.mjs: the server accepts this sentinel
// as “objects whose filename has no extension”, while "" means “any type”.
const NO_EXTENSION = "__none__";

const state = {
  taxonomy: { tags: [], correspondents: [], documentTypes: [] },
  taxonomyLoaded: false,
  stats: null,
  rows: new Map(),
  selection: new Set(),
  nextCursor: null,
  renderToken: 0,
  viewer: null,
};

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

function toast(message, { error = false } = {}) {
  toastEl.textContent = message;
  toastEl.className = error ? "toast error" : "toast";
  toastEl.hidden = false;
  clearTimeout(toastEl._timer);
  toastEl._timer = setTimeout(() => {
    toastEl.hidden = true;
  }, error ? 7000 : 3500);
}

function reportError(error) {
  const message = error instanceof ApiError || error instanceof Error ? error.message : "Something went wrong";
  toast(message, { error: true });
}

/* ---------------------------------------------------------------- modal ----- */

function openModal({ title, description, fields = [], submitLabel = "Save" }) {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement;
    const error = el("p", { class: "modal-error", hidden: true });

    const inputs = new Map();
    const form = el("form", { class: "meta-form" });

    for (const field of fields) {
      let input;
      if (field.type === "select") {
        input = el(
          "select",
          { name: field.name },
          (field.options || []).map((option) =>
            el("option", { value: String(option.value), selected: String(option.value) === String(field.value ?? "") }, option.label),
          ),
        );
      } else if (field.type === "textarea") {
        input = el("textarea", { name: field.name, placeholder: field.placeholder || "" });
        input.value = field.value || "";
      } else {
        input = el("input", {
          type: field.type || "text",
          name: field.name,
          value: field.value ?? "",
          placeholder: field.placeholder || "",
          autocomplete: "off",
        });
      }
      if (field.required) input.required = true;
      inputs.set(field.name, input);
      form.append(el("div", { class: "field" }, el("label", { for: field.name }, field.label), input));
    }

    const submit = el("button", { type: "submit", class: "primary" }, submitLabel);
    const cancel = el("button", { type: "button" }, "Cancel");

    const dialog = el(
      "div",
      { class: "modal", role: "dialog", "aria-modal": "true", "aria-label": title },
      el("h2", { text: title }),
      description ? el("p", { class: "muted small" }, description) : null,
      form,
      error,
      el("div", { class: "modal-actions" }, cancel, submit),
    );
    const backdrop = el("div", { class: "modal-backdrop" }, dialog);

    function close(value) {
      document.removeEventListener("keydown", onKey);
      backdrop.remove();
      previousFocus?.focus?.();
      resolve(value);
    }

    function onKey(event) {
      if (event.key === "Escape") {
        event.preventDefault();
        close(null);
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
      if (fields.some((field) => field.required && !String(values[field.name] || "").trim())) {
        error.textContent = "Please fill in the required fields.";
        error.hidden = false;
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
    stats.storage?.databaseSizeBytes ? el("div", null, `D1 ${formatBytes(stats.storage.databaseSizeBytes)} of 500 MB`) : null,
  );
}

/* --------------------------------------------------------------- listing ---- */

function extensionOptions(selected) {
  const extensions = state.stats?.documents?.byExtension || [];
  return el(
    "select",
    { name: "extensions" },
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

function tagOptions(selected) {
  return el(
    "select",
    { name: "tagIds" },
    el("option", { value: "" }, "Any tag"),
    state.taxonomy.tags.map((tag) => el("option", { value: String(tag.id), selected: String(tag.id) === String(selected) }, `#${tag.name}`)),
  );
}

function filterPanel(route, { reminder } = {}) {
  const params = route.query;
  const form = el("form", { class: "filters", role: "search" });

  const qField = el("div", { class: "field" }, el("label", { for: "f-q" }, "Text"), el("input", { id: "f-q", name: "q", type: "search", value: params.get("q") || "", placeholder: "filename, path, notes" }));
  const extField = el("div", { class: "field" }, el("span", { class: "label" }, "File type"), extensionOptions(params.get("extensions") || ""));
  const tagField = el("div", { class: "field" }, el("span", { class: "label" }, "Tag"), tagOptions(params.get("tagIds") || ""));
  const correspondentField = el(
    "div",
    { class: "field" },
    el("span", { class: "label" }, "Correspondent"),
    el(
      "select",
      { name: "correspondentId" },
      el("option", { value: "" }, "Any"),
      state.taxonomy.correspondents.map((row) => el("option", { value: String(row.id), selected: String(row.id) === params.get("correspondentId") }, row.name)),
    ),
  );
  const typeField = el(
    "div",
    { class: "field" },
    el("span", { class: "label" }, "Document type"),
    el(
      "select",
      { name: "documentTypeId" },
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
    el("input", { id: "f-size", name: "minSizeKb", type: "number", min: "0", value: params.get("minSize") ? String(Math.round(Number(params.get("minSize")) / 1024)) : "" }),
  );
  const sortField = el(
    "div",
    { class: "field" },
    el("span", { class: "label" }, "Sort"),
    el(
      "select",
      { name: "sort" },
      [
        ["path", "Path"],
        ["name", "Filename"],
        ["size", "Size"],
        ["modified", "S3 modified"],
        ["doc_date", "Document date"],
        ["added", "Date added"],
      ].map(([value, label]) => el("option", { value, selected: (params.get("sort") || "path") === value }, label)),
    ),
  );
  const directionField = el(
    "div",
    { class: "field" },
    el("span", { class: "label" }, "Order"),
    el(
      "select",
      { name: "direction" },
      ["asc", "desc"].map((value) => el("option", { value, selected: (params.get("direction") || "asc") === value }, value === "asc" ? "Ascending" : "Descending")),
    ),
  );
  const statusField = el(
    "div",
    { class: "field" },
    el("span", { class: "label" }, "Catalog state"),
    el(
      "select",
      { name: "status" },
      [
        ["catalogued", "In the bucket"],
        ["missing", "Missing from the bucket"],
        ["all", "Any"],
      ].map(([value, label]) => el("option", { value, selected: (params.get("status") || "catalogued") === value }, label)),
    ),
  );

  const apply = el("button", { type: "submit", class: "primary" }, "Apply filters");
  const clear = el("button", { type: "button" }, "Clear");
  clear.addEventListener("click", () => {
    navigate(route.path);
  });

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

  form.append(qField, extField, tagField, correspondentField, typeField, dateField, sizeField, sortField, directionField, statusField);
  form.append(el("div", { class: "filter-actions", style: "grid-column: 1 / -1" }, apply, clear, save));

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const next = new URLSearchParams();
    for (const [key, raw] of data) {
      const value = String(raw).trim();
      if (!value) continue;
      if (key === "minSizeKb") {
        next.set("minSize", String(Math.max(0, Number(value)) * 1024));
        continue;
      }
      next.set(key, value);
    }
    navigate(route.path, next);
  });

  return el("div", { class: "panel" }, reminder ? el("p", { class: "notice" }, reminder) : null, form);
}

function typePill(document) {
  const kind = kindOf(document.extension, document.mimeType);
  return el("span", { class: `type-pill kind-${kind}` }, document.extension ? document.extension.slice(0, 5) : kindLabel(kind).slice(0, 4));
}

function tagChips(tags, { removable = false, onRemove = null } = {}) {
  if (!tags || !tags.length) return el("span", { class: "muted small" }, "—");
  return el(
    "span",
    null,
    tags.map((tag) =>
      el(
        "span",
        { class: "chip", title: tag.description || tag.name },
        el("span", { class: "dot", style: tag.color ? `background:${tag.color}` : "" }),
        tag.name,
        removable
          ? el(
              "button",
              {
                type: "button",
                "aria-label": `Remove tag ${tag.name}`,
                onclick: () => onRemove?.(tag),
              },
              "×",
            )
          : null,
      ),
    ),
  );
}

function documentRow(document, { selectable = true } = {}) {
  const kind = kindOf(document.extension, document.mimeType);
  const row = el("tr", { dataset: { id: String(document.id) } });
  if (state.selection.has(document.id)) row.classList.add("is-selected");

  if (selectable) {
    const checkbox = el("input", { type: "checkbox", "aria-label": `Select ${document.filename}` });
    checkbox.checked = state.selection.has(document.id);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) state.selection.add(document.id);
      else state.selection.delete(document.id);
      row.classList.toggle("is-selected", checkbox.checked);
      updateBulkBar();
    });
    row.append(el("td", { style: "width:32px" }, checkbox));
  }

  const folderPath = document.folder || "";
  row.append(
    el(
      "td",
      null,
      el(
        "div",
        { class: "doc-name" },
        typePill(document),
        el(
          "div",
          { style: "min-width:0" },
          el("a", { href: `#/doc/${document.id}` }, document.filename),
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
    el("td", { dataset: { label: "Size" }, class: "small" }, formatBytes(document.size)),
    el("td", { dataset: { label: "Type" }, class: "small" }, document.mimeType),
    el("td", { dataset: { label: "Modified" }, class: "small" }, formatDate(document.s3LastModified)),
    el("td", { dataset: { label: "Doc date" }, class: "small" }, document.documentDate || "—"),
    el(
      "td",
      { dataset: { label: "Tags" } },
      tagChips(document.tags),
      document.correspondentName ? el("span", { class: "chip" }, document.correspondentName) : null,
    ),
  );

  return row;
}

function documentTable(documents, { selectable = true } = {}) {
  const body = el("tbody");
  for (const document of documents) body.append(documentRow(document, { selectable }));

  return el(
    "table",
    { class: "doc-table" },
    el(
      "thead",
      null,
      el(
        "tr",
        null,
        selectable ? el("th", { scope: "col" }, el("span", { class: "visually-hidden" }, "Select")) : null,
        el("th", { scope: "col" }, "Document"),
        el("th", { scope: "col" }, "Size"),
        el("th", { scope: "col" }, "Type"),
        el("th", { scope: "col" }, "S3 modified"),
        el("th", { scope: "col" }, "Doc date"),
        el("th", { scope: "col" }, "Labels"),
      ),
    ),
    body,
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
  updateBulkBar();

  const container = el("div");
  container.append(
    el(
      "div",
      { class: "page-head" },
      el(
        "div",
        null,
        el("h1", { text: inbox ? "Inbox" : "All documents" }),
        el(
          "p",
          null,
          inbox
            ? "Documents that are unreviewed, or still missing a tag, correspondent or document type."
            : "The catalog mirrors the bucket. Nothing here renames or moves an original object.",
        ),
      ),
      el("span", { class: "badge accent" }, inbox ? `${data.inboxCount ?? data.total} to process` : plural(data.total, "match", "matches")),
    ),
    filterPanel(route, {
      reminder: "Search covers filenames, object paths, tags, correspondents, types and notes. Document contents are not indexed.",
    }),
  );

  if (!data.documents.length) {
    container.append(el("div", { class: "empty" }, el("h2", null, "No documents match"), el("p", null, "Try removing a filter or search for a shorter phrase.")));
    return container;
  }

  const table = documentTable(data.documents);
  const tableBody = table.querySelector("tbody");
  container.append(
    el("div", { class: "result-bar" }, el("span", null, `${plural(data.documents.length, "document")} shown of ${data.total} matching`)),
    table,
  );

  if (data.nextCursor) {
    const loadMore = el("button", { type: "button" }, "Load more");
    loadMore.addEventListener("click", async () => {
      loadMore.disabled = true;
      try {
        const nextParams = new URLSearchParams(params);
        nextParams.set("cursor", data.nextCursor);
        const next = await api(endpoint, { query: queryObject(nextParams) });
        for (const document of next.documents) {
          state.rows.set(document.id, document);
          tableBody.append(documentRow(document));
        }
        state.nextCursor = next.nextCursor;
        data.nextCursor = next.nextCursor;
        loadMore.remove();
        if (next.nextCursor) {
          const another = el("button", { type: "button" }, "Load more");
          another.addEventListener("click", () => loadMore.click());
          container.querySelector(".load-more").append(another);
        }
      } catch (error) {
        loadMore.disabled = false;
        reportError(error);
      }
    });
    container.append(el("div", { class: "load-more" }, loadMore));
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

  const container = el(
    "div",
    null,
    el(
      "div",
      { class: "page-head" },
      el(
        "div",
        null,
        el("h1", null, folder ? folder.split("/").filter(Boolean).pop() : "Folders"),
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
      el("span", null, `${plural(folderData.fileCount, "file")} directly here`),
      el(
        "label",
        { class: "small muted" },
        el(
          "input",
          {
            type: "checkbox",
            checked: includeSubfolders,
            onchange: (event) => {
              const next = new URLSearchParams(route.query);
              if (event.target.checked) next.set("includeSubfolders", "true");
              else next.delete("includeSubfolders");
              navigate("/folders", next);
            },
          },
        ),
        " include subfolders",
      ),
    ),
  );

  if (!documents.documents.length) {
    container.append(el("div", { class: "empty" }, el("h2", null, folderData.folders.length ? "No files directly in this folder" : "This folder is empty"), el("p", null, "Choose a subfolder above.")));
  } else {
    state.rows = new Map(documents.documents.map((document) => [document.id, document]));
    container.append(documentTable(documents.documents));
  }

  return container;
}

/* -------------------------------------------------------------- document ---- */

function selectWithNew(name, label, options, value, onChange, onNew) {
  const select = el(
    "select",
    {
      name,
      onchange: (event) => onChange(event.target.value === "" ? null : Number(event.target.value)),
    },
    el("option", { value: "" }, `No ${label.toLowerCase()}`),
    options.map((option) => el("option", { value: String(option.id), selected: Number(value) === option.id }, option.name)),
  );
  const add = el("button", { type: "button", class: "small", title: `New ${label.toLowerCase()}` }, "+");
  add.addEventListener("click", onNew);
  return el("div", { class: "row" }, select, add);
}

async function buildDocument(route) {
  setActive("documents");
  const id = route.segments[1];
  const [{ document }, taxonomy] = await Promise.all([api(`/api/documents/${encodeURIComponent(id)}`), ensureTaxonomy()]);

  const kind = kindOf(document.extension, document.mimeType);
  const viewerHost = el("div", { class: "viewer" });

  async function save(patch) {
    try {
      const { document: updated } = await api(`/api/documents/${document.id}`, { method: "PATCH", body: patch });
      Object.assign(document, updated);
      toast("Saved.");
      void refreshStats();
      return updated;
    } catch (error) {
      reportError(error);
      throw error;
    }
  }

  const tagsHost = el("div", { class: "tag-editor" });
  const tagInput = el("input", { type: "text", placeholder: "Add a tag…", list: "tag-options", "aria-label": "Add a tag" });
  const tagList = el(
    "datalist",
    { id: "tag-options" },
    taxonomy.tags.map((tag) => el("option", { value: tag.name })),
  );
  const addTag = el("button", { type: "button", class: "small" }, "Add");
  addTag.addEventListener("click", async () => {
    const name = tagInput.value.trim();
    if (!name) return;
    let tag = taxonomy.tags.find((candidate) => candidate.name.toLowerCase() === name.toLowerCase());
    try {
      if (!tag) {
        const created = await api("/api/tags", { method: "POST", body: { name } });
        tag = created.tag;
        await ensureTaxonomy(true);
      }
      const tagIds = [...new Set([...document.tags.map((existing) => existing.id), tag.id])];
      await api(`/api/documents/${document.id}/tags`, { method: "PUT", body: { tagIds } });
      document.tags = document.tags.some((existing) => existing.id === tag.id)
        ? document.tags
        : [...document.tags, { id: tag.id, name: tag.name, color: tag.color }];
      tagInput.value = "";
      renderTags();
      void refreshStats();
    } catch (error) {
      reportError(error);
    }
  });

  function renderTags() {
    tagsHost.replaceChildren(
      tagChips(document.tags, {
        removable: true,
        onRemove: async (tag) => {
          try {
            await api(`/api/documents/${document.id}/tags`, {
              method: "PUT",
              body: { tagIds: document.tags.filter((existing) => existing.id !== tag.id).map((existing) => existing.id) },
            });
            document.tags = document.tags.filter((existing) => existing.id !== tag.id);
            renderTags();
            void refreshStats();
          } catch (error) {
            reportError(error);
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
    for (const note of document.notes || []) {
      const remove = el("button", { type: "button", class: "small danger" }, "Delete");
      remove.addEventListener("click", async () => {
        if (!confirm("Delete this note?")) return;
        try {
          await api(`/api/notes/${note.id}`, { method: "DELETE" });
          document.notes = document.notes.filter((candidate) => candidate.id !== note.id);
          renderNotes();
        } catch (error) {
          reportError(error);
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
    if (!(document.notes || []).length) notesHost.append(el("li", { class: "muted" }, "No notes yet."));
  }
  renderNotes();

  const addNote = el("button", { type: "button", class: "small" }, "Add note");
  addNote.addEventListener("click", async () => {
    const body = noteInput.value.trim();
    if (!body) return;
    try {
      await api(`/api/documents/${document.id}/notes`, { method: "POST", body: { body } });
      noteInput.value = "";
      const { notes } = await api(`/api/documents/${document.id}/notes`);
      document.notes = notes;
      renderNotes();
    } catch (error) {
      reportError(error);
    }
  });

  const saveButton = el("button", { class: "button small" }, "Download original");
  saveButton.addEventListener("click", async () => {
    try {
      await downloadDocument(document.id);
    } catch (error) {
      reportError(error);
    }
  });

  const meta = el(
    "aside",
    { class: "meta-panel", "aria-label": "Document metadata" },
    el("h2", null, document.filename),
    el(
      "p",
      { class: "small muted" },
      document.folder ? el("a", { href: `#/folders?folder=${encodeURIComponent(document.folder)}` }, document.folder) : "Bucket root",
    ),
    document.status === "missing" ? el("p", { class: "notice" }, "This object is no longer in the bucket. Metadata and labels are kept.") : null,
    el("h3", null, "Organise"),
    el(
      "div",
      { class: "meta-form" },
      el(
        "div",
        { class: "field" },
        el("span", { class: "label" }, "Tags"),
        tagsHost,
      ),
      el(
        "div",
        { class: "field" },
        el("span", { class: "label" }, "Correspondent"),
        selectWithNew(
          "correspondent",
          "Correspondent",
          taxonomy.correspondents,
          document.correspondentId,
          (value) => void save({ correspondentId: value }),
          async () => {
            const values = await openModal({ title: "New correspondent", fields: [{ name: "name", label: "Name", required: true }] });
            if (!values) return;
            try {
              const created = await api("/api/correspondents", { method: "POST", body: { name: values.name } });
              await ensureTaxonomy(true);
              await save({ correspondentId: created.correspondent.id });
              render();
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
          document.documentTypeId,
          (value) => void save({ documentTypeId: value }),
          async () => {
            const values = await openModal({ title: "New document type", fields: [{ name: "name", label: "Name", required: true }] });
            if (!values) return;
            try {
              const created = await api("/api/document-types", { method: "POST", body: { name: values.name } });
              await ensureTaxonomy(true);
              await save({ documentTypeId: created.documentType.id });
              render();
            } catch (error) {
              reportError(error);
            }
          },
        ),
      ),
      el(
        "div",
        { class: "field" },
        el("label", { for: "doc-date" }, "Document date"),
        el("input", {
          id: "doc-date",
          type: "date",
          value: document.documentDate || "",
          onchange: (event) => void save({ documentDate: event.target.value || null }),
        }),
      ),
      el(
        "label",
        { class: "small" },
        el("input", {
          type: "checkbox",
          checked: !!document.reviewedAt,
          onchange: (event) => void save({ reviewed: event.target.checked }),
        }),
        " Reviewed",
      ),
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
      el("dd", { class: "mono" }, document.objectKey),
      el("dt", null, "Size"),
      el("dd", null, formatBytes(document.size)),
      el("dt", null, "Content type"),
      el("dd", null, document.mimeType),
      el("dt", null, "ETag"),
      el("dd", { class: "mono" }, document.etag || "—"),
      el("dt", null, "S3 modified"),
      el("dd", null, formatTimestamp(document.s3LastModified)),
      el("dt", null, "First seen"),
      el("dd", null, formatTimestamp(document.firstSeenAt)),
    ),
    el("div", { class: "filter-actions" }, saveButton),
  );

  const viewerPanel = el("div", null, viewerHost);

  const container = el("div", null, el("div", { class: "page-head" }, el("a", { class: "button small", href: `#/documents` }, "← Back to documents")), el("div", { class: "doc-layout" }, viewerPanel, meta));

  if (kind === "pdf") {
    container._afterAppend = () => {
      void mountPdfViewer(viewerHost, {
        documentId: document.id,
        onDownload: () => void downloadDocument(document.id).catch(reportError),
      }).then((handle) => {
        state.viewer = handle;
      });
    };
  } else if (kind === "image") {
    viewerHost.append(
      el("div", { class: "viewer-toolbar" }, el("span", { class: "small muted" }, document.filename), el("span", { class: "spacer" }), saveButton.cloneNode(true)),
      el("div", { class: "image-preview" }, el("img", { src: contentUrl(document.id), alt: document.filename, loading: "eager" })),
    );
    const downloadAgain = viewerHost.querySelector(".viewer-toolbar button");
    downloadAgain?.addEventListener("click", () => void downloadDocument(document.id).catch(reportError));
  } else if (kind === "text" || kind === "markdown") {
    const body = el("div", { class: kind === "markdown" ? "markdown-preview" : "text-preview" }, el("p", { class: "muted" }, "Loading…"));
    viewerHost.append(
      el("div", { class: "viewer-toolbar" }, el("span", { class: "small muted" }, document.filename), el("span", { class: "spacer" }), saveButton.cloneNode(true)),
      body,
    );
    viewerHost.querySelector(".viewer-toolbar button")?.addEventListener("click", () => void downloadDocument(document.id).catch(reportError));
    container._afterAppend = async () => {
      try {
        const text = await fetchText(document.id);
        if (kind === "markdown") renderMarkdown(text, body);
        // `document` here is the catalog row, so assign text rather than calling
        // the DOM factory through it.
        else body.textContent = text || "This file is empty.";
      } catch (error) {
        body.replaceChildren(el("p", { class: "muted" }, error.message));
      }
    };
  } else {
    viewerHost.append(
      el(
        "div",
        { class: "fallback" },
        el("span", { class: `type-pill kind-${kind}` }, document.extension || kindLabel(kind)),
        el("h2", null, "Preview is not available for this format"),
        el("p", { class: "muted" }, `${document.mimeType} · ${formatBytes(document.size)}. The original file downloads unchanged from S3.`),
        saveButton,
      ),
    );
  }

  return container;
}

/* --------------------------------------------------------------- taxonomy UI ---- */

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

  const container = el(
    "div",
    null,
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
          try {
            await api(`/api/tags/${tag.id}`, { method: "PATCH", body: { parentId: event.target.value ? Number(event.target.value) : null } });
            render();
          } catch (error) {
            reportError(error);
            event.target.value = tag.parentId ? String(tag.parentId) : "";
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
        { name: "parentId", label: "Parent", type: "select", value: parent?.parentId ?? "", options: [{ value: "", label: "Root" }, ...tags.filter((tag) => tag.id !== parent?.id).map((tag) => ({ value: String(tag.id), label: tag.name }))] },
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

  return el(
    "div",
    null,
    el(
      "div",
      { class: "page-head" },
      el("div", null, el("h1", null, config.title), el("p", null, "Optional metadata used for filtering. Values apply to catalog rows, never to S3 objects.")),
      el("button", { class: "primary", type: "button", onclick: () => void create() }, `New ${config.label}`),
    ),
    list,
  );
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

  return el("div", null, el("div", { class: "page-head" }, el("div", null, el("h1", null, "Saved searches"), el("p", null, "Stored filter definitions, re-run against the live catalog."))), list);
}

/* --------------------------------------------------------------- settings ---- */

async function buildSettings() {
  setActive("settings");
  const [status, stats, exclusions] = await Promise.all([api("/api/bucket/status"), api("/api/stats"), api("/api/exclusions")]);
  state.stats = stats.stats;

  const syncInfo = el("p", { class: "small muted" });
  const progress = el("div", { class: "progress" }, el("div", { style: "width:0%" }));

  function paintSync(sync) {
    if (!sync) {
      syncInfo.textContent = "Never synced.";
      progress.firstChild.style.width = "0%";
      return;
    }
    // Page counts vary with bucket size and the 250-object page size, so the bar
    // is an indicator: it fills by pages and only reaches 100% when the pass ends.
    const width = sync.status === "completed" ? 100 : Math.min(95, sync.pagesCompleted * 4);
    progress.firstChild.style.width = `${width}%`;
    syncInfo.textContent = `${sync.status} · generation ${sync.generation} · ${sync.objectsSeen} seen, ${sync.objectsExcluded} excluded, ${sync.objectsInserted} added, ${sync.objectsUpdated} refreshed, ${sync.objectsMissing} missing · ${sync.pagesCompleted} pages${sync.error ? ` · error: ${sync.error}` : ""}`;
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
  syncNext.addEventListener("click", async () => {
    syncNext.disabled = true;
    try {
      const result = await syncPage(false);
      toast(result.page.finished ? "Sync complete." : `Page synced: ${result.page.objects} objects.`);
      await refreshStats();
      await render();
    } catch (error) {
      reportError(error);
    } finally {
      syncNext.disabled = false;
    }
  });

  const syncAll = el("button", { type: "button" }, "Sync whole bucket");
  syncAll.addEventListener("click", async () => {
    syncAll.disabled = true;
    let pages = 0;
    try {
      let finished = false;
      while (!finished && pages < 120) {
        const result = await syncPage(false);
        paintSync(result.sync);
        pages += 1;
        finished = result.page.finished;
        toast(`Synced page ${pages}: ${result.page.objects} objects…`);
        // Space page requests out: D1 limits the work it accepts in a ten-second
        // window, and the cursor makes a pause free.
        if (!finished) await new Promise((resolve) => setTimeout(resolve, 250));
      }
      toast(finished ? `Catalog sync complete after ${pages} page(s).` : "Stopped after 120 pages; run again to continue.");
      await refreshStats();
      await render();
    } catch (error) {
      reportError(error);
    } finally {
      syncAll.disabled = false;
    }
  });

  const restart = el("button", { type: "button" }, "Restart sync");
  restart.addEventListener("click", async () => {
    if (!confirm("Restart from the first object? Progress counters reset; catalog rows are kept.")) return;
    try {
      await syncPage(true);
      toast("New sync generation started.");
      await render();
    } catch (error) {
      reportError(error);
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
      el("span", { class: "label" }, "Kind"),
      el(
        "select",
        { name: "kind" },
        ["prefix", "segment", "suffix"].map((kind) => el("option", { value: kind }, kind)),
      ),
    ),
    el("div", { class: "field" }, el("label", { for: "rule-pattern" }, "Pattern"), el("input", { id: "rule-pattern", name: "pattern", placeholder: "keys/", required: true })),
    el("div", { class: "field" }, el("label", { for: "rule-note" }, "Note"), el("input", { id: "rule-note", name: "note", placeholder: "Why this is hidden" })),
    el("div", { class: "filter-actions", style: "grid-column:1/-1" }, el("button", { type: "submit", class: "primary" }, "Add rule")),
  );
  addRuleForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(addRuleForm);
    try {
      await api("/api/exclusions", { method: "POST", body: { kind: data.get("kind"), pattern: data.get("pattern"), note: data.get("note") || null } });
      await render();
    } catch (error) {
      reportError(error);
    }
  });

  const extensionRows = (stats.stats.documents.byExtension || []).map((row) =>
    el("tr", null, el("td", null, row.extension ? `.${row.extension}` : "(none)"), el("td", null, String(row.count)), el("td", null, formatBytes(row.bytes))),
  );

  return el(
    "div",
    null,
    el("div", { class: "page-head" }, el("div", null, el("h1", null, "Settings"), el("p", null, "Catalog synchronisation, sensitive prefixes and capacity measurements."))),
    el(
      "section",
      { class: "panel" },
      el("h2", null, "Synchronisation"),
      el("p", { class: "small muted" }, "One request reads one S3 listing page (up to 250 objects). The cursor is stored in D1, so the run survives a closed tab."),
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
        el("div", { class: "stat" }, el("div", { class: "value" }, formatBytes(stats.stats.storage.databaseSizeBytes || 0)), el("div", { class: "label" }, "D1 used (500 MB limit)")),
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
}

/* ----------------------------------------------------------------- bulk ----- */

function updateBulkBar() {
  if (!state.selection.size) {
    bulkBar.hidden = true;
    bulkBar.replaceChildren();
    return;
  }

  const count = el("span", { class: "count" }, `${state.selection.size} selected`);
  const clear = el("button", { type: "button" }, "Clear");
  clear.addEventListener("click", () => {
    state.selection.clear();
    for (const row of document.querySelectorAll(".doc-table tbody tr")) row.classList.remove("is-selected");
    for (const box of document.querySelectorAll(".doc-table tbody input[type=checkbox]")) box.checked = false;
    updateBulkBar();
  });

  const addTag = el("button", { type: "button" }, "Add tag");
  addTag.addEventListener("click", () => void bulkTag(true));

  const removeTag = el("button", { type: "button" }, "Remove tag");
  removeTag.addEventListener("click", () => void bulkTag(false));

  const correspondent = el("button", { type: "button" }, "Correspondent");
  correspondent.addEventListener("click", () => void bulkField("correspondentId", "Correspondent", state.taxonomy.correspondents));

  const type = el("button", { type: "button" }, "Type");
  type.addEventListener("click", () => void bulkField("documentTypeId", "Document type", state.taxonomy.documentTypes));

  const reviewed = el("button", { type: "button" }, "Mark reviewed");
  reviewed.addEventListener("click", async () => {
    await runBulk({ reviewed: true });
  });

  bulkBar.replaceChildren(count, addTag, removeTag, correspondent, type, reviewed, clear);
  bulkBar.hidden = false;
}

async function runBulk(patch) {
  try {
    await api("/api/documents/bulk", { method: "PATCH", body: { ids: [...state.selection], ...patch } });
    state.selection.clear();
    toast("Updated.");
    await refreshStats();
    await render();
  } catch (error) {
    reportError(error);
  }
}

async function bulkTag(add) {
  await ensureTaxonomy(true);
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
  await ensureTaxonomy(true);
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
  return el(
    "div",
    { class: "empty" },
    el("h2", null, "This view could not load"),
    el("p", null, error?.message || "Unknown error"),
    el("button", { type: "button", onclick: () => render() }, "Try again"),
  );
}

/* ------------------------------------------------------------------ router ---- */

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
    default:
      return el("div", { class: "empty" }, el("h2", null, "Page not found"), el("p", null, `No view for “${param || section}”.`), el("a", { class: "button", href: "#/documents" }, "Back to documents"));
  }
}

async function render() {
  const token = ++state.renderToken;
  state.selection = new Set();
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
  searchInput.value = route.query.get("q") || "";

  try {
    const node = await buildView(route);
    if (token !== state.renderToken) return;
    view.replaceChildren(node);
    if (typeof node._afterAppend === "function") node._afterAppend();
    view.focus({ preventScroll: true });
    window.scrollTo({ top: 0 });
  } catch (error) {
    if (token !== state.renderToken) return;
    view.replaceChildren(errorPane(error));
  }
}

/* ------------------------------------------------------------------ boot ----- */

searchForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const term = searchInput.value.trim();
  const next = new URLSearchParams();
  if (term) next.set("q", term);
  navigate("/documents", next);
});

document.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    searchInput.focus();
    searchInput.select();
  }
  if (event.key === "Escape" && document.activeElement === searchInput && searchInput.value) {
    searchInput.value = "";
  }
});

window.addEventListener("hashchange", () => void render());
window.addEventListener("DOMContentLoaded", () => {
  void refreshStats().finally(() => void render());
});
