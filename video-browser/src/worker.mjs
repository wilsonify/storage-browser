// video-browser Worker: server-rendered pages over a private S3 bucket.
//
// Request flow:
//   1. GET /api/health        -> public, `{ok:true}`, no storage access
//   2. every other path       -> Cloudflare Access JWT verified first
//   3. /styles.css, /player.js, /player-state.mjs -> delegated to static assets
//   4. / , /browse , /video   -> one page render
//   5. anything else          -> 404
//
// The Worker never streams video. A video page mints one short-lived presigned
// URL per play (and one per download) and the browser fetches ranges from S3
// directly, so seeking costs neither a Worker request nor Worker CPU.

import { authenticate as verifyAccessToken } from "./auth.mjs";
import {
  BudgetExhaustedError,
  MissingStorageConfigError,
  S3Adapter,
  SubrequestBudget,
  MAX_KEY_BYTES,
  MAX_SUBREQUESTS_PER_INVOCATION,
  getEndpoint,
  validateObjectKey,
} from "./s3.mjs";
import { BucketConfigError, resolveBucketConfig } from "./buckets.mjs";
import { createPresigner } from "./presign/index.mjs";
import {
  breadcrumbs,
  browseHref,
  collectVideos,
  contentTypeFor,
  describeBrowseNotice,
  displayTitle,
  isVideoName,
  parseBrowseParams,
  parsePageSize,
  parsePresignTtl,
  parseVideoParams,
  parseBucketAlias,
  sortVideos,
  videoHref,
} from "./videos.mjs";
import {
  formatBytes,
  formatShortDate,
  formatTimestamp,
  renderBrowsePage,
  renderErrorPage,
  renderUnauthorizedPage,
  renderVideoPage,
} from "./html.mjs";

const MAX_DIAGNOSTIC_NAME = 80;
const STATIC_ASSETS = new Set(["/styles.css", "/player.js", "/player-state.mjs"]);
const PAGE_PATHS = new Set(["/", "/browse", "/video"]);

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
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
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
  console.error("video-browser request failed:", JSON.stringify(details));
}

function errorResponse(error) {
  const message = error instanceof Error ? error.message : "";

  // Checked before the message pattern below: a bucket-map problem also starts
  // with "Invalid bucket", but it is a deployment fault (503), not a bad
  // request. A request-level alias error never reaches this point as a
  // BucketConfigError.
  if (error instanceof BucketConfigError) {
    // The detail stays in the log: a malformed map can name buckets, and the
    // page must never echo a bucket name or a credential setting.
    logFailure(error);
    return errorPage({
      status: 503,
      title: "Object storage is not configured",
      message: "The bucket configuration for this deployment is not valid.",
      hint: "Set BUCKETS to a list of alias=bucket pairs and DEFAULT_BUCKET_ALIAS to one of those aliases.",
    });
  }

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
      hint: "Set BUCKETS, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY for the Worker.",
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

function defaultPresignerFactory(env, bucket) {
  if (!bucket) throw new MissingStorageConfigError("No bucket is configured. Set BUCKETS.");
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

/**
 * The bucket this request is scoped to. The map is resolved first, so a broken
 * `BUCKETS` value fails closed with 503 and an unknown alias is a 400 — in both
 * cases before any credentials or S3 client exist.
 */
function resolveScope(env, alias) {
  const config = resolveBucketConfig(env);
  const chosen = alias || config.defaultAlias;
  const entry = config.byAlias.get(chosen);
  if (!entry) throw new Error(`Invalid bucket: ${chosen} is not configured for this deployment`);
  return { config, entry };
}

/** Bucket switch links: same folder, filter and sort, a fresh listing. */
function bucketLinks(config, currentAlias, params) {
  if (config.entries.length < 2) return [];
  return config.entries.map((entry) => ({
    label: entry.label,
    href: browseHref({
      bucket: entry.alias === config.defaultAlias ? "" : entry.alias,
      prefix: params.prefix,
      q: params.q,
      sort: params.sort,
      order: params.order,
    }),
    current: entry.alias === currentAlias,
  }));
}

/** The alias written into a link: the default one stays out of the URL. */
function aliasParam(config, alias) {
  return alias === config.defaultAlias ? "" : alias;
}

async function renderBrowse({ env, url, getAdapter }) {
  const pageSize = parsePageSize(env.PAGE_SIZE);
  const params = parseBrowseParams(url.searchParams, { pageSize });

  // Validation above runs before any credential or storage object exists, so a
  // malformed request never constructs an S3 client.
  const { config, entry } = resolveScope(env, params.bucket);
  const bucketAlias = aliasParam(config, entry.alias);
  const adapter = getAdapter();
  const budget = new SubrequestBudget(MAX_SUBREQUESTS_PER_INVOCATION);
  const page = await collectVideos({
    listPage: (args) => adapter.listPage({ ...args, bucket: entry.bucket }),
    prefix: params.prefix,
    cursor: params.cursor,
    q: params.q,
    pageSize,
    budget,
  });

  const videos = sortVideos(page.videos, params.sort, params.order).map((file) => ({
    // The row shows the full file name, extension included: two containers of
    // the same clip (`flower.mp4`, `flower.webm`) must stay distinguishable.
    title: file.name,
    name: file.name,
    key: file.key,
    href: videoHref(file.key, { ...params, bucket: bucketAlias }),
    sizeLabel: formatBytes(file.size),
    dateLabel: formatShortDate(file.modified),
    modifiedLabel: formatTimestamp(file.modified),
  }));

  const folderName = params.prefix ? params.prefix.replace(/\/$/, "").split("/").pop() : "";
  const hasActiveParams = Boolean(params.cursor || params.q) || params.sort !== "name" || params.order !== "asc";
  return {
    title: folderName || "All videos",
    bucketLabel: entry.label,
    buckets: bucketLinks(config, entry.alias, params),
    // A crumb, a folder link and Reset start a clean listing of another level:
    // they carry the bucket and the prefix only, never the current cursor,
    // filter, sort or page size.
    crumbs: breadcrumbs(params.prefix).map((crumb) => ({
      label: crumb.label,
      href: browseHref({ bucket: bucketAlias, prefix: crumb.prefix }),
    })),
    toolbar: {
      bucket: bucketAlias,
      prefix: params.prefix,
      q: params.q,
      sort: params.sort,
      order: params.order,
      resetHref: hasActiveParams ? browseHref({ bucket: bucketAlias, prefix: params.prefix }) : null,
    },
    notice: describeBrowseNotice(page, {
      sort: params.sort,
      order: params.order,
      q: params.q,
    }),
    folders: page.folders.map((folder) => ({ name: folder.name, href: browseHref({ bucket: bucketAlias, prefix: folder.prefix }) })),
    videos,
    emptyMessage: page.filtered
      ? "No videos matched this filter in the objects examined."
      : page.folders.length
        ? null
        : params.prefix
          ? "No videos in this folder."
          : "This bucket is empty.",
    nextHref:
      page.hasMore && page.nextCursor
        ? browseHref({
            bucket: bucketAlias,
            prefix: params.prefix,
            cursor: page.nextCursor,
            q: params.q,
            sort: params.sort,
            order: params.order,
          })
        : null,
    // "First page" resets the keyset cursor. Without a cursor it would link to
    // the page you are already on, so it is not rendered at all.
    firstHref: params.cursor ? browseHref({ bucket: bucketAlias, prefix: params.prefix, q: params.q, sort: params.sort, order: params.order }) : null,
    clearHref: page.filtered ? browseHref({ bucket: bucketAlias, prefix: params.prefix, sort: params.sort, order: params.order }) : null,
    filtered: page.filtered,
  };
}

/**
 * A signed playback link expires. The video page states the instant it expires,
 * computed from the TTL it actually minted and the handler's clock, and the
 * player script explains the failure when the media element errors — so a video
 * that outlives its link says so instead of failing silently.
 */
async function renderVideo({ env, url, getAdapter, getPresigner, now }) {
  const params = parseVideoParams(url.searchParams, { pageSize: parsePageSize(env.PAGE_SIZE) });
  const key = validateObjectKey(params.key);
  // S3 rejects a key over 1,024 bytes. Refuse it before anything is signed, so
  // the answer is a clean 400 instead of a storage error.
  if (new TextEncoder().encode(key).length > MAX_KEY_BYTES) {
    throw new Error("Invalid key: the object key is too long");
  }

  const { config, entry } = resolveScope(env, params.bucket);
  const bucketAlias = aliasParam(config, entry.alias);
  const scoped = { ...params, bucket: bucketAlias };
  const adapter = getAdapter();
  const budget = new SubrequestBudget(MAX_SUBREQUESTS_PER_INVOCATION);

  // A denied object still gets its own page: an explicit placeholder instead of
  // a player that can only fail, "unavailable" for every value that could not be
  // read, and no download link. Nothing is invented for it.
  let head;
  try {
    head = await adapter.headObject(entry.bucket, key, budget);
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
    return renderErrorPage({ status: 404, title: "Video not found", message: "That object does not exist in this bucket." });
  }

  const name = key.split("/").pop() || key;
  let siblings = [];
  let index = -1;
  let listing = null;
  if (!head.inaccessible) {
    const page = await collectVideos({
      listPage: (args) => adapter.listPage({ ...args, bucket: entry.bucket }),
      prefix: params.prefix,
      cursor: params.cursor,
      q: params.q,
      pageSize: params.pageSize,
      budget,
    });
    siblings = sortVideos(page.videos, params.sort, params.order);
    index = siblings.findIndex((file) => file.key === key);
    listing = page;
  }

  const playable = isVideoName(name);
  const ttl = parsePresignTtl(env.PRESIGN_TTL_SECONDS);
  const expiresAt = new Date(now() + ttl * 1000);
  let playUrl = null;
  let downloadUrl = null;
  if (!head.inaccessible) {
    const presigner = getPresigner(entry.bucket);
    // The playback URL asks for the container's type, because a bucket often
    // stores a video as application/octet-stream and some browsers then refuse
    // it. The download URL is signed separately: an attachment disposition only.
    playUrl = playable
      ? await presigner.presignGet(key, { expiresIn: ttl, responseContentType: contentTypeFor(name) })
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

  const html = renderVideoPage({
    bucketLabel: entry.label,
    buckets: bucketLinks(config, entry.alias, params),
    crumbs: breadcrumbs(params.prefix).map((crumb) => ({
      label: crumb.label,
      href: browseHref({ bucket: bucketAlias, prefix: crumb.prefix }),
    })),
    title: displayTitle(name),
    name,
    backHref: browseHref({ ...scoped, prefix: params.prefix, cursor: params.cursor, q: params.q, sort: params.sort, order: params.order, pageSize: params.pageSize }),
    positionLabel: head.inaccessible
      ? "This object could not be read, so its position on this page is unknown."
      : index >= 0
        ? `Video ${index + 1} of ${siblings.length} on this page`
        : "Not part of the current page listing",
    playUrl,
    playbackMessage: head.inaccessible
      ? "No player: this object could not be read from storage."
      : "This file is not a video container this page can play. Use the download link below.",
    ttlMinutes: Math.round(ttl / 60),
    expiresAtLabel: formatTimestamp(expiresAt),
    expiresAtIso: expiresAt.toISOString(),
    downloadUrl,
    prevHref: index > 0 ? videoHref(siblings[index - 1].key, scoped) : null,
    nextHref: index >= 0 && index < siblings.length - 1 ? videoHref(siblings[index + 1].key, scoped) : null,
    // Playback should not dead-end just because this is the last video of the
    // page: point at the next page, keeping the folder, filter, sort and order.
    continueHref:
      index >= 0 && index === siblings.length - 1 && listing?.hasMore && listing.nextCursor
        ? browseHref({
            bucket: bucketAlias,
            prefix: params.prefix,
            cursor: listing.nextCursor,
            q: params.q,
            sort: params.sort,
            order: params.order,
            pageSize: params.pageSize,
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

    if (path === "/api/health") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return json({ error: "Use GET." }, 405, { Allow: "GET, HEAD" });
      }
      return json({ ok: true });
    }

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
      const asset = await env.ASSETS.fetch(request);
      const headers = new Headers(asset.headers);
      headers.set("Cache-Control", "no-store");
      headers.set("Referrer-Policy", "no-referrer");
      headers.set("X-Content-Type-Options", "nosniff");
      return new Response(request.method === "HEAD" ? null : asset.body, {
        status: asset.status,
        statusText: asset.statusText,
        headers,
      });
    }

    const getAdapter = () => createAdapter(env);
    // One presigner per bucket per request: a two-bucket page must never sign a
    // key for the bucket the visitor is not looking at.
    const presigners = new Map();
    const getPresigner = (bucket) => {
      if (!presigners.has(bucket)) presigners.set(bucket, presignerFactory(env, bucket));
      return presigners.get(bucket);
    };

    if (path === "/video") {
      const rendered = await renderVideo({ env, url, getAdapter, getPresigner, now });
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
