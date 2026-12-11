# Costs and limits

The design goal is the same for all five apps: **Cloudflare hosting costs $0
within documented free allowances; AWS S3 is the only expected bill.**

Figures below were checked against Cloudflare's documentation in November 2026.
Providers change limits; confirm against the linked pages before making a
money-sensitive decision.

## Cost breakdown

| Component | Expected cost |
| --- | --- |
| Cloudflare static UI (S3 Browser) | **$0** — static-asset requests are free and unlimited |
| Cloudflare Worker | **$0** within the free allowances (100,000 requests/day, 10 ms CPU per invocation) |
| Cloudflare Access | **$0** on the Zero Trust Free plan for teams under 50 users |
| Cloudflare Workers Logs | $0 within the free allowance; see the pricing note below |
| AWS S3 storage | Paid — normal S3 rates |
| AWS S3 requests | Paid — including requests the Workers make |
| AWS data transfer out of S3 | Paid by AWS pricing; Cloudflare does not charge egress. Video egress is far larger than photo or audio egress |
| Database, Cloudflare Queue, KV, R2, Durable Objects | **$0 — not used by any app** |

Sources:

- [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
- [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)
- [Static assets billing and limitations](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/)
- [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
- [Cloudflare Observability pricing](https://developers.cloudflare.com/observability/pricing/)
- [Zero Trust / Access plans](https://www.cloudflare.com/sase/products/access)

## Free allowances (Workers Free)

| Limit | Free plan | What it means here |
| --- | --- | --- |
| Requests | 100,000/day, reset at midnight UTC | Worker invocations only; S3 Browser's static assets are separate and free |
| CPU time | 10 ms per request | Waiting on S3 does not count; SigV4 signing and XML parsing do |
| Subrequests | 50 per invocation | Bounds how many objects one operation or page can touch |
| Memory | 128 MB per isolate | Not a practical constraint for these apps |
| Worker script size | 64 MiB uncompressed | All five bundles are well under 1 MiB |
| Static asset files | 20,000 per version, 25 MiB each | S3 Browser publishes a handful; Photo, Audio and Video serve their assets through the Worker |
| Workers per account | 100 | Five at most here |
| Log events | 0.5 GB/day ingestion, 7-day retention | Since 1 December 2026; see the pricing note |

### The free plan fails, it does not bill

On Workers Free, exceeding an allowance produces an error rather than a charge:

- More than 100,000 requests in a UTC day → **Error 1027**.
- Sustained CPU over 10 ms per request → the invocation is terminated.

There is no automatic upgrade and no overage invoice. Money appears only when you
choose a paid plan or product.

## Per-app profile

| | S3 Browser | Photo Browser | Audio Browser | Video Browser |
| --- | --- | --- | --- | --- |
| **Bundle** | Well under 1 MiB | Well under 1 MiB | Well under 1 MiB | Well under 1 MiB |
| **Polls while open?** | Yes — `/api/operations` every 1.2 s | No | No | No |
| **Page requests** | One per listing mutation; downloads stream through the Worker | One per page, plus one per authenticated CSS/JS asset | One per page, plus one per authenticated CSS/JS asset | One per page, plus one per authenticated CSS/JS asset |
| **Media requests** | Through the Worker | Direct browser → S3 via presigned URLs | Direct browser → S3 via presigned URLs | Direct browser → S3 via presigned URLs, with range requests |
| **Static assets** | Served as free Workers static assets | Served through the Worker after auth, so each counts | Served through the Worker after auth, so each counts | Served through the Worker after auth, so each counts |
| **Subrequest style** | One per object operation | 1 per browse page (5 with a filter), 3 per photo page; self-capped at 30 | 1 per browse; 0 or 1 per play (playlist mode), plus playlist reads | 1 per browse page; 1 `HEAD` plus up to 5 listing pages per video page |

Bundle sizes change with dependencies and code; run `npm run check:deploy` in
each app for the current size.

## Request budgets

### S3 Browser

The UI polls `GET /api/operations` every 1.2 seconds while a tab is open:

```
1 request / 1.2 s = 3,000 requests/hour ≈ 72,000 requests/day
```

That single idle tab consumes most of the 100,000/day allowance. Two idle tabs
will exhaust it. Practical guidance:

- Close the tab when you are done.
- Browsing costs little: one request per 1,000 keys listed, one per download.
- A daily session of normal use is a few thousand requests, not tens of thousands.

### Photo Browser

There is no polling. A page view is one Worker request; each authenticated
`styles.css` and `viewer.js` fetch is another. Images do **not** count: the grid
and full-size viewer fetch presigned S3 URLs directly. A gallery page with 48
tiles therefore costs one page request plus assets, not 49 Worker requests.

### Audio Browser

There is no polling. A browse page is one listing request, plus at most three
small playlist reads when it shows entry counts. A track page is one request plus
the page's assets. Each list play is one `/api/play` request; a playlist play adds
one bounded playlist read. Audio bytes and range requests go directly to S3. A
retry after a dead URL makes a second request, not a stream through the Worker.

### Video Browser

There is no polling. A browse page is one listing request: up to five when the page
must skip non-video objects or apply a filter. A video page is one request plus up
to five listing reads, then two local signatures. Playback, seeking and download
bytes go directly from the browser to S3.

Video costs far more in bytes than photo or audio, because each viewing transfers
the whole file from S3. The Worker request count stays small; the AWS
data-transfer line is the one to watch.

## Subrequest budgets

Each S3 call is one subrequest from the Worker invocation.

### S3 Browser operations

| Operation | Subrequests per object | Practical ceiling (50 budget) |
| --- | --- | --- |
| Download | 2 (`HeadObject` + `GetObject`) | One object per request |
| Copy | 1 (`CopyObject`) | ~50 objects |
| Move | 2 (copy + delete) | ~25 objects |
| Rename | 2 (copy + delete) | One object |
| Delete | 1 (`DeleteObjects`) | ~50 objects |

A single queued operation runs inside one invocation, so a bulk move of 100
objects fails part-way. Batch large jobs; failures are reported but not rolled
back.

### Photo Browser

| Route | Subrequests | Notes |
| --- | --- | --- |
| `GET /browse` | 1 + folder scan | 5 with a filter; an unfiltered root adds a top-level scan of up to 1,000 keys per call |
| `GET /photo` | 3 | `HeadObject` + ranged `GetObject` + one listing for previous/next |
| `GET /api/health` | 0 | |
| Images | 0 Worker subrequests | Browser ↔ S3 directly |

The Worker caps itself at 30 subrequests per invocation.

### Audio Browser

| Route | Subrequests | Notes |
| --- | --- | --- |
| `GET /browse` | 1 + up to 3 playlist reads | The listing scan is bounded; playlist counts read only the first three |
| `GET /track` | 1 + bounded scan | `HeadObject` plus a listing for previous/next |
| `GET /playlist` | 1 + 1 playlist read | The file is read with one ranged GET |
| `GET /api/play` | 0 without `playlist`; 1 with it | Playlist mode re-reads and validates membership |
| Audio bytes | 0 Worker subrequests | Browser ↔ S3 directly |

### Video Browser

| Route | Subrequests | Notes |
| --- | --- | --- |
| `GET /browse` | 1, up to 5 | More when non-video objects are skipped or a filter is applied |
| `GET /video` | 1 `HEAD` plus up to 5 listing pages | The listing finds previous/next and the page boundary |
| `GET /api/health` | 0 | |
| Playback and download bytes | 0 Worker subrequests | Browser ↔ S3 directly, with range requests |

## CPU

10 ms per invocation is the risk worth watching. The AWS SDK signs each request
and parses XML; a 1,000-key listing is the heaviest S3 Browser request. Photo
Browser measured its custom presigner at about 1 ms for 48 tiles in workerd, versus
about 9 ms for the SDK presigner, which is why the custom signer ships. Audio
Browser and Video Browser use the same custom-presigner approach. Video Browser
signs two URLs per video page, so presigning stays cheap there too. Production CPU
per request is not measured for any app in this repository.

## Workers Logs pricing note

Since **1 December 2026**, Workers Logs uses Cloudflare's unified Observability
pricing: the Free plan includes **0.5 GB of ingestion per day with 7-day retention
and no overage purchase** — ingestion stops at the allowance instead of billing.

`observability.enabled: true` stays in the Worker configs because the Workers log
sparingly on unexpected errors. That is far below that allowance, and on the
Free plan it cannot generate a charge.

## Cloudflare Access

Access is part of the Zero Trust platform. The Free plan is $0 and is aimed at
teams under 50 users; larger deployments move to per-user pricing (roughly
$7/user/month on pay-as-you-go). This fits a personal or small-team deployment.

Access brings its own limits (session duration, policy rules, log retention of
about 24 hours on Free). Those are configuration constraints rather than billing
ones.

## What could still cost money

1. **A Workers Paid subscription** ($5/month minimum). Not required and not
   configured by any app. If you enable it, requests, CPU and logs start billing
   past their included usage.
2. **More than 50 Access users**, which moves the Zero Trust account to a paid
   plan.
3. **AWS S3** storage, requests and data transfer out of AWS. Also any other AWS
   feature you enable: versioning storage, S3 server access logs, CloudTrail data
   events.
4. **Custom domains** are not required and are not used.
5. **Larger Workers** if you add heavy dependencies: the size limit is 64 MiB
   uncompressed, and the 10 ms CPU ceiling bites long before that.

## Cost-control checklist

Shared:

- [ ] Account is on **Workers Free**; no payment method attached for Workers
- [ ] No KV, D1, R2, Queues or Durable Objects created for these apps
- [ ] Access is the only Zero Trust feature enabled; user count under 50
- [ ] `observability.enabled` left at default; no high-volume logging added
- [ ] AWS IAM keys are scoped to the buckets you meant to expose

S3 Browser:

- [ ] Tabs are closed after use (the 1.2 s poll is the biggest request consumer)
- [ ] Bulk moves/copies/deletes are batched to stay under subrequest limits

Photo Browser:

- [ ] Pages are not embedded or refreshed in a loop; each view is a Worker request
- [ ] Thumbnails, if configured, are pre-generated rather than resized in the Worker

Audio Browser:

- [ ] Tracks are not left retrying in a loop; one play is one `/api/play` request
- [ ] Playlists stay small enough for the bounded read (64 KiB, 500 entries)

Video Browser:

- [ ] Videos are watched, not embedded in a page that reloads in a loop
- [ ] `PRESIGN_TTL_SECONDS` covers the longest video people are expected to watch
- [ ] The largest videos are acceptable in the AWS data-transfer estimate

## Estimating your own usage

Rough daily request count for S3 Browser:

```
requests/day ≈ (minutes with a tab open × 50) + (folders browsed × pages) + downloads
```

A one-hour session with a tab open is about 3,000 poll requests plus a few dozen
real ones. Leaving a tab open around the clock is what gets near the ceiling.

For Photo, Audio and Video Browser, count page views plus authenticated asset
requests; media bytes go directly to S3 and do not consume Worker requests. Video
Browser's cost is in the bytes, not in the requests. Check actual usage in the
Cloudflare dashboard under each Worker's metrics (requests and CPU time per day).
