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
    const name = document.getElementById("now-playing-name");
    const position = document.getElementById("now-playing-position");
    const error = document.getElementById("now-playing-error");
    const previous = bar.querySelector("[data-player-prev]");
    const next = bar.querySelector("[data-player-next]");
    const continueLink = document.getElementById("now-playing-continue");
    const playAll = document.querySelector("[data-play-playlist]");
    const playlistKey = bar.dataset.playlistKey || "";

    let current = -1;
    let controller = null;
    let retrying = false;
    let failed = false;
    let pendingResume = 0;
    let atEnd = false;

    // Revealed only now, so a browser without JavaScript keeps plain links.
    for (const button of buttons) button.hidden = false;
    if (playAll) playAll.hidden = false;

    function titleOf(button) {
      return button.closest(".track-row")?.querySelector(".track-title")?.textContent || button.dataset.playKey;
    }

    function setTitle(text) {
      if (name) name.textContent = text;
      else title.textContent = text;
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
        const row = button.closest(".track-row");
        if (row) {
          if (active) row.setAttribute("aria-current", "true");
          else row.removeAttribute("aria-current");
        }
      });
      previous.disabled = current <= 0;
      next.disabled = current < 0 || current >= buttons.length - 1;
      if (continueLink) continueLink.hidden = !(current >= 0 && current === buttons.length - 1);
      if (position) {
        position.textContent = current < 0 ? "" : `${current + 1} of ${buttons.length}${atEnd ? " · end of playlist" : ""}`;
      }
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
      if (playlistKey) params.set("playlist", playlistKey);
      const response = await fetch(`/api/play?${params}`, {
        signal,
        credentials: "same-origin",
        cache: "no-store",
        headers: { accept: "application/json" },
      });
      if (!response.ok) {
        let message = "";
        try {
          const data = await response.json();
          if (data && typeof data.error === "string") message = data.error;
        } catch {
          // A non-JSON error body still has a status.
        }
        const failure = new Error(message || `playback URL request failed (${response.status})`);
        failure.status = response.status;
        throw failure;
      }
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
      atEnd = false;
      // Only an explicit retry may retry again. Deriving this from `resumeAt`
      // looped forever on a file the decoder rejects at time zero.
      retrying = retry;
      pendingResume = resumeAt;
      clearError();
      bar.hidden = false;
      setTitle(titleOf(button));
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
        // A playlist edit is authoritative and is not retried. A transient
        // network or server failure gets the same one retry as a media error;
        // the retry flag makes that retry non-recursive.
        const retryable = !requestError.status || requestError.status >= 500;
        if (!(playlistKey && requestError.status === 400) && retryable && !retrying) {
          void start(index, { retry: true });
          return;
        }
        const message =
          playlistKey && requestError.status === 400
            ? "This playlist entry is no longer available. Choose another entry to continue."
            : "Could not get a playback link for this track. Try again.";
        showError(message);
      }
    }

    // The signed URL is minted per play, so a URL that dies mid-track (expiry,
    // network) is replaced once and playback resumes where it stopped. A second
    // failure in a row is shown, and the same button retries from scratch.
    audio.addEventListener("error", () => {
      if (current < 0 || !audio.getAttribute("src")) return;
      if (!shouldRetry(retrying)) {
        showError("This track could not be played. Choose another track or press play to try again.");
        return;
      }
      void start(current, { resumeAt: audio.currentTime || 0, retry: true });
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

    // Replaying from the native controls after the last track ended must clear
    // the end-of-playlist label, not leave it stale while audio is playing.
    audio.addEventListener("play", () => {
      atEnd = false;
      render();
    });
    audio.addEventListener("pause", render);
    // Seeking away from the last sample means the queue is no longer at its end,
    // even if the native controls were used rather than Previous/Restart.
    audio.addEventListener("seeking", () => {
      if (!atEnd) return;
      atEnd = false;
      render();
    });
    audio.addEventListener("ended", () => {
      const upcoming = nextIndex(current, buttons.length);
      if (upcoming === null) {
        atEnd = true;
        render();
      } else {
        void start(upcoming);
      }
    });

    buttons.forEach((button, index) => {
      button.addEventListener("click", () => {
        if (index === current && audio.getAttribute("src") && !failed) {
          if (audio.paused) audio.play().catch(() => {});
          else audio.pause();
          return;
        }
        void start(index);
      });
    });

    // Selecting a playlist row starts it immediately. The title stays a real
    // /track link for keyboard activation and modifier-clicks, which also keeps
    // the no-JavaScript path working.
    for (const row of document.querySelectorAll("[data-playlist-entry]")) {
      const button = row.querySelector("button[data-play-key]");
      const link = row.querySelector("a.track");
      const index = buttons.indexOf(button);
      if (!button || !link || index < 0) continue;
      link.addEventListener("click", (event) => {
        if (
          event.defaultPrevented ||
          event.detail === 0 ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        ) {
          return;
        }
        event.preventDefault();
        void start(index);
      });
    }

    previous.addEventListener("click", () => {
      const target = previousIndex(current);
      if (target !== null) void start(target);
    });

    next.addEventListener("click", () => {
      const target = nextIndex(current, buttons.length);
      if (target !== null) void start(target);
    });

    if (playAll) {
      playAll.addEventListener("click", () => {
        void start(0);
        playAll.textContent = "Restart playlist";
      });
    }

    render();
  }
})();
