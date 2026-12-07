// PDF viewer: rendering, thumbnails, navigation, zoom, rotation and in-document
// search with highlighted matches.
//
// PDF.js is loaded on demand from the pinned, vendored build so the catalog
// itself stays small. Bytes come from `/api/documents/:id/content`, a same-origin
// stream that forwards Range requests to S3: this bucket has no CORS rule, so a
// direct cross-origin fetch of a presigned URL would fail in the browser.

const MIN_SCALE = 0.5;
const MAX_SCALE = 4;
const SCALE_STEP = 0.2;
const MAX_THUMBNAILS = 400;

function button(label, title, onClick) {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = label;
  element.title = title;
  element.setAttribute("aria-label", title);
  element.addEventListener("click", onClick);
  return element;
}

function statusLine(text) {
  const line = document.createElement("p");
  line.className = "viewer-status";
  line.setAttribute("role", "status");
  line.setAttribute("aria-live", "polite");
  line.textContent = text;
  return line;
}

function failureText(error) {
  return `This page could not be rendered (${error?.message || "unknown error"}). Download the original instead.`;
}

export async function mountPdfViewer(host, { documentId, onDownload, onStatus = () => {} }) {
  host.replaceChildren();

  const toolbar = document.createElement("div");
  toolbar.className = "viewer-toolbar";

  const prev = button("‹", "Previous page", () => goTo(pageNumber - 1));
  const next = button("›", "Next page", () => goTo(pageNumber + 1));

  const pageInput = document.createElement("input");
  pageInput.type = "text";
  pageInput.inputMode = "numeric";
  pageInput.className = "page-input";
  pageInput.setAttribute("aria-label", "Page number");
  pageInput.value = "1";
  pageInput.addEventListener("change", () => {
    const value = Number(pageInput.value);
    if (Number.isFinite(value)) goTo(value);
  });

  const pageCount = document.createElement("span");
  pageCount.className = "small muted";

  const fit = button("Fit", "Fit page width", () => void fitWidth());
  const zoomOut = button("−", "Zoom out", () => setScale(scale - SCALE_STEP));
  const zoomIn = button("+", "Zoom in", () => setScale(scale + SCALE_STEP));
  const zoomLabel = document.createElement("span");
  zoomLabel.className = "small muted";
  const rotate = button("⟳", "Rotate page", () => {
    rotation = (rotation + 90) % 360;
    render();
  });

  const searchForm = document.createElement("form");
  searchForm.className = "viewer-search";
  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.placeholder = "Find in document";
  searchInput.setAttribute("aria-label", "Find in document");
  const searchButton = document.createElement("button");
  searchButton.type = "submit";
  searchButton.className = "small";
  searchButton.textContent = "Find";
  searchForm.append(searchInput, searchButton);

  const download = button("Download", "Download the original file", async () => {
    if (download.disabled) return;
    const idle = download.textContent;
    download.disabled = true;
    download.setAttribute("aria-busy", "true");
    download.textContent = "Preparing…";
    try {
      await onDownload?.();
    } catch {
      // The application reports download errors; the button must still recover.
    } finally {
      download.disabled = false;
      download.removeAttribute("aria-busy");
      download.textContent = idle;
    }
  });
  download.className = "small";

  const spacer = document.createElement("span");
  spacer.className = "spacer";

  toolbar.append(prev, pageInput, pageCount, next, fit, zoomOut, zoomLabel, zoomIn, rotate, searchForm, spacer, download);

  const hits = document.createElement("div");
  hits.className = "search-hits";
  hits.hidden = true;

  const body = document.createElement("div");
  body.className = "viewer-body";

  const thumbStrip = document.createElement("div");
  thumbStrip.className = "thumb-strip";
  thumbStrip.setAttribute("aria-label", "Page thumbnails");

  const stage = document.createElement("div");
  stage.className = "page-stage";

  const shell = document.createElement("div");
  shell.className = "page-shell";
  const canvas = document.createElement("canvas");
  const overlay = document.createElement("div");
  overlay.className = "highlight-layer";
  shell.append(canvas, overlay);
  stage.append(shell);

  body.append(thumbStrip, stage);

  const status = statusLine("Loading PDF…");

  const root = document.createElement("div");
  root.tabIndex = 0;
  root.setAttribute("role", "region");
  root.setAttribute("aria-label", "PDF viewer");
  root.append(toolbar, hits, body, status);
  host.append(root);

  stage.addEventListener("pointerdown", () => root.focus({ preventScroll: true }));

  let pdfjs = null;
  let pdf = null;
  let pageNumber = 1;
  let scale = 1.15;
  let rotation = 0;
  let renderTask = null;
  let destroyed = false;
  let searchTerm = "";
  let searchMatches = [];
  let searching = false;
  let pageTextCache = new Map();
  let thumbObserver = null;

  function updateControls() {
    const total = pdf?.numPages ?? 0;
    pageCount.textContent = `of ${total || "?"}`;
    prev.disabled = pageNumber <= 1;
    next.disabled = !pdf || pageNumber >= total;
    zoomLabel.textContent = `${Math.round(scale * 100)}%`;
    zoomOut.disabled = scale <= MIN_SCALE;
    zoomIn.disabled = scale >= MAX_SCALE;
    pageInput.value = String(pageNumber);
  }

  function fitInitialScale(page) {
    const available = Math.max(320, stage.clientWidth - 48);
    const base = page.getViewport({ scale: 1, rotation });
    const fitted = available / base.width;
    return Math.min(2, Math.max(MIN_SCALE, Math.round(fitted * 20) / 20));
  }

  async function drawHighlights(page, viewport) {
    overlay.replaceChildren();
    if (!searchTerm) return;

    const matches = searchMatches.filter((match) => match.page === pageNumber);
    if (!matches.length) return;

    const text = await page.getTextContent();
    const needle = searchTerm.toLowerCase();
    const scaleX = canvas.clientWidth ? canvas.clientWidth / viewport.width : 1;
    const scaleY = canvas.clientHeight ? canvas.clientHeight / viewport.height : 1;

    for (const item of text.items) {
      if (!item.str || !item.str.toLowerCase().includes(needle)) continue;
      const transform = pdfjs.Util.transform(viewport.transform, item.transform);
      const fontHeight = Math.hypot(transform[2], transform[3]);
      const left = transform[4] * scaleX;
      const top = (transform[5] - fontHeight) * scaleY;
      const width = Math.max(6, item.width * viewport.scale * scaleX);
      const height = Math.max(8, fontHeight * 1.15 * scaleY);

      const mark = document.createElement("mark");
      mark.style.left = `${left}px`;
      mark.style.top = `${top}px`;
      mark.style.width = `${width}px`;
      mark.style.height = `${height}px`;
      overlay.append(mark);
    }
  }

  function renderFailure(error) {
    // A malformed page must leave a usable toolbar, not a stuck “Loading”:
    // report it and keep the Download button reachable.
    status.textContent = failureText(error);
    updateControls();
    onStatus({ error: true });
  }

  function markActiveThumbnail() {
    for (const thumb of thumbStrip.querySelectorAll(".thumb")) {
      thumb.setAttribute("aria-current", thumb.dataset.page === String(pageNumber) ? "true" : "false");
    }
  }

  async function render() {
    if (!pdf || destroyed) return;
    if (renderTask) {
      try {
        renderTask.cancel();
      } catch {
        /* A cancelled render is expected during rapid navigation. */
      }
      renderTask = null;
    }

    let page;
    try {
      page = await pdf.getPage(pageNumber);
    } catch (error) {
      // A damaged page tree fails here rather than in the render task.
      renderFailure(error);
      return;
    }
    let viewport;
    try {
      viewport = page.getViewport({ scale, rotation });
    } catch (error) {
      renderFailure(error);
      return;
    }
    const ratio = Math.min(2, window.devicePixelRatio || 1);

    canvas.width = Math.floor(viewport.width * ratio);
    canvas.height = Math.floor(viewport.height * ratio);
    canvas.style.width = `${Math.floor(viewport.width)}px`;
    canvas.style.height = `${Math.floor(viewport.height)}px`;

    const context = canvas.getContext("2d", { alpha: false });
    if (!context) {
      renderFailure(new Error("Canvas 2D is unavailable"));
      return;
    }
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.setTransform(ratio, 0, 0, ratio, 0, 0);

    renderTask = page.render({ canvasContext: context, viewport, transform: ratio === 1 ? null : [ratio, 0, 0, ratio, 0, 0] });
    try {
      await renderTask.promise;
    } catch (error) {
      if (error?.name === "RenderingCancelledException") return;
      renderFailure(error);
      return;
    } finally {
      renderTask = null;
    }

    try {
      await drawHighlights(page, viewport);
    } catch {
      // Highlighting is decorative; a text-extraction failure must not hide a
      // page that already painted successfully.
    }
    updateControls();
    markActiveThumbnail();
    status.textContent = pdf.numPages > 1 ? `Page ${pageNumber} of ${pdf.numPages} · use ← → to change pages` : `Page 1 of 1`;
    onStatus({ page: pageNumber, pages: pdf.numPages });
  }

  async function goTo(target) {
    if (!pdf) return;
    const next = Math.min(pdf.numPages, Math.max(1, Math.trunc(target) || 1));
    if (next === pageNumber) {
      // A search on the visible page still needs a render so its highlights
      // are drawn (and a new term clears the previous term's marks).
      await render();
      return;
    }
    pageNumber = next;
    await render();
  }

  async function setScale(value) {
    scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(value * 100) / 100));
    if (pdf) await render();
  }

  async function fitWidth() {
    if (!pdf || destroyed) return;
    try {
      scale = fitInitialScale(await pdf.getPage(pageNumber));
      await render();
    } catch (error) {
      renderFailure(error);
    }
  }

  root.addEventListener("keydown", (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const tag = event.target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || event.target?.isContentEditable) return;

    let handled = true;
    if (event.key === "ArrowLeft" || event.key === "PageUp") void goTo(pageNumber - 1);
    else if (event.key === "ArrowRight" || event.key === "PageDown") void goTo(pageNumber + 1);
    else if (event.key === "+" || event.key === "=") void setScale(scale + SCALE_STEP);
    else if (event.key === "-" || event.key === "_") void setScale(scale - SCALE_STEP);
    else if (event.key === "0") void fitWidth();
    else handled = false;
    if (handled) event.preventDefault();
  });

  function makeThumb(index) {
    const thumb = document.createElement("button");
    thumb.type = "button";
    thumb.className = "thumb is-loading";
    thumb.title = `Page ${index}`;
    thumb.setAttribute("aria-label", `Go to page ${index}`);
    thumb.setAttribute("aria-current", index === pageNumber ? "true" : "false");
    thumb.dataset.page = String(index);

    // Reserve the thumbnail's space before the page renders, so the strip does
    // not jump around as lazy images arrive.
    const placeholder = document.createElement("canvas");
    placeholder.width = 100;
    placeholder.height = 130;
    const context = placeholder.getContext("2d");
    if (context) {
      context.fillStyle = "#f2f3ec";
      context.fillRect(0, 0, placeholder.width, placeholder.height);
    }
    thumb.append(placeholder);

    thumb.addEventListener("click", () => {
      void goTo(index);
      markActiveThumbnail();
    });
    return thumb;
  }

  async function renderThumb(thumb, index) {
    if (!pdf || destroyed || thumb.dataset.loaded) return;
    thumb.dataset.loaded = "1";
    try {
      const page = await pdf.getPage(index);
      const viewport = page.getViewport({ scale: 0.18, rotation: 0 });
      const thumbCanvas = document.createElement("canvas");
      const ratio = Math.min(2, window.devicePixelRatio || 1);
      thumbCanvas.width = Math.floor(viewport.width * ratio);
      thumbCanvas.height = Math.floor(viewport.height * ratio);
      const context = thumbCanvas.getContext("2d", { alpha: false });
      if (!context) throw new Error("Canvas 2D is unavailable");
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, thumbCanvas.width, thumbCanvas.height);
      await page.render({ canvasContext: context, viewport, transform: [ratio, 0, 0, ratio, 0, 0] }).promise;
      if (destroyed) return;
      thumb.replaceChildren(thumbCanvas);
      thumb.classList.remove("is-loading");
    } catch {
      // One damaged page (bad /Pages tree, undecodable image) must not abort
      // the rest of the thumbnail strip.
      if (destroyed) return;
      thumb.classList.remove("is-loading");
      thumb.classList.add("thumb-error");
      thumb.title = `Page ${index} could not be previewed`;
    }
  }

  async function buildThumbnails() {
    if (!pdf) return;
    const total = Math.min(pdf.numPages, MAX_THUMBNAILS);

    if (typeof IntersectionObserver !== "function") {
      for (let index = 1; index <= total; index += 1) {
        if (destroyed) return;
        const thumb = makeThumb(index);
        thumbStrip.append(thumb);
        await renderThumb(thumb, index);
      }
      return;
    }

    thumbObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const thumb = entry.target;
          thumbObserver?.unobserve(thumb);
          void renderThumb(thumb, Number(thumb.dataset.page));
        }
      },
      { root: thumbStrip, rootMargin: "300px 0px" },
    );

    for (let index = 1; index <= total; index += 1) {
      const thumb = makeThumb(index);
      thumbStrip.append(thumb);
      thumbObserver.observe(thumb);
    }
  }

  async function pageText(index) {
    if (pageTextCache.has(index)) return pageTextCache.get(index);
    const page = await pdf.getPage(index);
    const content = await page.getTextContent();
    const text = content.items.map((item) => item.str || "").join(" ");
    pageTextCache.set(index, text);
    return text;
  }

  async function runSearch(term) {
    if (searching) return;
    const query = term.trim();
    searchTerm = query;
    hits.replaceChildren();
    hits.hidden = true;
    searchMatches = [];
    // Clear the previous term's marks even when the new term has no hits.
    overlay.replaceChildren();

    if (!query || !pdf) {
      await render();
      return;
    }

    searching = true;
    searchButton.disabled = true;
    searchButton.textContent = "Finding…";
    status.textContent = "Searching the document…";
    const needle = query.toLowerCase();
    const found = [];

    try {
      for (let index = 1; index <= pdf.numPages; index += 1) {
        if (destroyed) return;
        let text;
        try {
          text = await pageText(index);
        } catch {
          // A malformed page cannot be searched; keep looking at the others.
          continue;
        }
        const lower = text.toLowerCase();
        let at = lower.indexOf(needle);
        let count = 0;
        const firstAt = at;
        while (at !== -1 && count < 50) {
          count += 1;
          at = lower.indexOf(needle, at + needle.length);
        }
        if (count > 0) {
          const start = Math.max(0, firstAt - 40);
          found.push({
            page: index,
            count,
            snippet: `${start > 0 ? "…" : ""}${text.slice(start, start + 110).replace(/\s+/g, " ").trim()}…`,
          });
        }
      }
    } finally {
      searching = false;
      searchButton.disabled = false;
      searchButton.textContent = "Find";
    }

    searchMatches = found;
    if (!found.length) {
      status.textContent = `No matches for “${query}”.`;
      return;
    }

    hits.hidden = false;
    const summary = document.createElement("span");
    summary.className = "small muted";
    summary.textContent = `${found.length} page${found.length === 1 ? "" : "s"} match`;
    hits.append(summary);

    for (const match of found) {
      const hit = document.createElement("button");
      hit.type = "button";
      hit.className = "small";
      hit.title = match.snippet;
      hit.textContent = `p.${match.page}${match.count > 1 ? ` ×${match.count}` : ""}`;
      hit.addEventListener("click", () => {
        void goTo(match.page);
        markActiveThumbnail();
      });
      hits.append(hit);
    }

    await goTo(found[0].page);
    markActiveThumbnail();
    status.textContent = `${found.length} page${found.length === 1 ? "" : "s"} match “${query}”.`;
  }

  searchForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void runSearch(searchInput.value);
  });

  try {
    pdfjs = await import("/vendor/pdfjs/pdf.min.mjs");
    pdfjs.GlobalWorkerOptions.workerSrc = "/vendor/pdfjs/pdf.worker.min.mjs";
    pdf = await pdfjs.getDocument({ url: `/api/documents/${encodeURIComponent(documentId)}/content`, withCredentials: true }).promise;
    if (destroyed) {
      await pdf.destroy();
      return { destroy() {} };
    }
    scale = fitInitialScale(await pdf.getPage(1));
    // render() owns the status line, including a failure message; overwriting it
    // here would hide a failed first page behind a cheerful “Page 1 of N”.
    await render();
    void buildThumbnails();
  } catch (error) {
    root.replaceChildren(statusLine(`This PDF could not be rendered (${error?.message || "unknown error"}). Download the original instead.`));
    const fallback = document.createElement("div");
    fallback.className = "viewer-message";
    const action = button("Download the original", "Download the original file", () => onDownload?.());
    action.className = "primary";
    fallback.append(action);
    root.append(fallback);
    onStatus({ error: true });
  }

  return {
    destroy() {
      destroyed = true;
      thumbObserver?.disconnect();
      thumbObserver = null;
      if (renderTask) {
        try {
          renderTask.cancel();
        } catch {
          /* ignore */
        }
      }
      if (pdf) void pdf.destroy();
      host.replaceChildren();
    },
    get page() {
      return pageNumber;
    },
    get pages() {
      return pdf?.numPages ?? 0;
    },
  };
}
