# Forced captions only (burned-in PGS)

A burned-in PGS track ([pgs-captions.md](pgs-captions.md)) can be shown in two ways, chosen explicitly by the viewer on the web or on Samsung TV:

- **All captions** (default): every composition object of the chosen track is drawn, exactly as before this feature.
- **Forced captions only**: only the composition objects that the track marks as forced are drawn. These are typically signs or lines in another language that a viewer needs even with captions otherwise off.

Nothing selects Forced automatically. No preference, track language, track disposition (such as an MKV "forced" flag) or file name is evidence, and Lantern stores no display preference. The choice belongs to one chosen track of one exact file.

## What "forced" means here

Each Presentation Composition Segment (PCS) lists up to two composition objects. Every entry has one flag byte: `0x80` is the crop flag (with an 8-byte crop rectangle) and `0x40` is `forced_on_flag`. The two are independent, so `0xC0` is a cropped, forced object. The mark belongs to that object in that display set. It is not a property of the image (ODS), the palette or the track, so the same image can be forced in one display set and unmarked in the next.

Primary sources checked on 2026-11-09:

- libbluray 1.5.0 (`libbluray-1.5.0.tar.xz`, SHA-256 `f676408e…f474a2`): `pg_decode_composition_object` reads `crop_flag`, then `forced_on_flag`, as the top two bits. `_render_pg` draws an object when `forced_on_flag || display_flag` (the player's caption switch), so forced objects show even with captions off.
- FFmpeg `libavcodec/pgssubdec.c` (master, SHA-256 `c8ceb965…a9ca9`): it keeps `composition_flag` per presentation object reference. It sets `AV_SUBTITLE_FLAG_FORCED` for `& 0x40`, and its `forced_subs_only` option blanks the palette of objects without it.

## Contract

- `POST /api/playback` and the strict `POST /api/media-versions/:titleId/playback` accept an optional, nullable `burnInSubtitleMode`: `'all'` or `'forced-only'`. `startVersionPlayback` forwards it, and direct `startPlayback` calls validate it the same way.
- If omitted or null with a chosen `burnInSubtitleTrack`, the mode is All. A mode without a track is `400`. Any other value is `400`. Original/Remux (`409` "…need Auto"), reviewed ranges (`409`, the existing range refusal), text, unknown and other files' indices (`400`) keep their existing refusals.
- `PlaybackSession.burnInSubtitleMode` echoes the mode actually rendered: `'all'` or `'forced-only'` with a burned track, and `null` without one. Older servers omit it.
- A track with no forced marks anywhere refuses Forced with `409` after indexing, before any session or output: "This caption track marks none of its captions as forced, so Forced captions only has nothing to show. Choose All captions or turn captions off." A blank Forced result is never presented as confirmation. A marked track can legitimately have chunks with nothing forced on screen.
- The Auto capability binding includes the Forced renderer identity for Forced sessions. All and Off bindings are unchanged. `negotiatedProblem` treats `burnInSubtitleMode` as identity, so a negotiated answer cannot change it, and Samsung decoder observations recorded under one mode do not apply to the other.

### Older servers and clients

- Clients send `burnInSubtitleMode` only for Forced. An All request keeps the older shape, so strict older servers still accept it.
- An older server omits the echo. Clients accept that for All only.
- For Forced, a missing or different echo stops the session before any media is attached or AVPlay is opened. The viewer sees "This server did not confirm Forced captions only, so nothing was opened." with **Show all captions** and **Turn off captions**. Each reopens at the same verified position. Nothing plays automatically in the meantime.

## Rendering, budgets and cache identity

- `indexPgs` keeps the mark as `forced: true` on the composition object. Unmarked objects keep their old shape, with no `forced` key. 16 bytes per mark are charged against the per-track index budget before allocation. `forcedObjects` counts marks across the track. All raw track structure is validated and charged once, whatever the mode: objects, fragments, RLE, crop rectangles, canvas bounds, palettes and timestamps. A malformed unmarked object therefore still refuses the track.
- `chunkCaptions`/`chunkHasCaptions(track, start, length, selection)` filter each screen's composition objects before merging, decoding and atlas layout. Unselected objects take no screen slot, decoded-pixel budget, atlas area or bounding box. A selected object still charges its whole decoded raster, even when a tiny crop is drawn. The 48-screen, 4 Mi decoded-pixel and 4 Mi atlas limits are unchanged.
- **All compatibility.** Merging compares each placement without the mark (`object, x, y[, crop]`), byte-for-byte the previous identity. A track with more than 48 display sets in one chunk that differ only in the mark therefore still merges into one screen for All, as before. It does not become a new `503`. In Forced those are real visibility changes and obey the 48-screen limit.
- **Keys.** All keeps `…|pgs-burn-v2:<stream>`. Forced uses `…|pgs-burn-forced-v1:<stream>`. A chunk with nothing selected on screen is byte-identical to Off and uses the Off key. The extracted raw track (`pgs-track-v1`, fingerprint + stream) and its index are shared by both modes under the existing leases, LRU and source checks.
- Encoding stays software-only for captions. HDR, rotation, non-square pixels and canvas/video mismatch remain refused as before. Forced only on reviewed ranges is in [range-pgs-captions.md](range-pgs-captions.md). Bitmap decoding and atlas construction happen only inside an admitted worker, never while queued or on a cache hit. Source/access checks run on every request, including after waiting and on hits.

## Clients

- **Web** (`player.tsx`, `vod-video.tsx`). When a bitmap track is burned, a **Burned-in captions** select offers **All captions** and **Forced captions only**.
  - **Reopens.** Changing it reopens the same file, track, audio and verified position. Audio, Retry Auto and cap changes keep the mode. A new bitmap track, Off, a text caption and a version switch reset it to All. The next episode remounts the player.
  - **Busy and stale attempts.** While an attempt is pending, the select is `aria-disabled` and further changes are ignored; focus stays on the select. Stale attempts (rapid changes, unmount) are stopped and discarded.
  - **Notices and recovery.** Forced shows a status notice that does not claim completeness or translation quality. Original/Remux stay disabled. A Forced failure offers **Show all captions** and **Turn off captions**, and focus moves to the corresponding select.
- **Samsung** (`clients/tizen/main.ts`). The same **Burned-in captions** select appears in the playback controls.
  - **Reopens.** Each change reopens through `playVod` at `context.position`. Audio and Quality reopens carry the mode. A new bitmap track, Off, text and a version switch reset it.
  - **Busy and stale attempts.** The select stays disabled until its reopen settles. The generation guard discards late replies after Back and stops their sessions.
  - **Recovery.** A refused or unconfirmed Forced choice shows the reason with **Show all captions** (focused first) and **Turn off captions**. **Use Original file** stays disabled.

Text captions, sidecars, subtitle evidence ids, order and selection are unchanged.

## Tests

- `tests/pgs-forced-captions.test.ts` (Node, real SQLite and the real handler) covers:
  - **Parsing.** Per-object marks, crop+forced `0xC0`, a reused image whose mark swaps, exact metadata charging and the default shape of unmarked data.
  - **All compatibility.** All is byte-identical to the unmarked track. An all-marked track looks the same in Forced as in All. The >48 flag-only merge is covered, and Forced visibility changes hit the screen bound.
  - **Filtering before decoding.** Selection happens before decode and atlas layout: a 4 Mi unmarked raster is never decoded. A tiny forced crop still charges its full raster. A malformed unmarked object still refuses the track.
  - **Decoded frames on both routes.** All/Forced/Off frames are decoded out of order at 144/240/360 with selected audio, the media-relative timeline and held cues across seeks. The fixture includes erases, a palette-only recolour and a transparent forced half over an unmarked image. A blank Forced chunk equals the Off bytes.
  - **Cache identity.** Concurrent viewers and modes render separately, and exact hits are reused.
  - **Validation and access.** Strict/invalid/wrong-file/version/episode/age/profile/mode cases are refused, including access loss during extraction and while a render waits for its worker. The unmarked-track refusal produces no output. Capability binding and negotiation are checked.
  - **Source safety.** The source hash and protected rows are unchanged.
- `tests/pgs-forced-captions-web.test.tsx` (Bun) runs the real `PlayerPage`/`AppProvider` against the handler and decodes the exact media URL attached to the element. It covers mode carry and reset, the busy guard, stale stops, the unmarked-track refusal with recovery and focus, older-server refusal, All still playing on an older server, unmount and per-version reset.
- `tests/pgs-forced-captions-tizen.test.ts` runs the packaged TV client with a fake AVPlay and decodes the URLs AVPlay receives. It covers exact reopen positions, carry and reset, the busy select, the refusal before AVPlay opens, Back during a pending reopen (late session stopped, verified progress kept), older-server refusal and the version reset.

## Not verified / limits

- Real Blu-ray forced tracks, players' handling of forced cues relative to their caption switch, and real browser/Safari/native HLS decoding were not verified.
- Physical Samsung firmware and AVPlay behavior were not verified either. The fake AVPlay and FFmpeg decodes do not establish them.
- Lantern does not verify that a track's forced marks are complete, correctly timed, in the right language or correctly translated, or that a forced-only view covers every foreign-language scene.
- Track-level dispositions (`forced` tags) are not used, and only embedded PGS is covered. Other bitmap formats, full-canvas mapping onto cropped video and subtitle generation/repair remain separate work.
