// Pure player transitions, separate from the DOM so they can be tested.
//
// The retry rule is deliberately explicit: a media error may re-mint a URL once,
// and a failure while retrying must stop rather than loop. Deriving "is this a
// retry?" from the resume position looped forever on files the decoder rejects
// at time zero (found in browser QA).

/** The next index within [0, length), or null at the end. */
export function nextIndex(current, length) {
  if (!Number.isInteger(current) || !Number.isInteger(length) || length <= 0) return null;
  if (current < 0 || current >= length - 1) return null;
  return current + 1;
}

/** The previous index, or null at the start. */
export function previousIndex(current) {
  if (!Number.isInteger(current) || current <= 0) return null;
  return current - 1;
}

/** True only if this error has not already been retried. */
export function shouldRetry(alreadyRetrying) {
  return !alreadyRetrying;
}

/**
 * Where playback should resume after a fresh URL. Clamped short of the end so a
 * duration change cannot throw `IndexSizeError`; an unknown duration leaves the
 * saved position untouched.
 */
export function resumeTarget(savedSeconds, durationSeconds) {
  if (!Number.isFinite(savedSeconds) || savedSeconds <= 0) return 0;
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return savedSeconds;
  return Math.min(savedSeconds, Math.max(0, durationSeconds - 0.25));
}
