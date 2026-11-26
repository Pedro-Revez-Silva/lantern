# Provider catch-up (finite provider HLS)

Lantern can play a **finished past programme** from an IPTV provider's own
archive, for channels a server administrator has explicitly reviewed. It is
off by default. It is separate from the rolling [pause buffer](live-timeshift.md),
from ordinary live and from [DVR](dvr.md): nothing is recorded, retained or
written to progress, history, requests, recordings or the library.

This is one G2 increment: finite MPEG-TS provider HLS archives declared with
Kodi's `default` or `append` conventions. Other transports, archive formats and
proof shapes remain explicit G2 work (see [Not supported](#not-supported)). It
is not evidence that any real provider's archive matches its guide.

The implementation is `src/server/tv-catchup.ts` (runtime),
`src/server/tv-catchup-template.ts` (pure declaration/playlist rules),
`src/server/tv-catchup-http.ts` (routes) and `src/lib/tv-catchup.ts` (client
contract), with narrow hooks in `tv.ts` (`parseM3u` hint capture,
`catchupRuntime`), `http.ts`, `store.ts` (option and guide-end provenance), `tv-guide.ts` and `operations.ts`
(restore).

## Configuration and operator review

| Variable               | Values                                                                                                                                                                             |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LANTERN_IPTV_CATCHUP` | Unset, empty or `off`: off (default). `reviewed`: reviewed channel bindings may play. Anything else is **invalid**: catch-up is refused everywhere and TV settings show the error. |

1. The playlist's `#EXTINF` attributes `catchup` (or `catchup-type`),
   `catchup-source` and `catchup-days` are kept **in server memory only** as a
   candidate per channel (bounded: 32/2048/8 characters). A declaration never
   enables anything and Lantern never guesses an archive address from the live
   address, provider name or current head.
2. A native, enabled server administrator whose profile and household have no
   content limit opens **Live TV → Guide settings → Catch-up**. Reading it never
   contacts a provider. Each declaring channel shows its mode, declared days,
   substitution names and whether its archive host is allowed — never the
   template, address, user information or tokens.
3. **Review catch-up** chooses a window (whole hours, at most the declared
   days) and creates a review with fixed facts and a 10-minute expiry. **Cancel**
   is first and focused. The channel must be matched to the guide and its
   archive host must be allowed (`LANTERN_IPTV_ALLOWED_ORIGINS`).
4. **Turn on catch-up** confirms that exact review. The actor is re-resolved
   after the request body and again inside the write transaction; the binding is
   recomputed; only the reviewing profile can confirm. Confirming the same
   review again returns the same receipt and writes nothing (replay-safe). If
   the reply is lost, the web dialog says the outcome is unknown and offers
   **Check status** (reads the review) and **Retry confirmation** (the same
   request).
5. **Turn off** disables a decision (idempotent).

### Binding and stale decisions

A decision stores source-bound evidence, not a grant to any address:
`digest(channel, live source key, declaration fingerprint, guide source, guide
mapping mode and id)`. The live source key already covers the playlist, guide
and allowed-origin configuration, the channel's original address (so a token
rotation counts), the video mode, the provider tuner group and a programme
selection. Any change makes the decision **stale** (no playback; re-review
needed). A channel with an MPEG-TS programme selection is refused, so a
selected multiplex never plays an unselected archive.

If the confirming administrator is later disabled, demoted, or gains a
profile/household content limit, the decision is durably **paused** at its next
evaluation; re-promotion never resumes it. A restore disables every decision
and deletes unconfirmed reviews; confirmed review receipts and the audit trail
(`tv_catchup_events`) are kept.

### Supported declarations

`catchup="default"` uses `catchup-source` as the full archive address;
`catchup="append"` appends the expanded `catchup-source` to the channel's
current address. `catchup-days` must be a whole number from 1 to 30. Every
other mode (`shift`, `flussonic*`, `xc`, `vod`, `timeshift`, …), a missing
window or template, a template without the programme start, an unknown or
unbalanced substitution, or a result that is not an HTTP(S) address is refused
with a fixed, address-free reason — never partly expanded.

Substitutions (all times **UTC**; `now` is the lease start):

| Token                                                                                 | Value                                                |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `{utc}`, `${start}`                                                                   | programme start, epoch seconds                       |
| `{utcend}`, `${end}`                                                                  | programme end, epoch seconds                         |
| `{lutc}`, `${now}`, `${timestamp}`                                                    | now, epoch seconds                                   |
| `{duration}` / `{duration:N}`                                                         | programme length in seconds / divided by N (1–86400) |
| `{offset:N}`                                                                          | (now − start) divided by N                           |
| `{Y}` `{m}` `{d}` `{H}` `{M}` `{S}`                                                   | start's UTC calendar parts, zero padded              |
| `{utc:F}` `{utcend:F}` `{lutc:F}` `${start:F}` `${end:F}` `${now:F}` `${timestamp:F}` | formatted UTC time; `F` is 1–32 of `YmdHMS-:._/`     |

Unit divisions round **outward** for unrestricted profiles. For content-limited
profiles, start date fields round up coherently to their representable UTC
boundary, end fields round down and durations are shortened from the latest
start implied by any coarse offset. A template too coarse to represent a
positive interval inside the airing refuses before any archive request. This
keeps the substituted interval inward even when offsets and durations are
combined; provider interpretation and wall clocks still need media bounds.
The substitutions follow the
[Kodi IPTV Simple catch-up](https://github.com/kodi-pvr/pvr.iptvsimple#catchup)
conventions; those are provider conventions, not proof of availability,
permission or alignment.

## Past programmes and historical access

`GET /api/tv/catchup/:channelId` returns the channel's status and a page
(default 20, at most 50, newest first) of airings from the **current
source-bound guide** that have a known start and end, are finished, last at
most eight hours and **start** inside the reviewed window. Clients never send
an address, start or end. The continuation is opaque and HMAC-protected; a
changed binding or profile refuses it (409) and clients reload.

Live access is never reused. A content-limited profile may play a past airing
only when all of these hold at the moment of every check:

- the channel has a current, source-bound classification within the limit;
- the airing has **at least one** rating and **every** rating is understood
  (built-in numeric age systems or reviewed rules), the resolved age is within
  the limit — an unrated airing does **not** inherit the channel floor;
- no other guide airing on the channel overlaps it;
- the guide explicitly declared this exact end; an inferred or legacy unknown
  stop cannot establish a historical permission boundary;
- the archive media is proven to stay inside it (below).

Anything else is masked exactly like the live guide ("Restricted programme",
no description, category, ratings or episode labels) with one uniform reason,
so the cause (adult, unrated, unknown label, overlap) is not revealed. The
existing live classifier's floor inheritance remains unchanged for live.
Unrestricted profiles see full metadata.

Live listings may still fill a missing `stop` from the next programme's start.
Separate server-only tables retain declared ends from ingestion through guide
mapping; old database rows remain unknown until a fresh guide supplies explicit
evidence. Reopening a database never promotes an inferred end. The end evidence
is part of each lease's binding and is rechecked on every read and heartbeat.
Guide refreshes replace the guide atomically, so only past airings the provider's
current guide still lists are offered; no extra historical guide retention is
implemented.

## Playback

`POST /api/tv/catchup/playback {channelId, programmeId, qualityCap?}` opens
**one finite lease per attempt**:

- The profile is re-resolved after the body. Setting, decision, binding,
  guide evidence, window and historical access are checked; the address is
  expanded server-side and must be on an allowed host.
- The lease is a **separate tuner slot** in the shared live manager, keyed by
  `catchup:` + the binding, airing, interval, address, limited mode and cap. It
  counts against `LANTERN_IPTV_TUNERS`, provider tuner-group budgets and the
  reviewed [tuner policy](dvr-tuner-policy.md) reservation gate. It never
  shares the current-live slot. Only an identical request (same device-free
  identity) joins it. It is viewer work: a due recording may preempt it, and
  only that lease's own viewer sees `tuner-preempted`. DVR keeps reading the
  current head and never the archive.
- The archive is fetched and accepted **once**, at lease start, through the
  existing `sourceFetch` (allowed origins, manual redirects with the full
  recheck before every hop, runtime Basic authentication, 10 s header and 20 s
  playlist deadlines, 4 MB playlists). Playlists are then served from that
  accepted copy, rewritten by Lantern (`PLAYLIST-TYPE:VOD`, `ENDLIST`, dense
  sequence, no provider tags or addresses), so a later provider change cannot
  add media or widen the interval.
- Resources are `GET/HEAD /api/tv/catchup/stream/:lease?profile=…&resource=…`
  where `resource` is an AES-GCM sealed token binding lease, channel, airing,
  profile and interval; it names an accepted variant/segment index, never an
  address. It cannot be used by another lease, device or profile and cannot
  bypass the cap (variants above it never get a token).
- Every segment read re-runs the full check after the provider's headers,
  before every streamed pull and after each provider chunk. Bodies are bounded
  (64 MiB, a cancellable 120 s deadline including stalled reads), must have a
  supported media type and a valid MPEG-TS packet-header prefix, are charged to the slot until they settle
  (also for paused players and held bodies) and are cut off when rights are
  lost.
- Client byte ranges are derived from that same validated full provider response,
  with bounded streaming skips and no second prefix request. Known-length single
  ranges get exact 206/416 replies; malformed/multiple or unknown-length ranges
  may be ignored with a full 200. This avoids a provider's 206 bypassing media
  admission. Prefix checks and declared programme timestamps do not verify the
  actual programme content or every codec packet.
- `POST /api/tv/catchup/session/:lease {}` renews (playing or paused) and runs
  the full recheck; `DELETE` closes. Leases expire 45 s after the last renewal.
  A lost lease cuts its held reads off within one second.

Lease reply (protocol 1, exact keys):
`protocol, id, channelId, programmeId, profileId, start, end, duration,
streamUrl, leaseSeconds (45), heartbeatSeconds (15), alignment, qualityCap`.
`alignment` is `verified` when every segment's provider `PROGRAM-DATE-TIME`
interval lies inside the airing, else `provider` (times as declared,
unverified; shown to the viewer).

### Interval proof for content-limited profiles

The archive media playlist(s) must carry `#EXT-X-PROGRAM-DATE-TIME` on the
first segment and after every discontinuity; each segment's declared interval
must lie within the airing (1 ms rounding). Otherwise the limited-profile
playback is refused explicitly ("could not be shown to stay within this
programme's times"). PDT is the provider's own declaration; this proves the
playlist's claims, not the picture content. For unrestricted profiles an
archive may be at most ten minutes longer than the airing.

### Supported archive shape

Root: a finite media playlist, or a multivariant playlist with 1–6
`EXT-X-STREAM-INF` variants (`BANDWIDTH` required; I-frame playlists and
session data are dropped, never forwarded). Media playlists: `VERSION`,
`TARGETDURATION`, `MEDIA-SEQUENCE`, `DISCONTINUITY-SEQUENCE`, `DISCONTINUITY`,
`EXTINF` (≤ 60 s), `PROGRAM-DATE-TIME`, `PLAYLIST-TYPE` (VOD/EVENT),
`INDEPENDENT-SEGMENTS`, `ALLOW-CACHE`, `KEY:METHOD=NONE`, and a required
`ENDLIST`; at most 20 000 segments and 8 h plus slack. A quality cap keeps only
variants with a declared height within it; a single media root with a cap is
refused (422), as for live.

## Not supported

Each has a fixed explanation; nothing falls back to live or passes through
untested: encryption (AES-128, SAMPLE-AES) and DRM/session keys/HDCP;
fragmented MP4 (`EXT-X-MAP`); byte ranges; low-latency HLS
(parts/preload/server control/skip/rendition reports); gaps; unfinished
playlists (no `ENDLIST`); alternate audio/subtitle/caption renditions and
in-band closed-caption declarations; non-SDR video range; content steering;
unknown tags; non-TS segment media; raw MPEG-TS (non-HLS) archives; Kodi
`shift`/`flussonic`/`xc`/`vod`/`timeshift` modes; programme-selected
multiplex channels; historical guide retention beyond the provider's current
guide; and any proof of real provider alignment. Live, pause/rewind and DVR are
unchanged.

## Clients

- **Web** (`src/components/tv-catchup.tsx`): the channel page lists **Earlier on
  …** with **Play archive** (disabled with the reason when unavailable) and
  **Older programmes**; focus moves to the first newly loaded airing; a late
  page for another profile is discarded. Playing an airing replaces live (the
  live lease is released). One verified lease (exact echo before hls.js sees a
  URL; a late or unverifiable grant is closed and never attached), renewal every
  15 s while playing or paused, native Pause/Play/seek inside the finite
  programme, position/duration. Natural end closes its own lease and offers
  **Play again**; a lost or refused renewal, 403/410 media or a fatal error
  destroys the player and clears the picture, then offers **Retry**. **Back to
  channel** leaves live off until **Watch live**; **Return to live** is
  explicit. An older server (404) shows no archive controls. TV settings host
  the administrator review.
- **Samsung** (`clients/tizen/main.ts`, catch-up region): **Earlier
  programmes** on the channel page, a paged list that keeps focus across Back,
  and AVPlay playback through the shared `CatchupAttempt` (`src/lib/tv-catchup.ts`)
  with Rewind/Forward, Return to live, natural end with Play again, loss/hide
  pages with Retry, and late grants closed. Settings are web-only.
- **Android** phone/TV (`model/Catchup.kt`, `ui/TvScreens.kt`,
  `PlayerScreen.Target.Catchup`): the same contract with Media3; touch,
  D-pad and media keys; renewal every 15 s while playing and paused; hiding
  stops and offers Retry; natural end offers Play again; no progress writes.

## Verification

- `tests/provider-catchup-template.test.ts`: hint capture, every substitution
  with UTC/leap/month boundaries, inward/outward units, append mode, the
  refusal matrix and the strict playlist matrix.
- `tests/provider-catchup.test.ts`: off/invalid/unreviewed, administrator-only
  review, stale/long/expired/cancelled reviews, replay-safe confirm, listing,
  paging and tamper refusal, child masking (adult, unrated floor hazard,
  unknown label, overlap) with live still allowed, and decoded archive frames
  (50–149, distinct from live 0–49) at the exact client URLs for adult and
  child, separate slot, renewal, close, no writes.
- `tests/provider-catchup-boundaries.test.ts`: misaligned/no-PDT archives
  (refused for the child, `provider` for the adult, decoded), every unsupported
  layout, length, foreign host, missing archive, wrong segment type/bytes at
  the client URL, quality-cap filtering with decoded output, sealed-token
  tampering and cross-lease reuse; held body revoked mid-read (upstream closed),
  held headers with a guide-evidence change, source token rotation, template,
  guide mapping and programme-selection changes, actor demotion with no
  resume, disable; window expiry at its boundary.
- `tests/provider-catchup-ownership.test.ts`: tuner budget both ways, renewal
  while paused, device/profile isolation, exact-identity sharing with decoded
  bytes, expiry, profile switch, provider-group budget, real DVR preemption
  (current head recorded, archive untouched), restore, actor recheck after a
  slow request body.
- `tests/provider-catchup-web.test.tsx` and
  `tests/provider-catchup-tizen.test.ts`: the real web app (hls.js fake) and
  the real Samsung `TvApp` (AVPlay fake); every URL handed to a player is
  fetched and decoded.
- Android: `CatchupContractTest` against replies recorded by
  `clients/android/fixtures/catchup-samples.mts`.

Fakes do not decode. No real provider, browser, Samsung or Android hardware
acceptance is claimed here; see the implementation handoff for emulator
evidence and remaining gaps.
