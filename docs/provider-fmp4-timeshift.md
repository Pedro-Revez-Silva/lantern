# Fragmented-MP4 provider pause and rewind

The opt-in [provider pause buffer](provider-hls-timeshift.md) also accepts
clear or [AES-128 encrypted](provider-hls-aes.md) fragmented-MP4
(fMP4/CMAF-style) provider HLS: playlists whose segments
have an `EXT-X-MAP` initialization section. It is the same feature, setting,
slot-owned sampler, cache reservation, admission, per-pull authorization and
web/Samsung snapshot flow. There is no separate tuner, encoder, retune or UI.
Ordinary live and DVR keep reading the provider's current head through their
existing paths and never read retained media.

Pause-buffer snapshots do not serve the provider's MP4 bytes. Each fMP4 segment is strictly
parsed, checked sample by sample against FFmpeg's own ISO BMFF demuxer, and
repackaged without transcoding into the same independently decodable MPEG-TS
shape the buffer already validates and serves. Every existing TS check then
runs unchanged on the result. The code is `src/server/provider-fmp4.ts` (pure
parser and packetizer) and the fMP4 branch of `ingest` in
`src/server/provider-hls-timeshift.ts`.

## Supported shape

Everything in the [provider-HLS shape](provider-hls-timeshift.md#supported-shape-first-slice)
still applies: a rolling direct media playlist, a one-variant master, or a supported [aligned ladder](provider-hls-ladder.md),
1–6 s segments, ≤ 8 MiB and ≤ 8 Mbit/s, progressive 8-bit 4:2:0 SDR H.264
(level ≤ 5.1, coded size ≤ 4096×2304, constant frame rate ≤ 60), one AAC-LC
track, closed GOPs starting with an IDR, truthful master attributes, cacheable
`200` responses without cookies or encodings, and explicit-only epochs.

| Part                   | Requirement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EXT-X-MAP`            | [RFC 8216 §4.3.2.5](https://www.rfc-editor.org/rfc/rfc8216.html#section-4.3.2.5): exactly a quoted `URI` (resolved against the final playlist URL, HTTP(S) only), in a playlist of version 6 or higher. Every segment of the playlist has a map applied (no mixed MPEG-TS/fMP4). A later map applies to the following segments. `BYTERANGE` maps are refused (as are byte-range segments).                                                                                                                                                                                                           |
| Initialization section | ≤ 64 KiB; `ftyp` then `moov` (top-level `free`/`skip`/`pdin`/`sidx` ignored, as MSE does; nothing else, never `moof`/`mdat`). `mvhd` and `tkhd` matrices are identity (no rotation). Exactly two enabled tracks, one `vide` and one `soun`, each with one self-contained `url ` data reference, sample tables with zero entries ([RFC 8216 §3.1/§3.3](https://www.rfc-editor.org/rfc/rfc8216.html#section-3.3)), one sample description and an `mvex`/`trex` with sample description 1. `udta`/`meta`/`iods` are ignored; `pssh`, `sinf`, `encv`/`enca`, `seig` groups and `uuid` boxes are refused. |
| Video sample entry     | `avc1` (out-of-band parameter sets) with one `avcC` of version 1: exactly one SPS and one PPS (≤ 4 KiB each), profile/level bytes equal to the SPS, a 1-, 2- or 4-byte NAL length size, and High-profile extensions only for 8-bit 4:2:0. Optional `btrt`; `pasp` only 1:1; `colr` only `nclx` with SDR primaries/transfer/matrix (1, 2, 5, 6 / 1, 2, 6 / 1, 2, 5, 6) and limited range. Sample-entry size equals the track header size and the decoded size.                                                                                                                                        |
| Audio sample entry     | `mp4a` version 0 with `esds` → MPEG-4 audio (0x40), AudioSpecificConfig of AAC-LC (object type 2), a sampling-frequency index, channel configuration 1–7, 1024-sample frames, no core coder or extension; a backward-compatible SBR sync extension only with "SBR absent". Sample rate equals the config. Channel count is taken from the exact AAC config; the sample-entry field must match it or contain the legacy reserved value 2 (written by FFmpeg 5.1 even for mono). Every frame lasts exactly 1024 samples on the track clock.                                                            |
| Edit lists             | None, or at most one leading empty edit followed by exactly one edit with `media_time ≥ 0` and media rate 1 (version 0 or 1). Offsets ≤ 10 s. See [clocks](#clocks).                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Media segment          | Optional leading `styp`, ignored `sidx`/`prft`/`free`/`skip`, then one or more `moof`, each followed by its `mdat`(s). `emsg`, `uuid`, `moov` and anything else are refused. Each `moof`: `mfhd` (increasing), one or two `traf` with distinct known track IDs. Each `traf`: `tfhd` (no absolute base data offset, no duration-is-empty, sample description 1, default-base-is-moof whenever there are two), a `tfdt`, 1–64 `trun` (versions 0/1, signed offsets supported).                                                                                                                         |
| Sample addressing      | Fragment-relative only ([MSE ISO BMFF §4](https://www.w3.org/TR/mse-byte-stream-format-isobmff/)). Every sample lies inside an `mdat` that follows its `moof` and precedes the next one; the samples of a fragment tile its `mdat` payloads exactly (no gap, overlap or out-of-range byte). ≤ 1,000 pictures, ≤ 1,024 AAC frames, ≤ 2,048 fragments and ≤ 8,192 boxes per segment, nesting ≤ 8; every count is checked against the box size before any loop or allocation.                                                                                                                           |
| Samples                | Decode times contiguous inside the segment and, within an epoch, exactly continuous from the previous segment per track. Constant video sample duration. Video: the first sample is a sync sample, and a sample is a sync sample exactly when it contains IDR slices. NAL units are well formed (no start-code pattern, no trailing zero byte, ≤ 256 per sample); an access-unit delimiter may only lead; in-band SPS/PPS must be byte-identical to the map's. Audio: no composition offsets.                                                                                                        |
| Responses              | Maps and segments follow the archived-media response rules (`200`, no `Set-Cookie`, no `private`/`no-store`, accounted `Vary`, identity encoding, body equal to `Content-Length`). Types `video/*`, `audio/mp4`, `application/mp4` and octet-stream are accepted for fMP4; types and file names never classify media — strict parsing does.                                                                                                                                                                                                                                                          |

## AES-128 initialization maps and media

The [identity-key AES contract](provider-hls-aes.md) applies independently to
each complete resource. A map captures the key declaration in effect at its
`EXT-X-MAP` tag. A later media key or `METHOD=NONE` does not reinterpret that
map. An encrypted map requires an explicit IV, as required by
[RFC 8216 §4.3.2.5](https://www.rfc-editor.org/rfc/rfc8216#section-4.3.2.5).
Media segments may use their own explicit IV or the full media-sequence IV.
Clear maps with encrypted segments, encrypted maps with clear segments, key
rotation and transitions back to clear resources are supported. Relabelling a
previously seen sequence's map key or IV interrupts buffering.

Each encrypted resource obtains a fresh transient key, including a map read
with the same URI as before. There is no key cache. Map ciphertext is bounded
to 64 KiB plus one 16-byte padding block; its decrypted initialization section
still has the original 64 KiB bound. Segment ciphertext keeps the 8 MiB bound.
Malformed block lengths refuse before requesting a key. Strict padding,
source/viewer checks and read deadlines run before plaintext reaches the
existing MP4 parser, SPS admission, FFmpeg cross-check and TS validators.
Only normalized clear TS is stored. Map bytes, ciphertext and keys are never
written to the cache or database or sent in snapshots. The key buffer is
zeroed after each decrypt; this is process memory, not secure erasure of all
HTTP/crypto runtime copies.

## Normalization

For each new segment, in order:

1. Read the segment body (≤ 8 MiB, memory only), then read its map afresh
   (≤ 64 KiB) through the same authorized read path. See [maps](#maps).
2. Parse the map (SPS admitted by the existing SPS/DPB memory rules before any
   FFmpeg process) and the fragment. Malformed or unsupported structure
   refuses with a fixed, address-free reason.
3. **Cross-check** with FFmpeg's own ISO BMFF demuxer: `ffprobe` reads the
   map and segment from `pipe:0` only (`-protocol_whitelist pipe`,
   `-enable_drefs 0`, `-max_alloc`, the existing 5 s deadline, output and
   error caps). It must report exactly the same two streams and, for every
   sample in order, the same size, the same payload MD5, the decode time
   `tfdt − (media_time − empty edit)` FFmpeg derives, the same keyframe flag,
   and composition offsets that differ only by FFmpeg's bounded, nondecreasing
   `dts_shift` bookkeeping for signed offsets. Each allowed shift must be a
   running maximum of actual negative composition offsets; a made-up shift or
   a decrease refuses. Lantern never uses that shifted FFmpeg PTS for playback.
   Any other disagreement refuses.
4. **Repackage** as MPEG-TS: PAT and PMT (programme 1, H.264 on PID 0x100 with
   the PCR, AAC on 0x101 with the map's language as an ISO 639 descriptor),
   then one PES per picture and per AAC frame, interleaved by decode time.
   Each picture's NAL units are the provider's bytes with start codes instead
   of length prefixes, after an access-unit delimiter (inserted as FFmpeg's
   TS muxer does) and, before each IDR without in-band parameter sets, the
   map's SPS and PPS. Each AAC frame is the provider's raw access unit after a
   7-byte ADTS header derived from the AudioSpecificConfig. Continuity
   counters run on across segments. The output is bounded by 8 MiB while it
   is built.
5. Run the **unchanged** TS path on the result: the strict inspector, the
   bounded `ffprobe` decode (every decoded picture's PTS in output order
   equal to the parse), clock and reorder rules, B-frame audio realignment
   with its served-segment re-verification, the 8 Mbit/s/8 MiB bound on the
   stored bytes, master truth, reservation and pre-publication rechecks.
   Additionally the inspected TS must contain exactly the parsed pictures and
   AAC frames at the written timestamps, the map's SPS/PPS, and the size,
   codec string, rate and channel layout the map declared.

Nothing is decoded and re-encoded; no picture or AAC frame is added, dropped,
repeated or reordered. Only the normalized MPEG-TS is written, under the same
private `seg0-<n>.ts` names, reservation and lifetimes. Snapshots, master
playlists, `presentationDelay`, `clock=1`, caps and clients are unchanged.

## Clocks

**Presentation.** Lantern applies [ISO/IEC 14496-12](https://www.w3.org/TR/mse-byte-stream-format-isobmff/)
edit semantics: a track sample is presented at
`(composition time − media_time) / track timescale + empty edit / movie timescale`,
with `composition time = decode time + composition offset`. Both tracks share
one rational clock. Its local origin is the first admitted video decode time
of each epoch (a local base of 10 s keeps leading audio positive). Values are
rounded once to 90 kHz ticks from the exact rational, so rational rates such as
24000/1001 and 30000/1001 never drift.

Edits are not guessed away. In real FFmpeg n9.0.2 output they carry the
synchronization: with B-frames the video has an empty edit and
`media_time = 1024` (80 ms) and the audio an empty edit of 58.67 ms (the
B-frame delay minus 1024 samples of AAC priming); without B-frames the video
has a 1027/48000 s empty edit and the audio none. FFmpeg's own `sidx`
earliest presentation times agree with this reading. Measured with a
generator whose audio beeps start exactly on known frame numbers, the
normalized TS keeps every beep within 0.05 ms of its picture at 25, 29.97 and
23.976 fps with and without B-frames. Ignoring the edits instead moves audio
by −58.65 ms (B-frames) or +21.35 ms (no B-frames).

**Decode times.** MPEG-TS needs PTS ≥ DTS. Lantern writes each picture's DTS
as its decode time shifted by the first admitted segment's smallest composition
offset. This shift stays fixed across the archive, including explicit epochs; a
later all-P GOP cannot shorten the player's presentation delay. A later GOP
requiring an earlier decode schedule interrupts instead of changing that clock. Non-negative (version 0) and signed (version 1)
composition-offset packagings of the same encode therefore normalize to
byte-identical TS. For x264 with two B-frames this is a one-frame delay
(`presentationDelay` 0.04 s at 25 fps); it is part of the channel
configuration, so a change interrupts. FFmpeg's demuxer differs from ISO
semantics for signed offsets (it presents video one frame late by its
`dts_shift`; measured −39.98 ms on such a stream). Lantern follows the ISO
semantics and only uses FFmpeg's integer decode times as a cross-check.

**Audio edges.** As for TS, segment audio must start and end within one AAC
frame of the pictures, plus the reorder lead for B-frame video. ISO BMFF
decode times do not identify the segmenter's interleave delay, so for fMP4
the lead allowance retains the largest measured reorder distance admitted in
this archive (max − min composition offset, still bounded by the existing
4-frame/0.5 s limit). A later P-only GOP retains the segmenter's interleave
allowance. Both edges allow one video-clock unit and, only when an empty edit
uses it, one movie-clock unit, capped at 180 ticks (2 ms). The usual FFmpeg
case uses about 10 ticks at 1/12800 and 1/48000, because a packager rounds track
starts on those clocks; the measured FFmpeg case is one AAC frame plus 5.6 ticks. Exact
per-track continuity is still checked in media units, and the 2-tick 90 kHz
prediction of the existing clock is unchanged. B-frame streams then realign
whole AAC frames exactly as described in
[reordered provider HLS](provider-bframes.md).

**Epochs.** Only an explicit `EXT-X-DISCONTINUITY` starts a new origin. A
decode-time jump without one interrupts the buffer. A map change never
starts a new origin and never realigns. The 33-bit TS clock is local, so it
wraps only after about 26.5 hours of one epoch, which interrupts as for TS.

## Maps

- The map is read **after every segment body**, through the same authorized
  provider read as segments (allowed origins, every redirect hop, source and
  lease checks before and after each pull, the 20 s whole-read deadline, pool
  joining only of overlapping identical reads). So a provider that replaces
  its map before serving re-encoded media is always seen. No map bytes are
  trusted from an earlier read. This costs one extra small request per
  segment.
- The first admitted map fixes the archive configuration: track IDs,
  timescales, edits, `trex` defaults, sample-entry fields, SPS/PPS, AAC
  config and language. Byte-identical maps reuse the parse. A map with other
  bytes but exactly the same configuration (for example new timestamps or a
  new URI) is equivalent. Anything else interrupts with "changed its streams
  or encoding", including at an explicit epoch. The segment being validated
  is never published.
- A rolling refresh may not change the map URI of an already-seen sequence.
  A new URI for new sequences is fine.
- The map is held only as a sampler-local parsed configuration and a SHA-256.
  Map URLs and bytes are never written to disk, SQL, snapshots, logs or
  status. Stop, restriction, last eligible viewer leaving, source change,
  setting change, failed validation and Store close abort a pending map read
  like any other read, before anything is published or released.

## Costs

- **Traffic:** in addition to the sampler's existing polling and one fetch per
  segment, one map read per segment.
- **Memory:** the provider segment (≤ 8 MiB) and its normalized TS (≤ 8 MiB)
  are briefly both in memory, and the cross-check copies map + segment into
  one input. B-frame streams also hold one validated TS segment for
  lookahead and build one served segment. The peak is about 32 MiB per
  clear sampler, plus the map (≤ 64 KiB). AES decryption can temporarily add
  one ciphertext-sized plaintext buffer (≤ 8 MiB), plus a map-sized buffer;
  this is a bounded allocation description, not a measured process-RSS cap.
  `-max_alloc` bounds single FFmpeg
  allocations, not process RSS.
- **CPU:** two bounded FFprobe runs per segment (FFmpeg demux, TS decode),
  three with B-frames (served-segment decode). They share the existing
  per-server validator gate.
- **Storage:** only normalized TS is stored, about 10–15 % larger than the
  fMP4 input at the fixture's rates. The 8 Mbit/s rate and the reservation
  formula apply to the stored bytes, so a provider near 8 Mbit/s may be
  refused after normalization.

## Unsupported, with reasons

Each refusal before buffering keeps ordinary live and reports reason
`provider` with a fixed, address-free message. Failures after the buffer is
offered interrupt it instead.

- SAMPLE-AES, CENC (`encv`/`enca`, `pssh`, `senc`, `seig`) and DRM remain
  refused. Whole-resource AES-128-CBC is supported before MP4 parsing, as below.
- `BYTERANGE` maps and segments; maps in playlists below version 6; mixed
  MPEG-TS and fMP4.
- Several variants, alternate audio, subtitles, LL-HLS and catch-up remain
  separate work.
- HEVC, AV1, `avc3` (in-band-only parameter sets), several SPS/PPS, HE-AAC
  (explicit SBR/PS or object type 5/29), program config elements, 960-sample
  AAC, a channel count that disagrees with the config, audio frames that are
  not exactly 1024 samples on the track clock (for example the trimmed last
  frame at the end of an encode), and audio timescales where 1024 samples
  are not an integral duration.
- More than one presented edit, rates other than 1, negative media times.
- Timed metadata (`emsg`, as ID3 PIDs are for TS), `uuid` extensions,
  absolute data offsets, external data references.
- Packager defects seen in FFmpeg n9.0.2 itself, which are refused rather
  than repaired: `frag_every_frame` and `frag_duration` write their first
  media into the initialization file (refused: samples in an initialization
  section) and leave a bare `styp` as the first segment. With B-frames,
  `frag_every_frame` writes one constant composition offset, so pictures are
  presented in decode order (refused: decoded pictures differ from the
  timestamps). Fragmenting mid-GOP with `frag_duration` writes duplicate
  presentation times (refused: timing). FFmpeg's own demuxer reports the same
  defects.

## Verification

- `tests/provider-fmp4-format.test.ts`: RFC 8216 map rules; exact parsing of
  real FFmpeg maps (edits, identities, languages); 29 initialization and
  18 fragment mutations, plus truncation at every third byte, huge declared
  sizes and counts, external references, encryption boxes, rotation,
  non-square pixels, HDR colour, HE-AAC/PCE/SBR, absolute offsets, uncovered,
  overlapping or out-of-range data, missing `tfdt`, `emsg`, forged start codes
  and mismarked sync samples; a bounded single-byte fuzz; byte-identical
  normalization of signed versus non-negative offsets and of 144 fragments
  per segment versus one; the existing inspector and decoder on the output;
  FFmpeg cross-check tampering; map identity; explicit-only clock restarts.
- `tests/provider-fmp4.test.ts`, through production `handleRequest`, SQLite,
  the live manager, pool and cache against a loopback rolling fMP4 provider:
  a one-variant master with B-frames through ready, pause, oldest, random
  seeks, two continuations, expiry (410), oldest recovery and return to live.
  The exact snapshot URLs clients receive are fetched and decoded with FFmpeg.
  Every picture must be the generator's own frame number, AAC must be a
  contiguous run of FFmpeg's demux of the provider stream, and every beep
  must sit within 2 ms of its picture. Also covered: 29.97 and 23.976 fps,
  a direct no-B root, labelled and unlabelled epochs, same-URI map
  replacement, equivalent maps under new URIs, relabelled maps, held map
  reads revoked by restriction, source change, stop and Store close,
  allowed and disallowed map redirects, a 12-case refusal matrix (an FFprobe
  wrapper proves which refusals start no decoder), capacity, the `clock=1`
  gate and Store close while recording. Each case checks that live still
  plays, that catalogue, channel, DVR and personal tables and the provider
  bytes are unchanged, and that the reservation and cache files are gone.
- The existing provider, B-frame, epoch, AES, pooling, ownership and native
  timeshift suites show the MPEG-TS path unchanged.

No real provider, browser MediaSource, physical Samsung/AVPlay or other
packager (Shaka, Bento4, MediaPackage, Apple tools) has been tested here. All
fMP4 media came from FFmpeg n9.0.2.

The independent fMP4 review reproduces adaptive-GOP, signed multi-fragment
and coarse-clock allowance failures. Root adds dedicated regressions and fixes
the admitted decode shift/interleave state, bounds FFmpeg bookkeeping to actual
negative offsets, and caps extra rounding at 2 ms. Focused, rebuilt-image and
actual refragmented-media verification are tracked separately from the earlier
legacy-AAC image. This does not claim a browser or physical decoder result.
