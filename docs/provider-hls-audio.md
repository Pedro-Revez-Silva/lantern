# Provider rewind with external audio

The opt-in provider pause buffer accepts one H.264 video version with a group
of exactly two external AAC-LC MPEG-TS audio renditions. Both tracks remain
available in immutable snapshots through ordinary `EXT-X-MEDIA` audio playlists.
Names, languages, default/autoselect flags, associated language, characteristics
and declared channel counts are retained. No track is silently substituted.
Declared primary language codes are compared using the complete static ISO
639-2 bibliographic/terminologic aliases with ISO 639-1 equivalents; regional
labels are preserved. This compares metadata, not spoken language. A generated
combined segment exceeding 8 MiB is refused as an unsupported rate/size, rather
than reported as a transient provider read failure.
Web HLS.js, Samsung AVPlay and Android Media3 already consume HLS audio groups;
this increment adds no client preference or required protocol field. Actual
browser/firmware switching has not been established by the host tests.

The video can have no in-band audio or one in-band AAC track. The external
group supplies the retained audio. Every companion has its own playlist URI;
in-band-only declarations, more groups, additional video versions, external
fMP4 audio, encrypted companions, packed ADTS audio, subtitles and other shapes
remain refused. Existing muxed TS, AES-128 TS/fMP4 and aligned video ladders keep
their respective paths. Ordinary live playback and DVR still use the provider's
current head.

## One timeline and one lifecycle

All members must have matching source media-sequence numbers, discontinuity
epochs, video picture timestamps and AAC frame grids. The current slice also
requires matching audio sample rates, channel layouts and frame counts across
the tracks. Segments must overlap in sequence and have declared durations within
50 ms; the ordinary stricter media-clock validation then runs over their actual
bytes. No duration, presentation timestamp or missing frame is repaired.
Labels and audio roles can differ. A hash of each source video segment also
proves that all members received the same video bytes.

The archive reserves three complete provider windows before any child read:
one validated video/default-audio member and two validated audio members.
For a one-minute window this is about 508 MB in decimal units, before the cache's
global headroom rule. Insufficient capacity leaves ordinary live available.
Each source body and each generated segment is bounded by 8 MiB. Combining
sources requires several bounded segment buffers; no load/RSS acceptance is
claimed. Validation uses the existing per-Store processing gate and deadlines.

The video and explicitly chosen external AAC are packetized together without
transcoding or timestamp adjustment. That AV segment passes the existing SPS,
TS, constant-clock, frame-count and bounded decoding checks. B-frame audio is
aligned through the existing lookahead before the audio-only output is built.
Each audio-only output then gets its own bounded decode and exact count/PTS
comparison before atomic publication. It has one AAC frame per PES and PCR,
with continuity counters assigned at publication. Repeated or out-of-order
snapshot reads return identical bytes.

All three members share the same snapshot interval, source/eligible-viewer
checks, 32-reader limit, quality-cap admission, reservation accounting and
shutdown. A malformed or changed companion ends the whole group. A held
companion body is cancelled when the last eligible viewer leaves or becomes
restricted. Retained bytes, descriptors and reservations follow the existing
archive closure rules. Upstream addresses never appear in the generated master
or child playlists.

## Evidence and remaining acceptance

The production-handler baseline refuses the generated external-audio provider
before this change. The new focused file passes 13 checks: exact source pictures,
raw AAC frame hashes and timestamps on both tracks; immutable repeated reads;
quality caps; continuation; the second track as default; capacity before reads;
private, wrong-clock, wrong-channel, encrypted and unreadable companions; and
restriction during a held audio read. A separate B-frame check proves exact
pictures and that every AAC frame inside the picture interval appears once,
in order and at its original timestamp. All media are generated with FFmpeg;
providers are loopback fixtures. These are host decoding tests, not a real
provider, browser, Samsung or physical Android acceptance result.

The wider G2 goal remains open for additional audio/variant combinations,
different audio grids, external fMP4/encryption and source-bound catch-up.
The HLS contract follows [RFC 8216 §4.3.4.1](https://www.rfc-editor.org/rfc/rfc8216.html#section-4.3.4.1)
and [§6.2.4](https://www.rfc-editor.org/rfc/rfc8216.html#section-6.2.4).
