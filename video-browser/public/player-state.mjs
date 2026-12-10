// Pure player rules, separate from the DOM so they can be tested by Node.
//
// The two failure causes this application can explain are "the signed link
// expired" and "the browser could not play what it fetched". They are kept
// apart on purpose: telling someone their codec is unsupported when the link
// simply expired is a wrong diagnosis, and the fix is different.

/**
 * True when the page's clock has reached the instant the link was signed for.
 * An unknown or malformed expiry is never treated as expired.
 */
export function isExpired(expiresAtMs, nowMs) {
  if (!Number.isFinite(expiresAtMs)) return false;
  if (!Number.isFinite(nowMs)) return false;
  return nowMs >= expiresAtMs;
}

/**
 * Where playback should resume after a new link. Clamped short of the end so a
 * duration change cannot throw `IndexSizeError`; an unknown duration leaves the
 * saved position untouched.
 */
export function resumeTarget(savedSeconds, durationSeconds) {
  if (!Number.isFinite(savedSeconds) || savedSeconds <= 0) return 0;
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return savedSeconds;
  return Math.min(savedSeconds, Math.max(0, durationSeconds - 0.25));
}

/**
 * The message for a media element error.
 *
 * `mediaErrorCode` is `HTMLMediaElement.error.code`: 1 aborted, 2 network,
 * 3 decode, 4 source not supported. A 1 is not a failure worth showing.
 *
 * A signed link that has not expired can still be refused — a temporary AWS
 * session credential may have ended early, which the Worker cannot see — so the
 * media message names both causes instead of guessing one.
 */
export function explainFailure({ now = Date.now(), expiresAt = null, expiresAtLabel = "", mediaErrorCode = 0 } = {}) {
  if (mediaErrorCode === 1) return { kind: "none", message: "", canResume: false };

  const expiresAtMs = typeof expiresAt === "number" ? expiresAt : Date.parse(String(expiresAt ?? ""));

  if (isExpired(expiresAtMs, now)) {
    const when = expiresAtLabel || "the signed time";
    return {
      kind: "expired",
      message: `This playback link expired at ${when}. Reload and resume to sign a new link.`,
      canResume: true,
    };
  }

  return {
    kind: "media",
    message:
      "This video could not be played. The file's codec may not be supported by this browser, or the signed link was not accepted. Try the download link, or reload the page to sign a new link.",
    canResume: false,
  };
}
