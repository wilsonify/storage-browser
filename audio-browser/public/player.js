// Progressive enhancement only. Everything this file does is optional: without
// it the player still streams, still seeks, and the previous/next links still
// work — the page just stops at the end of a track instead of moving on.
//
// State transitions live in player-state.mjs so the bounds and the retry-once
// rule are unit-tested instead of only exercised in a browser.

import { nextIndex, previousIndex, resumeTarget, shouldRetry } from "./player-state.mjs";

// Two players share this file:
//   * the track page: one <audio> with a server-rendered, signed src
//   * the browse page: one <audio> fed on demand by /api/play, so a list can be
//     listened to without a navigation per track and no signed URL is stored in
//     the page HTML.
//
// List-player states: idle -> loading -> playing <-> paused, with `recovering`
// (an expired/failed URL is re-minted once) and `failed` (visible message; the
// same button retries). A fetch for a superseded track is aborted.

(() => {
  initTrackPage();
  initListPlayer();

  function initTrackPage() {
    const player = document.querySelector("audio[data-auto-advance]");
    if (!player) return;

    player.addEventListener("ended", () => {
      const next = player.dataset.next;
      if (next) window.location.assign(next);
    });

    // A signed link that expires mid-track makes the next range request fail.
    // The server-rendered notice already names the expiry; this only reveals it
    // so the failure is explained rather than silent.
    const expired = document.getElementById("player-expired");
    player.addEventListener("error", () => {
      if (expired) expired.hidden = false;
    });
  }

  function initListPlayer() {
    const audio = document.getElementById("list-player");
    const bar = document.getElementById("now-playing");
    if (!audio || !bar) return;

    const buttons = Array.from(document.querySelectorAll("button[data-play-key]"));
    if (!buttons.length) return;

    const title = document.getElementById("now-playing-title");
    const error = document.getElementById("now-playing-error");
    const previous = bar.querySelector("[data-player-prev]");
    const next = bar.querySelector("[data-player-next]");
    const continueLink = document.getElementById("now-playing-continue");

    let current = -1;
    let controller = null;
    let retrying = false;
    let failed = false;
    let pendingResume = 0;

    // Revealed only now, so a browser without JavaScript keeps plain links.
    for (const button of buttons) button.hidden = false;

    function titleOf(button) {
      return button.closest(".track-row")?.querySelector(".track-title")?.textContent || button.dataset.playKey;
    }

    function render() {
      buttons.forEach((button, index) => {
        const active = index === current;
        const playing = active && !audio.paused && !audio.ended;
        button.setAttribute("aria-pressed", playing ? "true" : "false");
        button.setAttribute("aria-label", `${playing ? "Pause" : "Play"} ${titleOf(button)}`);
        const glyph = button.querySelector(".track-play-glyph");
        if (glyph) glyph.textContent = playing ? "❚❚" : "▶";
        button.classList.toggle("is-active", active);
      });
      previous.disabled = current <= 0;
      next.disabled = current < 0 || current >= buttons.length - 1;
      if (continueLink) continueLink.hidden = !(current >= 0 && current === buttons.length - 1);
    }

    function clearError() {
      failed = false;
      error.hidden = true;
      error.textContent = "";
    }

    function showError(message) {
      failed = true;
      error.textContent = message;
      error.hidden = false;
      render();
    }

    async function requestUrl(button, signal) {
      const params = new URLSearchParams({ key: button.dataset.playKey, prefix: bar.dataset.playPrefix ?? "" });
      const response = await fetch(`/api/play?${params}`, {
        signal,
        credentials: "same-origin",
        cache: "no-store",
        headers: { accept: "application/json" },
      });
      if (!response.ok) throw new Error(`playback URL request failed (${response.status})`);
      const data = await response.json();
      if (!data || typeof data.url !== "string") throw new Error("playback URL response was malformed");
      return data.url;
    }

    async function start(index, { resumeAt = 0, retry = false } = {}) {
      const button = buttons[index];
      if (!button) return;

      if (controller) controller.abort();
      const request = new AbortController();
      controller = request;

      // Choosing a new row stops the old track at once; the new one is only
      // claimed as playing after its URL resolves. Clearing the source also
      // stops a second click on the same row from re-playing the old track
      // while its replacement URL is still in flight.
      if (!audio.paused) audio.pause();
      audio.removeAttribute("src");
      try {
        audio.load();
      } catch {
        // Nothing to reset in older engines.
      }

      current = index;
      // Only an explicit retry may retry again. Deriving this from `resumeAt`
      // looped forever on a file the decoder rejects at time zero.
      retrying = retry;
      pendingResume = resumeAt;
      clearError();
      bar.hidden = false;
      title.textContent = titleOf(button);
      render();

      try {
        const url = await requestUrl(button, request.signal);
        if (request.signal.aborted) return;
        audio.src = url;
        try {
          await audio.play();
        } catch {
          // Autoplay refusal is not an error: the controls stay available.
          render();
        }
      } catch (requestError) {
        if (requestError.name === "AbortError" || request.signal.aborted) return;
        // Do not leave the previous track audible under a new title: a failed
        // link means nothing is playing, and the bar says so.
        audio.pause();
        audio.removeAttribute("src");
        try {
          audio.load();
        } catch {
          // Nothing to reset in older engines.
        }
        showError("Could not get a playback link for this track. Try again.");
      }
    }

    // The signed URL is minted per play, so a URL that dies mid-track (expiry,
    // network) is replaced once and playback resumes where it stopped. A second
    // failure in a row is shown, and the same button retries from scratch.
    audio.addEventListener("error", () => {
      if (current < 0 || !audio.getAttribute("src")) return;
      if (!shouldRetry(retrying)) {
        showError("This track could not be played. Press play to try again.");
        return;
      }
      start(current, { resumeAt: audio.currentTime || 0, retry: true });
    });

    audio.addEventListener("loadedmetadata", () => {
      if (!pendingResume) return;
      const target = resumeTarget(pendingResume, audio.duration);
      pendingResume = 0;
      if (target > 0) {
        try {
          audio.currentTime = target;
        } catch {
          // Not seekable yet: playing from the start is the honest fallback.
        }
      }
    });

    audio.addEventListener("play", render);
    audio.addEventListener("pause", render);
    audio.addEventListener("ended", () => {
      const upcoming = nextIndex(current, buttons.length);
      if (upcoming === null) render();
      else start(upcoming);
    });

    buttons.forEach((button, index) => {
      button.addEventListener("click", () => {
        if (index === current && audio.getAttribute("src") && !failed) {
          if (audio.paused) audio.play().catch(() => {});
          else audio.pause();
          return;
        }
        start(index);
      });
    });

    previous.addEventListener("click", () => {
      const target = previousIndex(current);
      if (target !== null) start(target);
    });

    next.addEventListener("click", () => {
      const target = nextIndex(current, buttons.length);
      if (target !== null) start(target);
    });

    render();
  }
})();
