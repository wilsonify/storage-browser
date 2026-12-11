import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_FILTER_LENGTH,
  MAX_SCANNED_OBJECTS,
  breadcrumbs,
  browseHref,
  collectVideos,
  contentTypeFor,
  describeBrowseNotice,
  displayTitle,
  isVideoName,
  matchesFilter,
  parseBrowseParams,
  parseFilter,
  parseOrder,
  parsePageSize,
  parsePresignTtl,
  parseSort,
  parseBucketAlias,
  parseVideoParams,
  sortVideos,
  videoHref,
} from "../src/videos.mjs";
import { videoObject, createMemoryS3 } from "./helpers.mjs";

function listing(files = [], { folders = [], isTruncated = false } = {}) {
  const normalized = files.map((file) => ({
    type: "file",
    key: file.key,
    name: file.key.split("/").pop(),
    size: file.size ?? 1024,
    modified: file.modified ?? "2024-05-01T10:00:00.000Z",
  }));
  return { files: normalized, folders, isTruncated, nextCursor: isTruncated ? normalized.at(-1)?.key ?? null : null };
}

/* --------------------------------------------------------------- names ---- */

test("the allow-list is a container list, and says so", () => {
  assert.equal(isVideoName("01.mp4"), true);
  assert.equal(isVideoName("01.M4V"), true);
  assert.equal(isVideoName("clip.webm"), true);
  assert.equal(isVideoName("old.ogv"), true);
  assert.equal(isVideoName("film.mkv"), false);
  assert.equal(isVideoName("film.mov"), false);
  assert.equal(isVideoName("notes.txt"), false);
  assert.equal(isVideoName("mp4"), false, "a bare extension is not a file name");
  assert.equal(isVideoName("folder.mp4/inside.txt"), false, "only the last segment decides");

  assert.equal(contentTypeFor("a.mp4"), "video/mp4");
  assert.equal(contentTypeFor("a.m4v"), "video/mp4");
  assert.equal(contentTypeFor("a.webm"), "video/webm");
  assert.equal(contentTypeFor("a.ogv"), "video/ogg");
  assert.equal(contentTypeFor("a.mkv"), null);

  assert.equal(displayTitle("screen/Act 1.MP4"), "Act 1");
  assert.equal(displayTitle("no-extension"), "no-extension");
});

/* ------------------------------------------------------------- parsing ---- */

test("page size and presign TTL are clamped, not trusted", () => {
  assert.equal(parsePageSize(undefined), 24);
  assert.equal(parsePageSize("nonsense"), 24);
  assert.equal(parsePageSize("1"), 6);
  assert.equal(parsePageSize("999"), 120);

  assert.equal(parsePresignTtl(undefined), 3600, "one hour is the default");
  assert.equal(parsePresignTtl("nonsense"), 3600);
  assert.equal(parsePresignTtl("1"), 60);
  assert.equal(parsePresignTtl("7200"), 7200);
  assert.equal(parsePresignTtl("999999999"), 604800);
});

test("sort, order and filter fall back safely", () => {
  assert.equal(parseSort("size"), "size");
  assert.equal(parseSort("nope"), "name");
  assert.equal(parseOrder("desc"), "desc");
  assert.equal(parseOrder("sideways"), "asc");
  assert.equal(parseFilter("  intro  "), "intro");
  assert.equal(parseFilter("x".repeat(MAX_FILTER_LENGTH + 20)).length, MAX_FILTER_LENGTH);
  assert.equal(parseFilter(null), "");
});

test("browse parameters normalize the prefix and validate the cursor", () => {
  const params = parseBrowseParams(
    new URLSearchParams({ prefix: "/screen/act-1/", after: "screen/act-1/b.mp4", q: " b ", sort: "size", order: "desc" }),
  );
  assert.deepEqual(params, {
    bucket: "",
    prefix: "screen/act-1/",
    cursor: "screen/act-1/b.mp4",
    q: "b",
    sort: "size",
    order: "desc",
    pageSize: 24,
  });

  assert.throws(
    () => parseBrowseParams(new URLSearchParams({ prefix: "screen/", after: "other/a.mp4" })),
    /outside the requested prefix/,
  );
});

test("video parameters keep the page size that produced the listing", () => {
  const params = parseVideoParams(
    new URLSearchParams({ key: "screen/act-1/a.mp4", prefix: "screen/act-1/", size: "12", sort: "size" }),
    { pageSize: 24 },
  );
  assert.equal(params.key, "screen/act-1/a.mp4");
  assert.equal(params.pageSize, 12);
  assert.equal(params.sort, "size");

  assert.throws(() => parseVideoParams(new URLSearchParams({ key: "../etc/passwd" })), /Invalid key/);
  assert.equal(parseVideoParams(new URLSearchParams({ key: "screen/a.mp4", b: "mov" })).bucket, "mov");
  assert.throws(() => parseVideoParams(new URLSearchParams({ key: "/screen/a.mp4" })), /Invalid key/, "a leading slash is not a bucket-root path");
  assert.throws(() => parseVideoParams(new URLSearchParams({ key: "screen/../secret.mp4" })), /Invalid key/);
  assert.throws(() => parseVideoParams(new URLSearchParams({})), /Invalid key/);
});

/* ------------------------------------------------------------- sorting ---- */

test("name order is code-unit order, so it matches what S3 listed", () => {
  const videos = [
    { key: "screen/b.mp4", name: "b.mp4", size: 2, modified: "2024-01-02T00:00:00.000Z" },
    { key: "screen/A.mp4", name: "A.mp4", size: 3, modified: "2024-01-01T00:00:00.000Z" },
    { key: "screen/a.mp4", name: "a.mp4", size: 1, modified: "2024-01-03T00:00:00.000Z" },
  ];

  assert.deepEqual(sortVideos(videos, "name", "asc").map((video) => video.name), ["A.mp4", "a.mp4", "b.mp4"]);
  assert.deepEqual(sortVideos(videos, "name", "desc").map((video) => video.name), ["b.mp4", "a.mp4", "A.mp4"]);
  assert.deepEqual(sortVideos(videos, "size", "desc").map((video) => video.size), [3, 2, 1]);
  assert.deepEqual(sortVideos(videos, "modified", "asc").map((video) => video.size), [3, 2, 1]);
  assert.deepEqual(videos.map((video) => video.size), [2, 3, 1], "the input array is not reordered");
});

test("a filter matches part of a file name, case-insensitively", () => {
  assert.equal(matchesFilter({ name: "Act One.MP4" }, "act"), true);
  assert.equal(matchesFilter({ name: "Act One.MP4" }, "two"), false);
  assert.equal(matchesFilter({ name: "Act One.MP4" }, ""), true);
});

/* --------------------------------------------------------- collecting ---- */

test("a folder of videos is one listing call", async () => {
  const memory = createMemoryS3({
    objects: [videoObject("screen/a.mp4"), videoObject("screen/b.webm")],
  });
  const page = await collectVideos({ listPage: (args) => memory.listPage(args), prefix: "screen/", pageSize: 24 });

  assert.equal(memory.calls.length, 1);
  assert.equal(page.videos.length, 2);
  assert.equal(page.examined, 2);
  assert.equal(page.matched, 2);
  assert.equal(page.nonVideo, 0);
  assert.equal(page.hasMore, false);
  assert.equal(page.nextCursor, null);
});

test("folders and non-video objects are reported, never silently dropped", async () => {
  const memory = createMemoryS3({
    objects: [
      videoObject("library/a.mp4"),
      videoObject("library/notes.txt", { contentType: "text/plain" }),
      videoObject("library/old.mkv", { contentType: "video/x-matroska" }),
    ],
  });
  const page = await collectVideos({ listPage: (args) => memory.listPage(args), prefix: "library/", pageSize: 24 });
  assert.deepEqual(page.videos.map((video) => video.key), ["library/a.mp4"]);
  assert.equal(page.nonVideo, 2);
  assert.equal(page.examined, 3);
});

test("a filled page resumes exactly after its last accepted key", async () => {
  const objects = [];
  for (let index = 1; index <= 10; index += 1) objects.push(videoObject(`mix/${String(index).padStart(2, "0")}.mp4`));
  const memory = createMemoryS3({ objects });

  const page = await collectVideos({ listPage: (args) => memory.listPage(args), prefix: "mix/", pageSize: 6 });
  assert.equal(page.videos.length, 6);
  assert.equal(page.nextCursor, "mix/06.mp4");
  assert.equal(page.hasMore, true);
  assert.equal(page.examined, 6, "the listing itself was truncated, so a later video may exist");
});

test("a filter that fills the page exactly does not promise an empty next page", async () => {
  const objects = [];
  for (let index = 1; index <= 30; index += 1) objects.push(videoObject(`bulk/${String(index).padStart(2, "0")}.mp4`));
  const memory = createMemoryS3({ objects });

  const page = await collectVideos({ listPage: (args) => memory.listPage(args), prefix: "bulk/", q: "1", pageSize: 12 });
  assert.equal(page.videos.length, 12);
  assert.equal(page.hasMore, false, "no later object matches, so there is no next page");
  assert.equal(page.nextCursor, null);
  assert.equal(page.matched, 12);
});

test("a filtered scan stops at the documented 1,000-object bound", async () => {
  const objects = [];
  for (let index = 1; index <= 1200; index += 1) {
    objects.push(videoObject(`scan/${String(index).padStart(4, "0")}.wav`, { contentType: "audio/wav" }));
  }
  objects.push(videoObject("scan/zz-needle.mp4"));
  const memory = createMemoryS3({ objects });

  const page = await collectVideos({ listPage: (args) => memory.listPage(args), prefix: "scan/", q: "needle", pageSize: 12 });
  assert.equal(page.videos.length, 0);
  assert.equal(page.examined, MAX_SCANNED_OBJECTS);
  assert.equal(page.scannedPages, 5);
  assert.equal(page.scanLimitReached, true);
  assert.equal(page.nonVideo, MAX_SCANNED_OBJECTS);
  assert.equal(page.hasMore, true, "objects remain beyond the scan bound");
});

test("a scan that never finds a video says it stopped, and where", async () => {
  const objects = [];
  for (let index = 1; index <= 20; index += 1) objects.push(videoObject(`empty/${index}.txt`, { contentType: "text/plain" }));
  const memory = createMemoryS3({ objects });

  const page = await collectVideos({ listPage: (args) => memory.listPage(args), prefix: "empty/", pageSize: 3 });
  assert.equal(page.videos.length, 0);
  assert.equal(page.scannedPages, 5);
  assert.equal(page.examined, 15);
  assert.equal(page.scanLimitReached, true);
  assert.equal(page.foldersComplete, false, "the scan never reached the end of the listing");
});

test("a filter skips subfolders but keeps every folder-free listing page", async () => {
  const memory = createMemoryS3({
    objects: [videoObject("mixed/alpha/a.mp4"), videoObject("mixed/b.mp4"), videoObject("mixed/notes.txt", { contentType: "text/plain" })],
  });

  const unfiltered = await collectVideos({ listPage: (args) => memory.listPage(args), prefix: "mixed/", pageSize: 24 });
  assert.deepEqual(unfiltered.folders.map((folder) => folder.name), ["alpha"]);

  const filtered = await collectVideos({ listPage: (args) => memory.listPage(args), prefix: "mixed/", q: "b", pageSize: 24 });
  assert.deepEqual(filtered.folders, []);
});

/* ----------------------------------------------------------------- href --- */

test("a bucket alias is read from the URL and checked for shape", () => {
  assert.equal(parseBucketAlias(null), "");
  assert.equal(parseBucketAlias(undefined), "");
  assert.equal(parseBucketAlias(""), "");
  assert.equal(parseBucketAlias("  "), "");
  assert.equal(parseBucketAlias(" tele "), "tele");
  assert.equal(parseBucketAlias("mov"), "mov");
  assert.equal(parseBucketAlias("a-b"), "a-b");

  assert.throws(() => parseBucketAlias("MOV"), /Invalid bucket: MOV/);
  assert.throws(() => parseBucketAlias("mov/evil"), /Invalid bucket/);
  assert.throws(() => parseBucketAlias("a b"), /Invalid bucket/);
  assert.throws(() => parseBucketAlias("a".repeat(25)), /Invalid bucket/);
});

test("browse parameters carry the chosen bucket alias", () => {
  assert.equal(parseBrowseParams(new URLSearchParams({})).bucket, "");
  assert.equal(parseBrowseParams(new URLSearchParams({ b: "mov" })).bucket, "mov");
  assert.throws(() => parseBrowseParams(new URLSearchParams({ b: "MOV" })), /Invalid bucket/);
});

test("the bucket alias is written into links only when it is not the default", () => {
  assert.equal(browseHref({ bucket: "", prefix: "screen/" }), "/browse?prefix=screen%2F");
  assert.equal(browseHref({ bucket: "mov", prefix: "screen/" }), "/browse?b=mov&prefix=screen%2F");
  assert.equal(videoHref("screen/a.mp4", { bucket: "mov" }), "/video?key=screen%2Fa.mp4&b=mov");
  assert.equal(
    videoHref("screen/a.mp4", { bucket: "mov", prefix: "screen/", sort: "size", order: "desc" }),
    "/video?key=screen%2Fa.mp4&b=mov&prefix=screen%2F&sort=size&order=desc",
  );
});

test("browse links keep the folder, filter, sort and order", () => {
  assert.equal(browseHref(), "/browse");
  assert.equal(browseHref({ prefix: "screen/act 1/" }), "/browse?prefix=screen%2Fact+1%2F");
  assert.equal(
    browseHref({ prefix: "screen/", cursor: "screen/b.mp4", q: "act", sort: "size", order: "desc" }),
    "/browse?prefix=screen%2F&after=screen%2Fb.mp4&q=act&sort=size&order=desc",
  );
});

test("video links carry context and only a non-default page size", () => {
  assert.equal(videoHref("screen/a.mp4", { prefix: "screen/" }), "/video?key=screen%2Fa.mp4&prefix=screen%2F");
  assert.equal(
    videoHref("screen/a.mp4", { prefix: "screen/", cursor: "screen/06.mp4", q: "act", sort: "size", order: "desc" }),
    "/video?key=screen%2Fa.mp4&prefix=screen%2F&after=screen%2F06.mp4&q=act&sort=size&order=desc",
  );
  assert.equal(
    videoHref("screen/a.mp4", { prefix: "screen/", pageSize: 12 }),
    "/video?key=screen%2Fa.mp4&prefix=screen%2F&size=12",
  );
  assert.equal(
    videoHref("screen/a.mp4", { prefix: "screen/", pageSize: 24 }),
    "/video?key=screen%2Fa.mp4&prefix=screen%2F",
    "the default page size is not written down",
  );
});

test("breadcrumbs start at the bucket root", () => {
  assert.deepEqual(breadcrumbs(""), [{ label: "All videos", prefix: "" }]);
  assert.deepEqual(breadcrumbs("screen/act-1/"), [
    { label: "All videos", prefix: "" },
    { label: "screen", prefix: "screen/" },
    { label: "act-1", prefix: "screen/act-1/" },
  ]);
});

/* --------------------------------------------------------------- notice --- */

function pageModel(overrides = {}) {
  return {
    videos: [],
    folders: [],
    foldersComplete: true,
    examined: 0,
    matched: 0,
    nonVideo: 0,
    scannedPages: 1,
    hasMore: false,
    nextCursor: null,
    scanLimitReached: false,
    filtered: false,
    ...overrides,
  };
}

test("the root notice counts folders and does not call it an empty folder", () => {
  const notice = describeBrowseNotice(pageModel({ folders: [{}, {}, {}] }), { sort: "name", order: "asc" });
  assert.equal(notice, "3 folders. Open one to see its videos.");
});

test("videos and non-video objects are counted separately", () => {
  const notice = describeBrowseNotice(pageModel({ videos: [{}], nonVideo: 2 }), { sort: "name", order: "asc" });
  assert.match(notice, /^1 video\./);
  assert.match(notice, /Not shown: 2 objects that are not playable video\./);
});

test("an in-page sort is labelled as page-scoped", () => {
  const notice = describeBrowseNotice(pageModel({ videos: [{}, {}] }), { sort: "size", order: "desc" });
  assert.match(notice, /Sorted by size \(descending\) — within this page \(2 videos\) only, not across the folder\./);
});

test("a filter reports matches out of what was examined", () => {
  const notice = describeBrowseNotice(
    pageModel({ filtered: true, videos: [{}], matched: 1, examined: 3, nonVideo: 2 }),
    { sort: "name", order: "asc", q: "act" },
  );
  assert.match(notice, /Matched 1 of 3 examined objects for “act”; this page shows 1 video\./);
  assert.match(notice, /never the whole folder/);
});

test("a filter that hit the scan limit says a later object may match", () => {
  const notice = describeBrowseNotice(
    pageModel({ filtered: true, examined: MAX_SCANNED_OBJECTS, scannedPages: 5, scanLimitReached: true }),
    { sort: "name", order: "asc", q: "needle" },
  );
  assert.match(notice, /The scan stopped at that limit, so a later object may also match\./);
});

test("an unfiltered scan limit names the page count, not the filtered bound", () => {
  const notice = describeBrowseNotice(
    pageModel({ videos: [{}, {}, {}], examined: 15, scannedPages: 5, scanLimitReached: true }),
    { sort: "name", order: "asc" },
  );
  assert.match(notice, /The scan stopped after 5 listing pages \(15 objects examined\)/);
  assert.ok(!notice.includes("1,000"), "the unfiltered page did not examine 1,000 objects");
});

test("an incomplete folder list says so", () => {
  const notice = describeBrowseNotice(pageModel({ folders: [{}], foldersComplete: false }), { sort: "name", order: "asc" });
  assert.match(notice, /The folder list comes from the one listing page this request read, so more folders may exist beyond it\./);
});

test("the empty page still states a count", () => {
  assert.equal(describeBrowseNotice(pageModel(), { sort: "name", order: "asc" }), "0 videos.");
});
