// Cross-application contract: the s3-browser authoring rule and this player's
// resolver must agree about the `/music/...` entries the copy action produces.
//
// The context menu calls `m3uEntryForKey` from s3-browser's inline script, so
// that is the function this test extracts and executes, not a restatement of
// its rules. The import of `../../s3-browser/playlist-root.mjs` is deliberate
// too: both apps live in this repository (the config tests already compare
// files across them), and a missing or changed authoring module must fail this
// suite, never skip. Every live-menu output is checked against that module and
// then fed to the real `resolveEntryPath`.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  parsePlaylistRootPrefix as parsePlayerPrefix,
  resolveEntryPath,
} from "../src/playlist-format.mjs";
import {
  parsePlaylistRootPrefix as parseAuthoringPrefix,
  playlistEntryFor,
} from "../../s3-browser/playlist-root.mjs";

const PLAYLIST_KEY = "playlists/copy-contract.m3u";
const ROOT_PREFIX = "music/";
const UI_SOURCE = readFileSync(new URL("../../s3-browser/index.html", import.meta.url), "utf8");

/**
 * Copies one function declaration out of the inline script. A renamed or
 * deleted menu rule fails at load time, which is the intended outcome: this
 * contract must never pass without the live function.
 */
function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `s3-browser/index.html must define function ${name}`);
  const open = source.indexOf("{", start);
  assert.notEqual(open, -1, `${name} must have a body`);

  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const character = source[index];
    if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  assert.fail(`${name} has an unterminated body`);
}

// The menu rule and its percent-decoding helper are evaluated as they ship.
const LIVE_COPY_RULE = new Function(
  "state",
  [
    extractFunction(UI_SOURCE, "hasEncodedEscape"),
    extractFunction(UI_SOURCE, "m3uEntryForKey"),
    "return m3uEntryForKey;",
  ].join("\n"),
);

function uiEntryFor(key, prefix = ROOT_PREFIX) {
  return LIVE_COPY_RULE({ playlistRootPrefix: prefix })(key);
}

function copyAndResolve(key, prefix = ROOT_PREFIX) {
  const entry = uiEntryFor(key, prefix);
  assert.equal(entry, `/${key}`, `the live copy action must emit the literal bucket-root entry for ${key}`);
  assert.equal(
    playlistEntryFor(key, prefix),
    entry,
    `the shared authoring rule and the live menu must agree about ${key}`,
  );

  const resolved = resolveEntryPath(PLAYLIST_KEY, entry, {
    rootPrefix: parsePlayerPrefix(prefix),
  });
  assert.deepEqual(
    resolved,
    { valid: true, key },
    `the player must resolve the copied entry back to ${key}`,
  );
}

test("the live menu rule, the shared authoring rule and the player resolver are all loadable", () => {
  // A removed or renamed export fails here; an unavailable module fails the
  // import above, and a missing menu function fails extraction above. This
  // contract can never pass by being skipped.
  assert.equal(typeof playlistEntryFor, "function");
  assert.equal(typeof resolveEntryPath, "function");
  assert.equal(typeof parseAuthoringPrefix, "function");
  assert.equal(typeof parsePlayerPrefix, "function");
  assert.equal(typeof uiEntryFor("music/01.mp3"), "string");
  assert.match(UI_SOURCE, /function m3uEntryForKey\(/);

  // The live context menu must be the caller of that rule, and the clipboard
  // must receive exactly the value it computed. This pins the wiring, not just
  // the function body.
  assert.match(
    UI_SOURCE,
    /const copyEntry = item && item\.type === "file" \? m3uEntryForKey\(item\.key\) : null;/,
    "the context menu must derive its copy entry from m3uEntryForKey",
  );
  assert.match(
    UI_SOURCE,
    /\$\{copyEntry \? `<div class="menu-item" data-action="copy-m3u">Copy as M3U entry<\/div>` : ""\}/,
    "the copy action must only appear when that rule returns an entry",
  );
  assert.match(
    UI_SOURCE,
    /action === "copy-m3u"[\s\S]{0,200}copyText\(copyEntry\)/,
    "the copy action must write the computed entry to the clipboard",
  );
});

test("the authoring and player prefix parsers agree on the configured shapes", () => {
  for (const value of [undefined, null, "", "music/", "library/rock/", "albums/2026/"]) {
    assert.equal(parseAuthoringPrefix(value), parsePlayerPrefix(value), String(value));
  }
});

test("every copyable key resolves to itself, including literal punctuation", () => {
  const keys = [
    // Plain nested key.
    "music/Artist/Album/01 - Song.mp3",
    // Spaces.
    "music/Heart/Heart - Greatest Hits [1997]/01 - Crazy On You.mp3",
    // Commas and an apostrophe.
    "music/Arcade Fire, The/2004 - Funeral/01 - Neighborhood #1 (Tunnels).mp3",
    // A literal `#` that is not at the start of the line.
    "music/Herman's Hermits/01 - I'm Into Something Good #1.mp3",
    // A literal `%` that is not a URL escape.
    "music/100% Pure/01 - 100% Pure.mp3",
    // All of them together, plus uppercase MP3.
    "music/AC, DC/01 - It's a 100% #1 Hit.MP3",
  ];

  for (const key of keys) copyAndResolve(key);
});

test("a non-default configured prefix is copied and resolved exactly", () => {
  copyAndResolve("albums/2026/01 - New Year.mp3", "albums/2026/");
  copyAndResolve("library/rock/01 - Loud.mp3", "library/");
});

test("the music/ namespace is a segment boundary in both directions", () => {
  for (const [key, prefix] of [
    ["museum/01.mp3", "music/"],
    ["music2/01.mp3", "music/"],
    ["music/01.mp3", "museum/"],
    ["music/01.mp3", ""],
  ]) {
    assert.equal(playlistEntryFor(key, prefix), null, key);
    assert.equal(uiEntryFor(key, prefix), null, key);
  }

  assert.equal(
    resolveEntryPath(PLAYLIST_KEY, "/museum/01.mp3", { rootPrefix: "music/" }).valid,
    false,
  );
  assert.equal(
    resolveEntryPath(PLAYLIST_KEY, "/music/01.mp3", { rootPrefix: "museum/" }).valid,
    false,
  );
});

test("the copy action refuses keys the player would reject or read differently", () => {
  const rejected = [
    // The player normalizes backslashes before resolving, so this copy would
    // silently name a different object.
    "music/Back\\Slash.mp3",
    // Empty, `.` and `..` segments are invalid path segments to the player.
    "music//double.mp3",
    "music/./current.mp3",
    "music/../escape.mp3",
    // Encoded traversal, including a second encoding round.
    "music/%2e%2e/escape.mp3",
    "music/%252e%252e/escape.mp3",
    // Control characters: a newline would split the copied entry in two.
    "music/line\nbreak.mp3",
    // Not a playable track.
    "music/cover.flac",
    "music/album/",
    // Outside the configured namespace.
    "museum/01.mp3",
  ];

  for (const key of rejected) {
    assert.equal(playlistEntryFor(key, ROOT_PREFIX), null, `the shared rule must refuse ${JSON.stringify(key)}`);
    assert.equal(uiEntryFor(key, ROOT_PREFIX), null, `the live menu must refuse ${JSON.stringify(key)}`);
  }

  // The player must genuinely reject the traversal shape the copy action
  // refuses; otherwise the refusal would only be a UI preference.
  assert.equal(
    resolveEntryPath(PLAYLIST_KEY, "/music/../escape.mp3", { rootPrefix: ROOT_PREFIX }).valid,
    false,
  );
  assert.equal(
    resolveEntryPath(PLAYLIST_KEY, "/music/%2e%2e/escape.mp3", { rootPrefix: ROOT_PREFIX }).valid,
    false,
  );
});
