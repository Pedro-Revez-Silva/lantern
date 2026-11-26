# Burned-in PGS captions (adaptive movies and episodes)

Blu-ray style bitmap captions (`hdmv_pgs_subtitle`) embedded in a movie or exact episode version can be drawn into the video by the server. The viewer chooses the track explicitly, on the web or on Samsung TV. That exact file then reopens in **Auto** at the same media-relative position, with that stream rendered into the H.264 frames. Turning it **Off**, or choosing a text caption, reopens the same file at the same position without it.

Nothing is chosen automatically. A subtitle language preference picks text captions only, and Lantern stores no bitmap track preference. A track index belongs to one exact file and is discarded when the version or episode changes. Original files are only read, never modified.

## What is supported and what is refused

| Source / request                                                               | Result                                                                                          |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| Embedded PGS, SDR, square pixels, unrotated, caption canvas = video size, Auto | Offered as `<label> · Burn into video (Auto)`                                                   |
| Embedded DVD or DVB bitmap tracks                                              | Offered under their own [DVD](dvd-bitmap-captions.md) / [DVB](dvb-bitmap-captions.md) contracts |
| Teletext or other unsupported non-text formats                                 | Shown, disabled: “This caption format cannot be shown yet.”                                     |
| HDR (PQ/HLG) source                                                            | Disabled: “…not available for HDR video yet.”                                                   |
| Non-square pixels (anamorphic) or rotated video                                | Disabled with that reason (geometry not validated)                                              |
| Caption canvas different from the video picture (for example cropped encodes)  | `409` when chosen: “…the caption canvas does not match the video picture.”                      |
| PGS composition object with an explicit crop rectangle inside its bitmap       | Supported; the selected pixels are drawn at the composition position                            |
| Empty/out-of-bounds crop, more than two images per caption, malformed data     | `409` with the specific reason                                                                  |
| Original or Remux with a burn-in track                                         | `409` “Burned-in captions need Auto…”; the clients disable those modes                          |
| Text index, audio/video index, unknown index, another version's index          | `400` after file probe, before output                                                           |
| External bitmap sidecars, live TV, DVR, timeshift, OCR, download/repair        | Not part of this feature                                                                        |

Bitmap tracks keep `supported: false` and `url: null`. No WebVTT URL is invented for them, so older clients and text renderers still ignore them. Older clients keep showing “Requires burn-in” as before.

## Contract

- `POST /api/playback` and the strict `POST /api/media-versions/:titleId/playback` accept an optional, nullable integer `burnInSubtitleTrack` (0–127). An omitted or null value keeps the old behavior. `startVersionPlayback` forwards it to `startPlayback`, and direct function calls are validated the same way.
- `PlaybackSession.subtitles[].burnIn` is `{ available, reason }` for embedded non-text tracks and `null` for text tracks. It is separate from `supported`.
- `PlaybackSession.burnInSubtitleTrack` is the stream actually being rendered, or `null`. Clients require it to echo their request. An older server that drops the field is therefore stopped and refused visibly, never played captionless.
- Selection is session memory. There is no SQL migration, and progress, history and completion use the ordinary per-version save paths.

## How a random chunk gets the right captions

PGS is stateful. A display set (PCS … END) is shown from its presentation time until the next display set, and it may reuse images and palettes defined earlier in the same epoch. Erasing is a display set with no images. An eight-second chunk that starts inside a caption shown 30 seconds earlier therefore cannot be rendered from its own packets, and a fixed pre-roll is not proof.

1. **Extract once.** When a track is first chosen, FFmpeg stream-copies only that stream (`-map 0:N -c copy -f sup`) into the playback cache. It does not decode or transcode. The output is keyed by the physical source fingerprint and stream index. Without `-copyts`, FFmpeg shifts packet times by the input's start time, so extracted times are media-relative. Sources with a nonzero start time (the test fixture starts at 1.5 s) therefore align with the chunk timeline.
2. **Resolve once.** `indexPgs` (`src/server/pgs-captions.ts`) runs the PGS state machine over the whole track: epoch starts clear state, palette entries accumulate, fragmented objects are reassembled. Each display set becomes an immutable screen holding the exact image definition and palette snapshot in force. Times must not go backwards. Positive timestamps remain unsigned throughout the supported 13-hour range. Only the unambiguous wrapped range of up to 60 seconds before source start is interpreted as negative; other out-of-range values refuse. Palette updates before a display set is published reuse one working table, and only referenced snapshots are retained. Input, object/fragment metadata and palette allocations are charged before allocation against a conservative 64 MiB per-track index budget.
3. **Render a chunk.** `chunkCaptions` binary-searches the screen visible at the chunk start and every change before its end, merges identical neighbors and composes each screen in the PGS canvas, which is the coded picture size. It also decodes the run-length bitmaps with FFmpeg's rules. The screens are packed into a raw YUVA 4:4:4 atlas. Palette Y/Cb/Cr values are passed through without an RGB round trip. The atlas is piped to FFmpeg on stdin (`-format_whitelist rawvideo -protocol_whitelist pipe`) and placed with `overlay=…:enable='gte(t,a)*lt(t,b)'` before the existing `scale`/`setsar`/`format`. Captions therefore scale with the picture at every cap.

The filter uses the shared whole-file Auto presentation clock, including its measured video phase and integer 90 kHz frame grid. Caption times use the same media-relative zero; independent seek cuts retain that global membership rule. The HLS timeline (`-output_ts_offset start+1.4`), duration, frame rate, aspect handling, selected audio and the encoder settings are unchanged. FFmpeg's own PGS→DVD conversion assigns a held cue a 4294967.295 s duration (`UINT32_MAX` ms), which confirms upstream also holds a PGS display until the next display set.

### Cropped objects

A composition's crop rectangle selects an object-local source area. Its selected top-left pixel is drawn at the composition's existing `x,y`, without adding the crop offset to that destination. This follows `pg_decode_composition_object`, `_render_composition_object` and `rle_crop_object` in [upstream libbluray 1.5.0](https://download.videolan.org/pub/videolan/libbluray/1.5.0/). A separately compiled upstream renderer confirms the placement and selected palette pixels. FFmpeg currently parses these crop fields but leaves their rendering as a TODO, so its PGS output is not a crop-placement reference.

The rectangle must be nonempty, fit inside the decoded object, and fit the caption canvas at its destination. The atlas uses the visible cropped extent, but the full original object still counts toward the decoded-pixel budget before allocation. Crop metadata is charged before allocation too. Object reuse, palette changes, erases and random chunk order preserve the same rules as uncropped captions. Crop support itself preserves the uncropped renderer identity; cropped objects previously refused before producing output. The later whole-file timing repair below has its own cache qualifier.

This does not map a full Blu-ray canvas onto a cropped video picture: mismatched canvas/video sizes remain refused. Window rectangles are still not additional clipping regions. An explicit Forced captions only display of the same track is described in [pgs-forced-captions.md](pgs-forced-captions.md).

## Resource limits

| Limit                                   | Value                                                 | When exceeded                             |
| --------------------------------------- | ----------------------------------------------------- | ----------------------------------------- |
| Extracted track                         | 48 MiB, or a quarter of the playback cache if smaller | `409` “…caption track is too large.”      |
| Extraction time (reads the whole file)  | 180 s, in an ordinary processing slot                 | `503`, choose another caption             |
| Display sets per track                  | 30 000                                                | `409`                                     |
| Distinct screens per 8 s chunk          | 48                                                    | `503` for that chunk (never dropped cues) |
| Atlas pixels per chunk                  | 4 Mi                                                  | `503` for that chunk                      |
| Images per caption                      | 2 (PGS limit)                                         | `409`                                     |
| Per-track input/index allocation budget | 64 MiB, reserved before loading                       | `409`, no oversized index retained        |
| Unique decoded object pixels per chunk  | 4 Mi (separate from the YUVA atlas)                   | `503` before decoding                     |
| Indexed tracks in memory                | 8 tracks / 96 MiB, least recently used                | Reloaded from the cached stream           |
| Source duration                         | 13 h (32-bit 90 kHz timestamps)                       | Disabled with reason                      |

Index loads are serialized, with at most eight running/queued or retained tracks. The LRU reserves space for the entire per-track index budget before reading or parsing; completed unused indices are evicted first, and an oversized newest index is never retained. In-use indices remain charged through a render lease. Pixel decoding and atlas construction occur only inside an admitted encoder worker, never while waiting in the queue or on a derived-cache hit. At most the configured processing slots can hold chunk bitmaps at once. The 96 MiB accounting includes conservative input/metadata charges rather than promising an exact process RSS limit. Bitmap dimensions and placements must fit the canvas; declared object lengths and complete RLE rows are checked before rendering. These structural refusals follow the boundaries in the [upstream FFmpeg PGS decoder](https://raw.githubusercontent.com/FFmpeg/FFmpeg/master/libavcodec/pgssubdec.c).

Extraction and chunk rendering use the existing slots (`LANTERN_PLAYBACK_CONCURRENCY`), 16-job queue, byte reservations, eviction and shutdown disposal. A long extraction holds one slot for its duration. Extraction is started by the playback request and is not cancelled when that client disconnects; it completes (and stays cached) or times out. A chunk render cancelled by every consumer is aborted and not cached.

## Privacy, access and cache identity

- Every whole-file All chunk key adds `|pgs-burn-v2:<stream>|bitmap-whole-frames-v1` to the shared [Auto source-clock key](whole-file-vod-clock.md); Forced captions only uses `pgs-burn-forced-v1:<stream>|bitmap-whole-frames-v1` instead. A chunk with no (selected) caption visible is byte-for-byte the Off rendition and uses the Off key. Off, All, Forced, track A, track B and concurrent viewers therefore never share wrong frames.
- The extracted stream key includes the physical fingerprint. A replaced or rebound file ends open sessions (`409`/`404`) and is extracted again.
- Source checks (physical roots, title/episode expectation, fingerprint, binding, profile, age) run before probing, after probing and extraction, after a slow track load before any encoding, and on every resource and cache hit. No client-supplied filter text, path or expression reaches FFmpeg; every filter value is a server-computed number.

## Clients

- **Web** (`components/player.tsx`, `vod-video.tsx`). Bitmap options are enabled only when `burnIn.available`; unavailable ones show their reason. Choosing one sets a file-local `burnIn` index and Auto, then reopens through the existing VOD effect at the current position. Audio and Retry Auto reopens keep it. Cap changes are applied in place. While it is active, Original and Remux are disabled with an explanation, and a notice explains server rendering. On any failure, the error offers **Turn off captions** instead of Try Original. A version switch clears the index; the next episode remounts the player.
- **Samsung** (`clients/tizen/main.ts`). Bitmap choices are added to Subtitles, with disabled reasons. Choosing one, or leaving one, reopens the exact file in Auto at `context.position`. Audio and Quality reopens carry it. **Use Original file** is disabled while it is active. A refused or captionless session shows the reason and a **Turn off captions** button that reopens at the same position. A text caption chosen after burn-in is kept exactly. Back, version changes and generation guards discard late replies, and next episode starts without burn-in.

## Tests and limits

- `tests/pgs-captions.test.ts` uses real generated Matroska (H.264, two AAC tracks, two PGS tracks, SubRip, 1.5 s start offset), real SQLite and both production routes. It decodes actual adaptive frames at held cues that began before the requested chunk: a reused image after an erase, a palette-only update, two images including a fragmented one, a never-erased cue and an erase. It covers placement and scaling at 144/240/360, the selected audio's tone, the timeline offset, Off, cache hits and concurrent A/B/Off isolation, and the refusals listed above (including HDR, anamorphic, canvas and wrong index/mode/version/episode/profile/age). It also covers late profile change during extraction, rebinding and replacement, oversized and over-dense tracks, cancellation, partial-file cleanup and an unchanged source hash.
- `tests/helpers/pgs-fixture.ts` writes the original PGS bytes reproducibly. FFmpeg can decode PGS but cannot encode it, so the generator is in TypeScript. FFmpeg only muxes and decodes.
- `tests/pgs-captions-web.test.tsx` (Bun) runs the real `PlayerPage` against the real handler. `tests/pgs-captions-tizen.test.ts` runs the packaged TV client with a fake AVPlay; it fetches and decodes the exact manifest and segment URLs AVPlay receives.
- `tests/pgs-boundaries.test.ts` adds allocation-budget/LRU/queue/disposal checks, surplus-length and invalid-RLE refusals, invalid and cumulative decode geometry, late positive and negative pre-start controls, and real handler requests through both playback routes.
- Cropped-object regressions use a nonuniform palette-index image and real decoded pixels through both playback routes at 144p and 360p, including odd placement, crop edges, out-of-order chunks, held cues, erase/reuse and palette changes. A separate tiny-crop/large-object case preserves the full-object memory bound. These checks do not use a real browser decoder or Samsung firmware.
- Independent Opus review finds no reachable crop defect: an independently downloaded/compiled libbluray reference matches 418,462 pixels across 3,064 generated cases; 28 parser/composition/budget probes, six mux/extraction round trips and six scratch mutations pass. The packaged Node 24/FFmpeg 5.1 checkpoint also passes the three crop regressions and twenty decoded pixel checks through both compiled playback routes. Real Blu-ray and physical-client limits remain below.
- Fixtures are synthetic bitmaps on a flat picture. Real Blu-ray tracks (forced flags, window clipping, fades and very dense animation), color accuracy against reference players, encoder capacity on real 1080p/4K sources, Safari/native HLS were not verified. Earlier synthetic production-browser checks verify decoded cue presence/erase/track changes, audio/cap controls, version/episode reset, profile boundaries and 375px layout; their image predates the independent boundary fixes and cropped-object support, which have separate regressions. Physical Samsung decoding was not verified either. Window rectangles are not used for clipping, which matches FFmpeg's decoder. All captions, the default, draws every object; Forced captions only is a separate explicit mode with its own regressions ([pgs-forced-captions.md](pgs-forced-captions.md)).

## Whole-file output frame ties

Bitmap transitions on whole-file Auto use the actual 90 kHz output frame
timestamps. Exact cue starts and erases apply on that frame; the filter
threshold lies between adjacent frames so decimal formatting cannot move it.
Captioned whole-file keys add `bitmap-whole-frames-v1` to the existing format,
mode and stream identity, invalidating older rounded-threshold chunks for all
three bitmap formats. Caption-free output and range keys stay unchanged.
Reviewed ranges keep their existing `range-pgs-frames-v2` mapping and tolerance.
