import test from "node:test";
import assert from "node:assert/strict";

import { nextIndex, previousIndex, resumeTarget, shouldRetry } from "../public/player-state.mjs";

test("next/previous stay inside the page", () => {
  assert.equal(nextIndex(0, 3), 1);
  assert.equal(nextIndex(1, 3), 2);
  assert.equal(nextIndex(2, 3), null, "the last track has no next");
  assert.equal(nextIndex(-1, 3), null);
  assert.equal(nextIndex(3, 3), null);
  assert.equal(nextIndex(0, 0), null);
  assert.equal(nextIndex(0.5, 3), null);

  assert.equal(previousIndex(2), 1);
  assert.equal(previousIndex(1), 0);
  assert.equal(previousIndex(0), null, "the first track has no previous");
  assert.equal(previousIndex(-1), null);
  assert.equal(previousIndex(1.5), null);
});

test("an error may retry once and never again", () => {
  assert.equal(shouldRetry(false), true, "the first media error re-mints the URL");
  assert.equal(shouldRetry(true), false, "a failure while retrying must stop, not loop");
});

test("a resumed position is clamped and safe", () => {
  assert.equal(resumeTarget(0, 100), 0);
  assert.equal(resumeTarget(-3, 100), 0);
  assert.equal(resumeTarget(42, 100), 42);
  assert.equal(resumeTarget(42, 0), 42, "unknown duration keeps the saved position");
  assert.equal(resumeTarget(42, Number.NaN), 42);
  assert.equal(resumeTarget(100, 42), 41.75, "never seek past the end of the new source");
});
