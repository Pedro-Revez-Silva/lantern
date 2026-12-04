# Reviewed multi-episode ranges (combined episode files)

Some releases put two or more episodes in one file (`Show.S01E01-E02.mkv`,
`Show.S01E01-E04.mkv`). Lantern's ordinary scanner refuses such files: it
never guesses which episodes a file holds or where one ends. A native server
administrator can instead register **one previously uncatalogued file** as
**two to eight reviewed, immutable, ordered, nonoverlapping, half-open
ranges** `[start, end)`, each of a **distinct existing episode** of **one
existing series**. Each episode then plays only its own range, in a bounded
Auto (HLS) session on its own episode-relative clock, with its own resume and
history, on the web and on the Samsung TV client.

Lantern does not prove that the named episodes are really in the file: the
operator identifies the content and the boundaries. Lantern proves the
boundaries are exact decoded frames of an unchanged, never-catalogued file,
and that nothing outside them is ever served.

Code: `src/server/combined-episodes.ts` (navigation, review, confirmation,
HTTP adapter), `src/server/episode-segments.ts` (schema, claims, timeline
math, playable resolver, caption clipping, progress grants),
`src/lib/combined-episodes.ts` (DTOs and shared wording), serving in
`src/server/playback.ts`, versions/progress in `src/server/media-versions.ts`,
web panel `src/components/combined-episodes.tsx`.

## What is and is not supported

- Two to eight ranges (`COMBINED_LIMITS.minRanges`/`maxRanges`), entered in
  source order, gaps allowed, adjacent ranges allowed, overlap, reordering,
  empty ranges and repeated episodes refused. Every episode must already
  exist natively; nothing is preselected or inferred from the filename,
  numbers, running time or each other. No episode is created, renamed or
  renumbered.
- Only a file with **no** recorded Lantern provenance: no retained catalogue identity observation, no `files` row at its
  path, no library probe at its path or physical identity (device + inode),
  no file-binding correction of that identity, no existing registration, and
  exactly one hard link. An already catalogued file cannot be registered
  here; a separate reviewed conversion contract covers eligible catalogued
  whole-episode files ([existing-file-range-conversion.md](existing-file-range-conversion.md)).
- Only episodes **nobody has watched**: any `progress` row (even a reset to
  zero), viewing session, per-version position, prior range position,
  imported history entry or import mapping for either episode, in **any**
  profile including disabled ones, refuses. Open or still-probing playback of
  any chosen episode or of the file refuses too. Refusals are aggregate and never
  name a profile or a position. Nothing is deleted to make a file eligible.
- Video: exactly one constant-frame-rate, progressive, SDR, square-pixel,
  unrotated stream at 1–60 fps whose every packet lies on its frame grid (no
  gaps, duplicates, variable rate or clock breaks; at most 200 000 frames).
  Audio: at least one contiguous stream covering every range. Anything
  uncertain is refused with a visible reason; nothing is approximated.
- Playback: **Auto only**. Original and Remux are refused for ranges (API and
  guessed resource URLs alike), because either would expose the whole file.
- Captions: embedded text tracks and SRT/WebVTT sidecars are clipped to each
  range and shifted to its clock. Embedded PGS is burned into Auto from the
  range's exact frames, All or Forced only
  ([range-pgs-captions.md](range-pgs-captions.md)). Whole-file PGS is unchanged.
- No relocation editor, no edit/delete/retarget of a registration, no
  conversion of history, no automatic acceptance of combined filenames by the
  scanner or downloaders.

## Administrator flow and routes

All routes require a signed-in native server administrator
(`requireManager(admin)`; the demo household never qualifies) and honour
`X-Lantern-Profile`. POST bodies are strict (unknown keys give `400`). No
client ever sends a path: navigation uses opaque, profile-bound tokens that
expire after ten minutes (at most 200 per profile).

| Method | Path                                            | Body / query                                                                | Response                               |
| ------ | ----------------------------------------------- | --------------------------------------------------------------------------- | -------------------------------------- |
| GET    | `manage/combined-episodes/libraries`            | —                                                                           | `{ libraries: CombinedLibrary[] }`     |
| GET    | `manage/combined-episodes/directories/:token`   | `?cursor=` (opaque)                                                         | `CombinedDirectoryPage` (100 per page) |
| GET    | `manage/combined-episodes/candidates/:token`    | —                                                                           | `CombinedCandidateFacts` (probes)      |
| GET    | `manage/combined-episodes/titles/:titleId`      | —                                                                           | `CombinedTitleRegistrations`           |
| POST   | `manage/combined-episodes/previews`             | `{ candidateId, titleId, ranges: [{episodeId,start,end} ×2–8], evidence? }` | `CombinedPreview` (`201`)              |
| POST   | `manage/combined-episodes/previews/:id/cancel`  | `{}`                                                                        | `{ ok: true }`                         |
| POST   | `manage/combined-episodes/previews/:id/confirm` | `{ digest, acknowledge: true }`                                             | `CombinedReceipt`                      |

1. **Libraries** lists configured, online, valid `series` and `mixed`
   libraries. Movie libraries are never offered.
2. **Directories** lists one folder: subfolders (depth ≤ 16, no symlinks, no
   hidden or excluded entries) and video files with a status — `candidate`
   (selectable token), `catalogued`, `registered` or `linked` — and a reason.
   There is no recursive inventory. Folder identity (device, inode) and the
   library configuration digest are rechecked on every use.
3. **Candidates** runs the bounded timeline probe (shared playback processing
   slots, time/line limits) and returns safe facts: duration, frame rate and
   count, size, audio tracks, text/sidecar/bitmap caption counts.
4. **Previews** takes source-clock times entered by the operator (seconds
   relative to the container start, as an external player shows them). Each
   range becomes the frames whose presentation time lies in
   `[start, end)` (one-microsecond tolerance). Every range independently
   needs at least one whole frame inside the file; consecutive ranges must not
   overlap (end-exclusive frame ≤ next first frame). The review returns
   requested and effective bounds, the exact first and end-exclusive frame
   numbers, each episode's own duration, every excluded part in source order
   (`head`, each `gap` after range _n_, `tail`, with frames; adjacent ranges
   have none), the caption policy and the immutable consequences. Boundary frames are
   decoded (bounded) and must appear at their exact grid times;
   non-keyframe boundaries are allowed. One pending review per profile, 50
   server-wide; the digest binds review id, actor and household, library
   configuration digest, canonical path, stat identity (nanosecond mtime),
   timeline digest, series, exact episode snapshots, every frame range,
   evidence and expiry.
5. **Confirm** rechecks everything in one `BEGIN IMMEDIATE` transaction:
   fresh administrator and age access, library configuration, canonical
   path, exact stat identity and single link, absent provenance and claims,
   the series and every episode exactly as reviewed, every profile's history
   of every chosen episode and open/pending playback. Any difference refuses
   with no writes. It then creates one `files` row (`title_id` = the series,
   `episode_id` NULL, `source='library'`), the registration, one range per
   episode (ordinals 1..n, rechecked as ordered, nonoverlapping and distinct
   before commit) and the file's sidecar `subtitles` rows. Confirming the same review again
   (lost reply) returns the original outcome with `replayed: true` after
   current permission checks. A second review of the same file, on any
   connection, refuses (`registered`); `combined_episode_sets.path`,
   `.file_id` and `.preview_id` are unique.

The web panel (title page of a series, native administrators only) follows
the same steps. It starts with two empty rows; **Add a range** (up to eight)
and each row's **Remove** (down to two) change only the draft and keep every
other row's choices; a repeated episode is flagged and blocks review. Nothing
is preselected; typing, adding and removing never send a request. The review
lists every range and the whole file in source order (head, each range with
its exact frames, each gap or "no gap" between adjacent ranges, tail). In the
review dialog **Keep unregistered** is first and focused. While confirmation
is pending, or when its outcome is unknown (network failure or a 5xx), the
dialog cannot be closed by its X button, Escape or the backdrop; **Confirm this
review again** is safe.

## Storage (`ensureSegmentSchema`)

Created at startup and lazily. Version 1 databases (the two-range releases,
`episode_file_segments.ordinal CHECK(ordinal IN (1,2))`) are upgraded once to
version 2 (`CHECK(ordinal BETWEEN 1 AND 8)`); the version is read from the
table's stored definition, and an unrecognised definition is refused. The
upgrade follows SQLite's documented procedure for changes `ALTER TABLE`
cannot make: foreign key enforcement off for the connection, one `BEGIN
IMMEDIATE` transaction, create the new table, copy every row (rowid included)
unchanged, drop the old table, rename, recreate its index and append-only
triggers, then verify every row of the table and its child tables
(`episode_segment_progress`, `episode_segment_viewings`) and their foreign
keys before commit; enforcement is restored. No row is updated or deleted, no
child is cascaded, and ids, receipts, registration facts, positions, grants
and history are unchanged. An unknown index or trigger on the table, any
mismatch or error rolls everything back; an interrupted upgrade is rolled
back by SQLite's journal. A first lazy use inside a caller's transaction
refuses (503, no writes) because enforcement cannot change inside a
transaction; startup always runs it outside one. Concurrent connections
re-check under the write lock and upgrade once. Older Lantern builds can
still read a version 2 database but their panel and types assume two ranges.

- `catalogued_file_identities` — immutable observations of catalogue path/device/inode/size/nanosecond mtime, written atomically with ordinary scans and imports. They survive renames and restart. Existing readable catalogue files are backfilled at startup; missing files from before this ledger have no recoverable physical identity.
- `combined_episode_sets` — immutable claim: file, series, library id and
  configuration digest, canonical path, device/inode/size/mtime (ns), the
  probed timeline (JSON) and its digest, renderer contract version, actor,
  review id, evidence and eligibility snapshot. Unique path, file and review;
  indexed by device+inode so hard links and renames are recognised.
- `episode_file_segments` — two to eight immutable ranges per set: ordinal
  (1–8), episode, first and end-exclusive frame, requested bounds, episode
  snapshot. `UNIQUE(set, ordinal)`, `UNIQUE(set, episode)`; ordering,
  contiguous ordinals and count are validated in the confirming transaction.
- `episode_segment_progress` — mutable `(profile, segment)` position, with the
  same activity order as the ordinary `progress` row it wrote.
- `episode_segment_viewings` — immutable association of a profile's viewing
  session key with one segment.
- `episode_segment_grants` — hashed, bounded (12 h) progress grants.
- `combined_episode_staging` — expiring navigation/candidate tokens and
  reviews (kept 24 h after confirmation for replay).

Sets, segments and viewing associations have no-update/no-delete triggers.

## Availability and versions

`episodePlayables` (episode-segments.ts) is the one resolver used by title
and episode DTOs, `available`, request readiness (`scopeAvailability`),
missing-episode acquisition, feed shelves, next-up and version lists. A range
is valid only while its file row is present at the attested path, inside the
same valid library configuration, a regular non-symlink file with the exact
reviewed stat identity. A missing, moved, renamed, replaced or offline source
makes **every** range of that file unavailable; changed bytes are never
re-attested.

- `Episode.fileId` stays the first **whole** file (null for a range-only
  episode, so version-unaware clients can never route to raw bytes).
  `Episode.playable` / `Title.playable` describe the default playable:
  `{ kind, fileId, segmentId, versionKey, duration }`.
- `MediaVersion` adds `sourceKind`, `segmentId`, `versionKey`
  (`file:<id>` / `segment:<id>`), `allowedModes`, `range` (reviewed
  source-clock bounds) and `containerSizeBytes` (whole combined file, never
  the episode's bytes); `sizeBytes` and `subtitles` are empty for a range.
  Lists add `defaultVersionKey` and `selectedVersionKey`; `defaultFileId` and
  `selectedFileId` describe whole files only and are null for a range.
- Ordering: whole files and ranges merged by physical `files.rowid`, then
  ordinal. Existing whole-file ordering, labels and resumes are unchanged.
  A range displays the combined file's reviewed label (if any) plus
  “Reviewed episode range”.
- Resume: per version key. The legacy (version-unaware) resume of the
  default is offered only when that default is a whole file; it is never
  adopted by a range.

## Playback and serving

`POST media-versions/:titleId/playback` accepts optional `segmentId`
(required for, and only for, a registered file). The legacy `POST playback`
refuses a registered file and rejects a `segmentId` field. Bounds always come
from the immutable record; the request cannot carry start/end. A wrong or
missing range, file, title or episode refuses uniformly (`404`); `mode` other
than `auto` and `burnInSubtitleTrack` refuse with `409` before any probe or
render. Starts are reserved synchronously before their first await, so a
registration review sees them.

The session echoes `segmentId`, `versionKey`, `timeline: 'episode-relative'`,
`allowedModes: ['auto']`, relative `duration`, `startTime: 0`, an explicit
`mediaTimeOffset` for AAC priming, reviewed
`sourceRange`, session-scoped `sidecars` and a `progressGrant`. Both clients
verify the echo before attaching media and never fall back to the legacy
route.

Let `[a, b)` be the frame range and `D` its duration. Chunk `i` owns the
frames whose relative time lies in `[8i, 8i+8)`; the final chunk is shorter.
Each chunk is rendered with original timestamps (`-copyts`,
`-noaccurate_seek`, keyframe seek 1.5 s before): video by `trim` at
half-frame thresholds around its first and end-exclusive frame, audio by
`atrim` on source sample time **before** resampling, then both are placed on
the episode clock (`setpts`/`asetpts`), audio padded with silence to the
chunk's exact length if needed, and muxed with the whole-file MPEG-TS
convention (presentation offset `r0 + 1.4`). No frame or sample of another
episode, a gap, the head or the tail reaches the encoder. Serving is generic
by segment id: nothing downstream depends on how many ranges a file has. Cache keys
(`segment-range-v3`) include the renderer contract, physical fingerprint,
set, segment, frame range, timeline digest, streams, rendition and chunk; the
existing processing slots, queue, cancellation, timeouts and cache budget
apply, and every response (including cache hits) re-authorizes. Range video
uses the reviewed frame period as its encoder time base. It uses no B-frame
reordering, so its PTS and DTS agree. The shared raw media clock
starts one AAC frame (1024/48000 s) before picture zero. Web and Samsung add
that declared offset for media seeks and subtract it for episode positions,
captions, history and native time callbacks. The server duration stays the
reviewed frame duration; encoded AAC packet padding can extend raw media
duration by up to two AAC frames including priming (about 42.7 ms). It adds
no source frame or outside-range sample to the encoder.

Refused for ranges, with the same checks for GET and HEAD: `original`,
`remux.mp4`, out-of-range or malformed chunk indices and unknown levels.
Ordinary playback starts, resource authorization, version enumeration and title availability all reject catalogue aliases sharing a claimed path or device/inode. `GET/HEAD stream/:fileId` (with or without `Range`) refuses a registered file
**and any catalogue row resolving to its physical identity** before reading
its length; `subtitles/:id` refuses the registered file's sidecars. File
binding correction (`combined` reason), download import (inspection and
commit) and the library scanner refuse it too.

Captions: `subtitle/<index>.vtt` (embedded text, extracted whole under the
existing `subtitle-v1` key, then clipped) and `sidecar/<id>.vtt` (SRT/WebVTT,
≤ 2 MB, identity re-checked around the read). Cues intersecting the range are
kept, clipped and shifted; a cue active at the start begins at zero, one
crossing the end stops at `D`. Malformed timing or more than 20 000 cues
refuses visibly. Embedded and sidecar cue times use the container clock (the
same clock as whole-file playback). Whole-file Subtitler evidence is never
shown as range evidence; both clients state that range caption checks are
unavailable.

## Progress and history

`POST media-versions/:titleId/progress` with `segmentId` requires the grant
of a playback opened by this profile on this device for this exact range
(bounded to 12 hours, so a final save after stopping the resources works),
the range's own duration (±0.5 s; the stored value is the server's `D`),
completion only at the relative end (last 3 s), and a viewing-session key not
used by any other source. In one transaction it records ordinary item
progress and history (episode-relative), the immutable key association and
the per-range position. Nothing is written for the whole combined file.

The legacy `POST progress/:titleId` refuses episodes that have a registered
range; explicit watched toggles stay manual history. History import skips
partial positions for such episodes (no source timeline evidence) and uses
the range's own duration for completion-only imports; a preview prepared
before a registration refuses at commit. Old rows are never split,
subtracted, moved or deleted.

Web local positions are keyed by profile + version key; the Samsung client's
`versionPositions` the same. Audio, quality and caption reopens keep the
range and its relative position; next-episode, end-of-stream, Back and
profile guards are unchanged. The web player waits for the current visit's
version response before initializing a resume, then retains its last connected
position when DOM removal resets the video clock. Teardown invalidates title
and version data after its final save finishes.

## Scanner and lifecycle

The scanner recognises a registered file by path or device+inode **before**
filename classification. At its exact attested path and identity it only
refreshes presence and sidecars, and keeps the scan record (`library_probes`)
of the attested path, if any (a converted catalogue file keeps its original
probe); anywhere else (moved, renamed, hard link,
replaced) it is skipped and the library outcome says so — relocation review
is not supported yet. A registration confirmed while a scan is classifying
makes that scan refuse at commit for the whole library. Moving the file back
to its attested path restores it after a rescan.

Backup carries all tables. Restore (`operations.ts`) keeps registrations,
ranges, positions and associations, and deletes unconfirmed tokens/reviews
and every progress grant; sessions never survive. The external media must be
mounted at the attested path.

## Tests

- `tests/combined-episodes.test.ts` — production handler + file-backed
  SQLite: navigation, candidate facts, strict bodies, cancel, confirm,
  digest/acknowledgement, replay, separate-connection race, triggers, scanner
  recognition; decoded chunks of both ranges at both levels and both audio
  tracks (exact first/end-exclusive frames, tones, relative timestamps,
  shortened final chunk, reverse-order renders, cache hit + profile switch);
  a naive `-ss/-t` negative control; raw/HEAD/Range/original/remux/guessed
  denials; clipped embedded/SRT/VTT captions; grant-bound progress.
- `tests/combined-episodes-lifecycle.test.ts` — hard links, alias rows,
  correction refusal, moves, mtime replacement, a scan racing registration
  (slow FFprobe), a playback start racing confirmation, an alternate whole
  file, history import refusal/staleness, backup/restore.
- `tests/combined-episodes-tizen.test.ts` — packaged TV app with fake AVPlay;
  the URLs it opens are fetched and decoded server side.
- `tests/combined-episodes-web.test.tsx` (Bun) — the registration panel and
  the real player, stale-cache re-entry and detached-video final saves.
- `tests/combined-episode-provenance.test.ts` — import/rename observations
  and whole-file catalogue aliases.
- `tests/combined-episode-timestamps.test.ts` — decoded frame membership,
  zero video reordering and the declared offset matching packet timestamps.
- `tests/combined-episodes-multi.test.ts` — four ranges (two adjacent):
  2–8 bounds and invalid bodies (one, nine, duplicate, overlap, reorder,
  empty, frameless, past the end, unknown keys), every head/gap/tail, exact
  confirmation writes, replay, the eight-range maximum with backup/restore,
  every chunk of every range decoded (frames, part luma, tones, relative
  starts, second level and track, a naive-cut negative control), per-range
  progress/history/captions, raw/alias/cross-range denial and
  stale/watched/playing/expired/profile/restricted/raced refusals.
- `tests/combined-episodes-storage.test.ts` — version 1 → 2 upgrade of a
  populated database (exact legacy table shape from
  `tests/helpers/segment-storage.ts`): no row of any table changes, index and
  triggers identical, foreign keys enforced, replay of a legacy receipt;
  rollback on failure, an unknown object and a `SIGKILL` mid-upgrade; lazy
  refusal inside a transaction; two connections; legacy and upgraded backups
  restore.
- `tests/combined-episodes-multi-web.test.tsx` (Bun) and
  `tests/combined-episodes-multi-tizen.test.ts` — the panel with four explicit
  rows (add/remove, duplicates, the bound, source-order review, lost reply,
  busy controls, stale history, profile change), the web player and the
  Samsung app on every range.

Fixtures: `tests/helpers/combined-episodes.ts` generates one original
QuickTime file (H.264 CFR 12 fps, GOP 24, B-frames; two PCM tracks; mov_text;
video starts at 2.5 s and audio at 2.25 s) with frame numbers and part lumas
drawn into every frame and distinct tones per part, plus SRT and WebVTT
sidecars. Ranges A (frames 21–179, 13.25 s) and B (210–330, 10.083 s) start
and end on non-keyframes and are not multiples of eight seconds.
`MULTI_PARTS` is the same recipe with eight parts (head, A, gap, B, C
adjacent to B, gap, D, tail; 444 frames), distinct lumas and tones, and
captions derived from the parts.

## Limits

- Fake AVPlay and happy-dom do not decode media. Physical Samsung decoding,
  real browsers and HLS.js behaviour need separate acceptance.
- Sample exactness of audio boundaries is the container's audio timestamp
  precision (exact for MP4/QuickTime `1/sample-rate` clocks; Matroska stores
  milliseconds).
- Identity is a stat proof (device, inode, size, nanosecond mtime), not a
  content hash. A byte copy is a new, unknown file. A file already missing when an older database first gains the identity ledger has no recoverable historical inode; that missing legacy identity cannot be reconstructed. New imports and successful scans retain their observations atomically.
- Metadata-attachment and source-coordinate review screens still describe
  “has a file” by whole files only (display facts; behaviour unchanged).
- No segment PGS, no relocation, no editing, no conversion of history.
  Conversion of an eligible already catalogued whole-episode file is a
  separate contract ([existing-file-range-conversion.md](existing-file-range-conversion.md)).
- At most eight ranges per file and one file per range: an episode spread
  over several files is a separate contract ([episode-parts.md](episode-parts.md)),
  and a completed combined download file is imported by its own per-file
  boundary review ([combined-download-review.md](combined-download-review.md)),
  whose ranges carry a download origin instead of a library.
