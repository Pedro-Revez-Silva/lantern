# Aligned provider-HLS variants

The opt-in [provider pause buffer](provider-hls-timeshift.md) can retain an
original master with two or three video variants. Every variant must carry one
muxed AAC-LC track and satisfy the existing H.264, media, clock, access and
response checks. A direct media playlist and a one-variant master keep their
existing path. Alternate audio and provider catch-up remain unimplemented.

## Admission and source identity

Lantern validates the original master before applying a viewer's quality cap.
More than three variants, duplicate resolved variant addresses, alternate
renditions and unsupported master tags refuse the whole buffer. A cap never
makes an unsupported master eligible. The original topology and each member's
validated encoding must stay unchanged on refresh.

One logical channel slot owns the complete ladder. Before any member starts,
the cache must fit a full existing window reservation for every member. For a
one-minute window this is approximately 169 MB per variant. The sampler never
evicts another channel or falls back to a smaller ladder when capacity or
validation fails. This can open one upstream sampling read per variant; it does
not add logical tuners or change ordinary live/DVR selection.

Each member initially reads its current complete head. The latest of those
sequence numbers becomes their common starting point; lagging members wait
for it. No earlier advertised segment is backfilled. At most one pending
alignment witness per variant is held, with a 20-second barrier deadline.

## One presentation timeline

Every member validates a segment before the group admits that sequence.
Alignment requires the same source media sequence, discontinuity epoch,
container shape, source video/audio timestamps, frame count and frame period,
reorder delay, AAC frame count, sample rate, channels, language and role.
Timestamps permit two 90 kHz ticks of rounding; differing source clocks cannot
be hidden by giving each variant its own local zero. Resolutions and bitrates
may differ, while each master's declared facts must match its own media.

MPEG-TS retains the existing byte-preserving path, including bounded B-frame
AAC realignment. [fMP4](provider-fmp4-timeshift.md) uses its edit-aware source
timestamps before normalization. Every ladder member uses its first effective
presentation time as an exact rational origin at each epoch, so equivalent
fragment/edit-list decompositions produce the same output clock. Admission
also compares served video PTS/DTS and audio PTS, with two ticks of rounding.
The single-rendition origin and output remain unchanged. [AES-128](provider-hls-aes.md) may independently
encrypt each member's maps and media; keys remain transient and fresh. Members
must still share one validated timeline. A late or invalid member stops the
entire ladder and preserves the ordinary live path.

Snapshots use the intersection of all retained windows and one live-edge
guard. Their child playlists share the exact start, end, target and presentation
delay. Segment names are private, dense rendition/local numbers. The existing
web and Samsung snapshot players and quality-cap enforcement consume the
master without a new route or client request field. At most 32 segment readers
are allowed across the complete ladder. Every reader retains the existing
lease/source checks; stopping drains every member before freeing its files and
reservation.

## Verification and limits

`tests/provider-hls-ladder.test.ts` exercises the production handler and SQLite
with generated media. It checks exact retained TS bytes and decoded pictures
for two and three variants, cap enforcement, aggregate capacity, differing
initial heads, rejection of shifted source clocks, B-frame fMP4 with one clear
and one encrypted rendition, exact AAC continuity, cancellation and sticky
stopping after a restriction. Coordinator probes cover every alignment field.
Protected catalogue/history/progress and source hashes are checked unchanged.

Independent review finds one timestamp-decomposition defect. Its fix passes
the two failing-before regressions, both controls and a labelled-epoch test,
plus eight ladder and 68 existing single-rendition checks across staged runs.
The original integrated image decodes fourteen outputs (4,900 pictures). The
revised image passes twenty-six outputs and 9,100 exact pictures, including both
equivalent timing decompositions and encrypted media. The same compiled probe
fails on the old image at its timestamp comparison. FFmpeg decoding does not establish real browser ABR,
AVPlay, Android Media3 or physical-device switching. Providers with different
sequence bases, frame grids, AAC cuts, container shapes or reorder delays are
explicitly refused. Separate audio, LL-HLS, DRM and catch-up remain outside this
contract.
