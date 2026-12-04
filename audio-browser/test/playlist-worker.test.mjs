import test from "node:test";
import assert from "node:assert/strict";

import { MAX_PLAYLIST_BYTES } from "../src/s3.mjs";
import { trackHref } from "../src/tracks.mjs";
import { createHandler } from "../src/worker.mjs";
import { audioObject, authenticatedAs, baseEnv, call, createFakePresigner, createMemoryS3, playlistObject } from "./helpers.mjs";

const PLAYLIST_KEY = "albums/alpha/list.m3u";
const PLAYLIST_TEXT = [
  "#EXTM3U",
  "#PLAYLIST: Greatest Hits",
  "#EXTINF:83.5,Opening",
  "01 - Disc/04 - Song.mp3",
  "02 - Another.mp3",
  "notes.txt",
  "../escape.mp3",
  "01 - Disc/04 - Song.mp3",
].join("\n");

function build({ objects = [], env = baseEnv(), authenticate = authenticatedAs() } = {}) {
  const memory = createMemoryS3({ objects });
  const presigner = createFakePresigner();
  const worker = createHandler({
    createAdapter: () => memory,
    authenticate,
    presignerFactory: () => presigner,
    now: () => Date.parse("2024-05-01T12:00:00.000Z"),
  });
  return { worker, memory, presigner, env };
}

function playlistObjects() {
  return [
    audioObject("albums/alpha/01-intro.mp3"),
    audioObject("albums/alpha/02-theme.mp3"),
    audioObject("albums/alpha/01 - Disc/04 - Song.mp3", { size: 100 }),
    audioObject("albums/alpha/02 - Another.mp3", { size: 200 }),
    playlistObject(PLAYLIST_KEY, PLAYLIST_TEXT),
  ];
}

function playlistPagePath({ key = PLAYLIST_KEY, prefix = "albums/alpha/" } = {}) {
  const params = new URLSearchParams({ key, prefix });
  return `/playlist?${params}`;
}

function playPath({ key, prefix = "albums/alpha/", playlist = PLAYLIST_KEY }) {
  const params = new URLSearchParams({ key, prefix, playlist });
  return `/api/play?${params}`;
}

test("a folder page lists a playlist with its resolved entry count and never signs a URL", async () => {
  const { worker, memory, env } = build({ objects: playlistObjects() });

  const response = await call(worker, "/browse?prefix=albums%2Falpha%2F", { env });
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /id="playlists-heading">Playlists<\/h2>/);
  assert.match(html, /Greatest Hits/);
  assert.match(html, /list\.m3u · 3 entries · 2 not playable/);
  assert.match(html, /href="\/playlist\?key=albums%2Falpha%2Flist\.m3u&amp;prefix=albums%2Falpha%2F"/);
  assert.match(html, /Open playlist/);
  assert.ok(!/X-Amz-Signature/.test(html), "a folder page still stores no signed URL");
  assert.equal(memory.calls.filter((call) => call.type === "readPlaylistObject").length, 1);
  assert.equal(memory.calls.filter((call) => call.type === "headObject").length, 0, "a count never checks entry objects");
});

test("a folder whose only child is a playlist suppresses the empty-state box", async () => {
  const { worker, env } = build({
    objects: [playlistObject("solo/list.m3u", "#PLAYLIST: Solo\n01.mp3\n")],
  });

  const html = await (await call(worker, "/browse?prefix=solo%2F", { env })).text();

  assert.match(html, /Solo/);
  assert.match(html, /id="playlists-heading">Playlists<\/h2>/);
  assert.ok(!/class="empty"/.test(html), "the playlist is content, not an empty folder");
  assert.ok(!/No MP3 tracks in this folder/.test(html));
});

test("entry counts stop after three playlists and say so", async () => {
  const names = ["alpha", "bravo", "charlie", "delta"];
  const { worker, memory, env } = build({
    objects: names.map((name) => playlistObject(`many/${name}.m3u`, `#PLAYLIST: ${name}\n01.mp3\n`)),
  });

  const html = await (await call(worker, "/browse?prefix=many%2F", { env })).text();

  assert.equal(memory.calls.filter((call) => call.type === "readPlaylistObject").length, 3);
  assert.match(html, /Entry count unavailable/);
  assert.match(html, /Entry counts are loaded for the first 3 playlists on this page; open the others to see their entries\./);
  assert.match(html, /1 entry/);
});

test("one unreadable playlist does not fail the folder page", async () => {
  const { worker, env } = build({
    objects: [
      playlistObject("mix/good.m3u", "#PLAYLIST: Good\n01.mp3\n"),
      playlistObject("mix/bad.m3u", "#PLAYLIST: Bad\n01.mp3\n", { denied: true }),
    ],
  });

  const response = await call(worker, "/browse?prefix=mix%2F", { env });
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /Good/);
  assert.match(html, /Entry count unavailable/);
  assert.match(html, /Entry counts are unavailable for some playlists/);
});

test("a failed summary read does not claim the first three were all loaded", async () => {
  const names = ["alpha", "bravo", "charlie", "delta"];
  const { worker, env } = build({
    objects: names.map((name, index) =>
      playlistObject(
        `many/${name}.m3u`,
        `#PLAYLIST: ${name}\n01.mp3\n`,
        index === 0 ? { denied: true } : {},
      ),
    ),
  });

  const html = await (await call(worker, "/browse?prefix=many%2F", { env })).text();

  assert.match(
    html,
    /Entry counts are unavailable for some playlists; only the first 3 were read\./,
  );
  assert.ok(!/Entry counts are loaded for the first 3/.test(html), "a failed read must not be described as loaded");
});

test("a playlist page renders the queue in file order with duplicates and separate invalid entries", async () => {
  const { worker, env } = build({ objects: playlistObjects() });

  const response = await call(worker, playlistPagePath(), { env });
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /<title>Greatest Hits · Audio Browser<\/title>/);
  assert.match(html, /5 entries in the file · 3 queued for playback · 2 entries not playable/);
  assert.equal((html.match(/data-playlist-entry/g) || []).length, 3);
  assert.equal((html.match(/class="track-play"/g) || []).length, 3);
  assert.equal((html.match(/hidden aria-pressed="false"/g) || []).length, 3);
  assert.match(html, /data-play-key="albums\/alpha\/01 - Disc\/04 - Song\.mp3"/);
  assert.match(html, /data-play-key="albums\/alpha\/02 - Another\.mp3"/);
  assert.match(html, /data-playlist-key="albums\/alpha\/list\.m3u"/);
  assert.match(html, /data-play-prefix="albums\/alpha\/"/);
  assert.match(html, /2 entries not playable/);
  assert.match(html, /notes\.txt/);
  assert.match(html, /\.\.\/escape\.mp3/);
  assert.match(html, /Play playlist/);
  assert.match(html, /id="now-playing"/);
  assert.equal((html.match(/<audio/g) || []).length, 1);
  assert.ok(!/X-Amz-Signature/.test(html), "the page stores no signed URL");

  // Duplicates keep both positions; invalid entries are not numbered rows.
  const positions = [...html.matchAll(/<span class="track-index" aria-hidden="true">(\d+)<\/span>/g)].map((match) => match[1]);
  assert.deepEqual(positions, ["1", "2", "3"]);
});

test("every playlist queue row remains a track link when JavaScript is absent", async () => {
  const { worker, env } = build({ objects: playlistObjects() });
  const html = await (await call(worker, playlistPagePath(), { env })).text();

  assert.match(
    html,
    /href="\/track\?key=albums%2Falpha%2F01\+-\+Disc%2F04\+-\+Song\.mp3&amp;prefix=albums%2Falpha%2F01\+-\+Disc%2F"/,
  );
  assert.match(html, /href="\/track\?key=albums%2Falpha%2F02\+-\+Another\.mp3&amp;prefix=albums%2Falpha%2F"/);
  assert.match(html, /Back to the folder/);
});

test("playlist-derived names, titles, paths and keys are escaped in their own contexts", async () => {
  const evilName = '"><script>alert(1)</script>';
  const evilTitle = '"><img src=x onerror=alert(2)>';
  const evilPath = "<script>alert(3)</script>.mp3";
  const objects = [
    playlistObject(
      "evil/list.m3u",
      [`#PLAYLIST: ${evilName}`, `#EXTINF:1,${evilTitle}`, "safe.mp3", evilPath].join("\n"),
    ),
    audioObject("evil/safe.mp3"),
    audioObject(`evil/${evilPath}`),
  ];
  const { worker, env } = build({ objects });

  const html = await (await call(worker, playlistPagePath({ key: "evil/list.m3u", prefix: "evil/" }), { env })).text();

  assert.match(html, /&quot;&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&quot;&gt;&lt;img src=x onerror=alert\(2\)&gt;/);
  assert.match(html, /&lt;script&gt;alert\(3\)&lt;\/script&gt;/);
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.ok(!html.includes("<img src=x onerror=alert(2)>"));
  assert.ok(!html.includes("<script>alert(3)</script>"));
  assert.equal((html.match(/<script/g) || []).length, 2, "only the application's own module scripts are script elements");
  assert.match(html, /<script type="module" src="\/player\.js"><\/script>/);
  assert.match(html, /<script type="module" src="\/playlist\.js"><\/script>/);
});

test("a literal percent in a playlist path survives the Worker-to-S3 round trip", async () => {
  const objects = [
    playlistObject("mix/list.m3u", "#EXTM3U\n100% Pure.mp3\n"),
    audioObject("mix/100% Pure.mp3"),
  ];
  const { worker, presigner, env } = build({ objects });

  const html = await (
    await call(worker, playlistPagePath({ key: "mix/list.m3u", prefix: "mix/" }), { env })
  ).text();
  assert.match(html, /data-play-key="mix\/100% Pure\.mp3"/);
  assert.match(html, /100%25/, "the track link encodes the literal percent once");

  const response = await call(worker, playPath({ key: "mix/100% Pure.mp3", prefix: "mix/", playlist: "mix/list.m3u" }), { env });
  assert.equal(response.status, 200);
  assert.equal(presigner.calls.at(-1).key, "mix/100% Pure.mp3", "the signed key is the literal path, never decoded");
});

test("playlist mode authorizes a nested entry that the direct-child contract cannot", async () => {
  const entry = "albums/alpha/01 - Disc/04 - Song.mp3";
  const { worker, presigner, memory, env } = build({ objects: playlistObjects() });

  const direct = await call(worker, `/api/play?key=${encodeURIComponent(entry)}&prefix=albums%2Falpha%2F`, { env });
  assert.equal(direct.status, 400, "the unchanged contract still refuses a nested key without a playlist");

  const response = await call(worker, playPath({ key: entry }), { env });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(typeof body.url, "string");
  assert.equal(presigner.calls.at(-1).key, entry);
  assert.equal(presigner.calls.at(-1).responseContentType, "audio/mpeg");
  assert.ok(!JSON.stringify(body).includes("notes.txt"));
  assert.equal(memory.calls.filter((call) => call.type === "headObject").length, 0, "membership is text, not a HEAD per entry");
});

test("playlist mode refuses a track that is not an exact entry", async () => {
  const { worker, presigner, env } = build({ objects: playlistObjects() });

  for (const key of [
    "albums/alpha/01-intro.mp3",
    "albums/alpha/02-theme.mp3",
    "albums/alpha/03 - Missing.mp3",
    "albums/beta/secret.mp3",
  ]) {
    const response = await call(worker, playPath({ key }), { env });
    assert.equal(response.status, 400, key);
    assert.match((await response.json()).error, /not an entry in this playlist/);
  }
  assert.equal(presigner.calls.length, 0, "a refused membership mints no URL");
});

test("playlist mode validates the playlist key before reading it", async () => {
  const { worker, memory, presigner, env } = build({ objects: playlistObjects() });

  for (const playlist of [
    "albums/alpha/list.mp3",
    "albums/alpha/list.m3u8",
    "albums/alpha/nested/list.m3u",
    "/albums/alpha/list.m3u",
    "albums/alpha/../list.m3u",
  ]) {
    const response = await call(worker, playPath({ key: "albums/alpha/01-intro.mp3", playlist }), { env });
    assert.equal(response.status, 400, playlist);
    assert.ok(!presigner.calls.length, "a rejected playlist mints no URL");
  }
  assert.equal(memory.calls.filter((call) => call.type === "readPlaylistObject").length, 0);
});

test("playlist mode maps a missing, malformed or changed playlist to JSON 400 without a URL", async () => {
  const playlist = playlistObject(PLAYLIST_KEY, PLAYLIST_TEXT);
  const { worker, presigner, env } = build({
    objects: [playlist, audioObject("albums/alpha/01 - Disc/04 - Song.mp3")],
  });

  const missing = await call(worker, playPath({ key: "albums/alpha/01-intro.mp3", playlist: "albums/alpha/missing.m3u" }), { env });
  assert.equal(missing.status, 400);
  assert.match((await missing.json()).error, /no longer available/);

  playlist.text = "#EXTM3U\nother.mp3\n";
  const changed = await call(worker, playPath({ key: "albums/alpha/01 - Disc/04 - Song.mp3" }), { env });
  assert.equal(changed.status, 400);
  assert.match((await changed.json()).error, /not an entry in this playlist/);

  assert.equal(presigner.calls.length, 0);
});

test("playlist mode maps HLS, a NUL and invalid UTF-8 to JSON 400", async () => {
  const objects = [
    playlistObject("bad/hls.m3u", "#EXTM3U\n#EXT-X-VERSION:3\n01.mp3\n"),
    playlistObject("bad/nul.m3u", "#EXTM3U\n01.mp3\0\n"),
    playlistObject("bad/utf8.m3u", "", { bytes: new Uint8Array([0xff, 0xfe]) }),
    audioObject("bad/01.mp3"),
  ];
  const { worker, presigner, env } = build({ objects });

  for (const [playlist, pattern] of [
    ["bad/hls.m3u", /HLS/],
    ["bad/nul.m3u", /NUL/],
    ["bad/utf8.m3u", /UTF-8/],
  ]) {
    const response = await call(worker, playPath({ key: "bad/01.mp3", prefix: "bad/", playlist }), { env });
    assert.equal(response.status, 400, playlist);
    assert.match((await response.json()).error, pattern);
  }
  assert.equal(presigner.calls.length, 0);
});

test("playlist mode maps an oversized playlist to JSON 400", async () => {
  const { worker, presigner, env } = build({
    objects: [
      playlistObject("big/list.m3u", "x".repeat(MAX_PLAYLIST_BYTES + 1)),
      audioObject("big/01.mp3"),
    ],
  });

  const response = await call(worker, playPath({ key: "big/01.mp3", prefix: "big/", playlist: "big/list.m3u" }), { env });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /limited to/);
  assert.equal(presigner.calls.length, 0);
});

test("the playlist page validates its own query before any storage call", async () => {
  const { worker, memory, env } = build({ objects: playlistObjects() });

  for (const path of [
    "/playlist",
    "/playlist?key=albums%2Falpha%2Flist.m3u",
    "/playlist?prefix=albums%2Falpha%2F",
    "/playlist?key=albums%2Falpha%2Flist.mp3&prefix=albums%2Falpha%2F",
    "/playlist?key=albums%2Falpha%2Fnested%2Flist.m3u&prefix=albums%2Falpha%2F",
    "/playlist?key=%2Falbums%2Falpha%2Flist.m3u&prefix=albums%2Falpha%2F",
    "/playlist?key=albums%2F..%2Flist.m3u&prefix=albums%2Falpha%2F",
  ]) {
    const response = await call(worker, path, { env });
    assert.equal(response.status, 400, path);
    const html = await response.text();
    assert.match(html, /Invalid playlist request/);
  }

  assert.equal(memory.calls.length, 0, "invalid parameters never construct or use an adapter");
});

test("the playlist page distinguishes missing, denied, oversized and unreadable playlists", async () => {
  const objects = [
    playlistObject("err/good.m3u", "#EXTM3U\n01.mp3\n"),
    playlistObject("err/denied.m3u", "#EXTM3U\n01.mp3\n", { denied: true }),
    playlistObject("err/big.m3u", "x".repeat(MAX_PLAYLIST_BYTES + 1)),
    playlistObject("err/hls.m3u", "#EXTM3U\n#EXT-X-VERSION:3\n01.mp3\n"),
    playlistObject("err/utf8.m3u", "", { bytes: new Uint8Array([0xff, 0xfe]) }),
    audioObject("err/01.mp3"),
  ];
  const { worker, env } = build({ objects });

  const missing = await call(worker, playlistPagePath({ key: "err/missing.m3u", prefix: "err/" }), { env });
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /Playlist not found/);

  const denied = await call(worker, playlistPagePath({ key: "err/denied.m3u", prefix: "err/" }), { env });
  assert.equal(denied.status, 403);
  assert.match(await denied.text(), /not accessible/);

  const tooLarge = await call(worker, playlistPagePath({ key: "err/big.m3u", prefix: "err/" }), { env });
  assert.equal(tooLarge.status, 413);
  assert.match(await tooLarge.text(), /too large/);

  const hls = await call(worker, playlistPagePath({ key: "err/hls.m3u", prefix: "err/" }), { env });
  assert.equal(hls.status, 400);
  assert.match(await hls.text(), /HLS/);

  const utf8 = await call(worker, playlistPagePath({ key: "err/utf8.m3u", prefix: "err/" }), { env });
  assert.equal(utf8.status, 400);
  assert.match(await utf8.text(), /UTF-8/);
});

test("an empty playlist is a page with an explicit empty state and no player", async () => {
  const { worker, env } = build({ objects: [playlistObject("empty/list.m3u", "")] });

  const response = await call(worker, playlistPagePath({ key: "empty/list.m3u", prefix: "empty/" }), { env });
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /0 entries in the file · 0 queued for playback · 0 entries not playable/);
  assert.match(html, /This playlist has no entries\./);
  assert.ok(!/id="now-playing"/.test(html));
  assert.ok(!/data-play-playlist/.test(html));
});

test("an all-invalid playlist lists the reasons and offers no play control", async () => {
  const { worker, env } = build({
    objects: [playlistObject("invalid/list.m3u", "notes.txt\n../escape.mp3\nhttps://example.com/a.mp3\n")],
  });

  const response = await call(worker, playlistPagePath({ key: "invalid/list.m3u", prefix: "invalid/" }), { env });
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /3 entries in the file · 0 queued for playback · 3 entries not playable/);
  assert.match(html, /No entry in this playlist can be played\./);
  assert.match(html, /3 entries not playable/);
  assert.match(html, /notes\.txt/);
  assert.match(html, /external path/);
  assert.ok(!/id="now-playing"/.test(html));
  assert.ok(!/data-play-playlist/.test(html));
  // Copy all paths keeps the whole file in order, unplayable entries included.
  assert.ok(
    html.includes(
      'data-copy-paths="[&quot;notes.txt&quot;,&quot;../escape.mp3&quot;,&quot;https://example.com/a.mp3&quot;]"',
    ),
    "copy-all includes every source line, not just the queue",
  );
});

test("a valid entry whose object is missing is still queued, and playing it mints a URL without a HEAD", async () => {
  const { worker, memory, presigner, env } = build({
    objects: [playlistObject("missing/list.m3u", "#EXTM3U\n01 - Gone.mp3\n")],
  });

  const html = await (
    await call(worker, playlistPagePath({ key: "missing/list.m3u", prefix: "missing/" }), { env })
  ).text();
  assert.match(html, /1 entry in the file · 1 queued for playback · 0 entries not playable/);
  assert.match(html, /data-play-key="missing\/01 - Gone\.mp3"/);
  assert.equal(memory.calls.filter((call) => call.type === "headObject").length, 0);

  const response = await call(
    worker,
    playPath({ key: "missing/01 - Gone.mp3", prefix: "missing/", playlist: "missing/list.m3u" }),
    { env },
  );
  assert.equal(response.status, 200, "S3 is asked only when the object plays");
  assert.equal(presigner.calls.at(-1).key, "missing/01 - Gone.mp3");
  assert.equal(memory.calls.filter((call) => call.type === "headObject").length, 0);
});

test("a playlist page and its queue carry the no-store, no-referrer and nosniff headers", async () => {
  const { worker, env } = build({ objects: playlistObjects() });

  for (const method of ["GET", "HEAD"]) {
    const response = await call(worker, playlistPagePath(), { env, method });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.match(response.headers.get("content-type"), /^text\/html/);
  }
});

test("the playlist page is authenticated and GET/HEAD-only before storage", async () => {
  const unauthenticated = build({
    objects: playlistObjects(),
    authenticate: async () => ({ ok: false, status: 401 }),
  });
  const unauthorized = await call(unauthenticated.worker, playlistPagePath(), { env: unauthenticated.env });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthenticated.memory.calls.length, 0);

  const { worker, env } = build({ objects: playlistObjects() });
  const post = await call(worker, playlistPagePath(), { env, method: "POST" });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET, HEAD");
});

test("bucket-root entries resolve against the configured namespace and play by exact membership", async () => {
  const key = "music/Beatles, The/1964 - A Hard Day's Night/01 - A Hard Day's Night.mp3";
  const text = [
    "#PLAYLIST: Root",
    `/music/${key.slice("music/".length)}`,
    "local.mp3",
    "/elsewhere/skip.mp3",
  ].join("\n");
  const objects = [
    playlistObject("playlists/root.m3u", text),
    audioObject(key),
    audioObject("playlists/local.mp3"),
  ];
  const { worker, presigner, env } = build({ objects });

  const html = await (
    await call(worker, playlistPagePath({ key: "playlists/root.m3u", prefix: "playlists/" }), { env })
  ).text();

  assert.match(html, /3 entries in the file · 2 queued for playback · 1 entry not playable/);
  assert.ok(html.includes('<code class="playlist-entry-key">music/Beatles, The/1964 - A Hard Day&#39;s Night/01 - A Hard Day&#39;s Night.mp3</code>'));
  assert.match(html, /data-play-key="music\/Beatles, The\/1964 - A Hard Day&#39;s Night\/01 - A Hard Day&#39;s Night\.mp3"/);
  assert.match(html, /outside the permitted playlist root \(music\/\)/);
  assert.match(html, /href="\/download-playlist\?key=playlists%2Froot\.m3u&amp;prefix=playlists%2F"/);
  assert.ok(!/X-Amz-Signature/.test(html), "the page stores no signed URL, not even for the download");

  // A bucket-root entry links to its own folder, not to the playlist's folder.
  const rootTrackHref = trackHref(key, { prefix: "music/Beatles, The/1964 - A Hard Day's Night/" })
    .replaceAll("&", "&amp;");
  assert.ok(html.includes(`href="${rootTrackHref}"`), "the root entry keeps a music/ track link");

  const response = await call(worker, playPath({ key, prefix: "playlists/", playlist: "playlists/root.m3u" }), { env });
  assert.equal(response.status, 200);
  assert.equal(presigner.calls.at(-1).key, key);

  const notAMember = await call(
    worker,
    playPath({ key: "music/Elsewhere/02.mp3", prefix: "playlists/", playlist: "playlists/root.m3u" }),
    { env },
  );
  assert.equal(notAMember.status, 400);
  assert.match((await notAMember.json()).error, /not an entry in this playlist/);
});

test("a tighter PLAYLIST_ROOT_PREFIX makes the same entry invalid on the page and in the signer", async () => {
  const env = baseEnv({ PLAYLIST_ROOT_PREFIX: "library/" });
  const text = "#EXTM3U\n/music/Artist/01.mp3\n";
  const { worker, presigner } = build({
    objects: [playlistObject("playlists/tight.m3u", text), audioObject("music/Artist/01.mp3")],
    env,
  });

  const html = await (
    await call(worker, playlistPagePath({ key: "playlists/tight.m3u", prefix: "playlists/" }), { env })
  ).text();
  assert.match(html, /outside the permitted playlist root \(library\/\)/);
  assert.match(html, /0 queued for playback/);

  const response = await call(
    worker,
    playPath({ key: "music/Artist/01.mp3", prefix: "playlists/", playlist: "playlists/tight.m3u" }),
    { env },
  );
  assert.equal(response.status, 400);
  assert.equal(presigner.calls.length, 0);
});

test("an empty PLAYLIST_ROOT_PREFIX disables root entries but keeps relative ones", async () => {
  const env = baseEnv({ PLAYLIST_ROOT_PREFIX: "" });
  const { worker } = build({
    objects: [
      playlistObject("playlists/none.m3u", "#EXTM3U\n/music/Artist/01.mp3\nlocal.mp3\n"),
      audioObject("music/Artist/01.mp3"),
      audioObject("playlists/local.mp3"),
    ],
    env,
  });

  const html = await (
    await call(worker, playlistPagePath({ key: "playlists/none.m3u", prefix: "playlists/" }), { env })
  ).text();
  assert.match(html, /bucket-root entries are disabled/);
  assert.match(html, /1 queued for playback/);
});

test("a malformed PLAYLIST_ROOT_PREFIX fails closed instead of being normalized", async () => {
  for (const value of ["/music", "music", "music/../", "music\\"]) {
    const env = baseEnv({ PLAYLIST_ROOT_PREFIX: value });
    const { worker } = build({ objects: playlistObjects(), env });

    const browse = await call(worker, "/browse", { env });
    assert.equal(browse.status, 503, value);
    assert.match(await browse.text(), /playlist root is misconfigured/);

    const playlist = await call(worker, playlistPagePath(), { env });
    assert.equal(playlist.status, 503, value);

    const play = await call(worker, playPath({ key: "albums/alpha/01-intro.mp3" }), { env });
    assert.equal(play.status, 503, value);
    assert.match((await play.json()).error, /misconfigured/);
  }
});

test("the playlist download returns the original bytes as an attachment", async () => {
  const text = "#EXTM3U\r\n#PLAYLIST: Bytes\r\n/music/Artist/01.mp3\r\n";
  const { worker, memory, env } = build({
    objects: [playlistObject("playlists/bytes.m3u", text), audioObject("music/Artist/01.mp3")],
  });

  const response = await call(worker, "/download-playlist?key=playlists%2Fbytes.m3u&prefix=playlists%2F", { env });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-disposition"), /^attachment; filename="bytes\.m3u"/);
  assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new TextEncoder().encode(text));
  assert.equal(memory.calls.filter((call) => call.type === "readPlaylistObject").length, 1);
  assert.equal(memory.calls.filter((call) => call.type === "headObject").length, 0, "the download never HEADs the playlist");
});

test("the playlist download validates its key like the page and needs authentication", async () => {
  const { worker, memory, env } = build({ objects: playlistObjects() });

  for (const path of [
    "/download-playlist",
    "/download-playlist?key=albums%2Falpha%2Flist.m3u",
    "/download-playlist?key=albums%2Falpha%2Flist.mp3&prefix=albums%2Falpha%2F",
    "/download-playlist?key=albums%2Falpha%2Fnested%2Flist.m3u&prefix=albums%2Falpha%2F",
  ]) {
    const response = await call(worker, path, { env });
    assert.equal(response.status, 400, path);
  }

  const missing = await call(worker, "/download-playlist?key=albums%2Falpha%2Fmissing.m3u&prefix=albums%2Falpha%2F", { env });
  assert.equal(missing.status, 404);

  const unauthenticated = build({ objects: playlistObjects(), authenticate: async () => ({ ok: false, status: 401 }) });
  const denied = await call(unauthenticated.worker, "/download-playlist?key=albums%2Falpha%2Flist.m3u&prefix=albums%2Falpha%2F", {
    env: unauthenticated.env,
  });
  assert.equal(denied.status, 401);
  assert.equal(unauthenticated.memory.calls.length, 0);

  assert.equal(memory.calls.filter((call) => call.type === "headObject").length, 0);
});

test("the direct-child API contract is unchanged when playlist is absent or empty", async () => {
  const { worker, memory, presigner, env } = build({ objects: playlistObjects() });

  for (const path of [
    "/api/play?key=albums%2Falpha%2F01-intro.mp3&prefix=albums%2Falpha%2F",
    "/api/play?key=albums%2Falpha%2F01-intro.mp3&prefix=albums%2Falpha%2F&playlist=",
  ]) {
    const response = await call(worker, path, { env });
    assert.equal(response.status, 200);
    assert.equal(presigner.calls.at(-1).key, "albums/alpha/01-intro.mp3");
  }
  assert.equal(memory.calls.filter((call) => call.type === "readPlaylistObject").length, 0);

  const nested = await call(worker, "/api/play?key=albums%2Falpha%2F01%20-%20Disc%2F04%20-%20Song.mp3&prefix=albums%2Falpha%2F", { env });
  assert.equal(nested.status, 400);
  assert.match((await nested.json()).error, /not inside the requested folder/);
});
