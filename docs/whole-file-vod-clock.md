# Whole-file Auto clock

Whole-file Auto uses one source presentation clock for every independently requested segment. Original, Remux and reviewed episode ranges keep their existing paths.

An initial audio lead can put the first picture a fraction of a frame after the container origin. Rounding that offset to the encoder's frame time base used to discard the last picture before an eight-second cut. The new pipeline samples on one global frame grid, trims after decoding and uses a 90 kHz encoder clock. Explicit sampling still caps output at 60 fps. A final sub-frame tail stays with its last picture, so it cannot create an empty extra segment.

The clock uses the selected video's start and end and the longest audio end. Stream start/span fields are used when all A/V spans are available outside MPEG-TS. TS duration estimates can truncate audio, so TS and sources with missing spans use bounded packet reads near candidate ends that must reach EOF; container duration and Matroska duration tags locate those reads but do not establish an end themselves. Each read has the existing processing-slot, source-claim, output-size and execution limits. If the end cannot be established within those limits, Auto refuses with a fixed message offering Original or reopening playback.

If audio lasts longer than the video, Auto holds the last picture through that tail. Bitmap captions are composed after that hold and frame sampling, so a caption beginning during the audio tail can still appear. Sampling before the overlay also preserves the final picture on FFmpeg 5.1, whose overlay output does not carry the source's final frame duration through a subsequent fps filter. Audio and picture timestamps retain their relative phase. The reported duration includes the final complete output frame; playlist target duration includes any fractional final segment.

For non-TS audio tails, a bounded packet or decoded-frame read establishes the
actual final source picture. A cut entirely beyond video EOF seeks accurately
near that picture, preserves its source timestamps, selects it, and extends only
the requested cut. Audio seeks independently to the requested time. Clones are
sampled again on the global frame grid, preventing fractional-rate drift. This
also avoids generating hours of intermediate pictures for a late audio cut.
The held-only cut passes the same bounded picture-count/timestamp publication
gate as TS, inside its existing processing slot. A zero seek is omitted on this
path because it can discard AVI's initial reference picture.
An untimestamped decoded frame prevents final-picture verification: for example,
reordered MPEG-4 in AVI may omit its last frame's timestamp. Auto then refuses
with the Original/reopen message; it does not ignore that frame and hold its
predecessor.

FFprobe can clip the duration of the last H.264 or HEVC packet in an MP4 with
a positive video start. Lantern accepts the clipped duration if the bounded
probe reached EOF and the track start and the last two picture timestamps
both account for the declared end within the original time-base bound. The
same probe must decode the last picture at the packet timestamp and find no
corrupt packets or demux or decode errors.
Selection rescales integer packet/frame timestamps through the exact source
time base. FFprobe's six-decimal timestamp strings can round a half tick down;
they cannot establish which 90 kHz tick contains the final picture.

Whole-file Auto cache entries use `segment-clock-v5` with the physical fingerprint, source clock, output frame rate, audio, rendition and index. Hardware entries also retain their encoder/device identity. Reviewed range and joined episode caches use `segment-range-v3` and `episode-parts-render-v3`. Rebuilding these segments does not alter source files, history or positions.

Non-TS audio-tail entries additionally use `whole-tail-v2`. Lantern derives
the final-picture timestamp under the same physical source fingerprint.
Whole-file-only measurements use a separate clock memo. Multipart member facts
retain their historical clock shape and identities, including when the same file
was opened as whole-file Auto first.

`tests/vod-clock.test.ts` checks source picture identities across cuts, 24000/1001 fps with B-frames, 120-to-60 fps sampling against an uninterrupted conversion, DVD All/Forced, selected audio, audio tails and MP4/MPEG-TS packaging through the real handler. The tests use synthetic media and FFmpeg decoding; they establish neither browser MediaSource nor physical-device playback.

Independent review found no regression in the original clock increment, and reproduced two inherited MPEG-TS defects: seeks between keyframes lost pictures, and audio-tail cuts could contain no video. The TS path now seeks up to 30 seconds earlier, preserves absolute input timestamps and samples on the same global frame grid. Audio uses its own input at the requested cut. Cuts after video EOF reuse its final sampled picture and extend only that cut, without generating the intervening tail.

Every newly built TS/M2TS Auto cut is decoded by a bounded FFprobe run before publication. Its complete picture count and each presentation timestamp must match the planned clock within two 90 kHz ticks, including timestamp wrap. The rounded timestamp places each picture in one half-open cut. When a cut consists of a held picture, Lantern selects the observed final source timestamp and checks the decoded picture before placing it on the output clock. This proof also applies to whole-file non-TS held cuts. A cut that cannot be verified refuses with an Original/reopen message and leaves no cache entry. An inaccessible keyframe beyond the 30-second TS lookback refuses. TS keys add `ts-preroll-v3` for both whole-file and joined episode cuts. Non-TS tails use the qualifier above.

`tests/vod-ts-seek.test.ts` exercises independently requested mid-GOP TS and M2TS cuts, fractional B-frames, no audio, 20- and 85-second audio tails, the selected audio, PGS All/Forced and an insufficient-preroll refusal. It uses one processing slot, so validation cannot depend on acquiring another slot. Generated sources and handler/FFmpeg checks are not real-library or device acceptance.

The independent TS follow-up confirmed picture order across a real timestamp
wrap, large origins/audio leads and the rate cap, but found that `tpad` after the
fine clock drifted at 24000/1001 and 60000/1001. The corrected pipeline samples
held frames on the same global grid, including a cut entirely after video EOF.
Its first audio input also omits the zero-time seek, preserving audio muxed
before the first video packet. Five added handler cases reproduce both failures
before the fix and verify source pictures and leading audio afterwards. The TS
cache revision changes to v2; other container and range keys are unchanged.

Cost remains material: the review's generated 1080p24 software fixture took about
8.2 seconds for a mid-file TS cut versus 4.3 seconds for MKV on its four-core host.
The fixed lookback and second full decode can exceed real-time throughput with a
single slot. This is a scoped measurement, not a real-device benchmark.

The generated MPEG-4/MP3 AVI has pictures at 0, 200, 300…2000 ms: its muxed
timeline contains a 100 ms hole. Auto correctly holds its first picture at
100 ms and keeps all 20 source pictures at their actual times before holding
the last one through the audio tail. The earlier comparison against the first
20 decoded pictures incorrectly classified that hold as duplication. A separate
production-route regression verifies every output timestamp and picture on
host FFmpeg9 and Node24/FFmpeg5.1; no playback change was needed. This does not
establish correct clocks for every AVI mux/codec combination.

The non-TS tail repair passes 19 generated-media checks on both host FFmpeg9 and
Node24/FFmpeg5.1, 71 affected checks on identical production code, six portable
encoder checks and six actual host VAAPI checks. Two of those GPU checks cover
the new held-only path, including a half-tick source clock. Six targeted guard
removals are caught. The precision fixture uses matching 48kHz movie/track
clocks and checks its actual packet PTS before playback. These are scoped source
and tools-image checks, not a rebuilt app image or physical-player acceptance.
