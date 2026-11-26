# Burned-in DVD captions (DVD subpictures)

DVD bitmap captions (`dvd_subtitle`, also called VobSub or SPU) embedded in a movie, an exact episode version or a reviewed episode range can be drawn into Auto video by the server, with **All captions** or **Forced captions only**, on the web, Samsung TV and Android. The viewer chooses the exact track. The request, echoes, clients and recovery are the PGS ones ([pgs-captions.md](pgs-captions.md), [pgs-forced-captions.md](pgs-forced-captions.md), [range-pgs-captions.md](range-pgs-captions.md)); this page describes what is DVD-specific.

Nothing is chosen automatically. A subtitle language preference, a track's forced disposition, its language or a file name never selects a DVD track or Forced mode. Original files are only read.

## What is supported and what is refused

| Source / request                                                                                       | Result                                                                                                   |
| ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Embedded DVD track in Matroska or MP4, SDR, unrotated, canvas = coded video size, Auto                 | Offered as `<label> · DVD · Burn into video (Auto)` (the tag is omitted when the label already says DVD) |
| NTSC 720x480 and PAL 720x576, 4:3 or 16:9 sample aspect (8:9, 32:27, 16:15, 64:45)                     | Supported: composed in coded coordinates, then scaled to square-pixel output                             |
| Reviewed range of a combined file whose reviewed timeline lists the DVD stream                         | Supported (square-pixel sources only, as range registration requires)                                    |
| Canvas different from the coded video (for example 704x480 video with a 720x480 canvas)                | Offered unavailable when the probe shows it; otherwise `409` when chosen                                 |
| Unknown canvas (no `size:` and no container-declared frame) or unknown palette                         | `409` “These DVD captions can't be shown: the caption canvas size/palette is unknown.”                   |
| HDR, rotated video, a subtitle time base other than 1/1000 s, a non-millisecond start                  | Offered unavailable with that reason                                                                     |
| HD-DVD subpictures, colour-change regions (`CHG_COLCON`), unknown commands                             | `409` with the specific reason                                                                           |
| VobSub header adjustments: non-zero `org`, `scale` ≠ 100%, `alpha` ≠ 100%, time offset, custom colours | `409`: not applied and not guessed                                                                       |
| Forced only on a track (or range) with no `FSTA_DSP` display of its own                                | `409` before any session, grant or output                                                                |
| Original or Remux with a burned track, text/audio/other files' indexes                                 | Refused as for PGS                                                                                       |
| DVB, teletext, OCR, sidecar `.idx/.sub`, subtitle generation or repair                                 | Not part of this feature                                                                                 |

PGS behaviour is unchanged, including its non-square-pixel refusal: a PGS track of the same anamorphic file stays unavailable.

## Format semantics and sources

Primary sources read on 2026-11-10 (downloaded into the worker's scratch, hashes in the handoff): FFmpeg n9.0.2 `libavcodec/dvdsubdec.c`, `libavformat/mpeg.c` (VobSub demuxer), `matroskadec.c`, `matroskaenc.c`, `mov.c`, `isom.c`; VLC `modules/codec/spudec/parse.c`. Lantern's parser is its own code (`src/server/dvd-captions.ts`); no decoder is vendored.

- **Unit.** A 16-bit unit size, a 16-bit offset of the control-sequence table, run-length pixel data, then control sequences `date, next, commands…, 0xFF`. The last sequence's `next` points to itself. A size of 0 marks an HD subpicture (refused).
- **Dates.** A sequence runs at `packet time + date × 1024/90000 s`, exactly. FFmpeg truncates this to whole milliseconds; Lantern does not.
- **Commands.** `0x00 FSTA_DSP` forced start, `0x01 STA_DSP` start, `0x02 STP_DSP` stop, `0x03` four palette indexes and `0x04` four contrast nibbles (byte 0 = emphasis 2/1, byte 1 = pattern/background, as FFmpeg and VLC read them), `0x05` display area (inclusive 12-bit coordinates), `0x06` top/bottom field offsets.
- **Pixels.** Two fields of 2-bit run-length codes: a code is read nibble by nibble until it is at least 4, 16, 64 or four nibbles long, `run << 2 | value`, a run of 0 fills the line, a longer run than the line is invalid, each line ends byte-aligned. Field 0 holds even lines and field 1 odd lines (FFmpeg `decode_rle`).
- **Colour.** The palette is the codec-private VobSub header's 16 RGB entries. Lantern converts them to BT.601 limited-range Y/Cb/Cr, which is what FFmpeg's overlay uses for the reference and what SD DVD video uses. Contrast `n` is alpha `n × 17`, so 0 is transparent and 15 is opaque, as in FFmpeg. MP4 stores a binary YUV table that FFmpeg's `mov.c` rewrites to RGB text, so MP4 colours are a YUV→RGB→YUV round trip (within a few levels).
- **Canvas.** The header's `size: WxH`. An MP4 keeps only `palette:` in codec-private data and declares the frame in its subtitle track header, which FFmpeg reports as the stream size; Lantern uses that only without a `size:` line and refuses if both disagree. A bitmap's bounding box is never a canvas. FFmpeg's grey `guess_palette` fallback is never used.
- **Lifetime.** A unit is in force from its first control sequence until the first control sequence of the next unit that takes over (the earliest later start). A display without `STP_DSP` is therefore held until the next unit, as VLC (`b_ephemer`) and mplayer do. FFmpeg's CLI renders such a cue for zero time, so it is not a reference for held cues. A unit may stop and start again, change colours, contrast, area or bitmap at later dates. Each change is its own screen.
- **Forced.** `FSTA_DSP` starts a display that is forced. It stays forced through a later `STA_DSP` and ends at `STP_DSP` or the next unit. `STA_DSP` then `FSTA_DSP` becomes forced from the `FSTA_DSP` date. Forced captions only is what a player with its subtitle display switched off shows. FFmpeg and VLC instead mark a whole unit forced when any `FSTA_DSP` appears; they agree for the common one-start unit. A forced display whose four contrasts are all 0 draws nothing and counts as no forced content.

## Extraction, index and rendering

1. **Extract once.** FFmpeg stream-copies only that stream into Matroska (`-map 0:N -c copy -avoid_negative_ts disabled -f matroska`, `-protocol_whitelist file,pipe`, local input formats only) under the playback cache's bitmap-track entry type, keyed `dvd-track-v1|fingerprint|stream`. Matroska keeps the codec-private header and exact millisecond packet times, which is why the source subtitle time base must be 1/1000 and its start time a whole millisecond. As for PGS, the input's start time is subtracted, so times are on the source clock.
2. **Index once.** `indexDvd` reads that Matroska with a strict, bounded EBML reader: one `S_VOBSUB` track, no content encoding, a 1 ms timestamp scale, known-size clusters and unlaced blocks. It then validates every unit's header, the whole control chain (strictly forward, at most 64 sequences, non-decreasing dates, every command length) and every bitmap (area inside the canvas, offsets inside the pixel data, complete fields, reads never past the control table). All of this happens before anything is retained for that unit, whatever the mode, so a malformed, never-shown, unforced unit still refuses the track. The result has the PGS screen/object/palette shape (`PgsTrack`). Objects keep their compressed unit plus a `decode` hook, and palette snapshots are shared per colour/contrast set.
3. **Render a chunk.** The shared whole-file renderer (`chunkCaptions`, `burnInFilter`) and range renderer (`range-pgs.ts`) are shared with PGS. They binary-search screens, merge identical neighbours, apply Forced selection before decoding, decode each unique object fully, pack a YUVA atlas and overlay it in coded coordinates before `scale=…,setsar=1`. On reviewed ranges, captions map once to whole source frames with root's `range-pgs-frames-v2` rule: a change within the frame-grid tolerance after a frame's time applies on that frame. Burned output is always software x264, even with VAAPI enabled.

### Display geometry

Captions are composed in the coded picture (for example 720x480), then scaled with it to the offered square-pixel rung. A coded point `(x, y)` lands at `(x·W/720, y·H/480)` of a `W×H` rung. For 720x480 at 32:27 the display is 853x480 and the rungs are 254x144, 426x240, 638x360 and 852x480. For 720x576 at 64:45 the display is 1024x576. These are the existing Off ladders; the even-size rounding of a rung is shared by picture and captions.

## Limits

| Limit                                      | Value                                      | When exceeded        |
| ------------------------------------------ | ------------------------------------------ | -------------------- |
| Extracted track                            | 48 MiB, or a quarter of the playback cache | `409` “…too large.”  |
| Extraction time                            | 180 s, one processing slot                 | `503`                |
| Packets per track                          | 30 000                                     | `409`                |
| Control sequences per unit                 | 64                                         | `409`                |
| Distinct bitmaps per unit                  | 16                                         | `409`                |
| Screen changes per track                   | 60 000                                     | `409`                |
| Run-length bytes validated per track       | 96 MiB (reused data counts again)          | `409`                |
| Codec-private header                       | 64 KiB                                     | `409`                |
| Per-track index budget                     | 64 MiB, reserved before allocation         | `409`                |
| Screens / decoded pixels / atlas per chunk | 48 / 4 Mi (full objects) / 4 Mi, as PGS    | `503` for that chunk |

A small visible area never avoids the cost of its full object: the whole area is decoded and charged. Full-canvas areas therefore reach the per-chunk bounds quickly (six 720x576 areas exceed 4 Mi).

Every parsed control command is charged before its object or values tuple is
allocated, including repeated commands and commands that draw nothing. Bitmap
decoder closures retain only their compressed bytes and numeric coordinates;
they do not retain a unit's parsed control chain. A command-heavy track can
therefore refuse the index budget even when its extracted bytes fit 48 MiB.

## Identity, access and ownership

- Whole-file chunk keys append `|dvd-burn-v1:<stream>|bitmap-whole-frames-v1` (All) or `|dvd-burn-forced-v1:<stream>|bitmap-whole-frames-v1` (Forced). Range chunk keys append `|range-pgs-frames-v2|dvd-burn-v1:<stream>` or `…|dvd-burn-forced-v1:<stream>`. A chunk drawing nothing selected is byte-identical to Off and uses the Off key. The base whole-file key follows the shared [Auto source clock](whole-file-vod-clock.md); DVD adds its renderer suffix. Captioned whole-file bindings also add the shared frame-rule qualifier. DVD bindings add the DVD renderer, and Forced uses the DVD forced renderer instead of the PGS one.
- Extraction and rendering hold their own source claims and the existing slots, queue, byte reservations and leases. Source, profile, age and binding checks run after every wait and on every request and cache hit. A stopped or revoked creator never cancels a render shared with another valid viewer. A cancelled render is aborted, and its process and partial output are closed before the work counts as finished. Invalid tracks are ordinary `409` refusals.
- Raw, copied and WebVTT routes of a DVD stream return 404, and range sessions never open Original or Remux.

## Clients

Web, Samsung and Android offer exactly the session's capability. Choosing a DVD track reopens the same file or range in Auto at the verified position, carrying audio, cap and retry choices. The clients attach media only when the reply echoes the exact track, the mode (for Forced), the range, the clock and the grant. Refusals keep **Show all captions** / **Turn off captions**. The only client change is the format tag: `bitmapFormatTag` in `src/lib/burn-in.ts` (web and Samsung) and `BurnInMenu` in Android's `SessionCheck.kt`. PGS labels are unchanged. Server refusals for DVD tracks begin “These DVD captions can't be shown”.

## Tests

- `tests/dvd-captions.test.ts` (Node, production handler, real SQLite):
  - **Parser.** Exact screens for control changes, erase/re-show, supersession, forced commands and transparency. Palette/contrast entries and field-order decoding are checked against the authored pixels.
  - **Refusals.** Twenty malformed or unsupported structures are refused, including a hidden unforced unit, along with Matroska corruptions and budget boundaries.
  - **Frame checks.** Every frame of every chunk of a 16:9 NTSC source is decoded on both routes for All, Forced and Off. Each is checked against the authored truth, and a simple track also against FFmpeg's own `dvdsub` decode. Pictures, timestamps and audio are compared to Off, and audio choice and caps are checked.
  - **Geometry.** PAL/NTSC 4:3 and 16:9 placement is measured to ±1.5 px, plus MP4 sources and the honest refusals.
  - **Identity and access.** Forced needs `FSTA_DSP` (a forced disposition is not evidence). Cache identity is checked against PGS/Off/other stream/mode, along with strict validation, raw denial, age, rebinding, replacement and a real profile switch during extraction. Also covered: a shared render after the creator stops, cancellation and over-size tracks.
- `tests/range-dvd-captions.test.ts`: two registered ranges, every chunk at every level with both audio tracks, frame-exact against FFmpeg and the authored units. Covers edges, held cues and chunk boundaries, the Forced-empty refusal before a grant, cache identity, raw denial, revocation during extraction, heartbeat and shared renders, plus a held-unit frame-mapping unit test.
- `tests/dvd-captions-web.test.tsx` (Bun, real `PlayerPage`) and `tests/dvd-captions-tizen.test.ts` (TV client, fake AVPlay): labels, All/Forced/Off, carry and reset, refusal and recovery, a mismatched echo stopped before media opens, Back during a pending reopen, version reset. They decode the exact URLs given to the element or AVPlay.
- Android `DvdContractTest` uses real replies recorded by `clients/android/fixtures/dvd-samples.mts`.

## Not verified / still unsupported

- Real DVDs and rips (MakeMKV, mkvmerge zlib-compressed VobSub as read by FFmpeg), real forced-subtitle usage, colour accuracy against hardware players, and dense or animated menus-as-subtitles were not tested. Browser, Samsung firmware, Media3 and device decoding were not verified either.
- Still unsupported, by design or for now:
  - **Canvas mismatches.** Half-D1 (352-wide) or 704-wide video with a 720-wide canvas, cropped rips and letterbox/pan-scan remapping. Lantern does not infer the mapping.
  - **Clocks and formats.** MPEG-TS, AVI or MP4 sources whose subtitle time base is not 1/1000, HD-DVD subpictures, `CHG_COLCON`, VobSub header adjustments, external `.idx/.sub`.
  - **Picture.** HDR and rotated video.
- Interlaced DVD video is encoded as frames, as the Off rendition is. The two SPU fields are interleaved into those frames' lines.

## Whole-file frame ties

Whole-file bitmap overlays use the actual Auto presentation grid: each frame
has timestamp `round(k × 90000 / fps) + phase`. A display-set change applies to
the first frame at or after its timestamp; an erase at that same timestamp
already applies on that frame. Filter thresholds are placed between those
frames, so formatting an exact rational cue such as 7/24 second cannot delay
it. Phase offsets, fractional rates, seeks and held final pictures use the
same rule.

Captioned whole-file cache keys add `bitmap-whole-frames-v1` to the existing
format, mode and track identity. This invalidates older rounded-threshold
output for PGS, DVD and DVB. Caption-free output and reviewed-range keys keep
their existing identities; ranges retain `range-pgs-frames-v2`.

## Separate All and Forced renders

When a chunk contains only forced objects, All and Forced use the same caption
atlas and frame intervals but retain separate cache identities. Their lossy
H.264 encodes need not be byte-identical: x264's multithreaded VBV rate control
can produce different encodes from identical raw frames. The range test checks
the full caption atlas and intervals, every source-frame number and authored
caption sample, video/audio timestamps, unchanged encoded audio and a separate
render. It does not require identical separately encoded transport bytes.

The intermittent failure was captured before changing the assertion. Its two
outputs had the same 96 source pictures and all packet clocks, identical audio,
and differences of at most one luma level before any caption appeared.
Regenerated pre-encoder frames were identical, and an independent codec replay
reproduced different encodes with two threads and VBV. Single-thread and no-VBV
controls were stable across twelve runs each. This agrees with the
[x264 maintainer's explanation](https://mailman.videolan.org/pipermail/x264-devel/2015-April/011036.html).
Production encoder settings and cache keys are unchanged.

All four range-DVD tests pass on both the host and Node 24/FFmpeg 5.1. The
held-unit fixture uses its probed picture/container origins, including AAC
preroll, rather than assuming that its first picture is at source time zero.
The actual unequal pair passes the replacement assertions; deliberate caption
loss, wrong source frames, a shifted video clock and a shared mode cache key
each fail their corresponding check. Durable evidence is recorded in
`dvd-range-equivalence-diagnosis.md` under the 2026-11-09 agent report directory.
