// Progressive enhancement only: turn a tile click into a <dialog> preview and
// fall back to the server-rendered /photo page when this script is absent.
//
//   * no framework, no innerHTML, no data fetching
//   * a tile without a preview image keeps its plain link
//   * a pre-generated thumbnail that 404s falls back to the original URL

(function () {
  "use strict";

  var dialog = document.getElementById("viewer");
  var image = document.getElementById("viewer-image");
  var caption = document.getElementById("viewer-caption");
  var details = document.getElementById("viewer-details");
  var tiles = document.querySelectorAll(".tile[data-preview]");

  if (!dialog || !image || !caption || !details || typeof dialog.showModal !== "function" || !tiles.length) {
    return;
  }

  function openPreview(tile, event) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();

    image.onerror = function () {
      var full = tile.getAttribute("data-full-preview");
      if (full && image.src !== full) {
        image.src = full;
        return;
      }
      image.removeAttribute("src");
      caption.textContent = "Preview unavailable for this file.";
    };

    image.src = tile.getAttribute("data-preview");
    image.alt = tile.getAttribute("data-name") || "Photo";
    caption.textContent = tile.getAttribute("data-name") || "";
    details.href = tile.getAttribute("href");
    dialog.showModal();
  }

  tiles.forEach(function (tile) {
    tile.addEventListener("click", function (event) {
      openPreview(tile, event);
    });

    // A listing can include an object S3 will not serve (denied, deleted between
    // the listing and the image request). Replace the browser's broken-image icon
    // with the same placeholder a non-previewable file gets.
    var thumbnail = tile.querySelector("img");
    if (thumbnail) {
      thumbnail.addEventListener("error", function () {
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

  dialog.addEventListener("close", function () {
    image.removeAttribute("src");
  });

  // A click on the backdrop closes the dialog, matching native expectations.
  dialog.addEventListener("click", function (event) {
    if (event.target === dialog) dialog.close();
  });
})();
