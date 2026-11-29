// Shared test fixtures: an in-memory S3 with S3-like delimiter/keyset semantics,
// a fake presigner, a Worker environment, and JPEG/PNG/WebP builders.
//
// Nothing here talks to AWS or Cloudflare. The EXIF encoder below is written
// independently of src/exif.mjs, so the parser is checked against bytes it did
// not produce.

export const BUCKET = "photo-browser-test";

export function baseEnv(overrides = {}) {
  return {
    ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
    ACCESS_AUD: "aud-tag",
    PHOTO_BROWSER_BUCKET: BUCKET,
    ALLOWED_BUCKETS: BUCKET,
    AWS_ACCESS_KEY_ID: "test-key-id",
    AWS_SECRET_ACCESS_KEY: "test-secret-key",
    AWS_REGION: "us-east-1",
    PAGE_SIZE: "48",
    METADATA_PREFIX: ".photo-browser/",
    THUMB_PREFIX: "",
    ASSETS: {
      fetch: async () => new Response("/* asset */", { status: 200, headers: { "Content-Type": "text/css" } }),
    },
    ...overrides,
  };
}

/** Calls the handler as an authenticated browser would (Access adds the header). */
export function call(handler, path, { env = baseEnv(), token = "test-token", method = "GET" } = {}) {
  const headers = new Headers();
  if (token) headers.set("Cf-Access-Jwt-Assertion", token);
  const request = new Request(`https://photos.example.com${path}`, { method, headers });
  return handler.fetch(request, env, { waitUntil() {} });
}

export function authenticatedAs(claims = null) {
  const resolved = claims ?? { sub: "user-1", email: "user@example.com" };
  return async () => ({ ok: true, claims: resolved });
}

/** Records presigner calls and returns an unmistakably fake, absolute S3 URL. */
export function createFakePresigner() {
  const calls = [];
  return {
    calls,
    async presignGet(key, options = {}) {
      calls.push({ key, ...options });
      const encoded = key.split("/").map(encodeURIComponent).join("/");
      const disposition = options.responseContentDisposition
        ? `&response-content-disposition=${encodeURIComponent(options.responseContentDisposition)}`
        : "";
      return `https://${BUCKET}.s3.us-east-1.amazonaws.com/${encoded}?X-Amz-Signature=fake-${calls.length}${disposition}`;
    },
  };
}

/**
 * Minimal S3 replacement with the behaviour the Worker depends on:
 * delimiter grouping, ascending key order, MaxKeys across folders + files, and
 * keyset pagination via StartAfter.
 */
export function createMemoryS3({ objects = [], calls = [] } = {}) {
  const byKey = new Map(objects.map((object) => [object.key, object]));

  return {
    calls,
    objects,
    async listPage({ prefix = "", cursor, maxKeys = 48 } = {}) {
      calls.push({ type: "listPage", prefix, cursor: cursor ?? null, maxKeys });

      const entries = [];
      const folders = new Set();
      for (const object of [...objects].sort((left, right) => (left.key < right.key ? -1 : 1))) {
        if (!object.key.startsWith(prefix) || object.key === prefix) continue;
        const rest = object.key.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash >= 0) {
          const folderPrefix = `${prefix}${rest.slice(0, slash + 1)}`;
          if (!folders.has(folderPrefix)) {
            folders.add(folderPrefix);
            entries.push({ sortKey: folderPrefix, kind: "folder", prefix: folderPrefix });
          }
        } else {
          entries.push({ sortKey: object.key, kind: "file", object });
        }
      }

      entries.sort((left, right) => (left.sortKey < right.sortKey ? -1 : left.sortKey > right.sortKey ? 1 : 0));
      const remaining = cursor ? entries.filter((entry) => entry.sortKey > cursor) : entries;
      const page = remaining.slice(0, maxKeys);
      const isTruncated = remaining.length > page.length;

      return {
        bucket: BUCKET,
        prefix,
        folders: page
          .filter((entry) => entry.kind === "folder")
          .map((entry) => ({ type: "folder", prefix: entry.prefix, name: entry.prefix.slice(prefix.length).replace(/\/$/, "") })),
        files: page
          .filter((entry) => entry.kind === "file")
          .map((entry) => ({
            type: "file",
            key: entry.object.key,
            name: entry.object.key.split("/").pop(),
            size: entry.object.size ?? null,
            modified: entry.object.modified ?? null,
          })),
        isTruncated,
        nextCursor: isTruncated ? page[page.length - 1].sortKey : null,
      };
    },

    async headObject(bucket, key) {
      calls.push({ type: "headObject", bucket, key });
      const object = byKey.get(key);
      if (!object) return { exists: false, bucket, key };
      return {
        exists: true,
        bucket,
        key,
        size: object.size ?? object.bytes?.length ?? null,
        contentType: object.contentType ?? null,
        etag: object.etag ?? '"etag-test"',
        modified: object.modified ?? null,
        userMetadata: object.userMetadata ?? {},
      };
    },

    async readHeadBytes(bucket, key, limitBytes) {
      calls.push({ type: "readHeadBytes", bucket, key, limitBytes });
      const object = byKey.get(key);
      const bytes = object?.bytes ?? new Uint8Array(0);
      return { bucket, key, bytes: bytes.slice(0, limitBytes), contentType: object?.contentType ?? null, contentRange: null };
    },
  };
}

/* ---------------------------------------------------------- TIFF / EXIF ---- */

const TYPE = { BYTE: 1, ASCII: 2, SHORT: 3, LONG: 4, RATIONAL: 5 };
const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8 };

function asciiBytes(text) {
  const bytes = [];
  for (const character of text) bytes.push(character.charCodeAt(0) & 0xff);
  bytes.push(0);
  return bytes;
}

function encodeValue(entry) {
  if (entry.type === TYPE.ASCII) return asciiBytes(entry.values);
  if (entry.type === TYPE.BYTE) return entry.values.map((value) => value & 0xff);
  if (entry.type === TYPE.SHORT) {
    const bytes = [];
    for (const value of entry.values) bytes.push(value & 0xff, (value >> 8) & 0xff);
    return bytes;
  }
  if (entry.type === TYPE.LONG) {
    const bytes = [];
    for (const value of entry.values) bytes.push(value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >> 24) & 0xff);
    return bytes;
  }
  const bytes = [];
  for (const [numerator, denominator] of entry.values) {
    for (const value of [numerator, denominator]) {
      bytes.push(value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >> 24) & 0xff);
    }
  }
  return bytes;
}

const valueCount = (entry) => (entry.type === TYPE.ASCII ? asciiBytes(entry.values).length : entry.values.length);

/** Builds a little-endian TIFF block (the payload after "Exif\0\0"). */
export function buildTiff({
  make,
  model,
  capturedAt,
  exposure,
  aperture,
  iso,
  focalLength,
  lens,
  gps,
} = {}) {
  const ifd0 = [];
  if (make) ifd0.push({ tag: 0x010f, type: TYPE.ASCII, values: make });
  if (model) ifd0.push({ tag: 0x0110, type: TYPE.ASCII, values: model });
  if (capturedAt) ifd0.push({ tag: 0x0132, type: TYPE.ASCII, values: capturedAt.replace(/-/g, ":") });

  const exif = [];
  if (capturedAt) exif.push({ tag: 0x9003, type: TYPE.ASCII, values: capturedAt.replace(/-/g, ":") });
  if (exposure) exif.push({ tag: 0x829a, type: TYPE.RATIONAL, values: [exposure] });
  if (aperture) exif.push({ tag: 0x829d, type: TYPE.RATIONAL, values: [aperture] });
  if (iso != null) exif.push({ tag: 0x8827, type: TYPE.SHORT, values: [iso] });
  if (focalLength) exif.push({ tag: 0x920a, type: TYPE.RATIONAL, values: [focalLength] });
  if (lens) exif.push({ tag: 0xa434, type: TYPE.ASCII, values: lens });

  const gpsIfd = [];
  if (gps) {
    gpsIfd.push({ tag: 0x0001, type: TYPE.ASCII, values: gps.latitudeRef });
    gpsIfd.push({ tag: 0x0002, type: TYPE.RATIONAL, values: gps.latitude });
    gpsIfd.push({ tag: 0x0003, type: TYPE.ASCII, values: gps.longitudeRef });
    gpsIfd.push({ tag: 0x0004, type: TYPE.RATIONAL, values: gps.longitude });
    if (gps.altitude) {
      gpsIfd.push({ tag: 0x0005, type: TYPE.BYTE, values: [gps.altitudeBelow ? 1 : 0] });
      gpsIfd.push({ tag: 0x0006, type: TYPE.RATIONAL, values: [gps.altitude] });
    }
  }

  const hasExif = exif.length > 0;
  const hasGps = gpsIfd.length > 0;
  if (hasExif) ifd0.push({ tag: 0x8769, type: TYPE.LONG, values: [0] });
  if (hasGps) ifd0.push({ tag: 0x8825, type: TYPE.LONG, values: [0] });

  const byTag = (left, right) => left.tag - right.tag;
  ifd0.sort(byTag);
  exif.sort(byTag);
  gpsIfd.sort(byTag);

  const ifdSize = (entries) => 2 + entries.length * 12 + 4;
  const ifd0Offset = 8;
  const exifOffset = ifd0Offset + ifdSize(ifd0);
  const gpsOffset = exifOffset + (hasExif ? ifdSize(exif) : 0);
  let dataOffset = gpsOffset + (hasGps ? ifdSize(gpsIfd) : 0);

  for (const entry of ifd0) {
    if (entry.tag === 0x8769) entry.values = [exifOffset];
    if (entry.tag === 0x8825) entry.values = [gpsOffset];
  }

  const dataOffsets = new Map();
  for (const entries of [ifd0, exif, gpsIfd]) {
    for (const entry of entries) {
      const length = TYPE_SIZE[entry.type] * valueCount(entry);
      if (length > 4) {
        dataOffsets.set(entry, dataOffset);
        dataOffset += length + (length % 2);
      }
    }
  }

  const output = new Uint8Array(dataOffset);
  let position = 0;
  const put8 = (value) => {
    output[position] = value & 0xff;
    position += 1;
  };
  const put16 = (value) => {
    put8(value);
    put8(value >> 8);
  };
  const put32 = (value) => {
    put8(value);
    put8(value >> 8);
    put8(value >> 16);
    put8(value >> 24);
  };

  put8(0x49);
  put8(0x49);
  put16(42);
  put32(8);

  const writeIfd = (entries) => {
    put16(entries.length);
    for (const entry of entries) {
      put16(entry.tag);
      put16(entry.type);
      put32(valueCount(entry));
      const bytes = encodeValue(entry);
      if (bytes.length <= 4) {
        for (let index = 0; index < 4; index += 1) put8(bytes[index] ?? 0);
      } else {
        put32(dataOffsets.get(entry));
      }
    }
    put32(0);
  };

  writeIfd(ifd0);
  if (hasExif) writeIfd(exif);
  if (hasGps) writeIfd(gpsIfd);

  for (const entries of [ifd0, exif, gpsIfd]) {
    for (const entry of entries) {
      const bytes = encodeValue(entry);
      if (bytes.length <= 4) continue;
      position = dataOffsets.get(entry);
      for (const byte of bytes) put8(byte);
      if (bytes.length % 2) put8(0);
    }
  }

  return output;
}

/** A JPEG header with an optional EXIF APP1 segment, a SOF and a SOS. */
export function buildJpeg({ tiff = null, width = 4000, height = 3000 } = {}) {
  const bytes = [0xff, 0xd8];

  if (tiff) {
    const payload = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00, ...tiff];
    const length = payload.length + 2;
    bytes.push(0xff, 0xe1, (length >> 8) & 0xff, length & 0xff, ...payload);
  }

  const sof = [8, (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff, 1, 1, 0x11, 0];
  const sofLength = sof.length + 2;
  bytes.push(0xff, 0xc0, (sofLength >> 8) & 0xff, sofLength & 0xff, ...sof);

  const sos = [1, 1, 0, 0, 63, 0];
  const sosLength = sos.length + 2;
  bytes.push(0xff, 0xda, (sosLength >> 8) & 0xff, sosLength & 0xff, ...sos);
  bytes.push(0x00, 0x11, 0x22);

  return new Uint8Array(bytes);
}

/** A JPEG whose APP1 segment runs past the buffer, as a size-limited read would. */
export function buildTruncatedJpeg() {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x7f, 0xff, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x49]);
}

/**
 * A JPEG larger than the 128 KiB inspection window whose EXIF segment sits past
 * it, so a bounded read genuinely cannot cover the header.
 */
export function buildLateExifJpeg() {
  const bytes = [0xff, 0xd8];
  const segment = (marker, payload) => {
    const length = payload.length + 2;
    bytes.push(0xff, marker, (length >> 8) & 0xff, length & 0xff, ...payload);
  };
  const padding = new Array(60000).fill(0x41);
  segment(0xe2, padding);
  segment(0xe2, padding);
  segment(0xe2, padding);
  segment(0xe1, [0x45, 0x78, 0x69, 0x66, 0x00, 0x00, ...buildTiff({ make: "Nikon", model: "Z6" })]);
  segment(0xc0, [8, 0x0b, 0xb8, 0x0f, 0xa0, 1, 1, 0x11, 0]);
  segment(0xda, [1, 1, 0, 0, 63, 0]);
  bytes.push(0x00, 0x11, 0x22);
  return new Uint8Array(bytes);
}

export function buildPng(width, height) {
  const bytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52];
  bytes.push((width >> 24) & 0xff, (width >> 16) & 0xff, (width >> 8) & 0xff, width & 0xff);
  bytes.push((height >> 24) & 0xff, (height >> 16) & 0xff, (height >> 8) & 0xff, height & 0xff);
  bytes.push(8, 2, 0, 0, 0, 0, 0, 0, 0);
  return new Uint8Array(bytes);
}

export function buildWebpVp8x(width, height) {
  const bytes = [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50];
  bytes.push(0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0, 0, 0, 0, 0);
  const widthMinusOne = width - 1;
  const heightMinusOne = height - 1;
  bytes.push(widthMinusOne & 0xff, (widthMinusOne >> 8) & 0xff, (widthMinusOne >> 16) & 0xff);
  bytes.push(heightMinusOne & 0xff, (heightMinusOne >> 8) & 0xff, (heightMinusOne >> 16) & 0xff);
  return new Uint8Array(bytes);
}

export function imageObject(key, bytes, { contentType = "image/jpeg", modified = "2024-05-01T10:00:00.000Z", userMetadata } = {}) {
  return { key, bytes, size: bytes.length, contentType, modified, userMetadata };
}
