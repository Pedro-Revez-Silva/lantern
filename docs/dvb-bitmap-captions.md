# Burned-in DVB captions (DVB bitmap subtitles)

DVB bitmap captions (`dvb_subtitle`, ETSI EN 300 743) embedded in a movie, an exact episode version or a reviewed episode range can be drawn into Auto video by the server with **All captions**, on the web, Samsung TV and Android. The viewer chooses the exact track. The request, echoes, clients and recovery are the PGS/DVD ones ([pgs-captions.md](pgs-captions.md), [range-pgs-captions.md](range-pgs-captions.md), [dvd-bitmap-captions.md](dvd-bitmap-captions.md)); this page describes what is DVB-specific.

Nothing is chosen automatically. A subtitle language preference, a DVB subtitling type (including hard-of-hearing types), a disposition or a file name never selects a DVB track. Original files are only read.

## What is supported and what is refused

| Source / request                                                                                        | Result                                                                                                   |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Embedded DVB track in Matroska or MPEG-TS, SDR, unrotated, display size = coded video size, Auto        | Offered as `<label> · DVB · Burn into video (Auto)` (the tag is omitted when the label already says DVB) |
| SD 720x576 without a display definition (EN 300 743 §5.1.3), square or anamorphic (16:15, 64:45)        | Supported: composed in coded coordinates, then scaled with the picture to square-pixel output            |
| HD/other sizes with a display definition segment (DDS) matching the coded video, with a window          | Supported; regions are placed relative to the DDS window                                                 |
| Reviewed range of a combined file whose reviewed timeline lists the DVB stream                          | Supported (square-pixel sources only, as range registration requires)                                    |
| **Forced captions only**                                                                                | `409` before extraction, session or grant: DVB has no per-caption forced mark (see below)                |
| Display size different from the coded video (720x576 captions on 704/544/1920-wide video, UHD)          | `409` “These DVB captions can't be shown: the caption display size does not match the video picture.”    |
| HDR, rotated video, subtitle time base other than 1/1000 or 1/90000 s, an origin off the 90 kHz grid    | Offered unavailable with that reason                                                                     |
| Character-coded objects, receiver (ROM) objects, progressive/zlib (UHD) coding, 3D or UHD service types | `409` with the specific reason, before any pixel is decoded                                              |
| Malformed, ambiguous or over-budget data (see below)                                                    | `409` “These DVB captions can't be shown: …” with the specific reason                                    |
| Original or Remux with a burned track, raw/copied/WebVTT routes of the DVB stream                       | Refused as for PGS (`409` / `404`)                                                                       |
| Teletext, OCR, sidecar bitmaps, subtitle generation or repair                                           | Not part of this feature                                                                                 |

DVB integration preserves the PGS/DVD format rules, including the PGS non-square-pixel refusal. The shared whole-file frame-tie repair below applies to all three formats.

### Forced captions only

EN 300 743 has no forced-object or forced-display mark. A subtitling descriptor's type (for example 0x20–0x24 “for the hard of hearing”) describes the whole service, and a container disposition describes the whole track; neither says which captions a player with subtitles switched off should still show. Lantern therefore never offers Forced as evidence-backed for DVB: the clients keep their generic All/Forced display choice, and choosing Forced for a DVB track is refused before extraction, any session, grant or output with _“DVB captions do not mark any captions as forced, so Forced captions only is not available for this track. Choose All captions, another track, or turn captions off.”_ The clients show it with their existing **Show all captions** / **Turn off captions** recovery. Indexed DVB tracks report no forced objects.

## Decoder semantics

Primary sources: [ETSI EN 300 743 V1.6.1](https://www.etsi.org/deliver/etsi_en/300700_300799/300743/01.06.01_60/en_300743v010601p.pdf) (downloaded 2026-11-10, SHA-256 `1a5b2113…1e87` in the handoff) and, as an independent decoder/encoder/muxer, FFmpeg n9.0.2 `dvbsubdec.c`, `dvbsubenc.c`, `mpegtsenc.c` (hashes in the G5 evidence). Lantern's state machine is its own code (`src/server/dvb-captions.ts`); no decoder is vendored.

- **Service and pages.** Only segments whose page id is the descriptor's composition or ancillary page are used; every other page in the stream is ignored, so another service's objects never appear. Page and region compositions on the ancillary page are refused (§8.2.2). An object or CLUT id defined on both pages is ambiguous and refused.
- **Display sets.** Segments with one PTS up to an end-of-display-set segment form a display set; a PTS change also ends one. Within a set the display definition, page composition, region compositions and object data must come in that order (an image is drawn where the regions list it; a mode change discards earlier state). CLUTs may follow the page in any order (FFmpeg's encoder writes them before the regions). Display sets need distinct PTS (§8.3).
- **Acquisition and epochs.** A mode change starts an epoch and discards all regions, CLUTs and objects (§5.1.0). Before the first mode change or acquisition point the decoder has no state, so normal-case sets are skipped exactly as a receiver tuning in would (they are still validated). Once acquired, an acquisition point is a page refresh (§5.1.1): regions, pixels and CLUTs persist; a region's size, depth, level or CLUT cannot change within an epoch (refused).
- **Versions and retransmissions.** A page or region composition with the same version must be identical to the one in force (otherwise refused) and changes nothing. A modifying region composition applies its fill, then its new object list. An object is drawn into every region of the epoch that lists it, at the listed positions, whenever its data arrives (§5.4.5), also into regions not currently shown. A modifying region update that lists an image without sending it in the same display set is refused unless that image is already drawn exactly there since the last fill: a decoder that keeps decoded objects and one that does not would otherwise show different pictures.
- **Page instances and time-outs.** Every processed display set is a page instance showing the page's region list as the regions are at that PTS, until the next instance or the page time-out (seconds after that instance), whichever is first (§7.2.2). Retransmissions are therefore new instances and restart the time-out, but identical consecutive screens merge. A visible page with a time-out of 0 is refused. An empty region list erases.
- **Pixels.** 2-, 4- and 8-bit code strings (§7.2.5.2) in every coding form, end-of-line codes, byte-aligned zero stuffing, and the 2→4, 2→8 and 4→8 map tables with their §10.4–10.6 defaults. Map tables apply to the field in which they are defined; a bottom field with its own data that uses a map table redefined only in the top field is ambiguous and refused (FFmpeg resets per field). A code string wider than its region's depth is refused. No bottom-field data means the top field repeats on the odd lines (§7.2.5.1). The non-modifying colour (§7.2.5) is pseudo-colour 1 of an object pixel, which leaves the region underneath; where a map table makes “raw 1” and “entry 1” disagree it is ambiguous and refused. Ragged right edges and never-filled pixels are left undrawn (transparent).
- **Colour.** CLUT families keep the §10 default 4/16/256-entry contents until a CLUT definition replaces entries; full-range and the reduced 6/4/4/2-bit form are read (most-significant bits). Y = 0 is fully transparent; opacity is the §7.2.4 linear transparency truncated to 8 bits, `255 − T`. Default RGB levels are converted with BT.601 limited range, truncating fractions (50 % = 127, 16.7 % = 42). Each region uses its own family at its own depth, so regions of one page can have different palettes.
- **Geometry.** Without a DDS the display is 720x576 (§5.1.3); with one it is the DDS size, which must be the same for the whole track and must equal the coded video. Regions are placed relative to the DDS window and must lie within it; overlapping regions are refused.

### Differences from FFmpeg's decoder

Checked against the n9.0.2 source and by decoding authored streams (tests below):

- FFmpeg's default `compute_clut` replaces a never-defined (default) CLUT with a palette guessed from the bitmap; Lantern uses the normative default. The independent references run FFmpeg with `-compute_clut 0`.
- FFmpeg skips a CLUT definition whose last entry is a 4-byte reduced entry (`while (buf + 4 < buf_end)`); Lantern reads it.
- FFmpeg treats every acquisition point as a mode change, shows only regions that received object data (a fill-only region is never shown) and keeps a same-version page composition without comparing it.
- FFmpeg's encoder writes a wrapped 16-bit segment length for an object above 64 KiB; Lantern refuses that segment. It writes CLUTs before regions and a 30 s time-out with mode change on every display set; both are accepted.
- The current extraction refuses display sets split across multiple same-PTS PES packets. EN 300 743 §6.2 allows that packaging; it is a support limit, not a blanket claim that repeated PTS is noncompliant. A separate observed FFmpeg stream-copy case doubled the data identifier and was refused.

## Extraction, index and rendering

1. **Extract once** (`dvb-caption-stream.ts`). FFmpeg stream-copies only that stream into a private single-service MPEG-TS with `-copyts` (`dvbExtractionArgs`), under the playback cache's bitmap-track entry type, keyed `dvb-track-v1|fingerprint|stream`. Packet times stay absolute 90 kHz; the parser subtracts the independently probed container origin on the 33-bit clock. `-start_at_zero` is never used: with a single selected TS subtitle stream FFmpeg can rebase it to its first caption. Matroska keeps exact milliseconds and MPEG-TS every tick, so there is no millisecond intermediary for TS sources.
2. **Index once** (`indexDvbTrack`, key `dvb|fingerprint|stream|origin`). The whole service is decoded once, in order, into immutable compressed region snapshots (per-row run-length codes), shared palette snapshots (deduplicated by content) and screens in the PGS shape (`PgsTrack`), with a per-placement palette and a crop to the region's visible pixels. A snapshot is reused when a retransmission redraws identical pixels. Decoder closures keep only a snapshot's compressed bytes and numbers, never the parser state.
3. **Render a chunk.** The shared whole-file renderer and the reviewed-range renderer (`range-pgs.ts`, `range-pgs-frames-v2` frame mapping, unchanged) are used as for PGS/DVD; the DVB-specific renderer change is an optional per-placement palette (PGS/DVD placements have none); the separate whole-file timing repair is described below. A crop never avoids the full region's decoded-pixel charge. Burned output is software x264.

### Limits

| Limit                                                   | Value                                                                                                          | When exceeded        |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------- |
| Extracted transport / per PES / packets                 | 48 MiB (or a quarter of the cache) / 1 MiB / 30 000                                                            | `409`                |
| Extraction time                                         | 180 s, one processing slot                                                                                     | `503`                |
| Per-track index budget                                  | 64 MiB: input, packet copies, region buffers, scratch, snapshots, palettes, screens, charged before allocation | `409`                |
| Region pixel memory per epoch                           | 320 KiB of `width × height × depth` bits (§5.2.1 DDS decoder model)                                            | `409`                |
| Fill, draw and snapshot work per track                  | 1 Gi pixel operations                                                                                          | `409`                |
| Segments per display set / regions per page / per epoch | 512 / 16 / 64                                                                                                  | `409`                |
| Objects per region / per epoch, CLUT families per epoch | 256 / 4096 / 64                                                                                                | `409`                |
| Screen changes per track                                | 60 000                                                                                                         | `409`                |
| Display size                                            | 4096x4096 (12-bit DDS)                                                                                         | `409`                |
| Screens / decoded pixels / atlas per chunk              | 48 / 4 Mi (full regions) / 4 Mi, as PGS                                                                        | `503` for that chunk |

Malformed or invisible data is validated like visible data: an object that no region lists, data in a set skipped before acquisition and off-screen regions are checked the same way. A long ordinary track (1800 SD cues, one persistent 600x80 4-bit region filled and redrawn per cue, acquisition-point retransmissions and erases) indexes in about a second within 30 MB of input charge and keeps under 9 MB.

## Clock

Indexed times are source-clock seconds: packet PTS minus the probed container origin, in exact 90 kHz ticks (no millisecond rounding for TS). Whole files use the shared [Auto source clock](whole-file-vod-clock.md) renderer; reviewed ranges map each screen once to its first source frame with `range-pgs-frames-v2` (`at ≤ clock(k) + slack`). The capability requires an origin exactly on the 90 kHz grid and a 1/1000 or 1/90000 subtitle time base. A caption beginning in an audio tail is drawn on the held final picture.

## Identity, access and ownership

- Whole-file chunk keys append `|dvb-burn-v1:<stream>|bitmap-whole-frames-v1`; range chunk keys append `|range-pgs-frames-v2|dvb-burn-v1:<stream>`. A chunk drawing nothing is byte-identical to Off and uses the Off key. Capability bindings of DVB sessions add `dvb-burn-v1`. Captioned whole-file bindings also add the shared frame-rule qualifier; Off bindings stay unchanged.
- Extraction and rendering hold their own source claims and the existing slots, queue, byte reservations and leases; the creator's session is never the owner of shared work. Source, profile, age and binding checks run after every wait and on every request and cache hit; a source replaced or a profile switched while extraction waits publishes no session or grant. A stopped creator never cancels a render shared with another valid viewer.
- **Metadata probe scope.** The ordinary probe is `ffprobe -show_streams -show_format` with FFmpeg's default stream analysis, under the existing metadata process bounds (one processing slot, its own source claim, 15 s, 2 MB of output). On the MPEG-TS fixture FFprobe's analysis counted two DVB packets for the subtitle stream (Matroska: none); FFmpeg may hand such packets to its own `dvbsub` decoder during that analysis. No decoder messages were logged at trace level, but Lantern does not claim that no native decoder touched the data.

## Clients

Web, Samsung and Android offer exactly the session's capability. Choosing a DVB track reopens the same file or range in Auto at the verified position, carrying audio, cap and retry choices; the clients attach media only when the reply echoes the exact track, the mode, the range, the clock and the grant, and stop a late or mismatched reply. The only client change is the format tag (`bitmapFormatTag` in `src/lib/burn-in.ts` for web and Samsung, `BurnInMenu` in Android's `SessionCheck.kt`). No new wire field is used.

## Tests

- `tests/dvb-captions.test.ts`: authored display sets (`tests/helpers/dvb-writer.ts`, written from the standard's tables) with hand-written expected pixels: three regions with their own CLUTs and depths, 2/4/8-bit strings, map redefinitions, reduced CLUT entries, bottom-field reuse, the §10 default tables, epochs, persistent regions, moves, additions without fill, fills, retransmissions, palette-only updates, erases, time-outs, windows, ancillary and foreign pages, non-modifying colour, undrawn pixels, 40+ refusal cases (visible, invisible and pre-acquisition), exact index/pixel-memory/work boundaries, a long persistent-region track and the per-chunk full-region charge. Independently, FFmpeg's own decoder (`-compute_clut 0`) agrees on every pixel of an authored stream, and real FFmpeg-encoded tracks (Matroska 1.5 s, MPEG-TS 600 s with a one-tick phase) decode through the product extraction with exact packet times.
- `tests/dvb-captions-playback.test.ts` (production handler, real SQLite): every chunk of 720x576 64:45 sources with 0/1.5/600 s Matroska origins and a 600 s MPEG-TS source (AAC priming origin, captions ±1 tick off the picture grid), decoded frame by frame: source picture identity, caption pixels at every frame against the authored cues (including an erase exactly on a frame, mid-frame starts, two regions with two palettes and a cue held through the last frame), video timestamps and audio identical to Off, a caption-free chunk byte-identical to Off from its cache entry, reverse chunk order, full size, the other track, the other audio with a cap; an audio-tail caption on the held picture; capability/Forced/geometry/malformed refusals before output; profile switch and source replacement while extraction waits for the only slot; a shared render after its creator stops.
- `tests/range-dvb-captions.test.ts`: ranges registered through browse → review → confirm, every chunk at every level with both audio tracks against FFmpeg's decoder and the authored cues (held into A, edges, chunk boundaries, two palettes); adjacent 24000/1001 ranges with a caption-first container zero; Forced refused before any grant; cache identity; raw denial; profile switch; heartbeat; shared renders.
- `tests/dvb-captions-web.test.tsx` (Bun, real `PlayerPage`) and `tests/dvb-captions-tizen.test.ts` (fake AVPlay): labels, All, the Forced refusal and recovery, audio carry, the other track, a mismatched echo stopped before media opens, Off, a version change, Back during a pending reopen. They decode the exact URLs given to the element or AVPlay.
- Android `DvbContractTest` uses real replies recorded by `clients/android/fixtures/dvb-samples.mts`.

## Not verified / still unsupported

- Real broadcasts and recordings, real DVB-T/S/C encoders, multi-service PIDs (the extraction refuses a descriptor listing more than one service), display sets split across PES packets with one PTS, and real hard-of-hearing services were not tested. Browser, Samsung firmware, Media3 and device decoding remain unverified. A selected compiled-image TS check now verifies exact frame ties and Off/All picture, timestamp and audio equality; it uses a generated catalogue fixture, not scanner discovery or real-broadcast acceptance.
- Still unsupported, by design or for now: captions whose display size differs from the coded video (704/544-wide SD, SD captions on HD video, UHD upscaling), character and ROM objects, progressive (zlib) objects, stereoscopic disparity, alternative CLUTs for non-BT.601 colour, HDR and rotated video, Forced captions only.
- Whole-file overlays now use the exact-frame rule below, repairing the DVD review's rounded-threshold finding for all bitmap formats. DVB-specific full-render tie checks cover the source suite's 25 fps and a compiled-image 24 fps TS source with an exact 7/24-second start and 16/24-second erase. The shared filter matrix also covers 24000/1001 and 60000/1001 fps. Reviewed ranges retain their separate frame-mapping rule.
- Interlaced video is encoded as frames, as the Off rendition is; the two object fields are interleaved into those frames' lines.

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

## Older encoder output

The FFmpeg 5.1 DVB eight-bit encoder writes an incomplete end-of-string marker.
[Its source](https://raw.githubusercontent.com/FFmpeg/FFmpeg/n5.1.9/libavcodec/dvbsubenc.c)
writes one zero before the line-end byte; the
[newer encoder](https://raw.githubusercontent.com/FFmpeg/FFmpeg/n9.0.2/libavcodec/dvbsubenc.c)
writes both zeros required by EN 300 743 table 26. Such an older encoded stream
is malformed and is refused, rather than repaired or admitted past region
bounds. The encoder fixture checks its actual bytes and expects that refusal;
it never skips an arbitrary error based on a version string. Authored compliant
whole-file/range fixtures exercise the decoder on both runtimes.

## CLUT allocation review repair

The independent Sol review found that the temporary CLUT-update list was not
charged to the index budget. The parser now validates and applies one entry
at a time using scalar values, retaining no per-entry record or child arrays.
Skipped pre-acquisition entries receive the same syntax and range checks but
allocate no palette state. A palette family and its typed tables remain
charged before allocation. Output pixels, retained index identity and cache
keys are unchanged by this allocation repair.

Small-budget tests exercise 10,000 repeated visible and skipped updates,
compare a conservative live-array-slot floor with the admission budget, check
the same atlas as a one-entry control, use the production index-cache callback
and refuse a malformed final entry in an otherwise invisible segment.
