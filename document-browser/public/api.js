// Thin fetch wrapper for the Worker API.
//
// Every request is same-origin and carries the Access cookie the browser already
// has; there is no token in JavaScript and nothing is cached across users.

export class ApiError extends Error {
  constructor(message, status, payload) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.payload = payload;
  }
}

function urlFor(path, query) {
  const url = new URL(path, window.location.origin);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "" || value === false) continue;
      if (Array.isArray(value)) {
        if (value.length) url.searchParams.set(key, value.join(","));
        continue;
      }
      url.searchParams.set(key, String(value));
    }
  }
  return url;
}

export async function api(path, { method = "GET", body, query } = {}) {
  const response = await fetch(urlFor(path, query), {
    method,
    credentials: "same-origin",
    headers: body === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  if (response.status === 204) return null;

  let payload = null;
  const type = response.headers.get("content-type") || "";
  if (type.includes("application/json")) {
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    const message = payload?.message || payload?.error || `Request failed (${response.status})`;
    throw new ApiError(message, response.status, payload);
  }

  return payload;
}

export function contentUrl(documentId) {
  return `/api/documents/${encodeURIComponent(documentId)}/content`;
}

export async function fetchText(documentId, maxBytes = 2 * 1024 * 1024) {
  const response = await fetch(contentUrl(documentId), { credentials: "same-origin" });
  if (!response.ok) throw new ApiError(`Could not read this file (${response.status})`, response.status);
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > maxBytes) {
    throw new ApiError("This file is too large to preview inline; download it instead.", 413);
  }
  return response.text();
}

/** Downloads go through a short-lived presigned S3 URL, not through the Worker. */
export async function downloadDocument(documentId) {
  const result = await api(`/api/documents/${documentId}/url`, { method: "POST" });
  const link = document.createElement("a");
  link.href = result.url;
  link.rel = "noopener";
  link.download = "";
  document.body.append(link);
  link.click();
  link.remove();
  return result;
}
