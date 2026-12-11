# Storage Browser documentation

This repository contains five independent browsers for a **private S3 bucket**.
They share a deployment model, not a codebase: Cloudflare Access admits the
person, a Cloudflare Worker verifies the Access JWT, AWS credentials stay in
Worker secrets, and S3 remains private. Only Document Browser keeps state of its
own: a D1 metadata catalogue. None of them uses KV, R2, a Durable Object or a
Cloudflare Queue.

**Read-only or read-write:** S3 Browser is the only app that changes objects. The
other four read from S3 and never write to it.

| App | What it is for | Objects | Writes | How it runs |
| --- | --- | --- | --- | --- |
| **S3 Browser** | General file manager: browse, download, copy, move, rename, delete | Any S3 object | **Yes** — copy/move/rename/delete; uploads in local/desktop | Local Node, Windows exe, Tauri desktop, Docker/Helm, or hosted Worker |
| **Photo Browser** | Private photo gallery: folders, thumbnails, full-size viewer, EXIF | Images | **No** | Hosted Worker only |
| **Audio Browser** | Private MP3 browser and player, including `.m3u` playlists | MP3 and `.m3u` | **No** | Hosted Worker only |
| **Video Browser** | Private video browser and player; playback from presigned S3 URLs, one deployment can serve several buckets | MP4/M4V, WebM, OGV | **No** | Hosted Worker only |
| **Document Browser** | Document catalogue and organiser: folders, filters, hierarchical tags, inbox, notes, PDF viewer | Documents, images, text | **No** — metadata only, in D1 | Hosted Worker only |

Any app can point at the same bucket or at a different bucket. Each deployment
has a default bucket plus an allow-list, and users navigate prefixes from the
app's root. Photo and Audio Browser open one bucket per deployment. Video
Browser can serve several, each with a short alias (`?b=mov`) in the URL.

## Which app should I use?

- **Upload, rename, move, copy or delete files** → [S3 Browser](getting-started.md#s3-browser).
  It is the only app with write operations.
- **Look through a private photo library** → [Photo Browser](getting-started.md#photo-browser).
  Read-only, server-rendered, with a lightbox and EXIF details.
- **Listen to an MP3 library or a playlist** → [Audio Browser](getting-started.md#audio-browser).
  Read-only, with a page-scoped queue player and `.m3u` support.
- **Watch videos from one or more buckets** → [Video Browser](getting-started.md#video-browser).
  Read-only, with direct-to-S3 playback and seeking, and a bucket switcher.
- **Catalogue and organise a document archive** → [Document Browser](../document-browser/README.md).
  Read-only for S3, but it keeps a D1 metadata catalogue so the archive can be
  filtered, tagged and annotated without listing the bucket on every request.
- **Need to run without Cloudflare** (local Node, Windows executable, Tauri
  desktop, Docker or Helm) → S3 Browser only. Photo, Audio, Video and Document
  Browser are hosted Workers.
- **Need range requests, or to seek inside a video** → Photo, Audio and Video
  Browser fetch media directly from S3, so range requests work. The hosted S3
  Browser downloads whole objects and cannot seek.
- **Upload files** → local or desktop S3 Browser only. The hosted Worker accepts
  `POST /api/upload` (single `PUT`, 50 MiB per file) but the shipped UI does not
  call it. Use the local/desktop app for large or resumable transfers.

## Start by role

| You are… | Read |
| --- | --- |
| **A user** given access to one or more deployments | [Getting started](getting-started.md): [S3 Browser](getting-started.md#s3-browser) · [Photo Browser](getting-started.md#photo-browser) · [Audio Browser](getting-started.md#audio-browser) · [Video Browser](getting-started.md#video-browser) · [Document Browser](getting-started.md#document-browser) |
| **A developer** running, testing or changing the code | [Development](development.md) |
| **An admin** deploying a Worker | [Cloudflare deployment](cloudflare-deployment.md): [S3 Browser](cloudflare-deployment.md#s3-browser) · [Photo Browser](cloudflare-deployment.md#photo-browser) · [Audio Browser](cloudflare-deployment.md#audio-browser) · [Video Browser](cloudflare-deployment.md#video-browser) |
| **An admin** responsible for keys, policies and blast radius | [Security model](security.md) |
| **Anyone** deciding whether this fits a free Cloudflare account | [Costs and limits](costs-and-limits.md) |

## Shared model

```
Browser ──► Cloudflare Access ──► Worker ──► S3
   │            login + policy       │
   │                                 ├─ S3 Browser: API operations and downloads
   │                                 ├─ Photo/Audio/Video: server-rendered pages
   │                                 └─ Document Browser: catalogue in D1,
   │                                    content streamed same-origin
   └── photo/audio/video media ──► presigned S3 URL ──► S3
```

Two independent gates protect S3:

1. **Cloudflare Access** decides who may reach the hostname at all.
2. **The Worker** verifies the Access JWT on every privileged request, so a route
   without an Access policy is still not usable.

CORS is not authentication. It only decides which browser origins may read
responses; the server-rendered apps have no CORS surface because their pages are
same-origin.

Photo, Audio and Video Browser never proxy media bytes. The Worker mints a
short-lived presigned URL and the browser fetches the object directly from S3,
which keeps media traffic and CPU out of the Worker. S3 Browser streams downloads
through the Worker instead. Document Browser does both: it streams content through
the Worker because the no-CORS bucket makes a cross-origin fetch unreadable to
PDF.js, and it presigns "download original" links that the browser follows.

## What you need

- One or more **private S3 buckets** (or an S3-compatible endpoint such as MinIO).
- A **least-privilege IAM key** per app: read/write for S3 Browser, read-only for
  Photo, Audio, Video and Document Browser. A Video Browser key needs
  `s3:ListBucket` and `s3:GetObject` on every bucket in its `BUCKETS` map.
- A **Cloudflare account** on the Workers Free plan and a Cloudflare Access policy
  for each hostname. A custom domain is not required.
- **Node.js 22.8 or newer** to run, test or deploy the code.

You do **not** need KV, R2, a Durable Object, a Cloudflare Queue, a container or an
always-on server for the hosted variants. Document Browser uses one D1 database
for its catalogue; the other apps keep no state.

## Repository map

```
storage-browser/
├── s3-browser/       # Read-write file manager; local Node, desktop, hosted Worker
├── photo-browser/    # Read-only photo gallery Worker
├── audio-browser/    # Read-only MP3 player Worker
├── video-browser/    # Read-only video player Worker; one deployment, many buckets
├── document-browser/ # Read-only document catalogue Worker (D1 metadata)
├── helm/             # Helm chart for S3 Browser on a local k3s cluster
├── Dockerfile        # Container image for the S3 Browser Node backend
└── docs/             # These documents
```

Each app is a standalone npm package with its own `package.json`, tests and
gitignored deployment config. Installing one app does not install the others.

## Documentation map

| Document | Audience | Scope |
| --- | --- | --- |
| [Getting started](getting-started.md) | Users | Sign-in and per-app usage |
| [Development](development.md) | Developers | Layout, local dev, architecture, tests |
| [Cloudflare deployment](cloudflare-deployment.md) | Admins | Config, secrets, Access, verification |
| [Security model](security.md) | Admins, developers | Trust boundaries, IAM, exposure |
| [Costs and limits](costs-and-limits.md) | Everyone | Free allowances and per-app budgets |
| [`s3-browser/README.md`](../s3-browser/README.md) | Everyone | Full S3 Browser reference |
| [`photo-browser/README.md`](../photo-browser/README.md) | Everyone | Full Photo Browser reference |
| [`audio-browser/README.md`](../audio-browser/README.md) | Everyone | Full Audio Browser reference |
| [`video-browser/README.md`](../video-browser/README.md) | Everyone | Full Video Browser reference: containers, bucket aliases, expiry recovery, IAM and the test matrices |
| [`document-browser/README.md`](../document-browser/README.md) | Everyone | Full Document Browser reference |
| [`docs/document-browser/`](document-browser/PLAN.md) | Developers, admins | Document Browser [plan](document-browser/PLAN.md), [architecture](document-browser/ARCHITECTURE.md), [security](document-browser/SECURITY.md), [operations](document-browser/OPERATIONS.md) and [tag taxonomy](document-browser/TAG-TAXONOMY.md) |
| [`s3-browser/scripts/coverage.mjs`](../s3-browser/scripts/coverage.mjs) | S3 Browser maintainers | S3 Browser coverage scope and its 80/80/80 thresholds, printed on every run |

## What none of the apps do

- **No per-user authorization.** Everyone admitted by an Access policy can do
  everything that deployment's IAM key allows. There are no roles, sharing links
  or per-prefix scoping.
- **No application audit trail or backup.** Cloudflare logs requests; object-level
  history needs S3 server access logs or CloudTrail, both off by default.
- **No content index or OCR.** Document Browser's catalogue covers metadata
  (names, paths, tags, notes), never document contents, and no app extracts text
  from files.
- **No free S3.** Cloudflare hosting fits its free plan, but AWS storage, requests
  and data transfer are paid. See [costs and limits](costs-and-limits.md).
