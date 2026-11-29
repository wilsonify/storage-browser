// Image header inspection for the metadata panel.
//
// The Worker reads at most EXIF_WINDOW_BYTES of an object (one range request)
// and parses the header in memory. Nothing is resized, transcoded or rewritten.
//
// The inspection status is deliberately explicit, because "no EXIF" and "could
// not look far enough" are different facts and the UI must not conflate them:
//
//   complete    - the header was read and embedded metadata was found
//   absent      - the header was read fully and the file carries no EXIF
//   truncated   - the 128 KiB window ended before the object did
//   malformed   - the whole object was read, but its metadata block is incomplete
//   unsupported - the format is not one this parser understands

export const EXIF_WINDOW_BYTES = 128 * 1024;

export const INSPECTION_STATUS = Object.freeze({
  complete: "complete",
  absent: "absent",
  truncated: "truncated",
  // The whole object was read, so an early-ending header is a property of the
  // file, not of the read. Kept distinct from `truncated`, which means the
  // bounded window ended first.
  malformed: "malformed",
  unsupported: "unsupported",
  // Not produced by the parser: the Worker uses it when S3 refuses to read the
  // object at all, so the page can say so instead of inventing an empty header.
  inaccessible: "inaccessible",
});

const TYPE_SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };
const TAG_MAKE = 0x010f;
const TAG_MODEL = 0x0110;
const TAG_DATE_TIME = 0x0132;
const TAG_EXIF_IFD = 0x8769;
const TAG_GPS_IFD = 0x8825;
const TAG_DATE_TIME_ORIGINAL = 0x9003;
const TAG_EXPOSURE_TIME = 0x829a;
const TAG_F_NUMBER = 0x829d;
const TAG_ISO = 0x8827;
const TAG_FOCAL_LENGTH = 0x920a;
const TAG_LENS_MODEL = 0xa434;
const TAG_GPS_LATITUDE_REF = 0x0001;
const TAG_GPS_LATITUDE = 0x0002;
const TAG_GPS_LONGITUDE_REF = 0x0003;
const TAG_GPS_LONGITUDE = 0x0004;
const TAG_GPS_ALTITUDE_REF = 0x0005;
const TAG_GPS_ALTITUDE = 0x0006;

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  return new Uint8Array(0);
}

function textAt(data, start, end) {
  let output = "";
  for (let index = start; index < end && index < data.length; index += 1) {
    output += String.fromCharCode(data[index]);
  }
  return output;
}

const u16be = (data, offset) => (data[offset] << 8) | data[offset + 1];
const u32be = (data, offset) =>
  ((data[offset] << 24) | (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3]) >>> 0;
const u16le = (data, offset) => data[offset] | (data[offset + 1] << 8);
const u32le = (data, offset) =>
  (data[offset] | (data[offset + 1] << 8) | (data[offset + 2] << 16) | (data[offset + 3] << 24)) >>> 0;

export function detectFormat(data) {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "jpeg";
  if (
    data.length >= 8 &&
    data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 &&
    data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a
  ) {
    return "png";
  }
  if (data.length >= 6 && textAt(data, 0, 4) === "GIF8") return "gif";
  if (data.length >= 12 && textAt(data, 0, 4) === "RIFF" && textAt(data, 8, 12) === "WEBP") return "webp";
  return null;
}

function result(status, fields = {}) {
  return {
    status,
    format: fields.format ?? null,
    width: fields.width ?? null,
    height: fields.height ?? null,
    values: fields.values ?? {},
    notes: fields.notes ?? [],
  };
}

/* ---------------------------------------------------------------- TIFF ---- */

function createTiffReader(data, base, little) {
  const state = { truncated: false };

  const u16 = (offset) => {
    if (offset < 0 || base + offset + 2 > data.length) {
      state.truncated = true;
      return null;
    }
    return little ? u16le(data, base + offset) : u16be(data, base + offset);
  };

  const u32 = (offset) => {
    if (offset < 0 || base + offset + 4 > data.length) {
      state.truncated = true;
      return null;
    }
    return little ? u32le(data, base + offset) : u32be(data, base + offset);
  };

  const slice = (offset, length) => {
    if (offset < 0 || length < 0 || base + offset + length > data.length) {
      state.truncated = true;
      return null;
    }
    return data.subarray(base + offset, base + offset + length);
  };

  return { u16, u32, slice, state };
}

function readIfd(reader, offset) {
  const count = reader.u16(offset);
  if (count == null) return null;

  const entries = new Map();
  for (let index = 0; index < count; index += 1) {
    const entryOffset = offset + 2 + index * 12;
    const tag = reader.u16(entryOffset);
    const type = reader.u16(entryOffset + 2);
    const itemCount = reader.u32(entryOffset + 4);
    if (tag == null || type == null || itemCount == null) return entries;

    const unitSize = TYPE_SIZES[type];
    if (!unitSize) continue;

    const byteLength = unitSize * itemCount;
    const valueOffset = byteLength <= 4 ? entryOffset + 8 : reader.u32(entryOffset + 8);
    if (valueOffset == null) return entries;

    entries.set(tag, { type, count: itemCount, valueOffset, byteLength });
  }
  return entries;
}

function readAscii(reader, entry) {
  if (!entry) return null;
  const raw = reader.slice(entry.valueOffset, entry.byteLength);
  if (!raw) return null;

  let output = "";
  for (const byte of raw) {
    if (byte === 0) break;
    output += String.fromCharCode(byte);
  }
  const trimmed = output.trim();
  return trimmed || null;
}

function readSingle(reader, entry) {
  if (!entry) return null;
  if (entry.type === 3) return reader.u16(entry.valueOffset);
  if (entry.type === 4) return reader.u32(entry.valueOffset);
  return null;
}

function readRational(reader, entry) {
  if (!entry || (entry.type !== 5 && entry.type !== 10)) return null;
  const numerator = reader.u32(entry.valueOffset);
  const denominator = reader.u32(entry.valueOffset + 4);
  if (numerator == null || denominator == null || denominator === 0) return null;
  return { numerator, denominator, value: numerator / denominator };
}

function readRationalList(reader, entry, expected) {
  if (!entry) return null;
  const values = [];
  for (let index = 0; index < expected; index += 1) {
    const numerator = reader.u32(entry.valueOffset + index * 8);
    const denominator = reader.u32(entry.valueOffset + index * 8 + 4);
    if (numerator == null || denominator == null) return null;
    values.push(denominator === 0 ? null : numerator / denominator);
  }
  return values;
}

function formatShutter(ratio) {
  if (!ratio || ratio.value <= 0) return null;
  if (ratio.numerator === 1 && ratio.denominator > 1) return `1/${ratio.denominator} s`;
  if (ratio.value < 1) return `1/${Math.round(1 / ratio.value)} s`;
  return `${Number(ratio.value.toFixed(2))} s`;
}

function formatAperture(ratio) {
  return ratio ? `f/${Number(ratio.value.toFixed(1))}` : null;
}

function formatFocalLength(ratio) {
  return ratio ? `${Number(ratio.value.toFixed(1))} mm` : null;
}

function normalizeDateTime(value) {
  if (!value) return null;
  const match = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(value);
  if (!match) return value;
  const [, year, month, day, hour, minute, second] = match;
  return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
}

function formatCoordinate(parts, reference) {
  if (!parts || parts.length < 3 || parts.some((part) => part == null)) return null;
  if (!reference) return null;
  let decimal = parts[0] + parts[1] / 60 + parts[2] / 3600;
  const hemisphere = String(reference).trim().toUpperCase();
  if (hemisphere === "S" || hemisphere === "W") decimal = -decimal;
  return Number(decimal.toFixed(6));
}

function parseTiff(data, base) {
  const values = {};
  const order = textAt(data, base, base + 2);
  const little = order === "II";
  if (!little && order !== "MM") return { values, truncated: false, valid: false };

  const reader = createTiffReader(data, base, little);
  if (reader.u16(2) !== 42) return { values, truncated: reader.state.truncated, valid: false };

  const ifd0Offset = reader.u32(4);
  if (ifd0Offset == null) return { values, truncated: true, valid: true };

  const ifd0 = readIfd(reader, ifd0Offset);
  if (ifd0) {
    values.make = readAscii(reader, ifd0.get(TAG_MAKE));
    values.model = readAscii(reader, ifd0.get(TAG_MODEL));
    const fallbackDate = normalizeDateTime(readAscii(reader, ifd0.get(TAG_DATE_TIME)));
    if (fallbackDate) values.capturedAt = fallbackDate;

    const exifPointer = readSingle(reader, ifd0.get(TAG_EXIF_IFD));
    if (exifPointer != null) {
      const exifIfd = readIfd(reader, exifPointer);
      if (exifIfd) {
        const captured = normalizeDateTime(readAscii(reader, exifIfd.get(TAG_DATE_TIME_ORIGINAL)));
        if (captured) values.capturedAt = captured;
        values.lens = readAscii(reader, exifIfd.get(TAG_LENS_MODEL));
        values.exposureTime = formatShutter(readRational(reader, exifIfd.get(TAG_EXPOSURE_TIME)));
        values.aperture = formatAperture(readRational(reader, exifIfd.get(TAG_F_NUMBER)));
        const iso = readSingle(reader, exifIfd.get(TAG_ISO));
        if (iso != null) values.iso = String(iso);
        values.focalLength = formatFocalLength(readRational(reader, exifIfd.get(TAG_FOCAL_LENGTH)));
      }
    }

    const gpsPointer = readSingle(reader, ifd0.get(TAG_GPS_IFD));
    if (gpsPointer != null) {
      const gpsIfd = readIfd(reader, gpsPointer);
      if (gpsIfd) {
        const latitude = formatCoordinate(
          readRationalList(reader, gpsIfd.get(TAG_GPS_LATITUDE), 3),
          readAscii(reader, gpsIfd.get(TAG_GPS_LATITUDE_REF)),
        );
        const longitude = formatCoordinate(
          readRationalList(reader, gpsIfd.get(TAG_GPS_LONGITUDE), 3),
          readAscii(reader, gpsIfd.get(TAG_GPS_LONGITUDE_REF)),
        );
        if (latitude != null && longitude != null) {
          const altitudeRatio = readRational(reader, gpsIfd.get(TAG_GPS_ALTITUDE));
          const altitudeBelow = readSingle(reader, gpsIfd.get(TAG_GPS_ALTITUDE_REF)) === 1;
          values.gps = {
            latitude,
            longitude,
            altitude: altitudeRatio ? Number(((altitudeBelow ? -1 : 1) * altitudeRatio.value).toFixed(1)) : null,
          };
        }
      }
    }
  }

  for (const key of Object.keys(values)) {
    if (values[key] == null) delete values[key];
  }

  return { values, truncated: reader.state.truncated, valid: true };
}

/* ---------------------------------------------------------------- JPEG ---- */

const isStartOfFrame = (marker) =>
  marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

function inspectJpeg(data) {
  let offset = 2;
  let frame = null;
  let tiffOffset = null;
  let finished = false;

  while (offset + 3 < data.length) {
    if (data[offset] !== 0xff) break;

    let marker = data[offset + 1];
    while (marker === 0xff && offset + 2 < data.length) {
      offset += 1;
      marker = data[offset + 1];
    }

    if (marker === 0xd9) {
      finished = true;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset += 2;
      continue;
    }
    if (offset + 4 > data.length) break;

    const length = u16be(data, offset + 2);
    if (length < 2) break;

    const payloadStart = offset + 4;
    const payloadEnd = payloadStart + length - 2;
    if (payloadEnd > data.length) break;

    if (marker === 0xe1 && tiffOffset == null && textAt(data, payloadStart, payloadStart + 6) === "Exif\u0000\u0000") {
      tiffOffset = payloadStart + 6;
    }
    if (isStartOfFrame(marker) && !frame && payloadEnd - payloadStart >= 5) {
      frame = { height: u16be(data, payloadStart + 1), width: u16be(data, payloadStart + 3) };
    }
    if (marker === 0xda) {
      finished = true;
      break;
    }

    offset = payloadEnd;
  }

  const width = frame?.width ?? null;
  const height = frame?.height ?? null;

  if (tiffOffset != null) {
    const parsed = parseTiff(data, tiffOffset);
    const hasValues = Object.keys(parsed.values).length > 0;
    const status = parsed.truncated
      ? INSPECTION_STATUS.truncated
      : hasValues
        ? INSPECTION_STATUS.complete
        : INSPECTION_STATUS.absent;
    return result(status, {
      format: "jpeg",
      width,
      height,
      values: parsed.values,
      notes: width == null ? ["Image dimensions were not reached within the inspected header."] : [],
    });
  }

  return result(finished ? INSPECTION_STATUS.absent : INSPECTION_STATUS.truncated, {
    format: "jpeg",
    width,
    height,
    notes: finished
      ? ["This JPEG carries no EXIF segment."]
      : ["The inspected header ended before the EXIF segment was reached."],
  });
}

/* ------------------------------------------------------------ PNG/GIF ---- */

function inspectPng(data) {
  if (data.length < 24) {
    return result(INSPECTION_STATUS.truncated, { format: "png", notes: ["The PNG header is shorter than the inspected window."] });
  }
  return result(INSPECTION_STATUS.absent, {
    format: "png",
    width: u32be(data, 16),
    height: u32be(data, 20),
    notes: ["PNG dimensions come from the IHDR chunk. Embedded EXIF is not inspected for PNG."],
  });
}

function inspectGif(data) {
  if (data.length < 10) {
    return result(INSPECTION_STATUS.truncated, { format: "gif", notes: ["The GIF header is shorter than the inspected window."] });
  }
  return result(INSPECTION_STATUS.absent, {
    format: "gif",
    width: u16le(data, 6),
    height: u16le(data, 8),
    notes: ["GIF dimensions come from the logical screen descriptor. GIF carries no EXIF."],
  });
}

/* --------------------------------------------------------------- WebP ---- */

function inspectWebp(data) {
  if (data.length < 20) {
    return result(INSPECTION_STATUS.truncated, { format: "webp", notes: ["The WebP header is shorter than the inspected window."] });
  }

  const chunk = textAt(data, 12, 16);

  if (chunk === "VP8X" && data.length >= 30) {
    const width = 1 + (data[24] | (data[25] << 8) | (data[26] << 16));
    const height = 1 + (data[27] | (data[28] << 8) | (data[29] << 16));
    return result(INSPECTION_STATUS.absent, {
      format: "webp",
      width,
      height,
      notes: ["WebP dimensions come from the VP8X chunk. Embedded EXIF is not inspected for WebP."],
    });
  }

  if (chunk === "VP8L" && data.length >= 25 && data[20] === 0x2f) {
    const width = 1 + (((data[21] | (data[22] << 8)) & 0x3fff));
    const height = 1 + ((((data[22] >> 6) | (data[23] << 2) | (data[24] << 10)) & 0x3fff));
    return result(INSPECTION_STATUS.absent, {
      format: "webp",
      width,
      height,
      notes: ["WebP dimensions come from the VP8L chunk. Embedded EXIF is not inspected for WebP."],
    });
  }

  if (chunk === "VP8 " && data.length >= 30 && data[23] === 0x9d && data[24] === 0x01 && data[25] === 0x2a) {
    const width = u16le(data, 26) & 0x3fff;
    const height = u16le(data, 28) & 0x3fff;
    return result(INSPECTION_STATUS.absent, {
      format: "webp",
      width,
      height,
      notes: ["WebP dimensions come from the VP8 chunk. Embedded EXIF is not inspected for WebP."],
    });
  }

  return result(INSPECTION_STATUS.absent, {
    format: "webp",
    notes: ["The WebP variant did not expose dimensions in the inspected header."],
  });
}

const MALFORMED_NOTE =
  "The file was read in full, so this was not a limited read: its embedded metadata is incomplete or could not be parsed.";

/**
 * Inspects the head of an image file.
 *
 * @param {Uint8Array|ArrayBuffer} input bytes read from the start of the object
 * @param {{ totalSize?: number | null, contentType?: string | null }} [context]
 *   `totalSize` separates a bounded read from a complete one: when every byte
 *   of the object was read, an early-ending header is `malformed`, never
 *   `truncated`.
 */
export function inspectImage(input, context = {}) {
  const data = toBytes(input);
  const format = detectFormat(data);

  if (!format) {
    return result(INSPECTION_STATUS.unsupported, {
      notes: [
        context.contentType
          ? `Embedded metadata is not inspected for ${context.contentType}.`
          : "Embedded metadata is not inspected for this file type.",
      ],
    });
  }

  let inspection;
  if (format === "jpeg") inspection = inspectJpeg(data);
  else if (format === "png") inspection = inspectPng(data);
  else if (format === "gif") inspection = inspectGif(data);
  else inspection = inspectWebp(data);

  // The parser cannot tell on its own whether it ran out of bytes or ran out of
  // object; the caller knows the object size. Only a read shorter than the
  // object is "not fully inspected".
  const declaredSize = Number.isInteger(context.totalSize) && context.totalSize >= 0 ? context.totalSize : null;
  const completeObjectRead = declaredSize !== null && data.length >= declaredSize;
  if (inspection.status !== INSPECTION_STATUS.truncated || !completeObjectRead) return inspection;

  return {
    ...inspection,
    status: INSPECTION_STATUS.malformed,
    notes: [MALFORMED_NOTE],
  };
}
