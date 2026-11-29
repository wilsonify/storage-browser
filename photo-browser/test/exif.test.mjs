import test from "node:test";
import assert from "node:assert/strict";

import { INSPECTION_STATUS, inspectImage } from "../src/exif.mjs";
import { buildJpeg, buildPng, buildTiff, buildTruncatedJpeg, buildWebpVp8x } from "./helpers.mjs";

const EXIF_FIXTURE = buildTiff({
  make: "Canon",
  model: "EOS R6",
  capturedAt: "2024-05-01 10:30:00",
  exposure: [1, 250],
  aperture: [28, 10],
  iso: 400,
  focalLength: [50, 1],
  lens: "RF24-70mm F2.8 L IS USM",
  gps: {
    latitudeRef: "N",
    latitude: [[51, 1], [30, 1], [2528, 100]],
    longitudeRef: "W",
    longitude: [[0, 1], [7, 1], [2820, 100]],
    altitude: [1234, 10],
  },
});

test("JPEG EXIF is read into named fields", () => {
  const inspection = inspectImage(buildJpeg({ tiff: EXIF_FIXTURE }), { contentType: "image/jpeg", totalSize: 9000 });

  assert.equal(inspection.status, INSPECTION_STATUS.complete);
  assert.equal(inspection.format, "jpeg");
  assert.equal(inspection.width, 4000);
  assert.equal(inspection.height, 3000);
  assert.equal(inspection.values.make, "Canon");
  assert.equal(inspection.values.model, "EOS R6");
  assert.equal(inspection.values.lens, "RF24-70mm F2.8 L IS USM");
  assert.equal(inspection.values.capturedAt, "2024-05-01 10:30:00");
  assert.equal(inspection.values.exposureTime, "1/250 s");
  assert.equal(inspection.values.aperture, "f/2.8");
  assert.equal(inspection.values.iso, "400");
  assert.equal(inspection.values.focalLength, "50 mm");
  assert.equal(inspection.values.gps.latitude, 51.507022);
  assert.equal(inspection.values.gps.longitude, -0.1245);
  assert.equal(inspection.values.gps.altitude, 123.4);
});

test("a JPEG without EXIF reports absence, not zeroed metadata", () => {
  const inspection = inspectImage(buildJpeg({ width: 640, height: 480 }), {
    contentType: "image/jpeg",
    totalSize: 128,
  });

  assert.equal(inspection.status, INSPECTION_STATUS.absent);
  assert.equal(inspection.width, 640);
  assert.equal(inspection.height, 480);
  assert.deepEqual(inspection.values, {});
});

test("a size-limited header that ends early is reported as truncated", () => {
  const inspection = inspectImage(buildTruncatedJpeg(), { contentType: "image/jpeg", totalSize: 40_000_000 });

  assert.equal(inspection.status, INSPECTION_STATUS.truncated);
  assert.equal(inspection.values.make, undefined, "nothing is invented for an uninspected segment");
});

test("the same bytes are truncated for a larger object and malformed when the whole file was read", () => {
  const bytes = buildTruncatedJpeg();

  const bounded = inspectImage(bytes, { contentType: "image/jpeg", totalSize: 40_000_000 });
  const completeObject = inspectImage(bytes, { contentType: "image/jpeg", totalSize: bytes.length });

  assert.equal(bounded.status, INSPECTION_STATUS.truncated);
  assert.match(bounded.notes.join(" "), /ended before the EXIF segment/);
  assert.equal(completeObject.status, INSPECTION_STATUS.malformed, "a whole-file read is never a limited read");
  assert.match(completeObject.notes.join(" "), /read in full/);
  assert.notEqual(completeObject.status, INSPECTION_STATUS.absent, "damaged metadata is not the same as none");
});

test("a complete but damaged PNG header is malformed, not truncated", () => {
  const short = buildPng(1, 1).slice(0, 10);

  assert.equal(inspectImage(short).status, INSPECTION_STATUS.truncated, "unknown size stays conservative");
  assert.equal(inspectImage(short, { totalSize: short.length }).status, INSPECTION_STATUS.malformed);
});

test("a partial TIFF block is reported as truncated rather than absent", () => {
  const full = buildJpeg({ tiff: EXIF_FIXTURE });
  // Cut inside the EXIF block: the parser must say "not fully inspected".
  const cut = full.slice(0, 60);
  const inspection = inspectImage(cut, { contentType: "image/jpeg", totalSize: 9000 });

  assert.equal(inspection.status, INSPECTION_STATUS.truncated);
});

test("PNG, WebP and GIF dimensions come from their headers", () => {
  const png = inspectImage(buildPng(1920, 1080), { contentType: "image/png" });
  assert.equal(png.status, INSPECTION_STATUS.absent);
  assert.equal(png.format, "png");
  assert.equal(png.width, 1920);
  assert.equal(png.height, 1080);
  assert.deepEqual(png.values, {});

  const webp = inspectImage(buildWebpVp8x(800, 600), { contentType: "image/webp" });
  assert.equal(webp.status, INSPECTION_STATUS.absent);
  assert.equal(webp.width, 800);
  assert.equal(webp.height, 600);

  const gif = inspectImage(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xf0, 0x00]), {
    contentType: "image/gif",
  });
  assert.equal(gif.width, 320);
  assert.equal(gif.height, 240);
});

test("a short or truncated header is never reported as complete", () => {
  assert.equal(inspectImage(buildPng(1, 1).slice(0, 10)).status, INSPECTION_STATUS.truncated);
  assert.equal(inspectImage(new Uint8Array([0x89, 0x50])).status, INSPECTION_STATUS.unsupported);
  assert.equal(inspectImage(new Uint8Array(0)).status, INSPECTION_STATUS.unsupported);
});

test("non-image bytes are reported as unsupported with the content type", () => {
  const inspection = inspectImage(new TextEncoder().encode("%PDF-1.7\n"), { contentType: "application/pdf" });

  assert.equal(inspection.status, INSPECTION_STATUS.unsupported);
  assert.equal(inspection.format, null);
  assert.match(inspection.notes.join(" "), /application\/pdf/);
});

test("a malformed TIFF block does not throw", () => {
  const malformedTiff = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0xff, 0xff, 0xff, 0xff]);
  const inspection = inspectImage(buildJpeg({ tiff: malformedTiff }), { contentType: "image/jpeg" });

  assert.equal([INSPECTION_STATUS.absent, INSPECTION_STATUS.truncated].includes(inspection.status), true);
  assert.equal(inspection.values.make, undefined);
});

test("big-endian (MM) TIFF byte order is parsed", () => {
  // A single IFD0 with one ASCII Make entry, written big-endian by hand.
  const bytes = new Uint8Array([
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // header, IFD0 at 8
    0x00, 0x01, // one entry
    0x01, 0x0f, 0x00, 0x02, 0x00, 0x00, 0x00, 0x06, 0x00, 0x00, 0x00, 0x1a, // Make -> offset 26
    0x00, 0x00, 0x00, 0x00, // no next IFD
    0x53, 0x6f, 0x6e, 0x79, 0x00, 0x00, // "Sony\0"
  ]);
  const inspection = inspectImage(buildJpeg({ tiff: bytes }), { contentType: "image/jpeg" });

  assert.equal(inspection.values.make, "Sony");
});
