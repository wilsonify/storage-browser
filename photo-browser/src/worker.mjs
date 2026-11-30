// photo-browser Worker: server-rendered pages over a private S3 bucket.
//
// Request flow:
//   1. GET /api/health        -> public, `{ok:true}`, no storage access
//   2. every other path       -> Cloudflare Access JWT verified first
//   3. /styles.css, /viewer.js-> delegated to static assets
//   4. / , /browse , /photo   -> one page render
//   5. anything else          -> 404
//
// The Worker never streams image bytes: it mints a short-lived presigned URL per
// visible tile and the browser fetches the object directly from S3.

import { authenticate as verifyAccessToken } from "./auth.mjs";
import {
  BudgetExhaustedError,
  MissingStorageConfigError,
  S3Adapter,
  SubrequestBudget,
  MAX_SUBREQUESTS_PER_INVOCATION,
  getDefaultBucket,
  getEndpoint,
  sanitizePrefix,
  validateObjectKey,
} from "./s3.mjs";
import { createPresigner } from "./presign/index.mjs";
import { EXIF_WINDOW_BYTES, INSPECTION_STATUS, inspectImage } from "./exif.mjs";
import {
  assertBrowsablePrefix,
  breadcrumbs,
  browseHref,
  collectFolderLevel,
  collectPage,
  describeListNotice,
  isReservedPrefix,
  metadataPrefix,
  parseBrowseParams,
  parsePageSize,
  parsePhotoParams,
  photoHref,
  sortFiles,
} from "./photos.mjs";
import {
  formatBytes,
  formatShortDate,
  formatTimestamp,
  isPreviewable,
  renderBrowsePage,
  renderErrorPage,
  renderPhotoPage,
  renderUnauthorizedPage,
} from "./html.mjs";

const PRESIGN_TTL_SECONDS = 900;
const STATIC_ASSETS = new Set(["/styles.css", "/viewer.js"]);
const PAGE_PATHS = new Set(["/", "/browse", "/photo"]);
const MAX_DIAGNOSTIC_NAME = 80;

export class DevelopmentAuthError extends Error {
  constructor() {
    super("Development authentication must not be wired into the production entry");
    this.name = "DevelopmentAuthError";
  }
}

function htmlResponse(body, status = 200, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function errorPage(spec, extraHeaders = {}) {
  const { html, status } = renderErrorPage(spec);
  return htmlResponse(html, status, extraHeaders);
}

function unauthorizedPage(spec, extraHeaders = {}) {
  const { html, status } = renderUnauthorizedPage(spec);
  return htmlResponse(html, status, extraHeaders);
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/**
 * Logs the error type and S3 status only. Messages can carry object keys,
 * signed URLs and metadata values, so they never reach the log.
 */
function logFailure(error) {
  const details = {
    name: String(error?.name || "Error").slice(0, MAX_DIAGNOSTIC_NAME),
  };
  const status = error?.$metadata?.httpStatusCode;
  if (Number.isInteger(status)) details.httpStatusCode = status;
  console.error("photo-browser request failed:", JSON.stringify(details));
}

function errorResponse(error) {
  const message = error instanceof Error ? error.message : "";

  if (/^Invalid (bucket|key|cursor|prefix)/.test(message) || /^Bucket .* is not allowed/.test(message)) {
    return errorPage({
      status: 400,
      title: "Invalid request",
      message,
      hint: "Object keys and prefixes are validated before any storage call.",
    });
  }

  if (error instanceof BudgetExhaustedError) {
    return errorPage({
      status: 503,
      title: "This page needs too many storage calls",
      message: "The request exceeded the per-invocation storage budget.",
      hint: "Narrow the folder or use a more specific filter.",
    });
  }

  if (error instanceof MissingStorageConfigError || /^Missing AWS credentials/.test(message)) {
    logFailure(error);
    return errorPage({
      status: 503,
      title: "Object storage is not configured",
      message: "This deployment has no working S3 credentials or bucket setting.",
      hint: "Set PHOTO_BROWSER_BUCKET, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY for the Worker.",
    });
  }

  if (error instanceof DevelopmentAuthError) {
    logFailure(error);
    return errorPage({ status: 500, title: "Misconfigured entry point", message: "The Worker was started with development authentication." });
  }

  const status = error?.$metadata?.httpStatusCode;
  if (status === 403) {
    logFailure(error);
    return errorPage({
      status: 403,
      title: "This object is not accessible",
      message: "S3 denied the request for this object with the configured credentials.",
    });
  }
  if (status === 404) {
    return errorPage({ status: 404, title: "Not found", message: "That object does not exist in this bucket." });
  }

  logFailure(error);
  return errorPage({
    status: 500,
    title: "Request failed",
    message: "The request could not be completed. The details are in the Worker log.",
  });
}

function defaultPresignerFactory(env) {
  const bucket = getDefaultBucket(env);
  if (!bucket) throw new MissingStorageConfigError("No bucket is configured. Set PHOTO_BROWSER_BUCKET.");
  return createPresigner({
    bucket,
    region: env.AWS_REGION || "us-east-1",
    credentials: {
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    },
    endpoint: getEndpoint(env),
  });
}

async function authorize(request, env, authenticateCaller) {
  let result;
  try {
    result = await authenticateCaller({
      token: request.headers.get("Cf-Access-Jwt-Assertion"),
      env,
      request,
    });
  } catch {
    return {
      ok: false,
      response: unauthorizedPage({
        status: 503,
        message: "Authentication is not available, so this request was refused.",
      }),
    };
  }

  if (result?.ok) return { ok: true, claims: result.claims ?? {} };

  if (result?.status === 503) {
    return {
      ok: false,
      response: unauthorizedPage({
        status: 503,
        message: "Authentication is not configured for this deployment.",
      }),
    };
  }

  return {
    ok: false,
    response: unauthorizedPage(
      { status: 401, message: "Sign in through Cloudflare Access to use this application." },
      { "WWW-Authenticate": "Bearer" },
    ),
  };
}

// A pre-generated thumbnail tree mirrors the object keys, so the thumbnail for
// photos/2024/IMG_0001.JPG is <THUMB_PREFIX>/photos/2024/IMG_0001.JPG.
function thumbnailKeyFor(key, env) {
  const configured = typeof env.THUMB_PREFIX === "string" ? env.THUMB_PREFIX.trim() : "";
  if (!configured) return null;
  const thumbPrefix = sanitizePrefix(configured);
  if (!thumbPrefix) return null;
  const normalized = thumbPrefix.endsWith("/") ? thumbPrefix : `${thumbPrefix}/`;
  return `${normalized}${key}`;
}

function listingAdapter(adapter) {
  return (args) => adapter.listPage(args);
}

const FOLDER_SCAN_STOP_REASONS = {
  budget: "the per-invocation storage budget ran out",
  "page-cap": "the listing-page limit was reached",
  "no-cursor": "S3 reported more results without a cursor",
};

/** The notice owns the stop reason so an incomplete scan is never mislabelled. */
function folderScanNotice(scan) {
  if (!scan || scan.complete) return null;
  const reason = FOLDER_SCAN_STOP_REASONS[scan.stopReason] || "the listing did not finish";
  const when =
    scan.scannedPages === 0
      ? "before it could make a listing call"
      : `after ${scan.scannedPages} listing page${scan.scannedPages === 1 ? "" : "s"}`;
  return `The top-level folder scan stopped ${when} because ${reason}, so this list may be incomplete.`;
}

async function renderBrowse({ env, url, getAdapter, getPresigner }) {
  const pageSize = parsePageSize(env.PAGE_SIZE);
  const params = parseBrowseParams(url.searchParams, { pageSize });
  assertBrowsablePrefix(params.prefix, env);

  // Validation above runs before any credential or storage object exists, so a
  // malformed request never constructs an S3 client.
  const adapter = getAdapter();
  const budget = new SubrequestBudget(MAX_SUBREQUESTS_PER_INVOCATION);
  const reservedPrefix = metadataPrefix(env);
  const page = await collectPage({
    listPage: listingAdapter(adapter),
    prefix: params.prefix,
    cursor: params.cursor,
    q: params.q,
    pageSize,
    budget,
    reservedPrefix,
  });

  // A folder section is not page-scoped the way the photo grid is. On the
  // unfiltered root, walk the whole top level so every visible prefix is shown
  // even on the first photo page (and on later cursor pages). Subfolder pages
  // keep the existing page's common prefixes, and a filter still skips folders.
  // A first listing that already covered the whole level needs no second pass.
  const needsFolderScan =
    params.prefix === "" &&
    !page.filtered &&
    (Boolean(params.cursor) || !page.firstListingComplete);
  const folderLevel = needsFolderScan
    ? await collectFolderLevel({
        listPage: listingAdapter(adapter),
        prefix: params.prefix,
        budget,
        reservedPrefix,
      })
    : null;
  const folderList = folderLevel ? folderLevel.folders : page.folders;

  const presigner = getPresigner();
  const files = sortFiles(page.files, params.sort, params.order);
  const tiles = [];
  for (const file of files) {
    const previewable = isPreviewable(file.name);
    const thumbKey = previewable ? thumbnailKeyFor(file.key, env) : null;
    const previewUrl = previewable
      ? await presigner.presignGet(thumbKey || file.key, { expiresIn: PRESIGN_TTL_SECONDS })
      : null;
    const fullUrl = thumbKey
      ? await presigner.presignGet(file.key, { expiresIn: PRESIGN_TTL_SECONDS })
      : null;

    tiles.push({
      name: file.name,
      href: photoHref(file.key, params),
      previewUrl,
      fullUrl,
      sizeLabel: formatBytes(file.size),
      shortDateLabel: formatShortDate(file.modified),
      modifiedLabel: formatTimestamp(file.modified),
    });
  }

  const crumbs = breadcrumbs(params.prefix).map((crumb) => ({
    label: crumb.label,
    href: browseHref({ prefix: crumb.prefix }),
  }));

  const folderName = params.prefix ? params.prefix.replace(/\/$/, "").split("/").pop() : "";
  const hasActiveParams =
    Boolean(params.cursor || params.q || params.tag || params.fav) || params.sort !== "name" || params.order !== "asc";

  return {
    title: folderName || "All photos",
    crumbs,
    toolbar: {
      action: "/browse",
      prefix: params.prefix,
      q: params.q,
      sort: params.sort,
      order: params.order,
      // Reset is only rendered when it would change the request; on the plain
      // first page it is a no-op link.
      resetHref: hasActiveParams ? browseHref({ prefix: params.prefix }) : null,
    },
    notice: describeListNotice({ ...page, files }, {
      sort: params.sort,
      order: params.order,
      q: params.q,
      tag: params.tag,
      fav: params.fav,
    }),
    folders: folderList.map((folder) => ({ name: folder.name, href: browseHref({ prefix: folder.prefix }) })),
    folderNotice: folderScanNotice(folderLevel),
    files: tiles,
    emptyMessage: page.filtered
      ? "No photos matched this filter in the objects examined."
      : "This folder has no photos.",
    nextHref:
      page.hasMore && page.nextCursor
        ? browseHref({
            prefix: params.prefix,
            cursor: page.nextCursor,
            q: params.q,
            tag: params.tag,
            fav: params.fav,
            sort: params.sort,
            order: params.order,
          })
        : null,
    // "First page" resets the keyset cursor. Without a cursor it would link to
    // the page you are already on, so it is not rendered at all.
    firstHref: params.cursor
      ? browseHref({
          prefix: params.prefix,
          q: params.q,
          tag: params.tag,
          fav: params.fav,
          sort: params.sort,
          order: params.order,
        })
      : null,
    clearHref: page.filtered ? browseHref({ prefix: params.prefix, sort: params.sort, order: params.order }) : null,
    filtered: page.filtered,
  };
}

const IMAGE_STATUS_MESSAGES = {
  [INSPECTION_STATUS.complete]: "Read from the image header (first 128 KiB of the file).",
  [INSPECTION_STATUS.absent]: "The header was read in full; this file carries no embedded EXIF metadata.",
  [INSPECTION_STATUS.truncated]: "Not fully inspected: only the first 128 KiB of the file was read, so fields below may be incomplete.",
  [INSPECTION_STATUS.malformed]: "The file was read in full, but its embedded metadata is incomplete or could not be parsed.",
  [INSPECTION_STATUS.unsupported]: "Embedded metadata is not inspected for this file type.",
};

function imageRowsFor(inspection) {
  const values = inspection?.values ?? {};
  const gps = values.gps;
  return [
    { label: "Width", value: inspection?.width != null ? `${inspection.width} px` : "unavailable" },
    { label: "Height", value: inspection?.height != null ? `${inspection.height} px` : "unavailable" },
    { label: "Captured", value: values.capturedAt || "unavailable" },
    { label: "Camera make", value: values.make || "unavailable" },
    { label: "Camera model", value: values.model || "unavailable" },
    { label: "Lens", value: values.lens || "unavailable" },
    { label: "Exposure time", value: values.exposureTime || "unavailable" },
    { label: "Aperture", value: values.aperture || "unavailable" },
    { label: "ISO", value: values.iso || "unavailable" },
    { label: "Focal length", value: values.focalLength || "unavailable" },
    {
      label: "GPS",
      value: gps ? `${gps.latitude}, ${gps.longitude}${gps.altitude != null ? ` (${gps.altitude} m)` : ""}` : "unavailable",
    },
  ];
}

async function renderPhoto({ env, url, getAdapter, getPresigner }) {
  const params = parsePhotoParams(url.searchParams);
  assertBrowsablePrefix(params.prefix, env);
  const key = validateObjectKey(params.key);
  if (isReservedPrefix(key, env)) {
    throw new Error("Invalid key: this key is reserved for application metadata");
  }

  const adapter = getAdapter();
  const budget = new SubrequestBudget(MAX_SUBREQUESTS_PER_INVOCATION);

  // A denied object still gets the photo page: an explicit placeholder instead of
  // a broken image, "unavailable" for every value that could not be read, and no
  // download link that could only fail. Nothing is invented for it.
  let head;
  try {
    head = await adapter.headObject(null, key, budget);
  } catch (error) {
    const denied = error?.$metadata?.httpStatusCode;
    if (denied !== 403 && denied !== 401) throw error;
    // A denial is a real condition, not just a rendered placeholder: log its
    // name and status (never the message, key or URL) so `wrangler tail` can
    // explain why an object became unreadable.
    logFailure(error);
    head = {
      exists: true,
      inaccessible: true,
      bucket: null,
      key,
      size: null,
      contentType: null,
      etag: null,
      modified: null,
      userMetadata: {},
    };
  }

  if (!head.exists) {
    return renderErrorPage({ status: 404, title: "Photo not found", message: "That object does not exist in this bucket." });
  }

  const name = key.split("/").pop() || key;
  let inspection = null;
  if (!head.inaccessible && head.size !== 0 && (String(head.contentType || "").startsWith("image/") || isPreviewable(name))) {
    const { bytes } = await adapter.readHeadBytes(null, key, EXIF_WINDOW_BYTES, budget);
    inspection = inspectImage(bytes, { contentType: head.contentType, totalSize: head.size });
  }

  const status = head.inaccessible ? INSPECTION_STATUS.inaccessible : inspection?.status ?? INSPECTION_STATUS.unsupported;
  const image = {
    status,
    message: head.inaccessible
      ? "Not inspected: S3 refused to read this object with the configured credentials."
      : IMAGE_STATUS_MESSAGES[status] ?? IMAGE_STATUS_MESSAGES[INSPECTION_STATUS.unsupported],
    noted: (inspection?.notes ?? []).join(" ") || "",
    rows: imageRowsFor(inspection),
  };

  // An unreadable object needs no sibling listing: without it the page still
  // renders its placeholder, and a failing listing cannot turn it into an error
  // page.
  let siblings = [];
  let index = -1;
  if (!head.inaccessible) {
    const page = await collectPage({
      listPage: listingAdapter(adapter),
      prefix: params.prefix,
      cursor: params.cursor,
      q: params.q,
      pageSize: params.pageSize,
      budget,
      reservedPrefix: metadataPrefix(env),
    });
    siblings = sortFiles(page.files, params.sort, params.order);
    index = siblings.findIndex((file) => file.key === key);
  }

  const previewable = isPreviewable(name);
  let imageUrl = null;
  let downloadUrl = null;
  if (!head.inaccessible) {
    const presigner = getPresigner();
    imageUrl = previewable ? await presigner.presignGet(key, { expiresIn: PRESIGN_TTL_SECONDS }) : null;
    const asciiName = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    downloadUrl = await presigner.presignGet(key, {
      expiresIn: PRESIGN_TTL_SECONDS,
      responseContentDisposition: `attachment; filename="${asciiName}"`,
    });
  }

  const objectRows = [
    { label: "Object key", value: key },
    { label: "File name", value: name },
    { label: "Size", value: formatBytes(head.size) },
    { label: "Content type", value: head.inaccessible ? "unavailable" : head.contentType || "unavailable" },
    { label: "Last modified", value: formatTimestamp(head.modified) },
    { label: "ETag", value: head.etag || "unavailable" },
  ];
  const metadataEntries = Object.entries(head.userMetadata || {});
  if (metadataEntries.length) {
    for (const [metaKey, metaValue] of metadataEntries) {
      objectRows.push({ label: `User metadata · ${metaKey}`, value: metaValue });
    }
  } else {
    objectRows.push({ label: "User metadata", value: "none set" });
  }

  const html = renderPhotoPage({
    crumbs: breadcrumbs(params.prefix).map((crumb) => ({
      label: crumb.label,
      href: browseHref({ prefix: crumb.prefix }),
    })),
    backHref: browseHref({ prefix: params.prefix, cursor: params.cursor, q: params.q, sort: params.sort, order: params.order }),
    name,
    imageUrl,
    previewMessage: head.inaccessible
      ? "No preview: this object could not be read from storage."
      : "This file type has no inline preview. Use the download link below.",
    downloadUrl,
    positionLabel: head.inaccessible
      ? "This object could not be read, so its position on this page is unknown."
      : index >= 0
        ? `Photo ${index + 1} of ${siblings.length} on this page`
        : "Not part of the current page listing",
    prevHref: index > 0 ? photoHref(siblings[index - 1].key, params) : null,
    nextHref: index >= 0 && index < siblings.length - 1 ? photoHref(siblings[index + 1].key, params) : null,
    objectRows,
    image,
  });

  return { html, status: head.inaccessible ? 403 : 200 };
}

export function createHandler({
  createAdapter = (env) => new S3Adapter(env),
  authenticate: authenticateCaller = verifyAccessToken,
  presignerFactory = defaultPresignerFactory,
} = {}) {
  async function handleRequest(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/api/health") return json({ ok: true });

    if (!PAGE_PATHS.has(path) && !STATIC_ASSETS.has(path)) {
      return errorPage({
        status: 404,
        title: "Not found",
        message: "There is no page at this address.",
      });
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return errorPage(
        { status: 405, title: "Method not allowed", message: "This application is read-only; use GET." },
        { Allow: "GET, HEAD" },
      );
    }

    const auth = await authorize(request, env, authenticateCaller);
    if (!auth.ok) return auth.response;

    if (STATIC_ASSETS.has(path)) {
      if (!env.ASSETS) return errorPage({ status: 500, title: "Assets unavailable", message: "Static assets are not bound to this Worker." });
      return env.ASSETS.fetch(request);
    }

    const getAdapter = () => createAdapter(env);
    const getPresigner = () => presignerFactory(env);

    if (path === "/photo") {
      const rendered = await renderPhoto({ env, url, getAdapter, getPresigner });
      return htmlResponse(rendered.html, rendered.status);
    }

    return htmlResponse(renderBrowsePage(await renderBrowse({ env, url, getAdapter, getPresigner })));
  }

  return {
    async fetch(request, env, ctx) {
      try {
        return await handleRequest(request, env, ctx);
      } catch (error) {
        return errorResponse(error);
      }
    },
  };
}

export default createHandler();
