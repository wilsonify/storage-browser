// audio-browser Worker: server-rendered pages over a private S3 bucket.
//
// Request flow:
//   1. GET /api/health        -> public, `{ok:true}`, no storage access
//   2. every other path       -> Cloudflare Access JWT verified first
//   3. /styles.css, /player.js, /player-state.mjs -> delegated to static assets
//   4. /api/play              -> one signed playback URL, no storage call
//   5. / , /browse , /track   -> one page render
//   6. anything else          -> 404
//
// The Worker never streams audio. A track page mints one short-lived presigned
// URL per play (and one per download) and the browser fetches ranges from S3
// directly, so seeking costs neither a Worker request nor Worker CPU.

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
import {
  breadcrumbs,
  browseHref,
  collectTracks,
  describeBrowseNotice,
  displayTitle,
  isTrackName,
  parseBrowseParams,
  parsePageSize,
  parsePresignTtl,
  parseTrackParams,
  sortTracks,
  trackHref,
} from "./tracks.mjs";
import {
  formatBytes,
  formatShortDate,
  formatTimestamp,
  renderBrowsePage,
  renderErrorPage,
  renderTrackPage,
  renderUnauthorizedPage,
} from "./html.mjs";

const MAX_DIAGNOSTIC_NAME = 80;
const MAX_KEY_BYTES = 1024;
const STATIC_ASSETS = new Set(["/styles.css", "/player.js", "/player-state.mjs"]);
const PAGE_PATHS = new Set(["/", "/browse", "/track"]);
const API_PATHS = new Set(["/api/play"]);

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

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

/** A request for a playback URL that can be rejected without touching storage. */
class InvalidPlayRequestError extends Error {
  constructor(message) {
    super(message);
    this.name = "InvalidPlayRequestError";
  }
}

/**
 * Playback URLs are minted on demand rather than embedded in the list.
 *
 * The request must name the folder it came from, and the key must be a direct
 * child of that folder: a visitor cannot use this route to sign an arbitrary
 * key elsewhere in the bucket by guessing one. Keys are held to the same
 * validation as the track page, plus S3's 1,024-byte limit and a control-character
 * check so a malformed key is a clean 400 instead of a signed URL.
 */
function parsePlayParams(searchParams) {
  if (!searchParams.has("key")) throw new InvalidPlayRequestError("A track key is required.");
  if (!searchParams.has("prefix")) throw new InvalidPlayRequestError("A folder prefix is required.");

  const rawKey = searchParams.get("key") ?? "";
  const rawPrefix = searchParams.get("prefix") ?? "";
  if (rawKey.startsWith("/")) throw new InvalidPlayRequestError("The track key is not a valid object key.");
  // U+FFFD appears when a malformed percent escape is decoded; signing the
  // replacement character would mint a URL for a key the caller never named.
  if (/[\u0000-\u001f\u007f\ufffd]/.test(rawKey) || /[\u0000-\u001f\u007f\ufffd]/.test(rawPrefix)) {
    throw new InvalidPlayRequestError("The track key is not a valid object key.");
  }

  let key;
  let prefix;
  try {
    key = validateObjectKey(rawKey);
    prefix = sanitizePrefix(rawPrefix);
  } catch {
    throw new InvalidPlayRequestError("The track key is not a valid object key.");
  }

  if (new TextEncoder().encode(key).length > MAX_KEY_BYTES) {
    throw new InvalidPlayRequestError("The track key is too long.");
  }
  if (!isTrackName(key)) throw new InvalidPlayRequestError("Only MP3 tracks can be played.");

  const parent = key.includes("/") ? key.slice(0, key.lastIndexOf("/") + 1) : "";
  const folder = prefix && !prefix.endsWith("/") ? `${prefix}/` : prefix;
  if (parent !== folder) {
    throw new InvalidPlayRequestError("That track is not inside the requested folder.");
  }

  return { key };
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
  console.error("audio-browser request failed:", JSON.stringify(details));
}

async function renderPlayUrl({ env, url, getPresigner, now }) {
  const { key } = parsePlayParams(url.searchParams);
  const ttl = parsePresignTtl(env.PRESIGN_TTL_SECONDS);
  const signedUrl = await getPresigner().presignGet(key, { expiresIn: ttl, responseContentType: "audio/mpeg" });

  return json(
    { url: signedUrl, expiresAt: new Date(now() + ttl * 1000).toISOString() },
    200,
    { "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" },
  );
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
      hint: "Set AUDIO_BROWSER_BUCKET, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY for the Worker.",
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
  if (!bucket) throw new MissingStorageConfigError("No bucket is configured. Set AUDIO_BROWSER_BUCKET.");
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

async function renderBrowse({ env, url, getAdapter }) {
  const pageSize = parsePageSize(env.PAGE_SIZE);
  const params = parseBrowseParams(url.searchParams, { pageSize });

  // Validation above runs before any credential or storage object exists, so a
  // malformed request never constructs an S3 client.
  const adapter = getAdapter();
  const budget = new SubrequestBudget(MAX_SUBREQUESTS_PER_INVOCATION);
  const page = await collectTracks({
    listPage: (args) => adapter.listPage(args),
    prefix: params.prefix,
    cursor: params.cursor,
    q: params.q,
    pageSize,
    budget,
  });

  const tracks = sortTracks(page.tracks, params.sort, params.order).map((file) => ({
    title: displayTitle(file.name),
    name: file.name,
    key: file.key,
    // The list player asks /api/play for a URL per play; the folder it must
    // match is the one being browsed, so the key cannot be signed out of context.
    playPrefix: params.prefix,
    href: trackHref(file.key, params),
    sizeLabel: formatBytes(file.size),
    dateLabel: formatShortDate(file.modified),
    modifiedLabel: formatTimestamp(file.modified),
  }));

  const folderName = params.prefix ? params.prefix.replace(/\/$/, "").split("/").pop() : "";
  const hasActiveParams = Boolean(params.cursor || params.q) || params.sort !== "name" || params.order !== "asc";

  return {
    title: folderName || "All tracks",
    crumbs: breadcrumbs(params.prefix).map((crumb) => ({
      label: crumb.label,
      href: browseHref({ prefix: crumb.prefix }),
    })),
    toolbar: {
      prefix: params.prefix,
      q: params.q,
      sort: params.sort,
      order: params.order,
      resetHref: hasActiveParams ? browseHref({ prefix: params.prefix }) : null,
    },
    notice: describeBrowseNotice(page, {
      sort: params.sort,
      order: params.order,
      q: params.q,
    }),
    folders: page.folders.map((folder) => ({ name: folder.name, href: browseHref({ prefix: folder.prefix }) })),
    tracks,
    playPrefix: params.prefix,
    emptyMessage: page.filtered
      ? "No MP3 tracks matched this filter in the objects examined."
      : page.folders.length
        ? null
        : params.prefix
          ? "No MP3 tracks in this folder."
          : "This bucket is empty.",
    nextHref:
      page.hasMore && page.nextCursor
        ? browseHref({
            prefix: params.prefix,
            cursor: page.nextCursor,
            q: params.q,
            sort: params.sort,
            order: params.order,
          })
        : null,
    // "First page" resets the keyset cursor. Without a cursor it would link to
    // the page you are already on, so it is not rendered at all.
    firstHref: params.cursor
      ? browseHref({ prefix: params.prefix, q: params.q, sort: params.sort, order: params.order })
      : null,
    clearHref: page.filtered ? browseHref({ prefix: params.prefix, sort: params.sort, order: params.order }) : null,
    filtered: page.filtered,
  };
}

/**
 * A signed playback link expires. The track page states the instant it expires,
 * computed from the TTL it actually minted and the handler's clock, and the
 * player script reveals the same notice if the media element errors — so a track
 * that outlives its link says so instead of failing silently.
 */
async function renderTrack({ env, url, getAdapter, getPresigner, now }) {
  const params = parseTrackParams(url.searchParams, { pageSize: parsePageSize(env.PAGE_SIZE) });
  const key = validateObjectKey(params.key);

  const adapter = getAdapter();
  const budget = new SubrequestBudget(MAX_SUBREQUESTS_PER_INVOCATION);

  // A denied object still gets its own page: an explicit placeholder instead of
  // a player that can only fail, "unavailable" for every value that could not be
  // read, and no download link. Nothing is invented for it.
  let head;
  try {
    head = await adapter.headObject(null, key, budget);
  } catch (error) {
    const denied = error?.$metadata?.httpStatusCode;
    if (denied !== 403 && denied !== 401) throw error;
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
    return renderErrorPage({ status: 404, title: "Track not found", message: "That object does not exist in this bucket." });
  }

  const name = key.split("/").pop() || key;
  let siblings = [];
  let index = -1;
  let listing = null;
  if (!head.inaccessible) {
    const page = await collectTracks({
      listPage: (args) => adapter.listPage(args),
      prefix: params.prefix,
      cursor: params.cursor,
      q: params.q,
      pageSize: params.pageSize,
      budget,
    });
    siblings = sortTracks(page.tracks, params.sort, params.order);
    index = siblings.findIndex((file) => file.key === key);
    listing = page;
  }

  const playable = isTrackName(name);
  const ttl = parsePresignTtl(env.PRESIGN_TTL_SECONDS);
  const expiresAt = new Date(now() + ttl * 1000);
  let playUrl = null;
  let downloadUrl = null;
  if (!head.inaccessible) {
    const presigner = getPresigner();
    playUrl = playable
      ? await presigner.presignGet(key, { expiresIn: ttl, responseContentType: "audio/mpeg" })
      : null;
    const asciiName = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    downloadUrl = await presigner.presignGet(key, {
      expiresIn: ttl,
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

  const html = renderTrackPage({
    crumbs: breadcrumbs(params.prefix).map((crumb) => ({
      label: crumb.label,
      href: browseHref({ prefix: crumb.prefix }),
    })),
    title: displayTitle(name),
    name,
    backHref: browseHref({ prefix: params.prefix, cursor: params.cursor, q: params.q, sort: params.sort, order: params.order }),
    positionLabel: head.inaccessible
      ? "This object could not be read, so its position on this page is unknown."
      : index >= 0
        ? `Track ${index + 1} of ${siblings.length} on this page`
        : "Not part of the current page listing",
    playUrl,
    playbackMessage: head.inaccessible
      ? "No player: this object could not be read from storage."
      : "This file is not an MP3, so it cannot be played here. Use the download link below.",
    ttlMinutes: Math.round(ttl / 60),
    expiresAtLabel: formatTimestamp(expiresAt),
    downloadUrl,
    prevHref: index > 0 ? trackHref(siblings[index - 1].key, params) : null,
    nextHref: index >= 0 && index < siblings.length - 1 ? trackHref(siblings[index + 1].key, params) : null,
    // Playback should not dead-end just because this is the last track of the
    // page: point at the next page, keeping the folder, filter, sort and order.
    continueHref:
      index >= 0 && index === siblings.length - 1 && listing?.hasMore && listing.nextCursor
        ? browseHref({
            prefix: params.prefix,
            cursor: listing.nextCursor,
            q: params.q,
            sort: params.sort,
            order: params.order,
          })
        : null,
    objectRows,
    unavailable: Boolean(head.inaccessible),
  });

  return { html, status: head.inaccessible ? 403 : 200 };
}

export function createHandler({
  createAdapter = (env) => new S3Adapter(env),
  authenticate: authenticateCaller = verifyAccessToken,
  presignerFactory = defaultPresignerFactory,
  now = Date.now,
} = {}) {
  async function handleRequest(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/api/health") return json({ ok: true });

    if (!PAGE_PATHS.has(path) && !STATIC_ASSETS.has(path) && !API_PATHS.has(path)) {
      return errorPage({
        status: 404,
        title: "Not found",
        message: "There is no page at this address.",
      });
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      // The JSON routes answer in their own format; pages keep the HTML error.
      if (API_PATHS.has(path)) return json({ error: "Use GET." }, 405, { Allow: "GET" });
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

    if (path === "/api/play") {
      if (request.method !== "GET") return json({ error: "Use GET." }, 405, { Allow: "GET" });
      try {
        return await renderPlayUrl({ env, url, getPresigner, now });
      } catch (error) {
        if (error instanceof InvalidPlayRequestError) return json({ error: error.message }, 400, { "Referrer-Policy": "no-referrer" });
        throw error;
      }
    }

    if (path === "/track") {
      const rendered = await renderTrack({ env, url, getAdapter, getPresigner, now });
      return htmlResponse(rendered.html, rendered.status);
    }

    return htmlResponse(renderBrowsePage(await renderBrowse({ env, url, getAdapter })));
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
