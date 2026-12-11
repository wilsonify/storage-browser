// Progressive enhancement only. Everything this file does is optional: without
// it the video still streams, still seeks, and the previous/next links still
// work — the page just stops at the end of a video instead of moving on, and an
// expired link is explained only by the static note.
//
// Rules live in player-state.mjs so the expiry decision and the resume clamp are
// unit-tested instead of only exercised in a browser.

import { explainFailure, resumeTarget } from "./player-state.mjs";

(() => {
  const video = document.querySelector("video[data-auto-advance]");
  if (!video) return;

  const expired = document.getElementById("player-expired");
  const recovery = document.getElementById("player-recovery");
  const reload = document.getElementById("player-reload");

  const expiresAt = Date.parse(video.dataset.expiresAt || "");
  const expiresAtLabel = video.dataset.expiresLabel || "";

  restorePosition(video);

  // Auto-advance follows exactly the link the page rendered, so the order is the
  // page's sorted order and a boundary video reaches the next listing page.
  video.addEventListener("ended", () => {
    const next = video.dataset.next;
    if (next) window.location.assign(next);
  });

  // A signed link that expires mid-video makes the next range request fail. The
  // page already names the expiry; this explains the failure and offers a fresh
  // link at the same position.
  video.addEventListener("error", reportFailure);

  // A media element can fail before this module runs — a bad container or codec
  // reports its error as soon as metadata is read, which can be earlier than a
  // deferred module script. The listener above would never see that one, so an
  // error that already exists is explained once, here.
  if (video.error) reportFailure();

  function reportFailure() {
    const result = explainFailure({
      now: Date.now(),
      expiresAt,
      expiresAtLabel,
      mediaErrorCode: video.error?.code ?? 0,
    });
    if (result.kind === "none") return;

    if (expired) {
      expired.textContent = result.message;
      expired.hidden = false;
    }

    // Both causes offer a reload: an expired link needs a new signature, and a
    // refused link may need one too. Only the expired case can resume, because
    // only it knows the position is still meaningful.
    if (recovery && reload) {
      recovery.hidden = false;
      reload.textContent = result.canResume ? "Reload and resume" : "Reload the page";
      reload.onclick = () => {
        if (result.canResume) {
          // Changing only the fragment is a same-document navigation: it would
          // keep the expired src. Set the fragment, then reload the document so
          // the Worker signs a new link and the position is restored from it.
          window.location.hash = `t=${Math.max(0, Math.floor(video.currentTime || 0))}`;
        }
        window.location.reload();
      };
    }
  }

  /**
   * "Reload and resume" lands on the same page with `#t=<seconds>`. The fragment
   * never reaches the Worker: it is read here and applied once the browser knows
   * the duration.
   */
  function restorePosition(element) {
    const match = /^#t=(\d+(?:\.\d+)?)$/.exec(window.location.hash);
    if (!match) return;

    const saved = Number(match[1]);
    if (!Number.isFinite(saved) || saved <= 0) return;

    const apply = () => {
      const target = resumeTarget(saved, element.duration);
      if (target <= 0) return;
      try {
        element.currentTime = target;
      } catch {
        // Not seekable yet: starting from the beginning is the honest fallback.
      }
    };

    if (element.readyState >= 1) apply();
    else element.addEventListener("loadedmetadata", apply, { once: true });
  }
})();
