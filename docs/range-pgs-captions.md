# PGS captions on reviewed episode ranges

A reviewed range ([combined-episode-segments.md](combined-episode-segments.md))
plays exact source frames `[a, b)` of a combined file on an episode-relative
clock. Embedded PGS tracks of that file can be burned into Auto video for the
range, with **All captions** or **Forced captions only**, on web, Samsung and
Android. The whole-file renderer ([pgs-captions.md](pgs-captions.md),
[pgs-forced-captions.md](pgs-forced-captions.md)) is unchanged.

Out of scope here (still G5 work): DVD/DVB bitmaps, OCR, HDR, anamorphic
remapping, mapping a full Blu-ray canvas onto cropped video, and external
bitmap sidecars. These keep their existing refusals.

## Clock: mapped once, from source time to source frames

The track is extracted and indexed exactly as for whole files (stream copy, one
index per physical fingerprint and stream, shared by every whole-file and range
session of that source). Indexed display-set times are **source-clock**
seconds: subtitle PTS minus the container start time, the same zero as
`frameClock` in `src/server/episode-segments.ts`. This was established with
generated Matroska sources whose video, audio and caption streams start at
different nonzero times, including one where the caption stream starts first
and therefore is the container zero.

`src/server/range-pgs.ts` maps every display set once to the first source frame
it is drawn on:

    frame k shows display set i  ⇔  at(i) ≤ clock(k) + slack < at(i + 1)

`slack` is the review's own frame-grid tolerance (one tick of the video time
base or 1% of a frame, whichever is larger; at most a quarter frame). Every
reviewed frame's real PTS lies within it of the grid, so a display set stamped
on a frame's real (rounded) PTS belongs to that frame. A display set superseded
before any frame is never shown. Membership at both ends of a chunk or range
uses this same first-frame calculation, including its floating-point tolerance.
The v2 renderer invalidates captioned chunks made with the earlier inconsistent
last-frame tie rule. After this step everything is whole frames:

- A chunk `[f0, f1)` of the range materializes only its own display sets, with
  a set held from before the range or chunk starting at `f0`. Frames outside
  the range are never encoded, so a cue ending exactly at `a` or starting
  exactly at `b` draws nothing in the range, and a cue held across an adjacent
  cut is drawn by each range on its own frames only.
- The same screen merging, Forced-only object filtering, per-chunk screen bound,
  packed-atlas pixel bound and full decoded-object budget (a tiny crop still
  charges its whole object) as the whole-file renderer apply, through
  `chunkCaptions` on frame-timed screens.
- The video graph trims the exact frames and places them on the episode clock
  exactly as the Off range rendition does; each caption is then composited in
  source coordinates between half-frame thresholds of its first and
  end-exclusive frame, and only then scaled. The one-frame atlas is held for
  every picture, as in the whole-file graph. Audio keeps the existing exact
  range clock.
  Encoding stays software-only.

## Capabilities, refusals and identity

- A range session offers `burnIn` for each PGS stream of its **immutable
  reviewed timeline** (index and codec), with the whole-file checks (HDR,
  rotation, non-square pixels, length). Any other bitmap stream is unavailable
  with a viewer reason. Text tracks keep `burnIn: null`.
- Original and Remux stay refused for every range; a burned-in choice with
  either is refused as for whole files. Raw, copied and WebVTT routes of a
  bitmap stream return 404.
- **Forced captions only** on a range needs a forced object drawn on at least
  one frame of that range. A forced mark elsewhere in the combined file proves
  nothing: the start is refused with 409 _"This caption track marks none of
  this episode’s captions as forced, so Forced captions only has nothing to
  show. Choose All captions or turn captions off."_ before any session, grant or
  output exists. All is never refused for being empty: it is then the Off output.
- Malformed tracks, canvas mismatches, oversized or slow extraction and every
  index/decode/atlas bound refuse exactly as for whole files.
- The capability binding of a range session with captions adds
  `range-pgs-frames-v2`; Off range bindings are unchanged.

### Cache keys

Range chunk keys are unchanged (`segment-range-v2|…` with the exact set, range
row, frames `a`/`b`, timeline digest, source fingerprint, video, audio, level,
frame rate and chunk). A chunk that draws a selected caption appends
`|range-pgs-frames-v2|pgs-burn-v2:<stream>` (All) or
`|range-pgs-frames-v2|pgs-burn-forced-v1:<stream>` (Forced only). A chunk that
draws none is byte-for-byte its Off range rendition (same arguments) and uses
the Off key. Off, All, Forced, other tracks and other ranges never share wrong
frames; whole-file keys are unchanged.

### Ownership and claims

Chunk renders keep every existing rule: the session read is admitted before
work, the index is leased through the render, extraction and rendering hold
their own source claims (never the creator's), every subscriber is
re-authorised after waits and per pull, and a stopped or revoked creator never
cancels another valid viewer. Paused viewers keep ownership by heartbeat.
No schema change or re-attestation is involved; source, catalogue, immutable
range rows and personal state change only through explicit progress saves.

## Clients

Web (`src/components/player.tsx`, `vod-video.tsx`), Samsung
(`clients/tizen/main.ts`) and Android (`SessionCheck.kt`, `PlayerScreen.kt`)
offer only the server's current capability for the open session, never one
inferred from the version kind. A range reply is attached only when it echoes
the same range, version key, episode-relative clock, a progress grant, and the
chosen track and mode; an older server that ignores the track or omits the
Forced mode is stopped and never played captionless or as All. Audio, cap and
retry reopens keep the track, mode and position; Off, a text caption, a version
or an episode change reset caption state. Late replies after Back, a profile or
version change are stopped and never attached. Android removed its two
hardcoded range refusals; its menu entries come from `BurnInMenu.choices`.

## Verification

- `tests/range-pgs-captions.test.ts` (production handler, on-disk SQLite,
  ranges registered through browse → review → confirm): every chunk of two
  ranges at both levels and both audio tracks, decoded frame by frame, checks
  the first/last source frame, relative timestamps, the selected tone and the
  caption pixels at every sample against an **independent reference**:
  FFmpeg's own `pgssubdec` (with `forced_subs_only` for Forced) overlaid on the
  decoded full source. FFmpeg's `sub2video` applies a display set strictly after
  an equal PTS, so the reference's caption input is advanced by one Matroska
  tick; the test proves that changes only exact-tie frames. FFmpeg ignores PGS
  crops, so the crop's colours and extent come from the authored image, on the
  reference's timing. Fixtures cover a cue held across the range start, erase,
  reuse, palette-only update, crop across a chunk boundary, mixed marks, cues
  ending/starting exactly at both edges, a 24000/1001 clock with adjacent
  ranges and a caption-first container zero. Further tests cover cache
  separation and Off reuse, out-of-order renders, the empty-Forced refusal,
  strict access/raw denial/revocation during extraction/paused ownership/
  shared renders after a creator stops, malformed and over-dense tracks, and
  unit mapping/budget cases.
- `tests/range-pgs-captions-web.test.tsx` (Bun) and
  `tests/range-pgs-captions-tizen.test.ts` run the real clients against the
  handler and decode the exact media URLs given to the player fakes.
- Android JVM `ContractTest` uses real replies recorded by
  `clients/android/fixtures/range-pgs-samples.mts`.

None of this establishes browser, TV firmware or phone decoding.
