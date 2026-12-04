// Playlist page conveniences: copy every source path line in file order.
//
// The server renders the complete source-path list, invalid entries included, on
// the button itself, so this script never rebuilds a path from the resolved key
// and never reorders the file: what is copied is exactly what the .m3u said,
// spaces, commas, apostrophes, `#` and `%` included.

const button = document.querySelector("[data-copy-playlist-paths]");
const status = document.querySelector("[data-copy-status]");

function setStatus(message) {
  if (status) status.textContent = message;
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  try {
    if (!document.execCommand("copy")) throw new Error("copy failed");
  } finally {
    area.remove();
  }
}

if (button) {
  let paths = [];
  try {
    const parsed = JSON.parse(button.getAttribute("data-copy-paths") || "[]");
    if (Array.isArray(parsed)) paths = parsed.filter((value) => typeof value === "string");
  } catch {
    paths = [];
  }

  if (paths.length) {
    button.hidden = false;
    button.addEventListener("click", async () => {
      try {
        await copyText(paths.join("\n"));
        setStatus(`Copied ${paths.length} ${paths.length === 1 ? "path" : "paths"} in file order.`);
      } catch {
        setStatus("The browser refused the clipboard write. Select the paths and copy them manually.");
      }
    });
  }
}
