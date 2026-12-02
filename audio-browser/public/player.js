// Progressive enhancement only. Everything this file does is optional: without
// it the player still streams, still seeks, and the previous/next links still
// work — the page just stops at the end of a track instead of moving on.
//
// Continuous play follows the next track's link instead of swapping the audio
// source in place, so every track gets a freshly signed URL from the Worker and
// no URL can be reused after it expires.

(() => {
  const player = document.querySelector("audio[data-auto-advance]");
  if (!player) return;

  player.addEventListener("ended", () => {
    const next = player.dataset.next;
    if (next) window.location.assign(next);
  });

  // A signed link that expires mid-track makes the next range request fail. The
  // server-rendered notice already names the expiry; this only reveals it so the
  // failure is explained rather than silent. It says nothing the page did not
  // already claim about the link's lifetime.
  const expired = document.getElementById("player-expired");
  player.addEventListener("error", () => {
    if (expired) expired.hidden = false;
  });
})();
