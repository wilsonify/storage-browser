import test from "node:test";
import assert from "node:assert/strict";

import { createMemoryS3 } from "./helpers.mjs";
import {
  FOLDER_SCAN_PAGE_SIZE,
  MAX_SCANNED_OBJECTS,
  MAX_SCAN_PAGES,
  assertBrowsablePrefix,
  breadcrumbs,
  browseHref,
  collectFolderLevel,
  collectPage,
  describeListNotice,
  isReservedPrefix,
  matchesFilter,
  metadataPrefix,
  parseBrowseParams,
  parseFilter,
  parseFlag,
  parsePageSize,
  parsePhotoParams,
  photoHref,
  sortFiles,
} from "../src/photos.mjs";

function file(key, size = 100, modified = "2024-05-01T00:00:00.000Z") {
  return { type: "file", key, name: key.split("/").pop(), size, modified };
}

function listing({ files = [], folders = [], isTruncated = false, nextCursor = null } = {}) {
  return { files, folders, isTruncated, nextCursor };
}

const noop = async () => listing();
const budget = { take: () => true };

test("page size is clamped and defaults to 48", () => {
  assert.equal(parsePageSize(undefined), 48);
  assert.equal(parsePageSize("nonsense"), 48);
  assert.equal(parsePageSize("1"), 12);
  assert.equal(parsePageSize("500"), 120);
  assert.equal(parsePageSize("60"), 60);
});

test("browse parameters are validated, with safe defaults", () => {
  const params = parseBrowseParams(new URLSearchParams("prefix=photos%2F&sort=size&order=desc&q=%20sunset%20"));
  assert.deepEqual(params, {
    prefix: "photos/",
    cursor: "",
    q: "sunset",
    tag: "",
    fav: false,
    sort: "size",
    order: "desc",
    pageSize: 48,
  });

  const fallback = parseBrowseParams(new URLSearchParams("sort=bogus&order=sideways"));
  assert.equal(fallback.sort, "name");
  assert.equal(fallback.order, "asc");

  assert.throws(() => parseBrowseParams(new URLSearchParams("prefix=..%2Fetc")), /Invalid key/);
  assert.throws(() => parseBrowseParams(new URLSearchParams("prefix=photos%2F&after=other%2Fx")), /Invalid cursor/);
});

test("photo parameters carry the browse context", () => {
  const params = parsePhotoParams(new URLSearchParams("key=photos%2Fa.jpg&prefix=photos%2F&after=photos%2Fb.jpg&q=sea"));
  assert.equal(params.key, "photos/a.jpg");
  assert.equal(params.prefix, "photos/");
  assert.equal(params.cursor, "photos/b.jpg");
  assert.equal(params.q, "sea");
  const dotted = parsePhotoParams(new URLSearchParams("key=Chicago+8-12-06%2FMarita+in+Her+Natural+Habitat...Old+Navy.JPG&prefix=Chicago+8-12-06%2F"));
  assert.equal(dotted.key, "Chicago 8-12-06/Marita in Her Natural Habitat...Old Navy.JPG");
  assert.equal(dotted.prefix, "Chicago 8-12-06/");
  assert.throws(() => parsePhotoParams(new URLSearchParams("")), /Invalid key/);
});

test("filters are trimmed, capped and case-insensitive", () => {
  assert.equal(parseFilter("x".repeat(200)).length, 100);
  assert.equal(matchesFilter(file("photos/Sunset.JPG"), "sun"), true);
  assert.equal(matchesFilter(file("photos/Sunset.JPG"), "moon"), false);
  assert.equal(matchesFilter(file("photos/Sunset.JPG"), ""), true);
});

test("the reserved metadata prefix is configurable and never browsable", () => {
  assert.equal(metadataPrefix({}), ".photo-browser/");
  assert.equal(metadataPrefix({ METADATA_PREFIX: "_meta" }), "_meta");
  assert.equal(isReservedPrefix(".photo-browser/", {}), true);
  assert.equal(isReservedPrefix(".photo-browser", {}), true);
  assert.equal(isReservedPrefix(".photo-browser/folders/", {}), true);
  assert.equal(isReservedPrefix("photos/", {}), false);
  assert.throws(() => assertBrowsablePrefix(".photo-browser/", {}), /reserved/);
  assert.equal(assertBrowsablePrefix("photos/", {}), "photos/");
});

test("one page without a filter is exactly one listing call", async () => {
  const calls = [];
  const page = await collectPage({
    listPage: async (args) => {
      calls.push(args);
      return listing({ files: [file("a.jpg"), file("b.jpg")], folders: [{ type: "folder", prefix: "sub/", name: "sub" }] });
    },
    prefix: "",
    q: "",
    pageSize: 48,
    budget,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].maxKeys, 48);
  assert.equal(page.files.length, 2);
  assert.equal(page.folders.length, 1);
  assert.equal(page.firstListingComplete, true);
  assert.equal(page.hasMore, false);
  assert.equal(page.nextCursor, null);
  assert.equal(page.filtered, false);
});

test("a full page reports how to continue, using the last examined key", async () => {
  const page = await collectPage({
    listPage: async () => listing({ files: [file("a.jpg"), file("b.jpg"), file("c.jpg")], isTruncated: true, nextCursor: "c.jpg" }),
    prefix: "",
    q: "",
    pageSize: 2,
    budget,
  });

  assert.equal(page.files.length, 2);
  assert.equal(page.firstListingComplete, false);
  assert.equal(page.hasMore, true);
  assert.equal(page.nextCursor, "b.jpg");
});

test("a filter scans at most five pages and reports the limit honestly", async () => {
  let call = 0;
  const page = await collectPage({
    listPage: async ({ cursor }) => {
      call += 1;
      const base = cursor ?? `${call - 1}000`;
      return listing({
        files: [file(`${base}-a.jpg`), file(`${base}-b.jpg`)],
        isTruncated: true,
        nextCursor: `${base}-b.jpg`,
      });
    },
    prefix: "",
    q: "does-not-match",
    pageSize: 48,
    budget,
  });

  assert.equal(call, MAX_SCAN_PAGES);
  assert.equal(page.examined, MAX_SCAN_PAGES * 2);
  assert.equal(page.hasMore, true);
  assert.equal(page.scanLimitReached, true);
  assert.equal(page.files.length, 0);
});

test("a filter stops as soon as a page is filled", async () => {
  let call = 0;
  const page = await collectPage({
    listPage: async ({ cursor }) => {
      call += 1;
      const prefix = cursor ?? "";
      return listing({
        files: [`${prefix}1.jpg`, `${prefix}2.jpg`, `${prefix}3.jpg`].map((key) => file(key)),
        isTruncated: true,
        nextCursor: `${prefix}3.jpg`,
      });
    },
    prefix: "",
    q: ".jpg",
    pageSize: 2,
    budget,
  });

  assert.equal(call, 1);
  assert.equal(page.files.length, 2);
  assert.equal(page.nextCursor, "2.jpg");
  assert.equal(page.scanLimitReached, false);
});

test("the reserved prefix is filtered out of a folder listing", async () => {
  const page = await collectPage({
    listPage: async () => listing({
      folders: [
        { type: "folder", prefix: ".photo-browser/", name: ".photo-browser" },
        { type: "folder", prefix: "../", name: ".." },
        { type: "folder", prefix: "/photos/", name: "/photos" },
        { type: "folder", prefix: "photos//", name: "photos/" },
        { type: "folder", prefix: "photos\\2024/", name: "photos\\2024" },
        { type: "folder", prefix: "photos/", name: "photos" },
      ],
    }),
    prefix: "",
    q: "",
    pageSize: 48,
    budget,
    reservedPrefix: ".photo-browser/",
  });

  assert.deepEqual(page.folders.map((folder) => folder.name), ["photos"]);
});

test("a folder scan walks every page and filters the reserved prefix", async () => {
  const calls = [];
  const pages = [
    listing({
      folders: [
        { type: "folder", prefix: ".photo-browser/", name: ".photo-browser" },
        { type: "folder", prefix: "../", name: ".." },
        { type: "folder", prefix: "/photos/", name: "/photos" },
        { type: "folder", prefix: "photos//", name: "photos/" },
        { type: "folder", prefix: "photos\\2024/", name: "photos\\2024" },
        { type: "folder", prefix: "a/", name: "a" },
      ],
      isTruncated: true,
      nextCursor: "a/",
    }),
    listing({
      folders: [
        { type: "folder", prefix: "b/", name: "b" },
        { type: "folder", prefix: "c/", name: "c" },
      ],
    }),
  ];

  const result = await collectFolderLevel({
    listPage: async (args) => {
      calls.push(args);
      return pages.shift();
    },
    prefix: "",
    budget: { remaining: 10 },
    reservedPrefix: ".photo-browser/",
  });

  assert.deepEqual(result.folders.map((folder) => folder.name), ["a", "b", "c"]);
  assert.equal(result.complete, true);
  assert.equal(result.stopReason, "complete");
  assert.equal(result.scannedPages, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].maxKeys, FOLDER_SCAN_PAGE_SIZE);
  assert.equal(calls[0].cursor, undefined);
  assert.equal(calls[1].cursor, "a/");
});

test("a folder scan reports an incomplete list when the budget runs out", async () => {
  const scanBudget = {
    remaining: 1,
    take() {
      this.remaining -= 1;
      return true;
    },
  };

  const result = await collectFolderLevel({
    listPage: async ({ budget: current }) => {
      current.take();
      return listing({
        folders: [{ type: "folder", prefix: "only/", name: "only" }],
        isTruncated: true,
        nextCursor: "only/",
      });
    },
    prefix: "",
    budget: scanBudget,
    reservedPrefix: ".photo-browser/",
  });

  assert.deepEqual(result.folders.map((folder) => folder.name), ["only"]);
  assert.equal(result.complete, false);
  assert.equal(result.stopReason, "budget");
  assert.equal(result.scannedPages, 1);
  assert.equal(scanBudget.remaining, 0);
});

test("a truncated folder listing without a cursor cannot claim completeness", async () => {
  const scanBudget = {
    remaining: 1,
    take() {
      this.remaining -= 1;
      return true;
    },
  };
  const result = await collectFolderLevel({
    listPage: async ({ budget: current }) => {
      current.take();
      return listing({
        folders: [{ type: "folder", prefix: "only/", name: "only" }],
        isTruncated: true,
        nextCursor: null,
      });
    },
    prefix: "",
    budget: scanBudget,
    reservedPrefix: ".photo-browser/",
  });

  assert.deepEqual(result.folders.map((folder) => folder.name), ["only"]);
  assert.equal(result.complete, false);
  assert.equal(result.stopReason, "no-cursor", "an exhausted budget must not relabel a no-cursor stop");
  assert.equal(result.scannedPages, 1);
  assert.equal(scanBudget.remaining, 0);
});

test("a folder scan crosses the 1,000-key listing boundary", async () => {
  const objects = Array.from({ length: 1005 }, (_, index) => ({
    key: `album-${String(index).padStart(4, "0")}/photo.jpg`,
    size: 1,
    modified: "2024-05-01T00:00:00.000Z",
  }));
  const memory = createMemoryS3({ objects });

  const result = await collectFolderLevel({
    listPage: (args) => memory.listPage(args),
    prefix: "",
    budget: { remaining: 10 },
    reservedPrefix: ".photo-browser/",
  });

  assert.equal(result.folders.length, 1005);
  assert.equal(result.complete, true);
  assert.equal(result.stopReason, "complete");
  assert.equal(result.scannedPages, 2);
  assert.equal(memory.calls.filter((call) => call.type === "listPage").length, 2);
  assert.equal(memory.calls[1].cursor, "album-0999/");
});

test("sorting is applied to the loaded page only", () => {
  const files = [
    file("b.jpg", 300, "2024-05-03T00:00:00.000Z"),
    file("a.jpg", 100, "2024-05-01T00:00:00.000Z"),
    file("c.jpg", 200, "2024-05-02T00:00:00.000Z"),
  ];

  assert.deepEqual(sortFiles(files, "name", "asc").map((item) => item.name), ["a.jpg", "b.jpg", "c.jpg"]);
  assert.deepEqual(sortFiles(files, "name", "desc").map((item) => item.name), ["c.jpg", "b.jpg", "a.jpg"]);
  assert.deepEqual(sortFiles(files, "size", "asc").map((item) => item.size), [100, 200, 300]);
  assert.deepEqual(sortFiles(files, "modified", "asc").map((item) => item.name), ["a.jpg", "c.jpg", "b.jpg"]);
  assert.deepEqual(sortFiles(files, "modified", "desc").map((item) => item.name), ["b.jpg", "c.jpg", "a.jpg"]);
  assert.deepEqual(files.map((item) => item.name), ["b.jpg", "a.jpg", "c.jpg"], "the input array is not mutated");
});

test("breadcrumbs walk the prefix", () => {
  assert.deepEqual(breadcrumbs(""), [{ label: "All photos", prefix: "" }]);
  assert.deepEqual(breadcrumbs("photos/"), [
    { label: "All photos", prefix: "" },
    { label: "photos", prefix: "photos/" },
  ]);
  assert.deepEqual(breadcrumbs("photos/2024/05/"), [
    { label: "All photos", prefix: "" },
    { label: "photos", prefix: "photos/" },
    { label: "2024", prefix: "photos/2024/" },
    { label: "05", prefix: "photos/2024/05/" },
  ]);
});

test("links keep the browse context and omit defaults", () => {
  assert.equal(browseHref({}), "/browse");
  assert.equal(browseHref({ prefix: "photos/" }), "/browse?prefix=photos%2F");
  assert.equal(
    browseHref({ prefix: "photos/", cursor: "photos/b.jpg", q: "sea", sort: "size", order: "desc" }),
    "/browse?prefix=photos%2F&after=photos%2Fb.jpg&q=sea&sort=size&order=desc",
  );
  assert.equal(
    photoHref("photos/a b.jpg", { prefix: "photos/", cursor: "photos/0.jpg" }),
    "/photo?key=photos%2Fa+b.jpg&prefix=photos%2F&after=photos%2F0.jpg",
  );
});

test("the page notice never claims folder-wide coverage", () => {
  const unfiltered = describeListNotice(
    { files: [file("a.jpg")], folders: [], examined: 1, filtered: false },
    { sort: "name", order: "asc" },
  );
  assert.match(unfiltered, /ascending key order/);
  assert.doesNotMatch(unfiltered, /within this page only/);

  const sorted = describeListNotice(
    { files: [file("a.jpg")], folders: [], examined: 1, filtered: false },
    { sort: "size", order: "desc" },
  );
  assert.match(sorted, /sorted within this page \(1 object\)/);
  assert.match(sorted, /not across the folder/);

  const sortedPage = describeListNotice(
    { files: [file("a.jpg"), file("b.jpg")], folders: [], examined: 2, filtered: false },
    { sort: "size", order: "desc" },
  );
  assert.match(sortedPage, /sorted within this page \(2 objects\)/, "the label must carry the object count");

  const filtered = describeListNotice(
    { files: [file("a.jpg")], folders: [], examined: 7, filtered: true, scanLimitReached: false },
    { sort: "name", order: "asc", q: "a" },
  );
  assert.match(filtered, /Matched 1 of 7 examined objects for “a”/);
  assert.match(filtered, /never the whole folder/);
  assert.match(filtered, /subfolders are skipped/);

  const singular = describeListNotice(
    { files: [file("a.jpg")], folders: [], examined: 1, filtered: true, scanLimitReached: false },
    { sort: "name", order: "asc", q: "a" },
  );
  assert.match(singular, /Matched 1 of 1 examined object for/, "singular wording must not read '1 examined objects'");

  const limited = describeListNotice(
    { files: [], folders: [], examined: MAX_SCANNED_OBJECTS, filtered: true, scanLimitReached: true },
    { sort: "name", order: "asc", q: "z" },
  );
  assert.match(limited, /scan stopped at that limit/);
});

test("name sorting compares keys by code unit, matching S3's byte order", () => {
  const files = [
    { name: "b.jpg", key: "photos/b.jpg", size: 2 },
    { name: "CLIP.HEIC", key: "photos/CLIP.HEIC", size: 3 },
    { name: "A.jpg", key: "photos/A.jpg", size: 1 },
  ];
  assert.deepEqual(sortFiles(files, "name", "asc").map((entry) => entry.name), ["A.jpg", "CLIP.HEIC", "b.jpg"]);
  assert.deepEqual(sortFiles(files, "name", "desc").map((entry) => entry.name), ["b.jpg", "CLIP.HEIC", "A.jpg"]);
});

test("fav and tag are accepted but reported as not applied in Phase 1", () => {
  const parsed = parseBrowseParams(new URLSearchParams("prefix=photos%2F&fav=1&tag=beach"));
  assert.equal(parsed.fav, true);
  assert.equal(parsed.tag, "beach");
  assert.equal(
    browseHref({ prefix: "photos/", fav: true, tag: "beach" }),
    "/browse?prefix=photos%2F&tag=beach&fav=1",
    "a link keeps the requested filters so the notice is not lost",
  );

  const both = describeListNotice(
    { files: [], folders: [], examined: 0, filtered: false },
    { sort: "name", order: "asc", fav: true, tag: "beach" },
  );
  assert.match(both, /Not applied: the favourite filter and the tag filter “beach” need Phase 2 application metadata/);
  assert.match(both, /not filtered by them/);

  const tagOnly = describeListNotice(
    { files: [], folders: [], examined: 0, filtered: false },
    { sort: "name", order: "asc", tag: "beach" },
  );
  assert.match(tagOnly, /the tag filter “beach” needs Phase 2/);
  assert.match(tagOnly, /not filtered by it/);

  const none = describeListNotice({ files: [], folders: [], examined: 0, filtered: false }, { sort: "name", order: "asc" });
  assert.doesNotMatch(none, /Not applied/);
  assert.equal(parseFlag("0"), false);
  assert.equal(parseFlag("off"), false);
  assert.equal(parseFlag("true"), true);
});

test("an empty folder says so explicitly", () => {
  const notice = describeListNotice({ files: [], folders: [], examined: 0, filtered: false }, { sort: "name", order: "asc" });
  assert.match(notice, /no photos at this position/);
});
