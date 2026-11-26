# Provider-HLS pause and rewind

Lantern can keep the same bounded, opt-in pause buffer described in
[live pause and rewind](live-timeshift.md) for a narrow class of provider HLS
channels. A slot-owned sampler polls the provider's own rolling playlist,
fetches every new segment in order, proves each one independently decodable
and keeps validated muxed media in the channel's
private live-cache reservation. Viewers rewind through the existing snapshot
API and the existing web and Samsung controls.

It is not provider catch-up, an EPG restart, a recording or retained media.
Nothing is written to the database, viewing history, progress or the DVR
archive. AES-128 identity-key segments are decrypted before validation; bounded
B-frame streams align whole AAC frames across segment cuts. Video is not
transcoded or re-timed. The
implementation is `src/server/provider-hls-timeshift.ts`, wired through
`src/server/tv-sessions.ts` and `src/server/tv.ts`.

## Configuration

There is no new setting. The existing `LANTERN_IPTV_TIMESHIFT_MINUTES`
(unset/`0` off, `1`–`30` minutes, anything else invalid) and the single live
cache (`LANTERN_IPTV_CACHE_ROOT`, `LANTERN_IPTV_CACHE_MB`) apply unchanged.
The setting is not part of any source key, DVR binding or tuner-group binding.

## Supported shape

Only this shape is buffered; everything else keeps ordinary provider live and
reports reason `provider` with a specific, address-free message.

| Property      | Requirement                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Root          | A rolling live MPEG-TS media playlist, or an original master with **one to three** `EXT-X-STREAM-INF` variants and no `EXT-X-MEDIA`, I-frame playlists, session keys/data, subtitles or captions (`CLOSED-CAPTIONS=NONE` is fine). Multi-variant admission requires the complete [aligned ladder](provider-hls-ladder.md); a viewer cap never narrows admission.                                                                                                           |
| Playlist tags | `VERSION`, `TARGETDURATION` (1–6), `MEDIA-SEQUENCE`, `DISCONTINUITY-SEQUENCE`, explicit `DISCONTINUITY`, `EXTINF`, `INDEPENDENT-SEGMENTS`, `PLAYLIST-TYPE:EVENT`, `ALLOW-CACHE`, `BITRATE`, `PROGRAM-DATE-TIME` (ignored, never clock evidence), supported [AES-128 identity-key declarations](provider-hls-aes.md), including `EXT-X-KEY:METHOD=NONE` without a URI, and [fragmented-MP4 `EXT-X-MAP`](provider-fmp4-timeshift.md) sections. Any other `#EXT` tag refuses. |
| Refused       | Unsupported encryption (including SAMPLE-AES), session keys, DRM/CA, scrambling, encrypted fMP4 maps without an explicit IV, byte-range fMP4 maps, byte ranges, LL-HLS parts/skip/preload/server control, gaps, unlabelled clock breaks, `ENDLIST`/VOD, unknown URI-bearing or semantic tags, alternate renditions, external audio/subtitles/captions, HDCP, non-SDR `VIDEO-RANGE`.                                                                                        |
| Stream        | One clear programme (PAT with one programme, PMT with exactly one H.264 `0x1B` and one ADTS AAC `0x0F` stream, no CA descriptors or CAT, no unexpected PIDs beyond SI tables and PCR).                                                                                                                                                                                                                                                                                     |
| Video         | Progressive 8-bit 4:2:0 SDR H.264 (Constrained Baseline, Main or 8-bit High, level ≤ 5.1, square pixels, constant frame rate ≤ 60), validated with the existing copy-mode rules but reported as a provider-buffer reason. Bounded B-frame reordering is supported as described in [reordered provider HLS](provider-bframes.md). Every segment starts with SPS, PPS and an IDR; parameter sets are byte-identical across segments.                                         |
| Audio         | Exactly one AAC-LC track (16–48 kHz, 1–7 channels, one raw block per ADTS frame) whose PID, language descriptor and role stay fixed.                                                                                                                                                                                                                                                                                                                                       |
| Segments      | 1–6 s of decoded video, ≤ 8 MiB, ≤ 8 Mbit/s (bytes × 8 / decoded duration), complete PES and ADTS frames, PSI before media, continuous continuity counters; initial indicators allowed only at an admitted epoch boundary.                                                                                                                                                                                                                                                 |
| Master truth  | Declared `RESOLUTION`, `CODECS` (the validated `avc1.PPCCLL` plus `mp4a.40.2`) and `FRAME-RATE`, when present, must match the validated stream; otherwise the buffer is refused.                                                                                                                                                                                                                                                                                           |
| Responses     | Archived segment responses must be `200`, uncompressed, with no `Set-Cookie`, no `private`/`no-store`, only `Vary` headers Lantern's own requests make constant, a video/octet-stream type, and a body equal to any `Content-Length`. Playlists must be `200`, uncompressed and ≤ 4 MB.                                                                                                                                                                                    |

External audio remains further work. Two or three [aligned variants](provider-hls-ladder.md) share one fully reserved window. Clear or AES-128 encrypted fragmented-MP4
segments are normalized to this MPEG-TS shape before the same checks; see
[fragmented-MP4 provider pause and rewind](provider-fmp4-timeshift.md).
[AES-128 identity-key segments](provider-hls-aes.md) are decrypted before the
same structural/decode checks; keys are transient and fetched separately. Explicit same-format clock epochs are supported as
described below. B-frame video with bounded reordering is supported. Lantern
then moves whole AAC frames across segment cuts so that each served segment's
audio covers its own pictures, and it uses an explicit client clock contract.
See [reordered provider HLS](provider-bframes.md).

## Explicit clock epochs

An `EXT-X-DISCONTINUITY` boundary permits the following segment to start a new
timestamp sequence. Its tracks, SPS/PPS, decoded format and rate must still
match the channel's admitted configuration, and it must independently pass the
same structural, resource and decoder checks. An unlabelled reset/gap or an
encoding change still interrupts the buffer. The first packet of a PID may
carry the TS discontinuity indicator at the first admitted segment or a new
explicit epoch; a mid-segment indicator remains refused.

The sampler appends each validated epoch on one local media clock. It never
bridges a missing segment or derives wall/programme time from timestamps. On
rolling refreshes, an overlapping segment retains its exact URI, duration and
discontinuity sequence. The provider's sequence base may advance as old tags
roll out, but cannot decrease or relabel already-seen media. Trailing, valued,
late-base and excessive boundary tags are refused. These rules follow the
[HLS discontinuity and rolling-playlist contract](https://www.rfc-editor.org/rfc/rfc8216.html#section-4.3.3.3).

Immutable snapshots retain standard `EXT-X-DISCONTINUITY` tags and a dense
local discontinuity-sequence base. They reveal no provider epoch counter and
keep correct boundary state after old epochs are pruned. Web and Samsung reuse
their existing HLS snapshot flow. Provider bytes, one-slot sharing, cache
reservation, per-pull authorization and current-head live/DVR remain unchanged.
This supports labelled timestamp resets; it does not implement historical
classification for content-limited profiles or provider catch-up.

## Admission and ownership

- Only a successful ordinary **explicit** viewer `GET` of the channel's root
  manifest, by a lease whose device's active profile is effectively
  unrestricted (no profile or household age limit), after every existing
  source, lease, profile and permission check, can start a sampler. `HEAD`,
  status, heartbeats, lease claims, programme search/review, guessed
  resources, implicit legacy leases and DVR captures never start one. A
  DVR-first slot gains a buffer only when a qualifying viewer actually plays.
- The already-read root manifest is parsed in place; no extra discovery probe
  is made. Creation is synchronous, so concurrent viewers cannot start two
  samplers. A slot has at most one archive owner and never one alongside a
  native pipeline.
- The sampler belongs to the source+channel slot, not to the creating request,
  viewer or job. It runs in a detached async context with its own abort
  controller and deadlines. It continues while any current explicit,
  effectively unrestricted lease of the slot remains (the creator may leave).
  When the last such lease leaves, becomes restricted, or the setting is
  disabled/invalid, the buffer stops and is deleted even if restricted or
  implicit viewers or DVR keep ordinary live running; it reports `restart`
  until the slot closes. Interrupted, refused, stopped and capacity states are
  sticky for the slot: no heartbeat, status or root poll revives them. An
  explicit retune after the slot closes starts a new, empty generation.
- Admission never adds a logical tuner or encoder, and the sampler is not a
  `TransportOutput`. Tuner and group charges remain the one shared slot.

## Sampling

- On start, the latest complete advertised segment becomes local zero. Older
  manifest entries are skipped: there is no pre-tune history. Every next
  media sequence is then fetched in order, one at a time, by one sequential
  loop (no overlapping ticks; backlog bounded by the ≤ 64-entry playlist).
- The media playlist is polled every `max(500 ms, target / 2)`. Behind a
  master, the original root is re-read at least every target duration and
  must describe exactly the same original variant topology. The rendition's final URL
  must stay the same.
- Identity: an already-seen sequence must keep its exact raw URI (query
  included), duration and encryption declaration; sequences must never decrease, reset, skip or slide
  past the next needed one. New sequences may carry fresh signed URLs. There
  is no token surgery, no refresh and no retry of expired content. Only the
  previous playlist's ≤ 64 entries are kept for comparison; there is no
  lifetime URL or hash map.
- Each segment is streamed into an exclusive `seg0-<n>.ts.tmp` partial file
  (SHA-256 computed on the way), bounded by 8 MiB whatever `Content-Length`
  says and by the remaining reservation, then inspected and decoded, then
  atomically renamed to its dense local name `seg0-<n>.ts`. Committed names
  are never overwritten. Provider URLs and names are kept in memory only and
  never returned.
- Readiness: at least three contiguous validated segments and more retained
  history than the live guard (4 s or one segment) before snapshots are
  offered (reason `starting` until then).

### Validation of each segment

1. A strict local MPEG-TS inspection (pure code): SPS admission before any decoder starts (coded dimensions up to 4096×2304, supported 8-bit 4:2:0 progressive profiles/levels, bounded parameter syntax and a level-conforming reference-picture budget), packet structure, PAT/PMT
   with CRC, scrambling and CA, continuity, PES headers and timestamps
   (modulo 2³³: strictly increasing decode times, no picture presented
   before its decode time or before the segment's first picture, and unique
   presentation times; see [reordered provider HLS](provider-bframes.md)),
   H.264 NAL types with SPS+PPS+IDR at the start, and ADTS frames
   tiling every audio PES. Bounds: 100,000 packets, 1,000 video frames and
   1,024 AAC frames per segment.
2. A bounded local decode: `ffprobe` reads the in-memory segment from
   `pipe:0` only (`-protocol_whitelist pipe`, `-max_alloc`,
   `-err_detect crccheck+bitstream+buffer`, `-count_frames -count_packets`,
   stream-level JSON plus each decoded frame's stream and PTS), with a
   5-second deadline,
   1 MiB output and 8 KiB error caps and immediate cancellation. Any decoder
   or demuxer message refuses. Decoded frame and packet counts, and every
   decoded picture's PTS in output order, must equal the parsed access units. At most one validator per sampler runs at a time and
   at most the configured tuner limit run per server.
3. Clock rules (`ProviderTimeline`): local zero is the first admitted video
   PTS; each segment's decoded duration is frames × the exact frame period
   from the stream's rational frame rate. Every later segment's first video
   and first audio timestamps must equal the frame-count prediction from zero
   within 2 ticks of 90 kHz rounding (so drift cannot accumulate). Advertised
   `EXTINF`, per segment and accumulated, must match the decoded clock within
   `max(50 ms, one frame)`; `EXTINF` alone is never proof. A gap, repeat,
   reset or 33-bit wrap fails.

**AAC boundaries.** Bytes are untouched, so AAC access units are not cut at
video frame edges. Lantern permits, and requires, each segment's first audio
frame to start and its last audio frame to end within **one AAC frame**
(1024 / sample rate, about 21 ms at 48 kHz) of the segment's video start and
end, with continuous per-track timestamps. A snapshot boundary is therefore
video-exact but audio may begin or end up to one AAC frame either side. No
sample-exact, video-aligned audio cut is claimed. Segmenters that pack audio
more loosely are refused rather than repaired.

### Interruption

A missed or changed segment, a changed old URI, playlist topology or
rendition change, a sequence reset, stalled playlist (no new sequence for
`min(20 s, 3 × target)`), a read exceeding 20 s (each redirect hop keeps
`sourceFetch`'s 10 s), truncated/oversize/malformed media, a decoder failure,
a configuration change, cache allowance or I/O failure interrupts the
**buffer only** (reason `interrupted`, with an address-free reason). Retained
files and views are revoked and the reservation is released; ordinary
provider live keeps working through its own path. A shape problem found
before the buffer was offered is reported as `provider` instead.

## Authorization and isolation

- Every manifest and segment read goes through `sourceFetch` (allowed
  origins, redirect handling, runtime Basic authentication) with the
  sampler's own check at every hop: the original source binding
  (`sourceSignature`/`channelSourceKey`, video mode, tuner group, programme
  selection) plus the dynamic set of currently eligible explicit leases. The
  same check runs after headers, before and after every body pull, before the
  validator and immediately before publication.
- Reads join an overlapping identical provider-pool read (same channel,
  source binding, exact raw URL, kind and no range) with the sampler as its
  own subscriber, or read directly; the direct and declined paths keep the
  same bounded per-pull checks. See [provider HLS read sharing](provider-hls-pooling.md).
- Ordinary provider live and DVR keep fetching the provider's current head
  through their existing paths and never read sampler files. The sampler is
  **additional provider traffic** (polling plus one fetch per segment); only
  overlapping reads are coalesced, completed reads are never cached, and no
  single HTTP/TCP connection is promised.
- Snapshot resources (`master.m3u8`, `stream0.m3u8`, `seg0-<n>.ts` under
  `view=`) are served only for the lease's own current view, owner and
  generation, after the existing explicit-lease, active-profile (no effective
  limit), source and entitlement checks — before and after every await and on
  every streamed pull — for GET and HEAD alike. Every pull also checks current manager/slot lease membership, lease age and source validation; it does not renew the lease merely for reading another chunk. A guessed `native=` name on a
  provider slot without its own view is refused (404); it never starts a raw
  FFmpeg pipeline on an HLS root. Revocation or expiry clears the held picture
  within the existing one-second sweep and heartbeat.

## Snapshots, caps and tracks

- The clock is the same source-relative clock as native snapshots: seconds of
  decoded media since local zero, not wall, broadcast or guide time.
- A snapshot is built once from committed entries: `#EXT-X-PLAYLIST-TYPE:VOD`,
  `#EXT-X-INDEPENDENT-SEGMENTS` (proven above), dense local media sequence,
  `#EXT-X-ENDLIST`, Lantern-written durations; no provider tags or URLs are
  copied. Its serialized playlist is bounded to 256 KiB. Its position is the
  retained IDR at or before the requested point; earlier points return 410.
- Behind a master, the snapshot master is the provider's sole variant
  attribute line, verbatim, pointing at `stream0.m3u8`. A direct media root
  has no master, so its snapshot media playlist is top-level; a saved cap is
  then refused (422) exactly as for its ordinary live root — probing
  dimensions never bypasses that rule. Behind a master the cap applies to the
  frozen master and to every child resource; the sole declared rung must fit.
- The single muxed AAC track is preserved byte for byte with its PID,
  language descriptor and role; no language is fabricated. The web player
  refuses to show a paused range whose audio track list differs from what live
  offered, rather than falling back to default audio.

## Bounds, storage and cleanup

- Reservation (whole configured window, once per slot, before any media is
  sampled, from the one manager `LiveCache`):
  `ceil(1.5 × 1 MB/s × (window + 40 s))` + `(ceil(window + 40) + 4) × 4 KiB`
  block/file overhead + two 8 MiB partial files + 32 × 64 KiB read buffers.
  One minute reserves about 170 MB; **30 minutes needs about 2.8 GB**, so the
  default 512 MiB cache fits only a few minutes. If it does not fit, live
  keeps working, the reason is `capacity`, and no other owner is evicted.
  Admin status shows the actual retained seconds and bytes.
- Retained entries are pruned by the window and by 80 % of the reservation.
  Actual allocated blocks (including partial and deferred-unlink files) are
  measured on every commit and at least every 2 s against the reservation and
  the global allowance; every write is bounded by the remaining allowance.
- Reads: at most 32 concurrent streamed readers per owner, 64 KiB chunks, a
  30-second bound per read. A pruned entry is removed from the index first,
  so no new request can open it; its file is unlinked once its last in-flight
  reader ends. Cancellation keeps a pending open/read registered until its filesystem operation settles and its acquired handle closes, before releasing its cache charge. Held views never pin bytes.
- Pool replay memory stays the pool's own 64 MiB credit; it is not counted as
  live-cache space. A segment being validated is held in memory (≤ 8 MiB,
  briefly twice while its chunks are joined). Segments without
  `Content-Length` are never pooled (as before) and are read directly under
  the same 8 MiB bound. Decoder-process memory is separate from these JavaScript buffers: `-max_alloc` is a per-allocation bound, not an RSS cap. SPS dimensions and reference budgets are checked before decoding; validator concurrency, output and runtime are bounded, but no fixed total process-RSS guarantee is claimed.
- On the last eligible viewer, source invalidation, setting change, slot
  release or Store close, the sampler is aborted and every owned network
  read, validator process, timer and reader is settled before owned files are
  deleted and the reservation is released once. If deletion fails, the
  reservation stays charged while the bytes remain. Startup cleanup is the
  existing live-cache ownership cleanup; there is no blanket scratch removal.

## Clients

The web player (hls.js) and the Samsung app reuse the existing snapshot
flow: snapshots open as VOD at `position − start` (plus the advertised
`presentationDelay` for hls.js with B-frame video), seeks stay inside a
snapshot, its end continues with a new snapshot from exactly the snapshot's
own `end` on the same clock or returns to live, and expiry removes the held picture and offers Oldest available /
Return to live. A snapshot segment's HTTP 410 does the same immediately, even
when hls.js considers the response retryable. An oldest point can be pruned
while a slow player is opening it; Lantern asks for another explicit choice
instead of silently skipping ahead or retrying the missing bytes. Initial
Pause remains approximate: the picture freezes at once, and the held point
uses hls.js latency or Samsung's assumed six seconds; provider segment size
and sampler lag can add a segment or so. Placement is segment/keyframe
accurate, never frame exact, and AVPlay is never asked to seek provider live
HLS. Browsers with native HLS only keep ordinary live.

## Admin status

Per active provider channel, `timeshift` reports `recording` (also while
starting), `interrupted`, `capacity` or `off` (refused or stopped), with
reserved seconds, retained seconds and retained bytes. Provider channels keep
`mode: provider` and `videoMode: null`; no native transport or encoder counts
are added. Status never creates a manager, cache, pool or sampler.

## Verification

- `tests/provider-bframes.test.ts`, `tests/provider-bframes-web.test.tsx` and
  `tests/provider-bframes-tizen.test.ts`: B-frame reordering. See
  [reordered provider HLS](provider-bframes.md#verification).

- `tests/provider-hls-epochs.test.ts`: explicit backwards/forwards clock epochs through the production handler, byte hashes, every decoded video frame and AAC-frame totals across both boundaries, rolling-base preservation after pruning, retired media refusal, malformed/relabelled/backwards metadata, unlabelled reset refusal, initial-only TS indicators and codec-change refusal.

- `tests/provider-hls-timeshift.test.ts`: strict parser and identity bounds;
  real FFmpeg segments through the inspector, the bounded decoder and the
  clock (unlabelled gaps/resets, configuration changes, lying `EXTINF`, B-frames,
  keyframe-less cuts, extra audio, scrambling, CA, lost packets, truncation,
  corrupt slices, cancellation); the real owner through production
  `handleRequest`: status/HEAD/admin/implicit never start; decoded
  oldest/middle/tail/behind snapshots; caps, foreign leases, guessed names;
  two unrestricted viewers and DVR on one slot, sampler and reservation;
  creator leaves, peer continues, last eligible viewer leaves while DVR keeps
  live; no revival; DVR records the provider head itself; expiry, deferred
  unlink, continuation; a 15-case refusal matrix before any key/init/rendition
  open; a 10-case mid-stream interruption matrix; mid-body restriction,
  household limit during a streamed read, source change; pool sharing versus
  fresh reads; capacity, invalid setting, Store close; DVR-first slots;
  mixed native/provider reservations without eviction.
- `tests/provider-hls-timeshift-web.test.tsx` and
  `tests/provider-hls-timeshift-tizen.test.ts`: the real web player (hls.js
  fake) and the real Samsung `TvApp` (AVPlay fake) against the real server and
  synthetic provider; every URL handed to the player is fetched and decoded.

The fakes do not decode, and no real provider, physical Samsung device or
browser acceptance is claimed here.

The first [external AAC audio-group slice](provider-hls-audio.md) adds a separate bounded path for one video version and two aligned clear TS audio renditions. The exclusions in the original single-rendition contract above still apply to every other external-audio shape. Host media checks pass; independent review, image and real-client acceptance remain separate.
