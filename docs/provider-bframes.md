# Reordered (B-frame) provider-HLS pause and rewind

This extends the [provider-HLS pause buffer](provider-hls-timeshift.md) to
H.264 streams that use B-frames, with a bounded reorder depth. Everything else
in that document still applies: the same supported shape, admission,
ownership, budgets, cache reservation, validator limits, per-pull
authorization, pooling and the live/DVR head. No video or audio is
transcoded, and no track is dropped. The implementation is in
`src/server/provider-hls-timeshift.ts` and `src/server/provider-hls-reorder.ts`.

## Why bytes alone are not enough

A provider segmenter cuts each segment at a video keyframe in decode order,
and it interleaves the AAC audio by decode time. With B-frames, the first
picture of a segment is presented some time after its decode time (DTS). That
gap is the presentation delay, `D`. For x264 with two B-frames and pyramid
references, `D` is 2 frames, which is 80 ms at 25 fps.

So each provider segment's audio starts about `D` before its first picture,
and it ends about `D` before its last picture ends. Measured on this fixture:

- A segment's audio starts 61–80 ms before its first picture.
- If served unchanged, hls.js 1.7.3 cannot play 77–80 ms of audio at the
  start of a snapshot, because the media element only plays where audio and
  video overlap. It also ends 69–77 ms of audio short at the snapshot's end.

When one snapshot continues into the next, that lost audio is skipped. Simply
lifting the old PTS = DTS refusal, or widening the AAC tolerance, would serve
exactly this.

## What Lantern serves

**Bytes kept unchanged:** every video packet, PAT/PMT packet, PCR, null packet
and AAC access unit stays byte for byte as the provider sent it, in the same
order.

**Bytes Lantern changes (audio PID only):**

- Whole AAC frames are moved across the cut so that each served segment's
  audio covers its own presentation interval.
- An AAC frame belongs to the served segment whose first picture's PTS is at
  or before the frame's start, and before the next segment's first picture.
- Audio PES packets that lie wholly on one side of the cut keep their
  original TS packets.
- A PES packet that is split gets a new PES header. Its PTS is the original
  PTS plus the frame offset, rounded to one 90 kHz tick. It is then packed
  into new TS packets, with adaptation-field stuffing in the last packet.
- Frames from the next provider segment are added after the last packet.
- The audio PID's continuity counters are renumbered so that they run
  continuously across served segments.

**Result:** each served segment's audio starts, and ends, within one AAC frame
after the start and end of its own pictures. This matches the rule already in
place for streams without B-frames. Files are written under the same dense
local names, are immutable, and are verified before they are published (see
below).

Streams without reordering (`D` = 0) are unaffected. They keep the original
path and serve the exact provider bytes.

**One-segment lookahead.** A segment's last audio arrives in the next provider
segment. So the newest validated provider segment is held in memory (at most
one, at most 8 MiB) until the next one arrives. The live edge of the buffer is
therefore one segment later than for streams without B-frames.

**Peak memory.** Peak sampler memory is about three segments (≤ 24 MiB):

- the held segment
- the segment being downloaded
- the served segment being built

Validator processes are shared with every other sampler, and decoding uses the
same bounds as before. Each B-frame segment is decoded twice: once as received
from the provider, and once as the served file. Both decodes use the same
validator slot, deadline and output limits.

**Frames that are never served:**

- The audio frames before local zero, which sit before the first picture
  Lantern serves.
- At an explicit `EXT-X-DISCONTINUITY`, the new epoch's leading audio (before
  its first picture). The previous epoch's last segment may also end up to
  `D` plus one AAC frame early. That audio never existed on the old timeline,
  so Lantern cannot serve it there.

## Validation (per provider segment)

The strict inspection described in the provider-HLS document still applies.
For B-frame video, it also checks the following:

- **Order and timing:**
  - Decode timestamps strictly increase.
  - No picture is presented before it is decoded.
  - Presentation timestamps are unique.
  - No picture is presented before the segment's first (IDR) picture. A
    picture that does is a leading picture of an open GOP, and is refused.
- **Constant frame rate:**
  - Decode timestamps step by exactly one frame period (within 2 ticks).
  - The sorted presentation timestamps form a complete grid with the same
    step.
  - The period comes from the decoded rational frame rate.
- **Bounded reordering:**
  - `D` ≤ 4 frames and ≤ 0.5 s, so it is always shorter than a segment.
  - Every picture is presented at most 16 frames after it is decoded.
  - FFprobe's decoder reorder depth is 1–4. A stream with reordering but a
    depth of 0 is refused.
  - `D` must be within 2 ticks of a whole number of frame periods. That
    frame count is part of the channel configuration and cannot change,
    even across epochs. Independently rounded PTS/DTS values may differ by
    one tick between segments at rates such as 24000/1001 and 60000/1001;
    this is not a format change. The advertised delay uses the frame count
    times the exact rational frame period.
  - These checks run after the SPS memory admission, and before anything
    else that depends on reordering.
- **Decoded pictures match the parse:**
  - FFprobe reports each decoded picture's PTS, in output order. This is
    bounded by the existing 1,000-picture and 1 MiB output limits.
  - The count and every value must equal the parsed, sorted presentation
    grid.
- **Audio placement:** the received audio may lead the first picture by up to
  `D` plus one AAC frame, and may trail by up to one AAC frame. AAC timestamps
  must stay continuous across segments, as before.
- **Programme clock:** a programme clock (PCR) carried on the audio PID is
  refused for B-frame streams, because moving audio packets would move it.
- **33-bit clock:** timestamps are compared modulo 2³³. A segment that crosses
  the wrap (about every 26.5 hours) interrupts the buffer with a reason that
  names the wrap. So does an exact continuation across the wrap. The wrap is
  not reported as an arbitrary gap, and it is not bridged, because AVPlay's
  handling of a wrap inside a VOD snapshot is unproven.

**Checks on each served segment before publication:**

- It passes the full inspector again.
- Its video facts and PSI are identical to those of the provider segment.
- Its AAC frame count and first timestamp are the expected ones.
- Its audio edges are within one AAC frame after the picture edges.
- A real FFprobe decode gives the same channel configuration.

Lantern also re-checks the source and lease immediately before the atomic
rename.

**Refused, as before or newly:**

- open GOPs (non-IDR recovery-point starts)
- leading pictures
- reordering deeper than the limits above
- decoders that report no reordering when the stream reorders
- a PCR on the audio PID
- timestamps that are not on a valid grid

## Snapshot clock contract 1

Snapshot positions (`start`, `end`, `position`, `oldest`, `live`) are the
existing source-relative presentation clock.

The new `presentationDelay` field on a snapshot view is `D` in seconds, and it
is `0` without reordering. EXTINF still equals the decoded duration, and
playlist time `x` is the pipeline point `start + x`.

**hls.js 1.7.3.** hls.js anchors a snapshot at the earliest decode timestamp
of the first fragment it loads:

- `initPTS = min(first audio PTS, first video DTS) − fragment start`, from
  `mp4-remuxer.ts` `generateIS`.
- Served audio never starts before the first picture. So for B-frame video,
  the anchor is the first video DTS, and the picture for point `P` appears at
  player time `P − start + D` for every fragment.

The web player sends this start position, maps the time it reports back with
`snapshotPosition` (clamped to the snapshot), and seeks with `snapshotTime`.

This was verified by running the installed hls.js `Transmuxer` source on
bytes served by the production handler, from three different first
fragments. The first picture always landed at `fragment start + 0.08`, with
no SDK errors. The evidence is in the G2 B-frame handoff.

**Samsung AVPlay.** How physical AVPlay anchors reordered transport streams
has not been established without hardware. The Samsung app therefore assumes
no offset. Its positions may differ from the pipeline clock by up to `D` plus
one AAC frame. Positions are used for labels, expiry checks and seeks, all of
which are segment or keyframe accurate. Continuations do not use them.

**Android Media3.** Phone/TV emulators measure the reported provider B-frame
and fMP4 delay (0.08 s and 0.04 s in the fixtures). The native app aligns opens
to Media3's own first segment and continues from `view.end`. Native adaptive
and copy streams still report zero despite measured leads up to 80 ms, and
some natural continuations may omit their last displayed picture. These are
recorded Android integration gaps; hardware decoding remains unverified.

**Continuations (both clients).** When a snapshot ends, both clients now
request `at: view.end`, the snapshot's own end on the server clock, rather
than the player's reported time. That point is exactly the next segment's
start. The next picture and the next AAC frame then follow, with nothing
repeated and nothing skipped. This also holds for streams without B-frames.

**Advertisement and compatibility:**

- Clients advertise the contract with `clock=1` on `POST /api/tv/playback/:id`.
  `GET` and `POST /api/tv/timeshift/:session` accept it too. The setting is
  recorded on the lease and never lowered.
- A lease that did not advertise the contract is told `reason: 'update'`
  ("needs an updated Lantern app … Live TV still works") for a B-frame buffer.
  Its snapshot requests are refused with 409. Ordinary live is unchanged.
- Old servers ignore the query parameter and never serve B-frame snapshots.
  Their views have no `presentationDelay`, which clients treat as 0, the
  original contract.
- Streams without B-frames remain available to every client, unchanged.
- Browsers with native HLS only (no MSE) still get ordinary live only.

## Supported bounds and limits

- H.264 in MPEG-TS with closed GOPs, with every segment starting with
  SPS+PPS+IDR.
- `D` ≤ 4 frames and ≤ 0.5 s, every picture presented ≤ 16 frames after its decode time,
  and a decoder reorder depth of 1–4. The constant frame rate and other format
  limits are those of the provider-HLS buffer.
- One muxed AAC-LC track, with no PCR on the audio PID.
- There is one segment of extra live-edge latency, plus one held provider
  segment in memory per B-frame sampler.
- **What has been proven:**
  - Real FFmpeg/FFprobe decodes and hls.js 1.7.3's transmuxer source, both
    offline, on synthetic x264 media at 25 fps, 320×240, with `-bf 2`.
  - The web and Samsung clients, run against the real server with player
    fakes.
- **What has not been tested:**
  - A real provider.
  - A real browser's MediaSource behaviour, beyond the transmuxer timing.
  - Physical AVPlay decoding or clock anchoring.
  - Other encoders' GOP shapes.

## Verification

- `tests/provider-bframes.test.ts`:
  - **Production handler, SQLite, FFmpeg:**
    - Every decoded picture is identified by its frame number.
    - Every AAC packet's bytes and PTS are checked across the oldest point,
      random seeks and the newest point, two continuations, pruning (410),
      refused old points and oldest-point recovery.
    - A legacy (unadvertised) lease is refused while live keeps working.
  - **Grids:**
    - leading or open-GOP pictures, duplicate PTS, repeated DTS, a gap in the
      presentation grid
    - deep reordering, a decoder depth of 0 or above 4, a PCR on audio
    - decoded pictures that differ from the parse
    - a real open-GOP encode
    - a real 33-bit wrap inside a segment, and an exact wrap between segments
  - **Lifecycle:**
    - explicit epochs, with audio realigned only within each epoch
    - restriction during validation
    - per-pull revocation and a source change during a streamed read
    - capacity
    - the 20-second read timeout
    - Store close with a held segment
- `tests/provider-bframes-web.test.tsx` runs the real `TvVideo` against the
  real server. A recording hls.js fake follows hls.js 1.7.3's anchoring,
  computed from the served bytes. The test checks:
  - the `clock=1` advertisement
  - that the held picture is exactly the snapshot position
  - that a seek inside a snapshot lands exactly 30 s earlier on the presented
    clock
  - continuation from `view.end`, with the next decoded picture and AAC frame
- `tests/provider-bframes-tizen.test.ts` runs the real `TvApp` with an AVPlay
  fake. It checks:
  - the `clock=1` advertisement
  - the seek offset
  - the presentation-aligned audio
  - continuation from `view.end`, verified by the decoded picture and AAC
    continuity
  - release on Back
