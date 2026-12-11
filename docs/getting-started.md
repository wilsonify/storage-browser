# Getting started (users)

This guide is for someone who has been given access to one or more of the
browsers. You do not need AWS keys, a Cloudflare account, or anything installed.

Your admin gives you a URL for each app you can use. Each app is a separate
deployment with its own hostname, so bookmark each one you need. One URL can
serve more than one bucket: Video Browser, for example, opens its default bucket
and offers a switcher for the others.

- [S3 Browser](#s3-browser) — manage files
- [Photo Browser](#photo-browser) — view photos
- [Audio Browser](#audio-browser) — listen to MP3s and playlists
- [Video Browser](#video-browser) — watch videos
- [Document Browser](#document-browser) — find documents in a catalogue

## Signing in

All hosted apps sit behind Cloudflare Access. Open the URL and you are redirected
to the Access login page before the app loads. Sign in with the identity your
admin configured (an emailed one-time PIN, or your organisation's identity
provider). There is no separate password for any of the browsers.

When something fails, the stage that failed matters:

| What you see | Meaning | Who can fix it |
| --- | --- | --- |
| A Cloudflare login, "Forbidden", or a redirect loop before the app appears | Access is doing its job; your account is not covered by the policy, or your session expired | Admin |
| The app loads, but API calls return `401 Unauthorized` | No valid Access token reached the Worker. This is a deployment/route problem, not something you can fix | Admin |
| `503 Authentication is not available` | The deployment is missing its Access team domain or audience, or cannot reach the signing keys | Admin |
| `503 Object storage is not configured` | AWS credentials are missing on the Worker | Admin |

## S3 Browser

S3 Browser is the read-write file manager. It has a hosted variant and a
local/desktop variant; the differences matter.

### Browse

The hosted UI has a bucket sidebar, a breadcrumb bar, a file table and an
operations panel.

| Action | How |
| --- | --- |
| Open a folder | Double-click, or select and press `Enter` |
| Go up one level | `Backspace`, or the **Up** button |
| Back / forward through history | The ← and → toolbar buttons |
| Refresh the current folder | The **Refresh** button |
| Sort | Click a column header (name, size, date) |
| Filter this folder | Type in the search box, or press `Ctrl+F` (`Cmd+F` on macOS) or `/` |

Filtering and sorting apply to what is currently loaded. Large prefixes load in
pages of 1,000 objects as you scroll; scroll to the end before concluding
something is missing.

Folders are S3 prefixes, not real directories. A prefix "containing" objects is
an illusion of shared name segments, which is why an empty folder can disappear.

### Select and download

| Action | How |
| --- | --- |
| Select one | Click a row |
| Add or remove one | `Ctrl`-click (`Cmd`-click) |
| Select a range | `Shift`-click, or `Shift+↑` / `Shift+↓` |
| Select all loaded | `Ctrl+A` (`Cmd+A`) |
| Move focus without selecting | `↑` / `↓`, `Home`, `End` |

Right-click a row or the empty area for the context menu. To download, select the
file and press `Enter`, double-click it, or use **Download** in the context menu.
The object opens in a new tab and is streamed through the Worker.

Downloads are full objects. Seeking inside a large audio or video file is not
supported, and folder download is not available; download the objects you need.

### Copy, move, rename and delete

These are queued operations. The UI returns immediately and reports progress in
the operations panel; a queued operation is not a finished one.

| Action | How | Notes |
| --- | --- | --- |
| Copy | `Ctrl+C`, navigate, then `Ctrl+V` | Or drag rows onto a folder |
| Cut / move | `Ctrl+X`, navigate, then `Ctrl+V` | Implemented as copy-then-delete |
| Drag to move | Drag rows onto a folder or bucket | Same bucket only for an internal move |
| Rename | Select one item, press `F2` | Prompts for a new name |
| Delete | `Delete`, or the context menu | Asks for confirmation |

**Move is copy-then-delete, not atomic.** If a move fails part-way you can end up
with both copies or with some objects moved and others not. Read the operation's
error and result before assuming it completed. Retry a failed operation from the
operations panel rather than repeating the whole action.

Deleting a folder prefix deletes the keys under it. There is no recycle bin and
no versioning UI; recovery depends on the bucket's AWS configuration.

The operations panel polls while the page is open. **Retry** is available only for
failed operations. **Cancel** sets a flag the running operation checks between
objects; work already done is not rolled back, so a cancelled move may have moved
some objects.

### Local and desktop use

The local and desktop variants use the same UI against a Node backend on your
machine. They support drag-and-drop uploads and keep the operation queue on disk,
so history survives restarts. The hosted Worker supports neither local uploads
nor a durable queue.

```bash
cd s3-browser
npm install
npm start           # http://127.0.0.1:3737
```

The backend uses your AWS CLI profile (default `personal`) or standard AWS
environment variables. See the [S3 Browser README](../s3-browser/README.md) for
building the standalone Windows executable, the desktop shell and Helm.

### Hosted limits to expect

- **Dropping files from your computer does not upload them.** The hosted Worker
  rejects that operation because it cannot read your filesystem.
- **Long operations can fail part-way.** A queued operation runs inside one
  Worker invocation with a subrequest budget. Copying or moving more than roughly
  25 objects, or deleting more than roughly 50, can hit that ceiling. Batch large
  jobs.
- **History is not durable.** If the Worker restarts, the operations list resets.
  Do not use it as an audit log.
- **Everyone admitted by the Access policy shares the same S3 permissions.**
- **An idle tab consumes requests.** The operations panel polls about every 1.2
  seconds, which can approach the free daily allowance. Close the tab when done.

## Photo Browser

Photo Browser is a read-only gallery over a private bucket. It is hosted only.

### Browse

The root page lists browsable folders. Open a folder to see a responsive grid of
photos with captions. Thumbnails load lazily as you scroll.

Sorting and filtering apply to the objects examined for the current page, never
to the whole folder. A filter examines at most 1,000 objects and says so. Links
that ask for favourites or tags (`fav=`, `tag=`) report that those filters are not
available yet; they are not silently ignored.

### Open and view

Click a photo to open it in a full-size dialog. Use **Previous** / **Next** or the
left and right arrow keys to move through the folder, and `Escape` to close. The
`/photo` page is the no-JavaScript path and also offers previous/next links.

### Photo details

The photo page separates three kinds of information:

- **S3 object metadata** — key, size, content type, last modified and related
  stored-object facts, in a collapsed disclosure.
- **Image metadata (EXIF)** — camera, lens, exposure, capture time, dimensions and
  GPS when present.
- **Application metadata** — reserved for a later phase; not editable today.

Inspection is explicit about uncertainty: `complete` means the header was read
and metadata found; `absent` means the whole file was read and has no EXIF;
`truncated` means the inspection window (128 KiB) ended first; `malformed` means
the whole file was read but its metadata block is incomplete; `unsupported` means
that file type is not parsed. JPEG EXIF is supported; PNG, WebP and GIF expose
dimensions; TIFF and HEIC are reported as unsupported rather than guessed at.

### Read-only, by design

There are no uploads, deletes, moves, renames, copies, metadata edits, tags or
favourites. The only actions are viewing and opening/downloading the original.

### Limits

- Thumbnails are not generated on demand. By default the grid loads the original
  with lazy loading; an admin can configure a pre-generated thumbnail tree.
- A tile can point at an object the bucket will not serve. The page replaces a
  failed image with a "no preview" placeholder; the detail page explains when an
  object is inaccessible.
- Folder lists below the root are page-scoped, like the photo grid.

## Audio Browser

Audio Browser is a read-only MP3 browser and player. It is hosted only.

### Browse and play

Folders, tracks, sizes and modification dates are listed with breadcrumbs and
pagination. Non-MP3 objects are counted ("Not shown: N objects that are not MP3
audio") rather than silently dropped. Sorting applies to the tracks on the page;
a filtered request scans at most five listing pages, and the page states the
bound it used.

Each track row has a play control when JavaScript is available. Without
JavaScript, the play controls stay hidden and every row remains a link to its
track page.

### Track page

The track page has a native `<audio controls>` player, previous/next links, a
download link and the S3 object facts in a collapsed disclosure. Playback and
seeking go directly from the browser to S3 through a short-lived presigned URL.

The page prints when its signed URL expires (one hour by default). If a long track
outlives that URL, a seek after expiry fails until you reload the page. Playback
that already buffered keeps going.

### Play from the list

With JavaScript, a sticky bar follows the list:

- **Play** starts the row you choose; **Previous** / **Next** move through the
  page's tracks in order.
- The bar shows the title and "n of m", and says "end of playlist" at the last
  playlist entry.
- At the end of a browse page, it offers **Continue to the next page**.
- A signed URL that dies mid-track is re-minted once and resumes where it
  stopped; a second failure is shown and the play button retries.

Playback is page-scoped. Opening another page stops it; there is no browser
storage, history or cross-page queue.

### Playlists

A playlist is a UTF-8 `.m3u` file stored beside the tracks. It must be a direct
child of the folder you open (for example `albums/alpha/list.m3u` for
`prefix=albums/alpha/`). The folder page lists playlists in a **Playlists**
section; open one to see its queue and play it in file order.

- `#EXTM3U` and `#PLAYLIST:<name>` are supported; the playlist name becomes the
  page title, otherwise the file name is used.
- `#EXTINF` titles and durations are shown; a missing or malformed value falls
  back to the file name and is not fatal.
- Nested relative paths, spaces, literal `%`, duplicates and file order are kept.
- Invalid entries are listed separately with a reason rather than silently
  dropped: absolute paths, URLs, drive letters, traversal and unsupported types
  are invalid per entry.
- Any HLS tag (`#EXT-X-`) rejects the whole file. `.m3u8` is treated as HLS and is
  not supported. Playlist editing and URL imports do not exist.
- Entry counts are resolved MP3 entries, not verified objects. S3 is asked for an
  object only when it plays, so a missing object fails at that point.
- A playlist re-read on every play means a changed file is authoritative: if your
  current entry was removed or altered, that play reports a clear error while
  other entries and Previous/Next remain usable.

### Limits

- MP3 only; there is no ID3 parsing, transcoding, waveform or listening history.
  Titles come from file names, playlist `#EXTINF` metadata, or the browser's own
  decoder.
- Playback support is whatever the visitor's browser supports for MP3.
- Sorting and filtering are page-scoped; there is no folder-wide search.
- The first three playlists on a folder page have their entry counts read; the
  rest say "Entry count unavailable".

## Video Browser

Video Browser is a read-only video browser and player. It is hosted only. One
deployment can serve several buckets, and a **bucket switcher** in the header
moves between them.

### Browse

The root page lists folders. Open one to see its videos with size and
modification date, a breadcrumb trail and a pager.

| Action | How |
| --- | --- |
| Open a folder | Click its name |
| Go back up | Click a folder in the breadcrumb trail |
| Move to another bucket | The switcher in the header |
| Filter this folder | Type in **Filter filenames**, then press **Apply** |
| Sort | Pick **Name**, **Modified** or **Size**, then press **Apply** |
| Move through pages | **Next page**, or **First page** to start again |

The page prints "Bucket:" with the alias you are in. It shows the alias label,
such as `Tele` or `Mov`, never the S3 bucket name.

Filtering and sorting apply to the videos examined for the current page, never to
the whole folder. A request reads at most five listing pages, and a filtered
request examines at most 1,000 objects. The page states the bound it used, so a
short result says why it is short.

Objects that are not playable video are counted ("Not shown: 2 objects that are
not playable video"). A video that is not on this page may be on the next one.

### Buckets and aliases

Each bucket has a short alias. The URL carries the alias only for a bucket that
is not the default: `/browse` is the default bucket, `/browse?b=mov` is the `mov`
bucket.

- Switching bucket keeps the folder, the filter and the sort.
- An alias this deployment does not define is a `400` page. It never opens a
  different bucket.
- A video that exists only in another bucket is a `404` here. You cannot reach
  another bucket by editing the URL.
- A bookmark of `/browse` follows the default bucket when the admin changes it. A
  bookmark with `?b=` keeps pointing at that bucket.

### Play and seek

Open a video to get its own page and a native player. Playback and seeking go
straight from your browser to S3 through a short-lived signed link, so no video
byte passes through the app server. Seeking works in both directions, including
near the end of a long file.

When a video ends, the next video on the page starts. At the last video of a
page, **Continue to the next page** loads the next listing page and playback
follows it. The page also has **Previous video**, **Next video** and **Back to the
folder** links.

The page prints when its signed link expires (one hour by default). Playback that
already buffered keeps going. A seek after expiry fails, and the player then
shows the expiry and a **Reload and resume** button. That button signs a new link
and puts you back at the same position.

A video the browser cannot decode shows a message that names both likely causes:
an unsupported codec, or a link that object storage refused. Use **Download the
video**, try another browser, or reload for a new link.

### What it plays

The extension decides whether an object is listed as video:

| Extension | Plays when |
| --- | --- |
| `.mp4`, `.m4v` | The browser supports H.264 video with AAC audio. This is the safest choice. |
| `.webm` | The browser supports VP8 or VP9. |
| `.ogv` | The browser supports Theora. This has the least support. |

Other containers (`.mov`, `.mkv`, `.avi`) are counted as not playable and can
only be downloaded. The app does not read the codec inside the file, so a video
with a listed extension can still fail to play.

### Download

**Download the video** saves the original file. The download link is a separate
signed link, so nothing is re-encoded or rewritten.

### Limits

- No thumbnails or posters. The player shows the first frame after it reads the
  file header.
- No HLS or DASH, no subtitles, no playlists and no watch history.
- No uploads, deletes, moves or renames. The app never writes to S3.
- Sorting and filtering are page-scoped; there is no search across folders.
- A temporary AWS key can end before the signed link does, so a `403` before the
  printed expiry is possible. Reload for a new link.
- An MP4 without its index at the front ("faststart") can start slowly. The app
  cannot change the file.

## Document Browser

Document Browser is a read-only catalogue of a document archive. It keeps its own
index in a Cloudflare D1 database, so it can filter, tag and annotate documents
without listing the bucket on every request. Its full guide, including the inbox,
tags and notes, is the [Document Browser README](../document-browser/README.md).

## Troubleshooting

| Symptom | Likely cause | Who can fix it |
| --- | --- | --- |
| Login loop, "Forbidden", or no app | Email/identity not in the Access policy, or an expired session | Admin |
| App loads, but every API call is `401` | The Access token is not reaching the Worker, or the Access application is attached to a different route | Admin |
| `503 Authentication is not available` | `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` missing or wrong, or the JWKS endpoint is unreachable | Admin |
| `503 Object storage is not configured` | AWS secrets are missing on the Worker | Admin |
| S3 Browser operations fail with AWS permission errors | The IAM key lacks the action, the region is wrong, or the bucket is outside the allow-list | Admin |
| S3 Browser operations disappear after a while | The hosted queue is module-local memory, not durable | Known limitation |
| Photo tile shows "no preview" | The object is denied or deleted; the listing does not check every object up front | Admin or bucket owner |
| Audio seek stops working after a while | The presigned URL expired; reload the page | You; admin can raise the TTL |
| An audio playlist entry reports it is no longer available | The playlist changed and that exact entry is no longer a member; choose another entry | Playlist owner |
| Video returns `400 Bad Request` for a bucket alias | The URL has `?b=` with an alias this deployment does not define | Use an alias the page shows, or remove `?b=` for the default bucket |
| A video link returns `404` | The video is in another bucket, or it was moved or deleted | Use the bucket switcher to look in the other bucket |
| Video stops and offers **Reload and resume** | The signed playback link expired; playback that already buffered still works | Click **Reload and resume** |
| Video says it "could not be played" | The browser does not support the file's codec, or object storage refused the link | Use the download link, try another browser, or reload for a new link |
| `Error 1027` | The deployment's daily free request allowance is exhausted | Admin; wait for the UTC reset |

## Close your tabs

The hosted S3 Browser polls while a tab is open and is the only app that does so.
Closing tabs when you finish keeps the deployment inside its free request
allowance. Photo, Audio and Video Browser do not poll; they make requests as you
navigate and play.
