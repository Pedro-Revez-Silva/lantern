# Live pause and rewind

Lantern can keep a bounded, indexed pause buffer for its own native raw MPEG-TS
live pipelines, so a viewer can pause live TV, resume where they paused, move
back and forward within what was actually recorded since the channel started,
and return to live. It is opt-in, off by default and deliberately narrow. A
narrow class of provider HLS channels (rolling clear MPEG-TS, one variant, one
H.264 and one AAC-LC track) uses the same API and clients through a
slot-owned sampler: see [provider-HLS pause and rewind](provider-hls-timeshift.md).

This is not provider catch-up, an EPG restart, a recording, an archive or
retained media. Nothing here is written to the database, viewing history,
progress or the DVR archive.

## Configuration

| Variable                         | Values                                                       |
| -------------------------------- | ------------------------------------------------------------ |
| `LANTERN_IPTV_TIMESHIFT_MINUTES` | Unset, empty or `0`: off (default). `1`–`30`: whole minutes. |

- The value must be a plain whole number from 0 to 30 (surrounding spaces are
  ignored). Anything else (`31`, `1.5`, `05`, `-1`, `ten`) is **invalid**: pause
  and rewind stay off, every feature request is refused with an explicit
  message, ordinary live keeps its short window, and TV settings show the
  configuration error to administrators. An invalid value never enables
  buffering.
- The setting is an output/cache policy, not a source. It is not part of live
  source keys, DVR configuration keys, tuner-group bindings or rule bindings,
  so enabling, changing or disabling it does not invalidate leases, schedules
  or rules.
- Retention lives inside the existing private live cache
  (`LANTERN_IPTV_CACHE_ROOT`, budget `LANTERN_IPTV_CACHE_MB`). Size the cache for
  the window: each newly started native pipeline reserves its whole window for
  its full output (see [Storage and limits](#storage-and-limits)).

### Running pipelines

The window is fixed when a native pipeline starts (the first viewer or DVR
capture of a channel that is otherwise idle). A running pipeline is never
restarted or preempted because the setting changed:

- Raised or newly enabled: running pipelines keep their previous behaviour
  (viewers see "Pause and rewind start the next time this channel is tuned while
  no one else is watching or recording it"). New pipelines use the new value.
- Lowered: running pipelines prune down to the lower value immediately.
- Disabled or invalid: running pipelines prune back to the ordinary short live
  set and refuse new and existing snapshots.

In practice the setting is read from the environment at start-up, so a change
takes effect after a restart.

## What is buffered and how

FFmpeg keeps writing exactly the same ordinary live output as before: one
six-entry, roughly 2-second-segment playlist per rendition. With the feature on,
FFmpeg no longer deletes its old segments; Lantern does instead:

- Every 500 ms the existing output monitor reads each rendition's FFmpeg
  playlist (video rungs and every alternate audio track, adaptive or copy) and
  indexes newly completed segments in memory: media sequence, exact file name,
  duration and allocated bytes. A name appears there only after FFmpeg renamed
  the finished file, so partial `.tmp` writes are never indexed or served.
- Indexing is strictly sequential from the pipeline's first segment. A missed
  sequence number, an `EXT-X-DISCONTINUITY`, a foreign or malformed name, a
  missing file or an encoder failure **interrupts** the buffer for the rest of
  that pipeline: snapshots are refused ("The pause buffer for this channel was
  interrupted. Live TV continues."), retention falls back to the ordinary short
  set, and files the index never saw are still deleted when they leave it.
  Lantern never re-aligns or reuses an old index.
- The index is discarded with its pipeline. A new pipeline (after the last
  viewer/capture left, a retry, a mode or source change) starts an empty
  window; no snapshot of an earlier pipeline can ever match it.

### Playback clock

Positions are **seconds of encoded media since this pipeline produced its first
segment**, summed from the encoder's own segment durations. They are not wall
time, broadcast time or guide time. Provider timestamps and FFmpeg
`PROGRAM-DATE-TIME` values are not treated as verified broadcast times, and no
guide alignment is claimed. The window can only contain what this pipeline
produced: there is no pre-tune history, and a channel that was idle has nothing
to rewind.

### Window bounds

- `oldest`: the latest first-segment start across all renditions, snapped to a
  reference video segment start (a keyframe in both modes). Every exposed point
  therefore has complete video and audio.
- `live`: the earliest end of the newest complete segment across renditions.
- The retained range never exceeds the configured window; it can be shorter
  (recent start, byte budget, interruption).

### Pruning

Each tick deletes, per rendition, segments that started more than the window
before that rendition's newest segment, then the oldest segments across all
renditions while retained bytes exceed 80 % of the pipeline's reservation. It
never deletes FFmpeg's own short live set (its current playlist plus FFmpeg's
two-segment deletion slack), so ordinary viewers and DVR are unaffected. Only
exact indexed names matching `seg<rendition>-<sequence>.ts` inside the
pipeline's own private directory are unlinked; unknown files are never touched
(the existing cache checks still refuse them).

## Storage and limits

- Reservation: `max(ordinary, bitrate × (40 s + window) / 8 × 1.5)`, where
  `bitrate` is the full adaptive ladder plus 128 kbit/s per audio track, or the
  copy-mode source estimate plus 512 kbit/s per audio track. For example a
  720p adaptive channel with two audio tracks at 30 minutes reserves roughly
  1.7 GB.
- The reservation is admitted against the existing global live-cache budget. If
  it does not fit, the pipeline starts with the ordinary short reservation and
  the viewer is told "The live cache is too full to keep a pause buffer for
  this channel. Live TV still works." Another viewer's reservation is never
  evicted.
- Actual allocated bytes are monitored against the reservation (full scans every
  2 s for retained directories) and the global cap as before; exceeding them
  stops the pipeline exactly as before.
- The existing private cache protections apply unchanged: physical directory,
  no symlinks, `.owner`/`.lock` ownership, separation from media, downloads,
  recordings and the movie cache, `O_NOFOLLOW` reads and exact last-lease
  cleanup. Retention adds no new file types: stale retained segments from a
  previous process use the existing names and are removed by the existing
  start-up ownership cleanup.

## Who can rewind

The extended window is available only to **effectively unrestricted
profiles**: the device's active profile must have no age limit of its own and
no household (account) age limit. This is a content rule, not an
administrative one: managers and administrators with a content limit are
restricted, and unrestricted members without management rights are allowed.
Every existing live permission still applies (signed-in device, active profile,
channel/programme access, source and tuner-group binding, explicit lease).

Content-limited profiles keep ordinary short live and are told "Pause and
rewind are available only on profiles without content limits. Live TV still
works." The reason is that the shared buffer may contain an earlier programme
another viewer was entitled to, and historical classification of retained bytes
is not inferred from provider timestamps in this increment. Offering rewind to
content-limited profiles needs a separate, evidence-based increment.

Entitlement is re-read from the database for every status, snapshot and media
request, before and after every await, and once per second for held snapshots.
A profile switch, a new profile or household limit, a disabled profile or
account, a source or tuner-group change, a pipeline restart, lease expiry, Stop
or Back revokes this lease's snapshot immediately; the next request is refused
and both clients clear buffered pictures (even while paused) and offer Return to
live. Other entitled viewers are unaffected.

## API

All routes act only on the caller's own explicit live lease (from
`POST /api/tv/playback/:channel`). They are bound to the signed-in device, the
current active profile, the lease's channel and source binding, and touch the
lease like a heartbeat. Implicit legacy leases are refused. None of them
refreshes the source, opens a provider, starts a tuner/encoder/sampler or
creates the cache: with no archive owner (native pipeline or provider sampler)
the answer is "starting" or a refusal.

- `GET /api/tv/timeshift/:lease` → `TvTimeshift`:
  `{ available, reason, message, maximumSeconds, window: { oldest, live } | null, view: { id, start, end } | null }`.
  `reason` is one of `off`, `invalid`, `restricted`, `provider`, `starting`,
  `capacity`, `restart`, `interrupted`, `stopped`. The same object is returned
  as `timeshift` by `POST /api/tv/playback/:channel` and every
  `POST /api/tv/session/:lease` heartbeat (optional for older servers; older
  clients ignore it).
- `POST /api/tv/timeshift/:lease` with exactly one of
  `{ "at": seconds }` (0–10,000,000), `{ "behind": seconds }` (0–3600) or
  `{ "oldest": true }` (strict JSON; anything else is 400) → `TvTimeshiftView`:
  `{ id, streamUrl, start, end, position, clamped, oldest, live, leaseSeconds }`.
  - Earlier than `oldest`: **410** "That point is no longer in the pause buffer.
    Choose the oldest available point or return to live." Lantern never moves
    the point forward silently; `oldest: true` is the explicit choice.
  - Closer than 4 seconds (or one segment) to `live`: moved back to the last
    startable segment and reported with `clamped: true`.
  - `position` is the start of the reference segment containing the request
    (a keyframe), never later than requested. Seeks are segment/keyframe
    accurate, not frame accurate.
  - The profile is re-resolved after the request body is read.
- `DELETE /api/tv/timeshift/:lease` drops the lease's snapshot (Return to live).

### Snapshots

A snapshot is an immutable VOD HLS view of the whole current window for every
rendition, from `start` (= `oldest` at creation) to `end` (the aligned tail at
creation), with `#EXT-X-PLAYLIST-TYPE:VOD` and `#EXT-X-ENDLIST`. Player time 0
is `start`; clients start playback at `position - start`. Its master is the
pipeline's own master (the same renditions, codecs and audio languages in the
same order), rewritten to lease-bound URLs:
`/api/tv/stream/:channel?profile=…&session=…&view=<id>&native=<name>`.

- One snapshot per lease; a new one replaces the old. It is held in memory only,
  bound to the exact pipeline index and lease, and expires with the lease, the
  pipeline, or after the window length plus two minutes.
- A segment is served only if the snapshot lists it **and** the same index still
  retains it. Pruned media returns **410** ("This part of the pause buffer has
  expired…"); nothing else is substituted.
- Quality caps (`cap=`) apply exactly as for ordinary native output, against the
  pipeline's master, for playlists and segments.
- GET and HEAD share the same authorization. Responses are
  `Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff`.

### Ordinary live and DVR are unchanged

Ordinary live URLs, implicit legacy clients and DVR captures keep reading
FFmpeg's ordinary six-entry playlists. With retention on, an ordinary request
for any segment older than FFmpeg's own short set is refused with **410**, as if
FFmpeg had deleted it, whatever name is guessed and whatever query flags are
added or removed. A `view=` parameter requires the caller's own explicit
session and no provider resource token; repeated, empty, foreign or stale views
are refused. A DVR capture joining a channel with a buffer therefore records the
current live head, never earlier buffered programmes, and keeps the guide
capture gate, leases and source keys exactly as before.

## Clients

The native Android phone/TV app now offers pause, ±30 s, Oldest available and
Return to live with one renewed lease per visit. Its provider snapshot clocks
were measured on API 36 emulators before advertising `clock=1`; Back, hiding,
expired points and late responses release or clear their own attempt. See
[Android acceptance and limits](android.md) for the scoped APK evidence,
native clock-label and last-picture continuation gaps, and unexercised cases.
Physical hardware and a combined APK with later DVD changes remain separate.

Web (`src/components/tv-video.tsx`) and Samsung (`clients/tizen/timeshift.ts`
with narrow glue in `clients/tizen/main.ts`) share browser-safe planning in
`src/lib/live-timeshift.ts`. Both keep the same live lease throughout; only
Stop, Back, profile changes and lease expiry release it.

- **Pause** freezes the picture at once. From live, the client asks for the
  point about 6 seconds behind live (hls.js reports its own latency on the web;
  AVPlay does not, so the Samsung app uses that typical live latency). The
  resumed point is therefore within a few seconds of the frozen picture.
- **Resume** first rechecks the window. A point that fell out while paused is
  never resumed: the viewer chooses "Oldest available" or "Return to live".
- **Back 30s / Forward 30s** seek inside the current snapshot when the target
  is inside it, otherwise request a new snapshot at the target. Earlier than
  the window offers the oldest point (and says so); within 4 seconds of live
  returns to live.
- At the end of a snapshot playback continues with a new snapshot from the same
  point, or returns to live once it has caught up.
- **Return to live** drops the snapshot and reattaches the ordinary live URL.
- Live quality, audio and subtitle choices carry over. On the web they are
  re-applied by the same hls.js logic; on Samsung the saved track preferences
  are re-applied after each reopen, and a quality change while rewound
  rematches the same point on the same pipeline (otherwise it retunes live as
  before). A cap that cannot be honoured is explained before AVPlay is
  reopened.
- One action runs at a time; repeated presses while busy are refused ("Please
  wait…" on Samsung, disabled buttons on the web). Results of actions that
  finish after Back, Stop, unmount or a profile switch are discarded, and a
  pending AVPlay preparation is cancelled so it cannot start playback. Expiry recovery choices survive later heartbeats and failed prepares; they clear only after an explicit reopen succeeds. A restriction also invalidates a Pause response still in flight, and its late success or failure cannot replace recovery or unlock a newer action.
- Unsupported channels keep their existing live behaviour; the controls are
  replaced by the reason (on Samsung, the media keys keep their previous
  behaviour). Browsers using native HLS instead of hls.js keep ordinary live
  only.

Samsung's AVPlay live-HLS seekable range is not relied on and
`getStreamingProperty` is not used: rewound points play as ordinary VOD HLS
(`open`, `seekTo` before `prepareAsync`, as for recordings), following the
[AVPlay API reference](https://developer.samsung.com/smarttv/develop/api-references/samsung-product-api-references/avplay-api.html).
This has not been accepted on physical Samsung hardware.

## Support matrix

| Channel / viewer                                        | Pause and rewind                                       |
| ------------------------------------------------------- | ------------------------------------------------------ |
| Raw MPEG-TS (`.ts` or detected `video/mp2t`), adaptive  | Yes, when configured, fitted and unrestricted          |
| Raw MPEG-TS, strict copy mode                           | Yes (source frames and audio copied)                   |
| Provider HLS, supported clear / AES-128 identity-key TS | Yes, via [provider sampler](provider-hls-timeshift.md) |
| Other provider HLS (keys, fMP4, ladders, renditions…)   | No: ordinary live; reason `provider`                   |
| Demo channels                                           | No (file playback)                                     |
| Content-limited profile                                 | No: ordinary short live; reason `restricted`           |
| Legacy implicit clients                                 | No: unchanged ordinary live                            |
| Browsers with native HLS only                           | No: ordinary live                                      |

Not included: provider catch-up or EPG restart, provider-HLS buffering outside
the [supported shape](provider-hls-timeshift.md), hardware
acceleration, permanent recordings, off-line or
long-term retention, recording editing, historical classification for limited
profiles, and any proof of broadcast or guide time alignment. An explicitly
selected MPEG-TS programme ([selection](tv-program-selection.md)) is buffered
like any other native pipeline: the buffer holds only that programme.

## Admin status

`GET /api/tv/manage` (TV settings) adds, optionally for older servers:

- `tuners.timeshift`: `{ maximumSeconds, error }` (the configured maximum and
  configuration error, if any).
- Per active channel `timeshift`: `{ state: off | capacity | recording | interrupted, reservedSeconds, retainedSeconds, retainedBytes }`
  (native pipelines and provider samplers alike; null when a slot has neither).

No cache paths, segment names, source addresses, provider tokens or viewer
identifiers are exposed. Status reads never create a pipeline or cache.

## Verification

- `tests/live-timeshift.test.ts`: strict setting; index gaps, discontinuities,
  foreign names, live-set protection and pruning; real FFmpeg adaptive and copy
  pipelines with a source whose luma encodes each second, proving that decoded
  frames come from the requested retained second; both audio languages and
  order; one provider ingest for two viewers plus a DVR capture that records the
  live head; limited viewers, guessed names, HEAD, flags and other leases
  refused; a restriction during an in-flight read; admin facts; cap; a 60-second
  real window that evicts, deletes files, refuses expired points and returns to
  live; off/invalid/full-cache/provider-HLS behaviour without provider calls;
  strict inputs; exact cleanup.
- `tests/live-timeshift-tizen.test.ts`: the Samsung state machine (expiry,
  revocation while paused, late success/failure, busy presses, forward to live)
  and the real `TvApp` with a fake AVPlay against the real server and pipeline:
  the URL and `seekTo` AVPlay received, the playable snapshot behind it, audio
  re-application, Back during a pending prepare, and revocation by heartbeat.
- `tests/live-timeshift-web.test.tsx`: the web player with a recording hls.js
  fake against the real server and pipeline, with every URL it received fetched
  from the server.

The fakes do not decode; decoding is proven with FFmpeg against the server's
bytes. No physical Samsung firmware, real provider or browser acceptance is
claimed.
