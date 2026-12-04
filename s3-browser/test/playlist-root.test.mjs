import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_PLAYLIST_ROOT_PREFIX,
  MAX_PLAYLIST_BYTES,
  configuredPlaylistRootPrefix,
  decodePlaylistText,
  isM3uKey,
  isMp3Key,
  parsePlaylistRootPrefix,
  playlistEntryFor,
} from "../playlist-root.mjs";

test("the default prefix is music/ and an empty value disables root entries", () => {
  assert.equal(DEFAULT_PLAYLIST_ROOT_PREFIX, "music/");
  assert.equal(parsePlaylistRootPrefix(undefined), "music/");
  assert.equal(parsePlaylistRootPrefix(null), "music/");
  assert.equal(parsePlaylistRootPrefix("music/"), "music/");
  assert.equal(parsePlaylistRootPrefix("albums/2026/"), "albums/2026/");
  assert.equal(parsePlaylistRootPrefix(""), "");
  assert.equal(configuredPlaylistRootPrefix({}), "music/");
  assert.equal(configuredPlaylistRootPrefix({ PLAYLIST_ROOT_PREFIX: "" }), "");
});

test("malformed prefixes fail instead of being normalised", () => {
  for (const value of [
    "music",
    "/music/",
    "music//",
    "music/./",
    "music/../",
    "music/album/..",
    "music\\",
    "music\\album\\",
    "music/\u0000/",
    42,
  ]) {
    assert.throws(
      () => parsePlaylistRootPrefix(value),
      /Invalid PLAYLIST_ROOT_PREFIX/,
      `${JSON.stringify(value)} must be rejected`,
    );
  }
});

test("copy entries are literal, bucket-relative and namespaced", () => {
  const special = "music/01 - 60s British Invasion, Beat's #1 100% (remix).mp3";

  assert.equal(playlistEntryFor("music/a.mp3", "music/"), "/music/a.mp3");
  assert.equal(playlistEntryFor(special, "music/"), `/${special}`);
  assert.equal(playlistEntryFor("music/deep/a.mp3", "music/"), "/music/deep/a.mp3");

  assert.equal(playlistEntryFor("museum/a.mp3", "music/"), null, "prefix boundary is a segment boundary");
  assert.equal(playlistEntryFor("music/a.flac", "music/"), null);
  assert.equal(playlistEntryFor("music/a.MP3", "music/"), "/music/a.MP3");
  assert.equal(playlistEntryFor("music/a.mp3", ""), null, "an empty prefix disables copying");
  assert.equal(playlistEntryFor("music/line\nbreak.mp3", "music/"), null, "a newline would split the entry");
  assert.equal(playlistEntryFor("music/back\\slash.mp3", "music/"), null, "a backslash would resolve to another key");
  assert.equal(playlistEntryFor("music//double.mp3", "music/"), null, "an empty segment is invalid to the player");
  assert.equal(playlistEntryFor("music/./dot.mp3", "music/"), null);
  assert.equal(playlistEntryFor("music/../up.mp3", "music/"), null);
  assert.equal(playlistEntryFor("music/%2e%2e/up.mp3", "music/"), null, "encoded traversal is rejected by the player");
  assert.equal(playlistEntryFor("music/%252e%252e/up.mp3", "music/"), null, "double-encoded traversal too");
  assert.equal(
    playlistEntryFor("music/100% literal.mp3", "music/"),
    "/music/100% literal.mp3",
    "a literal % that is not an escape stays part of the key",
  );
  assert.equal(playlistEntryFor("other/a.mp3", "albums/"), null);
  assert.equal(playlistEntryFor("albums/a.mp3", "albums/2026/"), null, "a deeper prefix narrows the namespace");
});

test("playlist naming and decoding helpers are strict", () => {
  assert.equal(isM3uKey("music/list.m3u"), true);
  assert.equal(isM3uKey("music/list.M3U"), true);
  assert.equal(isM3uKey("music/list.m3u8"), false);
  assert.equal(isM3uKey("music/list.mp3"), false);
  assert.equal(isMp3Key("music/a.mp3"), true);
  assert.equal(isMp3Key("music/a.mp3.backup"), false);

  assert.equal(decodePlaylistText(new TextEncoder().encode("#EXTM3U\n")), "#EXTM3U\n");
  assert.equal(decodePlaylistText(new Uint8Array([0xff, 0xfe])), null);
  assert.equal(MAX_PLAYLIST_BYTES, 65536);
});
