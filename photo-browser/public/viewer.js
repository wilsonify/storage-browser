// Progressive enhancement only: turn a tile click into a <dialog> viewer and
// fall back to the server-rendered /photo page when this script is absent.
//
//   * no framework, no innerHTML, no data fetching
//   * a tile without a preview image keeps its plain link
//   * a pre-generated thumbnail that 404s falls back to the original URL
//   * the viewer steps through the tiles on this page in their displayed order
//   * the photo page also accepts Left/Right, because its links work without JS

(function () {
  "use strict";

  function initialiseViewer() {
    var dialog = document.getElementById("viewer");
    var image = document.getElementById("viewer-image");
    var caption = document.getElementById("viewer-caption");
    var details = document.getElementById("viewer-details");
    var counter = document.getElementById("viewer-counter");
    var previous = document.getElementById("viewer-prev");
    var next = document.getElementById("viewer-next");
    var fallback = document.getElementById("viewer-fallback");

    if (
      !dialog ||
      !image ||
      !caption ||
      !details ||
      !counter ||
      !previous ||
      !next ||
      !fallback ||
      typeof dialog.showModal !== "function"
    ) {
      return;
    }

    var closeButton = dialog.querySelector(".dialog-close");

    var tiles = Array.prototype.slice.call(document.querySelectorAll(".tile[data-preview]"));
    if (!tiles.length) return;

    var current = [];
    var index = 0;
    var lastFocus = null;

    // A thumbnail can fail before it is ever opened; its tile becomes a plain
    // link to /photo and must drop out of the viewer's sequence.
    function openableTiles() {
      return tiles.filter(function (tile) {
        return tile.hasAttribute("data-preview");
      });
    }

    function show(position) {
      var tile = current[position];
      if (!tile) return;
      index = position;

      var name = tile.getAttribute("data-name") || "this file";
      fallback.hidden = true;
      fallback.textContent = "Preview unavailable for this file.";
      image.hidden = false;
      image.onerror = function () {
        var full = tile.getAttribute("data-full-preview");
        if (full && image.src !== full) {
          image.src = full;
          return;
        }
        var message = "Preview unavailable for " + name + ".";
        image.hidden = true;
        image.removeAttribute("src");
        fallback.hidden = false;
        fallback.textContent = message;
        caption.textContent = message;
      };

      image.src = tile.getAttribute("data-preview");
      image.alt = tile.getAttribute("data-name") || "Photo";
      caption.textContent = tile.getAttribute("data-name") || "";
      details.href = tile.getAttribute("href");
      counter.textContent = index + 1 + " of " + current.length;
      previous.disabled = index === 0;
      next.disabled = index === current.length - 1;
    }

    function step(delta) {
      var target = index + delta;
      if (target < 0 || target >= current.length) return;
      show(target);
    }

    // Idempotent: a close can be triggered by the button, Escape, the backdrop or
    // a script, and the close event may arrive after an explicit cleanup call.
    function cleanup() {
      image.removeAttribute("src");
      image.hidden = false;
      image.onerror = null;
      fallback.hidden = true;
      current = [];
      document.documentElement.classList.remove("viewer-open");
      if (lastFocus && typeof lastFocus.focus === "function") lastFocus.focus();
      lastFocus = null;
    }

    function closeViewer() {
      if (dialog.open) dialog.close();
      cleanup();
    }

    tiles.forEach(function (tile) {
      tile.addEventListener("click", function (event) {
        if (!tile.hasAttribute("data-preview")) return;
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;

        var list = openableTiles();
        var position = list.indexOf(tile);
        if (position < 0) return;

        event.preventDefault();
        current = list;
        lastFocus = tile;
        show(position);
        dialog.showModal();
        document.documentElement.classList.add("viewer-open");
      });

      // A listing can include an object S3 will not serve (denied, deleted between
      // the listing and the image request). Replace the browser's broken-image icon
      // with the same placeholder a non-previewable file gets.
      var thumbnail = tile.querySelector("img");
      if (thumbnail) {
        thumbnail.addEventListener("error", function () {
          // A missing pre-generated thumbnail can still fall back to the
          // original before the tile becomes a placeholder.
          var full = tile.getAttribute("data-full-preview");
          if (full && thumbnail.src !== full) {
            thumbnail.src = full;
            return;
          }
          var placeholder = document.createElement("span");
          placeholder.className = "tile-media tile-placeholder";
          placeholder.setAttribute("role", "img");
          placeholder.setAttribute("aria-label", "No preview available for this file");
          placeholder.textContent = "no preview";
          if (thumbnail.parentNode) thumbnail.parentNode.replaceWith(placeholder);
          tile.removeAttribute("data-preview");
          tile.removeAttribute("data-full-preview");
        });
      }
    });

    previous.addEventListener("click", function () {
      step(-1);
    });
    next.addEventListener("click", function () {
      step(1);
    });

    dialog.addEventListener("keydown", function (event) {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        step(-1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        step(1);
      }
    });

    // A click on the backdrop closes the dialog, matching native expectations.
    // Clicks inside the shell never reach this branch.
    dialog.addEventListener("click", function (event) {
      if (event.target === dialog) closeViewer();
    });

    if (closeButton) {
      closeButton.addEventListener("click", function (event) {
        // The dialog is only reachable with JS, so close it here instead of
        // relying on the form submission; cleanup must run after it closes so
        // focus can return to the tile behind the modal.
        event.preventDefault();
        closeViewer();
      });
    }

    // Escape (and other close requests) get the same deterministic close.
    dialog.addEventListener("cancel", function (event) {
      event.preventDefault();
      closeViewer();
    });

    // A late close event must not clear a dialog that was reopened since.
    dialog.addEventListener("close", function () {
      if (!dialog.open) cleanup();
    });
  }

  function initialisePhotoKeys() {
    var previous = document.querySelector('a[rel="prev"][data-photo-nav]');
    var next = document.querySelector('a[rel="next"][data-photo-nav]');
    if (!previous && !next) return;

    function isTyping(target) {
      if (!target) return false;
      var tag = String(target.tagName || "").toLowerCase();
      return tag === "input" || tag === "select" || tag === "textarea" || target.isContentEditable === true;
    }

    document.addEventListener("keydown", function (event) {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (isTyping(event.target)) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      var target = event.key === "ArrowLeft" ? previous : next;
      if (!target) return;
      event.preventDefault();
      target.click();
    });

    // Only claim the shortcut once it actually works.
    document.body.classList.add("has-photo-keys");
  }

  initialiseViewer();
  initialisePhotoKeys();
})();
