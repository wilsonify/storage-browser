import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { explainFailure, isExpired, resumeTarget } from "../public/player-state.mjs";

const NOW = Date.UTC(2026, 11, 2, 15, 0, 0);

test("expiry is decided from the page's clock, not from the media error code", () => {
  assert.equal(isExpired(NOW, NOW), true);
  assert.equal(isExpired(NOW + 1000, NOW), false);
  assert.equal(isExpired(Number.NaN, NOW), false);
  assert.equal(isExpired(NOW - 1000, Number.NaN), false);
});

test("an expired link names the expiry and offers a resume", () => {
  const result = explainFailure({
    now: NOW + 60_000,
    expiresAt: NOW,
    expiresAtLabel: "2026-12-02 15:00:00 UTC",
    mediaErrorCode: 4,
  });

  assert.equal(result.kind, "expired");
  assert.equal(result.canResume, true);
  assert.match(result.message, /expired at 2026-12-02 15:00:00 UTC/);
  assert.match(result.message, /Reload and resume/);
});

test("an unexpired link does not blame the codec alone", () => {
  const result = explainFailure({
    now: NOW,
    expiresAt: NOW + 3_600_000,
    expiresAtLabel: "2026-12-02 16:00:00 UTC",
    mediaErrorCode: 4,
  });

  assert.equal(result.kind, "media");
  assert.equal(result.canResume, false);
  assert.match(result.message, /codec may not be supported/);
  assert.match(result.message, /signed link was not accepted/);
  assert.match(result.message, /download link/);
  assert.ok(!/expired at/.test(result.message), "an unexpired link is not called expired");
});

test("a temporary credential that ended early is covered by the media message", () => {
  // The Worker cannot read a session key's remaining lifetime, so the page's
  // stated expiry may be later than the credential's. The message must not
  // claim the link is still good.
  const result = explainFailure({ now: NOW, expiresAt: NOW + 60_000, mediaErrorCode: 2 });
  assert.equal(result.kind, "media");
  assert.match(result.message, /signed link was not accepted/);
});

test("a malformed or missing expiry is never treated as expired", () => {
  for (const expiresAt of [null, undefined, "", "not a date"]) {
    const result = explainFailure({ now: NOW, expiresAt, mediaErrorCode: 3 });
    assert.equal(result.kind, "media", String(expiresAt));
  }
});

test("an aborted load is not a failure worth showing", () => {
  const result = explainFailure({ now: NOW, expiresAt: NOW - 1000, mediaErrorCode: 1 });
  assert.equal(result.kind, "none");
  assert.equal(result.message, "");
});

test("the player renders the tested message and offers a reload for both causes", () => {
  const player = readFileSync(new URL("../public/player.js", import.meta.url), "utf8");

  assert.match(player, /import \{ explainFailure, resumeTarget \} from "\.\/player-state\.mjs";/);
  assert.match(player, /const result = explainFailure\(\{/);
  assert.match(player, /expired\.textContent = result\.message/, "the message comes from the tested function");
  assert.match(player, /recovery\.hidden = false/, "a reload control is revealed");
  assert.match(player, /result\.canResume \? "Reload and resume" : "Reload the page"/);
  assert.match(player, /window\.location\.hash = `t=\$\{/, "the expired case keeps the position");
  assert.match(player, /window\.location\.reload\(\)/, "the control reloads the document");
});

test("resume is clamped short of the end and keeps an unknown duration", () => {
  assert.equal(resumeTarget(12, 100), 12);
  assert.equal(resumeTarget(100, 100), 99.75);
  assert.equal(resumeTarget(100, Number.NaN), 100);
  assert.equal(resumeTarget(100, 0), 100);
  assert.equal(resumeTarget(0, 100), 0);
  assert.equal(resumeTarget(-4, 100), 0);
  assert.equal(resumeTarget(Number.NaN, 100), 0);
});
