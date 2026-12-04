import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_PLAYLIST_ROOT_PREFIX,
  MAX_PLAYLIST_ENTRIES,
  PlaylistEncodingError,
  PlaylistError,
  PlaylistRootPrefixError,
  decodePlaylistBytes,
  formatDuration,
  parsePlaylist,
  parsePlaylistRootPrefix,
  resolveEntryPath,
  resolvePlaylist,
} from "../src/m3u.mjs";

const PLAYLIST_KEY = "album/08 - greatest hits/list.m3u";
const FOLDER = "album/08 - greatest hits/";

function parse(text, options) {
  return parsePlaylist(text, options);
}

function resolved(playlistKey, rawPath) {
  return resolveEntryPath(playlistKey, rawPath);
}

test("decodePlaylistBytes accepts strict UTF-8 and strips only a leading BOM", () => {
  const bytes = new TextEncoder().encode("\uFEFF#EXTM3U\n01 - Café.mp3\n");
  assert.equal(decodePlaylistBytes(bytes), "#EXTM3U\n01 - Café.mp3\n");

  assert.throws(() => decodePlaylistBytes(new Uint8Array([0xff, 0xfe, 0x00])), PlaylistEncodingError);
  assert.throws(() => decodePlaylistBytes(new TextEncoder().encode("a\0b")), PlaylistError);
});

test("parsePlaylist treats CRLF, LF and CR identically", () => {
  const lines = ["#EXTM3U", "#PLAYLIST: Road", "#EXTINF:12,One", "01.mp3", "", "02.mp3"];
  const expected = parse(lines.join("\n"));
  assert.deepEqual(parse(lines.join("\r\n")), expected);
  assert.deepEqual(parse(lines.join("\r")), expected);
  assert.equal(expected.name, "Road");
  assert.equal(expected.sourceCount, 2);
  assert.equal(expected.entries[0].title, "One");
  assert.equal(expected.entries[1].title, "");
});

test("parsePlaylist ignores whitespace-only lines and unknown comments", () => {
  const result = parse("#EXTM3U\n   \n# a comment\n\t\n#EXTINF:1,One\n01.mp3\n#UNKNOWN:value\n\n");
  assert.equal(result.sourceCount, 1);
  assert.equal(result.entries[0].path, "01.mp3");
  assert.equal(result.entries[0].title, "One");
});

test("parsePlaylist preserves path whitespace exactly", () => {
  const result = parse("#EXTM3U\n 01 - Leading.mp3\ntrailing name.mp3 \n");
  assert.equal(result.entries[0].path, " 01 - Leading.mp3");
  assert.equal(result.entries[1].path, "trailing name.mp3 ");
});

test("parsePlaylist never decodes a literal percent escape", () => {
  const result = parse("#EXTM3U\n100% Pure.mp3\nencoded%20name.mp3\n");
  assert.equal(result.entries[0].path, "100% Pure.mp3");
  assert.equal(result.entries[1].path, "encoded%20name.mp3");
});

test("parsePlaylist reads a #PLAYLIST name and falls back when it is empty", () => {
  assert.equal(parse("#PLAYLIST: Greatest Hits\n01.mp3\n").name, "Greatest Hits");
  assert.equal(parse("#PLAYLIST:   \n01.mp3\n", { fallbackName: "list" }).name, "list");
  assert.equal(parse("01.mp3\n", { fallbackName: "list" }).name, "list");
});

test("long playlist names and titles are preserved, not silently truncated", () => {
  const long = "x".repeat(1200);
  const result = parse(`#PLAYLIST: ${long}\n#EXTINF:1,${long}\n01.mp3\n`);
  assert.equal(result.name, long);
  assert.equal(result.entries[0].title, long);
});

test("parsePlaylist rejects any HLS tag in the file", () => {
  assert.throws(() => parse("#EXTM3U\n#EXT-X-VERSION:3\n01.mp3\n"), PlaylistError);
  assert.throws(() => parse("#EXTM3U\n01.mp3\n#EXT-X-ENDLIST\n"), PlaylistError);
  assert.throws(() => parse("#EXT-X-STREAM-INF:BANDWIDTH=128000\n01.mp3\n"), PlaylistError);
});

test("parsePlaylist rejects a NUL byte in text", () => {
  assert.throws(() => parse("#EXTM3U\n01.mp3\0\n"), PlaylistError);
});

test("parsePlaylist supports paths without EXTINF and ignores orphaned metadata", () => {
  const result = parse("#EXTM3U\n01.mp3\n#EXTINF:9,Orphaned at the end\n");
  assert.equal(result.sourceCount, 1);
  assert.equal(result.entries[0].duration, null);
  assert.equal(result.entries[0].title, "");
});

test("parsePlaylist applies repeated metadata last-wins and resets after each path", () => {
  const result = parse(
    "#EXTINF:1,First\n#EXTINF:2,Second\n01.mp3\n#EXTINF:3,Third\n02.mp3\n",
  );
  assert.equal(result.entries[0].title, "Second");
  assert.equal(result.entries[0].duration, 2);
  assert.equal(result.entries[1].title, "Third");
  assert.equal(result.entries[1].duration, 3);
});

test("parsePlaylist treats empty and malformed EXTINF as unknown metadata, not a failure", () => {
  const result = parse(
    "#EXTINF:\n01.mp3\n#EXTINF:12\n02.mp3\n#EXTINF:not-a-number,Title\n03.mp3\n#EXTINF:1.5,Fractional\n04.mp3\n",
  );
  assert.deepEqual(
    result.entries.map((entry) => [entry.duration, entry.title]),
    [
      [null, ""],
      [12, ""],
      [null, "Title"],
      [1.5, "Fractional"],
    ],
  );
});

test("parsePlaylist keeps order and duplicates", () => {
  const result = parse("a.mp3\nb.mp3\na.mp3\n");
  assert.deepEqual(result.entries.map((entry) => entry.path), ["a.mp3", "b.mp3", "a.mp3"]);
  assert.equal(result.sourceCount, 3);
});

test("parsePlaylist accepts exactly 500 entries and rejects 501", () => {
  const atLimit = Array.from({ length: MAX_PLAYLIST_ENTRIES }, (_, index) => `${index}.mp3`).join("\n");
  assert.equal(parse(atLimit).sourceCount, MAX_PLAYLIST_ENTRIES);
  assert.throws(() => parse(`${atLimit}\n500.mp3\n`), PlaylistError);
});

test("parsePlaylist keeps HTML-looking titles and paths as literal text", () => {
  const result = parse('#EXTINF:1,<img src=x onerror="alert(1)">\n<script>.mp3\n');
  assert.equal(result.entries[0].title, '<img src=x onerror="alert(1)">');
  assert.equal(result.entries[0].path, "<script>.mp3");
});

test("resolveEntryPath resolves a nested relative path against the playlist folder", () => {
  assert.deepEqual(resolved(PLAYLIST_KEY, "01 - Disc/04 - Song.mp3"), {
    valid: true,
    key: `${FOLDER}01 - Disc/04 - Song.mp3`,
  });
});

test("resolveEntryPath drops leading ./ and treats backslashes as separators", () => {
  assert.deepEqual(resolved(PLAYLIST_KEY, "./01.mp3"), { valid: true, key: `${FOLDER}01.mp3` });
  assert.deepEqual(resolved(PLAYLIST_KEY, ".\\01.mp3"), { valid: true, key: `${FOLDER}01.mp3` });
  assert.deepEqual(resolved(PLAYLIST_KEY, "Disc\\01.mp3"), { valid: true, key: `${FOLDER}Disc/01.mp3` });
  assert.deepEqual(resolved(PLAYLIST_KEY, "././Disc/01.mp3"), { valid: true, key: `${FOLDER}Disc/01.mp3` });
  assert.deepEqual(resolved(PLAYLIST_KEY, "./Disc/Track: Live.mp3"), {
    valid: true,
    key: `${FOLDER}Disc/Track: Live.mp3`,
  });
});

test("resolveEntryPath preserves literal whitespace and percent signs in the key", () => {
  assert.deepEqual(resolved(PLAYLIST_KEY, " 01 - Leading.mp3"), {
    valid: true,
    key: `${FOLDER} 01 - Leading.mp3`,
  });
  assert.deepEqual(resolved(PLAYLIST_KEY, "100% Pure.mp3"), {
    valid: true,
    key: `${FOLDER}100% Pure.mp3`,
  });
  assert.deepEqual(resolved(PLAYLIST_KEY, "encoded%20name.mp3"), {
    valid: true,
    key: `${FOLDER}encoded%20name.mp3`,
  });
});

test("resolveEntryPath rejects absolute, UNC, drive and scheme shapes", () => {
  for (const path of [
    "/etc/passwd.mp3",
    "//server/share/file.mp3",
    "\\\\server\\share\\file.mp3",
    "\\server\\share.mp3",
    "C:\\music.mp3",
    "C:/music.mp3",
    "C:music.mp3",
    "c:music.mp3",
    "https://example.com/song.mp3",
    "http://example.com/song.mp3",
    "file:///music.mp3",
    "s3://bucket/song.mp3",
    "ssh://host/song.mp3",
    "mailto:someone@example.com.mp3",
    "magnet:?xt=urn:btih:abc.mp3",
    "custom:track.mp3",
    "Track: Live.mp3",
    "./C:music.mp3",
    ".\\C:music.mp3",
    "./javascript:alert.mp3",
    "./Track: Live.mp3",
  ]) {
    assert.equal(resolved(PLAYLIST_KEY, path).valid, false, path);
  }
});

test("resolveEntryPath rejects traversal, encoded traversal and encoded absolutes", () => {
  for (const path of [
    "..",
    "../secret.mp3",
    "Disc/../../secret.mp3",
    "Disc/../secret.mp3",
    "%2e%2e/secret.mp3",
    "%2E%2E%2Fsecret.mp3",
    "..%2fsecret.mp3",
    ".%2e/secret.mp3",
    "%252e%252e%252fsecret.mp3",
    "%2Fetc/passwd.mp3",
    "%5Cserver%5Cshare.mp3",
    "%43%3A%5Cmusic.mp3",
    "custom%3Atrack.mp3",
    "https%3A%2F%2Fexample.com%2Fa.mp3",
    "%00.mp3",
  ]) {
    assert.equal(resolved(PLAYLIST_KEY, path).valid, false, path);
  }
});

test("resolveEntryPath rejects empty, dot and empty segments", () => {
  for (const path of ["", ".", "..", "Disc//01.mp3", "Disc/./01.mp3", "Disc/", "Disc//"]) {
    assert.equal(resolved(PLAYLIST_KEY, path).valid, false, path);
  }
});

test("resolveEntryPath rejects control characters", () => {
  for (const path of ["a\u0001b.mp3", "a\tb.mp3", "a\u007fb.mp3"]) {
    assert.equal(resolved(PLAYLIST_KEY, path).valid, false);
  }
});

test("resolveEntryPath accepts case-insensitive MP3 names and rejects other extensions", () => {
  assert.equal(resolved(PLAYLIST_KEY, "01.MP3").valid, true);
  for (const path of ["01.wav", "01.flac", "01.m4a", "01.m3u8", "01", "01.mp3.txt", ".mp3", "Disc/.mp3"]) {
    assert.equal(resolved(PLAYLIST_KEY, path).valid, false, path);
  }
  assert.equal(resolved(PLAYLIST_KEY, "Disc/01.MP3").valid, true);
});

test("resolveEntryPath enforces the 1,024-byte resolved key limit", () => {
  const pathLength = 1024 - FOLDER.length - ".mp3".length;
  const exact = `${"a".repeat(pathLength)}.mp3`;
  assert.equal(new TextEncoder().encode(`${FOLDER}${exact}`).length, 1024);
  assert.equal(resolved(PLAYLIST_KEY, exact).valid, true);

  const tooLong = `${"a".repeat(pathLength + 1)}.mp3`;
  assert.deepEqual(resolved(PLAYLIST_KEY, tooLong), { valid: false, reason: "object key is too long" });
});

test("resolvePlaylist keeps invalid entries separate and falls titles back to the filename", () => {
  const playlist = resolvePlaylist({
    playlistKey: PLAYLIST_KEY,
    fallbackName: "list",
    text: [
      "#EXTM3U",
      "#PLAYLIST: Greatest Hits",
      "#EXTINF:83.5,Opening",
      "01 - Disc/04 - Song.mp3",
      "notes.txt",
      "../escape.mp3",
      "02 - Another.mp3",
      "01 - Disc/04 - Song.mp3",
    ].join("\n"),
  });

  assert.equal(playlist.name, "Greatest Hits");
  assert.equal(playlist.folder, FOLDER);
  assert.equal(playlist.sourceCount, 5);
  assert.equal(playlist.valid.length, 3);
  assert.equal(playlist.invalid.length, 2);
  assert.deepEqual(
    playlist.valid.map((entry) => entry.key),
    [`${FOLDER}01 - Disc/04 - Song.mp3`, `${FOLDER}02 - Another.mp3`, `${FOLDER}01 - Disc/04 - Song.mp3`],
  );
  assert.equal(playlist.valid[0].title, "Opening");
  assert.equal(playlist.valid[1].title, "02 - Another");
  assert.equal(playlist.valid[1].duration, null);
  assert.deepEqual(playlist.invalid.map((entry) => entry.path), ["notes.txt", "../escape.mp3"]);
  assert.match(playlist.invalid[0].reason, /MP3/);
  assert.match(playlist.invalid[1].reason, /absolute|invalid/);
});

test("resolvePlaylist uses the filename fallback and keeps an empty playlist empty", () => {
  const empty = resolvePlaylist({ playlistKey: PLAYLIST_KEY, text: "", fallbackName: "Mixtape" });
  assert.equal(empty.name, "Mixtape");
  assert.equal(empty.sourceCount, 0);
  assert.deepEqual(empty.valid, []);
  assert.deepEqual(empty.invalid, []);

  const noName = resolvePlaylist({ playlistKey: PLAYLIST_KEY, text: "01.mp3\n" });
  assert.equal(noName.name, "Playlist");
});

test("bucket-root entries resolve from the bucket root inside the permitted namespace", () => {
  const playlistKey = "playlists/summer.m3u";

  assert.deepEqual(resolved(playlistKey, "/music/Beatles, The/1964 - A Hard Day's Night/01 - A Hard Day's Night.mp3"), {
    valid: true,
    key: "music/Beatles, The/1964 - A Hard Day's Night/01 - A Hard Day's Night.mp3",
  });
  assert.deepEqual(resolveEntryPath(playlistKey, "/library/a.mp3", { rootPrefix: "library/" }), {
    valid: true,
    key: "library/a.mp3",
  });
  // Literal spaces, commas, apostrophes, `#` and `%` survive unchanged.
  for (const path of [
    "/music/Heart/Heart - Greatest Hits [1997]/01 - Crazy On You.mp3",
    "/music/Arcade Fire, The/2004 - Funeral/01 - Neighborhood #1 (Tunnels).mp3",
    "/music/100% Pure/01 - 100% Pure.mp3",
    "/music/Herman's Hermits/01 - I'm Into Something Good.mp3",
  ]) {
    assert.deepEqual(resolveEntryPath(playlistKey, path), { valid: true, key: path.slice(1) });
  }
});

test("bucket-root entries are refused outside the configured namespace", () => {
  const playlistKey = "playlists/summer.m3u";

  for (const path of [
    "/museum/01.mp3",
    "/music",
    "/music2/01.mp3",
    "/01.mp3",
    "/other/01.mp3",
  ]) {
    const result = resolveEntryPath(playlistKey, path);
    assert.equal(result.valid, false, path);
    assert.match(result.reason, /permitted playlist root \(music\/\)/, path);
  }

  assert.deepEqual(resolveEntryPath(playlistKey, "/other/01.mp3", { rootPrefix: "library/" }), {
    valid: false,
    reason: "outside the permitted playlist root (library/)",
  });
});

test("bucket-root entries keep every existing rejection", () => {
  const playlistKey = "playlists/summer.m3u";

  for (const path of [
    "/music/../secret.mp3",
    "/music/%2e%2e/secret.mp3",
    "/music/%252e%252e%252fsecret.mp3",
    "/%6dusic/01.mp3",
    "//music/01.mp3",
    "///music/01.mp3",
    "/music//01.mp3",
    "/music/./01.mp3",
    "/music/",
    "/music/01.wav",
    "/music/01.m3u8",
    "/music/01",
    "/C:/music/01.mp3",
    "/https://example.com/01.mp3",
  ]) {
    assert.equal(resolveEntryPath(playlistKey, path).valid, false, path);
  }

  // An encoded leading slash is not the documented root form.
  assert.equal(resolveEntryPath(playlistKey, "%2Fmusic%2F01.mp3").valid, false);
  // A literal percent stays literal, as in the relative form.
  assert.equal(resolveEntryPath(playlistKey, "/music/100%25 Pure.mp3").key, "music/100%25 Pure.mp3");
});

test("an empty root prefix disables bucket-root entries but keeps relative ones", () => {
  const playlistKey = "playlists/summer.m3u";

  assert.deepEqual(resolveEntryPath(playlistKey, "/music/01.mp3", { rootPrefix: "" }), {
    valid: false,
    reason: "bucket-root entries are disabled",
  });
  assert.deepEqual(resolveEntryPath(playlistKey, "01.mp3", { rootPrefix: "" }), {
    valid: true,
    key: "playlists/01.mp3",
  });
});

test("resolvePlaylist applies the root prefix per entry and keeps the file order", () => {
  const playlist = resolvePlaylist({
    playlistKey: "playlists/summer.m3u",
    text: [
      "#PLAYLIST: Summer",
      "/music/Alpha/01 - One.mp3",
      "local.mp3",
      "/other/02.mp3",
      "/music/Alpha/01 - One.mp3",
    ].join("\n"),
  });

  assert.equal(playlist.name, "Summer");
  assert.equal(playlist.folder, "playlists/");
  assert.equal(playlist.sourceCount, 4);
  assert.deepEqual(playlist.valid.map((entry) => entry.key), [
    "music/Alpha/01 - One.mp3",
    "playlists/local.mp3",
    "music/Alpha/01 - One.mp3",
  ]);
  assert.equal(playlist.invalid.length, 1);
  assert.match(playlist.invalid[0].reason, /permitted playlist root/);
});

test("parsePlaylistRootPrefix validates once without normalizing", () => {
  assert.equal(DEFAULT_PLAYLIST_ROOT_PREFIX, "music/");
  assert.equal(parsePlaylistRootPrefix(undefined), "music/");
  assert.equal(parsePlaylistRootPrefix(null), "music/");
  assert.equal(parsePlaylistRootPrefix(""), "");
  assert.equal(parsePlaylistRootPrefix("music/"), "music/");
  assert.equal(parsePlaylistRootPrefix("library/rock/"), "library/rock/");

  for (const value of [
    "/music/",
    "music",
    "music//",
    "music/../",
    "music/./",
    "music\\rock\\",
    "music/\u0001/",
    5,
    {},
  ]) {
    assert.throws(() => parsePlaylistRootPrefix(value), PlaylistRootPrefixError, String(value));
  }
});

test("formatDuration renders MM:SS and H:MM:SS and hides unknown durations", () => {
  assert.equal(formatDuration(0), "0:00");
  assert.equal(formatDuration(5), "0:05");
  assert.equal(formatDuration(65), "1:05");
  assert.equal(formatDuration(3599), "59:59");
  assert.equal(formatDuration(3600), "1:00:00");
  assert.equal(formatDuration(3725), "1:02:05");
  assert.equal(formatDuration(-1), "");
  assert.equal(formatDuration(null), "");
  assert.equal(formatDuration(Number.NaN), "");
});
