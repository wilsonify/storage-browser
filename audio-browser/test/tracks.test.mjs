import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_PLAYLIST_SUMMARIES,
  MAX_SCANNED_OBJECTS,
  audioExtensionOf,
  breadcrumbs,
  browseHref,
  collectTracks,
  contentTypeFor,
  describeBrowseNotice,
  describeSortLabel,
  displayTitle,
  isPlaylistName,
  isTrackName,
  matchesFilter,
  parseBrowseParams,
  parseFilter,
  parseOrder,
  parsePageSize,
  parseSort,
  parseTrackParams,
  playlistHref,
  sortTracks,
  trackHref,
} from "../src/tracks.mjs";
import { audioObject, createMemoryS3, playlistObject } from "./helpers.mjs";

test("page size is clamped, never trusted", () => {
  assert.equal(parsePageSize(undefined), 24);
  assert.equal(parsePageSize("12"), 12);
  assert.equal(parsePageSize("1"), 6);
  assert.equal(parsePageSize("9999"), 120);
  assert.equal(parsePageSize("nonsense"), 24);
});

test("sort and order fall back to S3's own order", () => {
  assert.equal(parseSort("size"), "size");
  assert.equal(parseSort("bogus"), "name");
  assert.equal(parseSort(undefined), "name");
  assert.equal(parseOrder("desc"), "desc");
  assert.equal(parseOrder("sideways"), "asc");
});

test("a filter is trimmed and bounded", () => {
  assert.equal(parseFilter("  intro "), "intro");
  assert.equal(parseFilter(""), "");
  assert.equal(parseFilter(undefined), "");
  assert.equal(parseFilter("x".repeat(200)).length, 100);
});

test("browse parameters validate the cursor against the prefix", () => {
  const params = parseBrowseParams(new URLSearchParams("prefix=albums%2F&after=albums%2Fb.mp3&q=lofi&sort=size&order=desc"), {
    pageSize: 12,
  });
  assert.deepEqual(params, {
    prefix: "albums/",
    cursor: "albums/b.mp3",
    q: "lofi",
    sort: "size",
    order: "desc",
    pageSize: 12,
  });

  assert.throws(
    () => parseBrowseParams(new URLSearchParams("prefix=albums%2F&after=other%2Fb.mp3")),
    /outside the requested prefix/,
  );
  assert.equal(parseBrowseParams(new URLSearchParams("")).cursor, "");
});

test("track parameters carry the browse context and a key", () => {
  const params = parseTrackParams(new URLSearchParams("key=albums%2Fa.mp3&prefix=albums%2F&size=30"));
  assert.equal(params.key, "albums/a.mp3");
  assert.equal(params.prefix, "albums/");
  assert.equal(params.pageSize, 30);
  assert.throws(() => parseTrackParams(new URLSearchParams("")), /Invalid key/);
});

test("a track page inherits the browse page size unless one is asked for", () => {
  assert.equal(parseTrackParams(new URLSearchParams("key=mix%2F01.mp3"), { pageSize: 12 }).pageSize, 12);
  assert.equal(parseTrackParams(new URLSearchParams("key=mix%2F01.mp3&size=30"), { pageSize: 12 }).pageSize, 30);
  assert.equal(parseTrackParams(new URLSearchParams("key=mix%2F01.mp3")).pageSize, 24);
});

test("MP3 detection is an extension check, and only MP3 is playable", () => {
  assert.equal(audioExtensionOf("albums/01 Intro.MP3"), "mp3");
  assert.equal(audioExtensionOf("albums/no-extension"), "");
  assert.equal(audioExtensionOf("albums/trailing."), "");
  assert.equal(audioExtensionOf(".hidden"), "");
  assert.equal(audioExtensionOf(null), "");
  assert.equal(audioExtensionOf("albums.v1/01"), "", "a dot in a folder is not an extension");
  assert.equal(audioExtensionOf("albums.v1/01.mp3"), "mp3");
  assert.equal(audioExtensionOf("albums/.mp3"), "", "a hidden file is hidden in any folder");

  assert.equal(isTrackName("albums/a.mp3"), true);
  assert.equal(isTrackName("albums/a.wav"), false);
  assert.equal(isTrackName("albums/a.mp3.txt"), false);
  assert.equal(isTrackName("albums.v1/notes"), false, "a folder ending in .mp3 is still a folder");
  assert.equal(isTrackName("albums/.mp3"), false);
  assert.equal(isPlaylistName("albums/list.m3u"), true);
  assert.equal(isPlaylistName("albums/.m3u"), false);
  assert.equal(isPlaylistName("albums/list.m3u8"), false);

  assert.equal(contentTypeFor("a.mp3"), "audio/mpeg");
  assert.equal(contentTypeFor("a.wav"), null);

  assert.equal(displayTitle("01 Intro.mp3"), "01 Intro");
  assert.equal(displayTitle("nolastdot"), "nolastdot");
  assert.equal(displayTitle(".hidden"), ".hidden");
  assert.equal(displayTitle("albums.v1/01 Intro.mp3"), "01 Intro", "a dot in a folder is not an extension");
  assert.equal(displayTitle("folder.name/song"), "song");
});

test("filters are case-insensitive on the file name", () => {
  assert.equal(matchesFilter({ name: "Intro.MP3" }, "intro"), true);
  assert.equal(matchesFilter({ name: "Intro.MP3" }, "outro"), false);
  assert.equal(matchesFilter({ name: "Intro.MP3" }, ""), true);
});

test("sorting uses code-unit order for names, like S3", () => {
  const tracks = [
    { key: "albums/b.mp3", name: "b.mp3", size: 2, modified: "2024-01-02T00:00:00.000Z" },
    { key: "albums/A.mp3", name: "A.mp3", size: 3, modified: "2024-01-01T00:00:00.000Z" },
    { key: "albums/c.mp3", name: "c.mp3", size: 1, modified: "2024-01-03T00:00:00.000Z" },
  ];

  assert.deepEqual(sortTracks(tracks, "name", "asc").map((track) => track.key), [
    "albums/A.mp3",
    "albums/b.mp3",
    "albums/c.mp3",
  ]);
  assert.deepEqual(sortTracks(tracks, "size", "asc").map((track) => track.size), [1, 2, 3]);
  assert.deepEqual(sortTracks(tracks, "size", "desc").map((track) => track.size), [3, 2, 1]);
  assert.deepEqual(sortTracks(tracks, "modified", "desc").map((track) => track.name), ["c.mp3", "b.mp3", "A.mp3"]);
});

test("a page holds only MP3s and counts what it skipped", async () => {
  const memory = createMemoryS3({
    objects: [
      audioObject("albums/alpha/01.mp3", { size: 10 }),
      audioObject("albums/alpha/notes.txt", { size: 5 }),
      audioObject("albums/alpha/02.mp3", { size: 20 }),
      audioObject("albums/alpha/cover.jpg", { size: 30 }),
    ],
  });

  const page = await collectTracks({ listPage: (args) => memory.listPage(args), prefix: "albums/alpha/", q: "", pageSize: 24 });

  assert.deepEqual(page.tracks.map((track) => track.name), ["01.mp3", "02.mp3"]);
  assert.equal(page.nonAudio, 2);
  assert.equal(page.examined, 4);
  assert.equal(page.scannedPages, 1);
  assert.equal(page.hasMore, false);
  assert.equal(page.nextCursor, null);
  assert.deepEqual(page.folders, []);
  assert.equal(page.foldersComplete, true, "an untruncated listing saw the whole folder level");
});

test("folders are listed on the first page and skipped while filtering", async () => {
  const objects = [audioObject("albums/alpha/01.mp3"), audioObject("albums/beta/01.mp3")];
  const memory = createMemoryS3({ objects });

  const unfiltered = await collectTracks({ listPage: (args) => memory.listPage(args), prefix: "albums/", q: "", pageSize: 24 });
  assert.deepEqual(unfiltered.folders.map((folder) => folder.name), ["alpha", "beta"]);

  const filtered = await collectTracks({ listPage: (args) => memory.listPage(args), prefix: "albums/", q: "01", pageSize: 24 });
  assert.deepEqual(filtered.folders, []);
});

test("a page fills across listing pages, and the cursor resumes exactly after the last track", async () => {
  const objects = [];
  for (let index = 1; index <= 10; index += 1) {
    objects.push(audioObject(`mix/${String(index).padStart(2, "0")}.mp3`));
  }

  const first = await collectTracks({ listPage: (args) => createMemoryS3({ objects }).listPage(args), prefix: "mix/", pageSize: 4 });
  assert.equal(first.tracks.length, 4);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextCursor, "mix/04.mp3");

  const second = await collectTracks({
    listPage: (args) => createMemoryS3({ objects }).listPage(args),
    prefix: "mix/",
    cursor: "mix/04.mp3",
    pageSize: 4,
  });
  assert.deepEqual(second.tracks.map((track) => track.name), ["05.mp3", "06.mp3", "07.mp3", "08.mp3"]);

  const third = await collectTracks({
    listPage: (args) => createMemoryS3({ objects }).listPage(args),
    prefix: "mix/",
    cursor: "mix/08.mp3",
    pageSize: 4,
  });
  assert.deepEqual(third.tracks.map((track) => track.name), ["09.mp3", "10.mp3"]);
  assert.equal(third.hasMore, false);
});

test("a full page only offers another page when a later match exists", async () => {
  const twelve = [];
  for (let index = 1; index <= 12; index += 1) {
    twelve.push(audioObject(`mix/${String(index).padStart(2, "0")}.mp3`));
  }
  const exact = await collectTracks({
    listPage: (args) => createMemoryS3({ objects: twelve }).listPage(args),
    prefix: "mix/",
    q: "mp3",
    pageSize: 12,
  });
  assert.equal(exact.tracks.length, 12);
  assert.equal(exact.examined, 12, "no lookahead was needed when the listing ended");
  assert.equal(exact.matched, 12);
  assert.equal(exact.hasMore, false, "the twelfth match is the last object, so no next page exists");
  assert.equal(exact.nextCursor, null);

  const thirteen = [...twelve, audioObject("mix/13.mp3")];
  const more = await collectTracks({
    listPage: (args) => createMemoryS3({ objects: thirteen }).listPage(args),
    prefix: "mix/",
    q: "mp3",
    pageSize: 12,
  });
  assert.equal(more.hasMore, true, "a later match keeps the page link");
  assert.equal(more.nextCursor, "mix/12.mp3");
  assert.equal(more.examined, 13, "the lookahead that found the match is counted as examined");
  assert.equal(more.matched, 13, "the lookahead match is counted as matched even though this page shows 12");

  const unfiltered = await collectTracks({
    listPage: (args) => createMemoryS3({ objects: twelve }).listPage(args),
    prefix: "mix/",
    pageSize: 12,
  });
  assert.equal(unfiltered.hasMore, false, "an unfiltered page ending with the listing is final too");
});

test("a folder full of other files still yields tracks, and says how many pages it took", async () => {
  const objects = [];
  for (let index = 1; index <= 8; index += 1) {
    objects.push(audioObject(`mix/${String(index).padStart(2, "0")}.wav`));
  }
  objects.push(audioObject("mix/99.mp3"));

  const memory = createMemoryS3({ objects });
  const page = await collectTracks({ listPage: (args) => memory.listPage(args), prefix: "mix/", pageSize: 6 });

  assert.deepEqual(page.tracks.map((track) => track.name), ["99.mp3"]);
  assert.equal(page.nonAudio, 8);
  assert.equal(page.scannedPages, 2);
  assert.equal(page.hasMore, false);
});

test("a folder that is almost entirely other files stops at the scan bound instead of listing nothing quietly", async () => {
  const objects = [];
  for (let index = 1; index <= 30; index += 1) {
    objects.push(audioObject(`mix/${String(index).padStart(2, "0")}.wav`));
  }
  objects.push(audioObject("mix/99.mp3"));

  const memory = createMemoryS3({ objects });
  const page = await collectTracks({ listPage: (args) => memory.listPage(args), prefix: "mix/", pageSize: 6 });

  assert.deepEqual(page.tracks, []);
  assert.equal(page.scannedPages, 5);
  assert.equal(page.scanLimitReached, true);
  assert.equal(page.hasMore, true);
});

test("a filter reports matches out of what it examined, and stops at the scan bound", async () => {
  const objects = [];
  for (let index = 1; index <= 1200; index += 1) {
    objects.push(audioObject(`scan/s${String(index).padStart(4, "0")}.mp3`));
  }
  objects.push(audioObject("scan/z-needle.mp3"));

  const memory = createMemoryS3({ objects });
  const page = await collectTracks({ listPage: (args) => memory.listPage(args), prefix: "scan/", q: "needle", pageSize: 12 });

  assert.equal(page.tracks.length, 0);
  assert.equal(page.scannedPages, 5);
  assert.equal(page.examined, MAX_SCANNED_OBJECTS);
  assert.equal(page.scanLimitReached, true);
  assert.equal(page.hasMore, true, "there are more objects, so the next page must continue from the bound");
});

test("an empty folder is a page with nothing in it", async () => {
  const memory = createMemoryS3({ objects: [] });
  const page = await collectTracks({ listPage: (args) => memory.listPage(args), prefix: "empty/", pageSize: 24 });
  assert.deepEqual(page.tracks, []);
  assert.equal(page.examined, 0);
  assert.equal(page.hasMore, false);
  assert.equal(page.scanLimitReached, false);
});

test("breadcrumbs walk the prefix and never invent a level", () => {
  assert.deepEqual(breadcrumbs(""), [{ label: "All tracks", prefix: "" }]);
  assert.deepEqual(breadcrumbs("albums/"), [
    { label: "All tracks", prefix: "" },
    { label: "albums", prefix: "albums/" },
  ]);
  assert.deepEqual(breadcrumbs("albums/live/2024/"), [
    { label: "All tracks", prefix: "" },
    { label: "albums", prefix: "albums/" },
    { label: "live", prefix: "albums/live/" },
    { label: "2024", prefix: "albums/live/2024/" },
  ]);
});

test("hrefs omit defaults and keep the context", () => {
  assert.equal(browseHref({}), "/browse");
  assert.equal(browseHref({ prefix: "albums/" }), "/browse?prefix=albums%2F");
  assert.equal(
    browseHref({ prefix: "albums/", cursor: "albums/b.mp3", q: "live", sort: "size", order: "desc" }),
    "/browse?prefix=albums%2F&after=albums%2Fb.mp3&q=live&sort=size&order=desc",
  );
  assert.equal(trackHref("albums/a.mp3", { prefix: "albums/" }), "/track?key=albums%2Fa.mp3&prefix=albums%2F");
  assert.equal(
    trackHref("albums/a.mp3", { prefix: "albums/", cursor: "albums/a.mp3", q: "x", sort: "modified", order: "desc" }),
    "/track?key=albums%2Fa.mp3&prefix=albums%2F&after=albums%2Fa.mp3&q=x&sort=modified&order=desc",
  );
});

test("sort labels name the field and direction", () => {
  assert.equal(describeSortLabel("name", "asc"), "filename (ascending)");
  assert.equal(describeSortLabel("size", "desc"), "size (descending)");
  assert.equal(describeSortLabel("modified", "asc"), "modification time (ascending)");
});

test("the unfiltered notice leads with counts and the page-scoped caveats", () => {
  const notice = describeBrowseNotice(
    {
      tracks: [{}, {}],
      folders: [{ name: "alpha" }],
      examined: 4,
      nonAudio: 2,
      scannedPages: 2,
      hasMore: true,
      scanLimitReached: false,
      filtered: false,
    },
    { sort: "size", order: "desc", q: "" },
  );

  assert.match(notice, /^2 tracks, 1 folder\./);
  assert.ok(!/ascending key order/.test(notice), "the default order needs no S3 lecture");
  assert.match(notice, /took 2 listing pages/);
  assert.match(notice, /Not shown: 2 objects that are not MP3 audio/);
  assert.match(notice, /Sorted by size \(descending\) — within this page \(2 tracks\) only, not across the folder/);

  const plural = describeBrowseNotice(
    { tracks: [{}], folders: [{}, {}], examined: 3, nonAudio: 0, scannedPages: 1, scanLimitReached: false, filtered: false },
    { sort: "name", order: "asc", q: "" },
  );
  assert.match(plural, /^1 track, 2 folders\./);
});

test("an empty unfiltered page says so instead of implying a scan", () => {
  const notice = describeBrowseNotice(
    { tracks: [], folders: [], examined: 0, nonAudio: 0, scannedPages: 1, scanLimitReached: false, filtered: false },
    { sort: "name", order: "asc", q: "" },
  );

  assert.match(notice, /^0 tracks\.$/);
  assert.ok(!/Sorted by/.test(notice), "the default order is S3's order, so no sort claim is needed");
  assert.ok(!/Not shown/.test(notice));
  assert.ok(!/This folder has no MP3 files/.test(notice), "the empty state owns that message");
});

test("a folder level with no tracks but subfolders points at the folders", () => {
  const notice = describeBrowseNotice(
    { tracks: [], folders: [{}, {}, {}], examined: 4, nonAudio: 1, scannedPages: 1, scanLimitReached: false, filtered: false },
    { sort: "name", order: "asc", q: "" },
  );
  assert.match(notice, /^3 folders\. Open one to see its tracks\./);
  assert.match(notice, /Not shown: 1 object that is not MP3 audio/);
});

test("a scan-limited page admits possible omissions", () => {
  const notice = describeBrowseNotice(
    { tracks: [{}], folders: [], examined: MAX_SCANNED_OBJECTS, nonAudio: 0, scannedPages: 5, scanLimitReached: true, filtered: false },
    { sort: "name", order: "asc", q: "" },
  );
  assert.match(
    notice,
    /The scan stopped after 5 listing pages \(1,000 objects examined\), so this folder may hold MP3 tracks that are not listed here/,
  );
  assert.ok(!/The scan stopped at the 1,000 object limit/.test(notice), "the unfiltered bound is pages, not a fixed object count");

  const filtered = describeBrowseNotice(
    { tracks: [], folders: [], examined: MAX_SCANNED_OBJECTS, nonAudio: 0, scannedPages: 5, scanLimitReached: true, filtered: true },
    { sort: "name", order: "asc", q: "needle" },
  );
  assert.match(filtered, /Matched 0 of 1,000 examined objects for “needle”/);
  assert.ok(!/examined 1,000/.test(filtered), "the examined count is stated once");
  assert.match(filtered, /at most 1,000 objects from this position, never the whole folder/);
  assert.match(filtered, /subfolders are skipped while a filter is active/);
  assert.match(filtered, /It took 5 listing pages to reach this result/);
  assert.match(filtered, /The scan stopped at that limit, so a later object may also match/);
});

test("folders revealed by later listing pages are kept, once each", async () => {
  const pages = [
    {
      folders: [
        { type: "folder", prefix: "mix/a/", name: "a" },
        { type: "folder", prefix: "mix/a/", name: "a" },
      ],
      files: [{ name: "01.mp3", key: "mix/01.mp3", size: 1 }],
      isTruncated: true,
      nextCursor: "mix/01.mp3",
    },
    {
      folders: [
        { type: "folder", prefix: "mix/a/", name: "a" },
        { type: "folder", prefix: "mix/b/", name: "b" },
      ],
      files: [{ name: "99.mp3", key: "mix/99.mp3", size: 1 }],
      isTruncated: false,
      nextCursor: null,
    },
  ];
  let call = 0;

  const page = await collectTracks({ listPage: async () => pages[call++], prefix: "mix/", pageSize: 6 });

  assert.deepEqual(page.folders.map((folder) => folder.name), ["a", "b"], "no folder is dropped or duplicated");
  assert.equal(page.foldersComplete, true);
  assert.deepEqual(page.tracks.map((track) => track.name), ["01.mp3", "99.mp3"]);
});

test("a folder list cut short by a full page says it may be incomplete", async () => {
  const listing = {
    folders: [{ type: "folder", prefix: "mix/a/", name: "a" }],
    files: [{ name: "01.mp3", key: "mix/01.mp3", size: 1 }],
    isTruncated: true,
    nextCursor: "mix/01.mp3",
  };

  const page = await collectTracks({ listPage: async () => listing, prefix: "mix/", pageSize: 1 });
  assert.equal(page.hasMore, true, "the page filled before the level was exhausted");
  assert.equal(page.foldersComplete, false);

  const notice = describeBrowseNotice(page, { sort: "name", order: "asc", q: "" });
  assert.match(
    notice,
    /The folder list comes from the one listing page this request read, so more folders may exist beyond it\./,
  );
});

test("a complete folder list carries no completeness caveat", async () => {
  const objects = [audioObject("mix/a/01.mp3"), audioObject("mix/b/01.mp3")];
  const memory = createMemoryS3({ objects });
  const page = await collectTracks({ listPage: (args) => memory.listPage(args), prefix: "mix/", pageSize: 24 });
  const notice = describeBrowseNotice(page, { sort: "name", order: "asc", q: "" });

  assert.equal(page.foldersComplete, true);
  assert.deepEqual(page.folders.map((folder) => folder.name), ["a", "b"]);
  assert.ok(!/folder list comes from/.test(notice), "a complete list must not hedge");
});

test("a filtered notice that fits states the match count without a scan caveat", () => {
  const notice = describeBrowseNotice(
    { tracks: [{}], folders: [], examined: 7, nonAudio: 2, scannedPages: 1, scanLimitReached: false, filtered: true },
    { sort: "modified", order: "asc", q: "intro" },
  );
  assert.match(notice, /Matched 1 of 7 examined objects for “intro”; this page shows 1 track\./);
  assert.ok(!/stopped at that limit/.test(notice));
  assert.match(notice, /Ordered by modification time \(ascending\) within these 1 results only/);
});

test("a filtered notice counts matches beyond the page", () => {
  const notice = describeBrowseNotice(
    { tracks: new Array(12).fill({}), folders: [], examined: 13, matched: 13, nonAudio: 0, scannedPages: 1, scanLimitReached: false, filtered: true },
    { sort: "name", order: "asc", q: "mp3" },
  );
  assert.match(notice, /Matched 13 of 13 examined objects for “mp3”; this page shows 12 tracks\./);
});

test("a .m3u is a playlist, not a track or an unsupported object", async () => {
  const memory = createMemoryS3({
    objects: [
      audioObject("mix/01.mp3"),
      playlistObject("mix/LIST.M3U", "#EXTM3U\n01.mp3\n"),
      playlistObject("mix/list.m3u", "#EXTM3U\n01.mp3\n"),
      audioObject("mix/notes.txt"),
    ],
  });

  const page = await collectTracks({ listPage: (args) => memory.listPage(args), prefix: "mix/", pageSize: 24 });

  assert.deepEqual(page.tracks.map((track) => track.name), ["01.mp3"]);
  assert.deepEqual(page.playlists.map((playlist) => playlist.name), ["LIST.M3U", "list.m3u"]);
  assert.equal(page.nonAudio, 1, "playlists are excluded from the non-audio count too");
  assert.equal(page.examined, 4, "a playlist is still examined");
  assert.equal(page.playlistsDiscoveredComplete, true);
});

test("playlist discovery says when the page filled before a later playlist", async () => {
  const memory = createMemoryS3({
    objects: [audioObject("mix/01.mp3"), playlistObject("mix/later.m3u", "#EXTM3U\n01.mp3\n")],
  });

  const page = await collectTracks({ listPage: (args) => memory.listPage(args), prefix: "mix/", pageSize: 1 });

  assert.deepEqual(page.tracks.map((track) => track.name), ["01.mp3"]);
  assert.deepEqual(page.playlists, []);
  assert.equal(page.playlistsDiscoveredComplete, false);

  const notice = describeBrowseNotice(page, { sort: "name", order: "asc", q: "" });
  assert.match(notice, /Playlists were looked for only in the one listing page this request read/);
  assert.match(notice, /a playlist may exist beyond them/);
});

test("playlists are still discovered while a track filter is active", async () => {
  const memory = createMemoryS3({
    objects: [
      audioObject("mix/01 Intro.mp3"),
      audioObject("mix/02 Outro.mp3"),
      playlistObject("mix/list.m3u", "#EXTM3U\n01 Intro.mp3\n"),
    ],
  });

  const page = await collectTracks({ listPage: (args) => memory.listPage(args), prefix: "mix/", q: "intro", pageSize: 24 });

  assert.deepEqual(page.tracks.map((track) => track.name), ["01 Intro.mp3"]);
  assert.deepEqual(page.playlists.map((playlist) => playlist.name), ["list.m3u"]);
  assert.equal(page.playlistsDiscoveredComplete, true);
});

test("a playlist discovered on a later listing page is kept once", async () => {
  const pages = [
    {
      folders: [],
      files: [{ name: "01.mp3", key: "mix/01.mp3", size: 1 }],
      isTruncated: true,
      nextCursor: "mix/01.mp3",
    },
    {
      folders: [],
      files: [
        { name: "later.m3u", key: "mix/later.m3u", size: 10 },
        { name: "later.m3u", key: "mix/later.m3u", size: 10 },
      ],
      isTruncated: false,
      nextCursor: null,
    },
  ];
  let call = 0;

  const page = await collectTracks({ listPage: async () => pages[call++], prefix: "mix/", pageSize: 4 });

  assert.deepEqual(page.tracks.map((track) => track.name), ["01.mp3"]);
  assert.deepEqual(page.playlists.map((playlist) => playlist.name), ["later.m3u"]);
  assert.equal(page.playlistsDiscoveredComplete, true);
});

test("the playlist discovery count is bounded at three summary reads", () => {
  assert.equal(MAX_PLAYLIST_SUMMARIES, 3);
});

test("playlist hrefs always name the folder the key was validated against", () => {
  assert.equal(playlistHref("mix/list.m3u", { prefix: "mix/" }), "/playlist?key=mix%2Flist.m3u&prefix=mix%2F");
  assert.equal(playlistHref("list.m3u"), "/playlist?key=list.m3u&prefix=");
});

test("the notice counts playlists without implying they were played", () => {
  const notice = describeBrowseNotice(
    {
      tracks: [],
      folders: [],
      playlists: [{}],
      examined: 1,
      nonAudio: 0,
      scannedPages: 1,
      scanLimitReached: false,
      filtered: false,
      playlistsDiscoveredComplete: true,
    },
    { sort: "name", order: "asc", q: "" },
  );
  assert.match(notice, /^1 playlist\. Open a playlist to see its entries\.$/);
});
