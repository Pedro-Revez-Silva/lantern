# Reviewed multipart episodes

Status: implemented on the server, the web app, the Samsung app and the Android
app (contract and checks). An administrator explicitly joins two to eight
catalogued files of one native episode into ONE playable episode. A selected
packaged server flow now verifies scanned registration, exact media, progress
and member-access refusal. [Completed combined downloads](combined-download-review.md)
use their own per-file boundary review. Apple compilation, browser and
physical-device acceptance remain open; this does not complete G4.

The saved production baseline is `episode-parts-baseline.test.mts` in the goal
report directory. Before this feature an ordinary scan mapped two files to the
same native episode as two alternative versions (36 and 60 pictures). Now the
same two files, after explicit review, play as one 96-picture, eight-second
episode with one duration, selection, resume position, grant and history. The
baseline probe fails at its former-limitation assertion (the management route
no longer answers 404).

## Producer: review and confirmation

`src/server/episode-parts-review.ts`, mounted at `manage/episode-parts`
(`GET ?title&episode`, `POST inspect`, `POST reviews`, `GET reviews/:id`,
`POST reviews/:id/confirm`, `POST reviews/:id/cancel`). Web:
`src/components/episode-parts.tsx`, opened per episode from the existing
**Version labels** administrator panel ("Join files into one episode").

- Actor: an unrestricted (no age limit) native household administrator. Demo
  profiles are refused.
- Members: 2–8 distinct present `library` records of a configured online
  series/mixed library, all bound to exactly the chosen episode and never
  corrected; canonical regular files with one link; the exact catalogue
  observation and ok scan record of these bytes; no other record, observation,
  scan record or correction of the same physical file and no earlier identity
  (moved/replaced/linked); not a reviewed range source; not already a member.
  Other binding shapes are refused explicitly rather than rebound.
- History: any progress, viewing session, per-version, range or multipart
  position/association, imported history entry or mapping of the episode in ANY
  profile (disabled ones, manual and reset rows included), or a playback metric
  of a member file, refuses. Nothing is deleted to make files eligible.
- Activity: open or still-starting playback of the episode or of any member
  (whole-file, range and multipart registries), any other media claim on a
  member, its sidecars, its physical identity or its library (other processes
  included; expired rows still count), a pending download of the series, an
  active/paused reviewed upgrade of the episode or an applied default promotion
  all refuse. Refusals are aggregate and name no profile or position.
- Order and mapping are explicit: nothing is preselected or inferred from
  filenames, running time, season numbers or track indexes. Each logical audio
  track names one stream or explicit Silence per member; each logical caption
  names one text stream/sidecar or one bitmap stream (never a mix) or Nothing
  per member. Unavailable bitmap streams cannot be mapped.
- Holds: every member is held with one `conversion` claim (id, library,
  device/inode) from before its first probe until the review row is written,
  and again around confirmation (the hold itself is the only owner excluded).
- Review: exact order, each member's measured whole-file Auto duration, picture,
  cadence, tracks and retained provenance counts, the join instants, the track
  table per member, every output normalisation, what stays, consequences and
  expiry. The digest binds actor, account, every member's id/rowid/path/stat
  identity/library digest/provenance digest, the timeline and the mapping.
  Ten-minute expiry; at most eight pending reviews per profile.
- Confirmation: after the hold (which may wait for another process) one write
  transaction re-establishes the actor, episode snapshot, every member source
  and provenance, history, activity and owners, then writes the immutable set
  and members and marks the review confirmed, at most once. Expiry is checked
  with the current clock under that lock and again before the first write;
  waiting never extends the review. A repeat of a committed review returns the
  original outcome (`replayed: true`) with current availability. An unknown
  outcome stays on screen (not dismissible), is remembered for that profile and
  episode across navigation, and resolves only by "Check whether it was joined"
  or a safe repeat. "Keep separate files" is first, focused and cancels.

## Storage

`src/server/episode-parts-store.ts` (additive, append-only): `episode_part_sets`
and `episode_part_members` (immutable; `file_id` and `path` unique; device/inode
indexed), `episode_part_progress`, `episode_part_viewings` (immutable),
`episode_part_grants` and `episode_part_reviews`. Members keep their catalogue
row, rowid, path, bytes, binding, observations, scan record, numbering,
corrections, labels, sidecars and download records exactly as they were.
Lookups never create tables; the schema is memoised only outside a caller's
transaction. Restore (`PARTS_RESTORE_SQL`, repeated as one island in
`src/server/operations.ts`) keeps sets, members, positions and associations and
drops pending reviews and all grants.

A set is available only while EVERY member is attested: the same present row
and rowid still bound to the episode, the same canonical path in the same valid
library configuration, a regular file with the exact reviewed stat identity
(including mtime in ns). Changed, moved, renamed, linked or offline members make
the whole logical source unavailable; nothing re-attests changed bytes, and
restoring the exact identity makes it available again.

## One logical version, grant and history

Versions (`media-versions`) list one `parts` version (`sourceKind: 'parts'`,
`partsId`, `versionKey: parts:<id>`, `allowedModes: ['auto']`,
`parts: {contract: 1, count, digest}`) at its first member's catalogue order.
Members are never whole-file versions, raw streams, sidecars or legacy starts.
`fileId` of the version and the title/episode `playable` is only the first
member's catalogue id; episode `fileId` is null when no other whole file exists.
Other true alternative files of the same episode stay separate versions with
their own progress.

Starts go through `POST media-versions/:title/playback` with `partsId` and
`partsContract: 1` (an omitted/null/unknown contract is refused; Auto only; the
anchor id, title and episode must match). The legacy `POST playback` refuses
`partsId`/`partsContract`; a member `fileId` without the contract is refused.
Progress goes through `POST media-versions/:title/progress` with `partsId` and
the session's `progressGrant` (12 h, profile/device/source/timeline bound); the
duration must be the total and completion is accepted only within 3 s of the
logical end. The exact grant is read again inside the progress transaction;
expiry while waiting for its lock refuses without progress or history writes.
A history key bound to a range or a multipart source never records
another source. Bare `progress/:title` and anchor-file progress are refused for
a joined episode. Legacy item progress is never adopted as its resume point.

## Sessions and served media

`src/server/episode-parts-playback.ts` (its own registry, mounted on the same
`playback/:id/*` routes by `src/server/http.ts`):

- One durable VOD owner covers every member from before the first probe; after
  the (possibly waiting) acquisition the actor, set, paths and identities are
  rechecked and every member's probe and clock (run under its own claim and
  memoised per exact physical identity, as for whole-file starts) must equal
  the reviewed facts; checks repeat immediately before publishing.
- Every request rechecks the device's active profile, title access, the whole
  set's validity, every owned identity and the owner's claim (a lost owner ends
  the session). Ownership confirmation, 15 s heartbeats, strict cutover,
  capability negotiation (one narrowing) and verified stop follow the
  whole-file contract. Registration eligibility sees live, starting and
  draining multipart sessions.
- Session DTO: `sourceKind`, `partsId`, `versionKey`, `timeline:
'episode-parts'`, `parts: {contract, count, digest, members: [{ordinal,
start, duration}]}`, `allowedModes`, `progressGrant`, total `duration`,
  `startTime: 0`, logical `audio`/`subtitles` (ids `embedded-<n>`), the ladder
  of the largest member picture and the maximum member cadence.
- Cuts use the exact cumulative clock (`episode-parts-clock.ts`); each cut lies
  in one member, a join belongs to the following member, seeks are on total
  episode time. `episode-parts-render.ts` renders software H.264/AAC from the
  member's own source clock (whole-file Auto filters, MPEG-TS preroll), places
  it once on the episode clock, maps the reviewed audio stream or generates the
  exact reviewed silence, fits a differently shaped picture whole inside the
  episode picture (black bars, never cropped) and composes the member's bitmap
  captions on its own whole-file frame grid before the shift. The fractional
  final held picture over an audio tail is cloned like the MPEG-TS path does
  (the exact whole-file hold can end one picture short).
- Shared cut work is owned by the cache with that member's own claim and
  survives a creator leaving while an authorized peer waits. Before
  publication, inside the same slot (no deadlock at concurrency 1), every
  decoded picture timestamp and count is checked against the clock.
- Keys bind contract, clock/render/TS versions, set id, timeline digest, member
  bytes, part, cut, audio mapping (stream/silence/none), rung, geometry and the
  caption output; a cut drawing no selected caption is exactly its Off output.
- Text captions: each member's mapped embedded text stream (extracted under its
  own claim) or catalogued sidecar is read on that member's clock, clipped to
  `[0, member duration)` and shifted once; no cue crosses a join.
- Bitmap captions: PGS/DVD All and Forced, DVB All. Forced is decided for the
  reviewed logical selection before any session or grant (no member marks
  anything forced → refused; any DVB member → refused). Canvas/picture
  mismatches refuse. `original`, `remux.mp4` and `sidecar/*` are refused.

## Clients

- Web (`player.tsx`, `vod-video.tsx`, `media-versions.tsx`, `media-keep.tsx`):
  opens the one version with the contract; `partsEchoProblem` (exact source,
  contract, membership count/digest, contiguous member clock summing to the
  total, Auto only, grant) is checked before ownership, capability checks,
  captions or any media URL; Original/Remux disabled with the reason; saves
  total progress with the grant; a version-route-less server shows the
  unsupported notice and never opens a member. Keep pickers never offer the
  first member as if it were the episode.
- Samsung (`clients/tizen/main.ts`): the same offer/echo checks before
  ownership and AVPlay; total-time resume; progress with the grant; ownership
  retry reopens the complete source at the verified position; late replies
  after Back are stopped, never opened. Keep choices skip joined versions.
- Android (`model/Dto.kt`, `playback/SessionCheck.kt`, `PlayerScreen.kt`,
  `Capabilities.kt`, `LibraryScreens.kt`): parses the offer, sends the
  contract, refuses malformed offers/echoes and Original, saves with the grant.
  Contract, count and member ordinal must be exact JSON integers; fractions,
  overflow, strings and null never negotiate a joined episode.
- Apple: not changed. An older Apple build sends no contract and is refused by
  the server (it never opens a member); Apple contract/build work remains.

## Maintenance boundaries

Binding corrections (`parts` reason), existing-file range conversion, range
registration, download import of a member path or link, reviewed upgrades of a
joined episode and single-file quarantine/purge (shared `activity` guard) are
refused with a specific registered-source reason; all bytes are preserved. A
title or episode keep protects every member; a direct file keep protects only
that file and is labelled so. A rescan keeps membership; aliases (hard links,
symlinks) of a member are never whole-file versions or raw streams.

Older server binaries that predate this feature do NOT enforce membership if
they open a database containing it (members would be ordinary versions there);
do not run an older server against such a database.

## Remaining limits

- HDR members, negative-phase members and members whose first cut has no
  picture are refused at review. VFR members play exactly the pictures
  whole-file Auto plays for the same bytes (its 60 fps cap included); this is
  not a VFR-preserving output.
- Software encoding only (`parts` is a software-only reason). No
  `EXT-X-DISCONTINUITY` is written: timestamps are continuous across joins while
  the cadence may change; device decoders' handling of that is unverified.
- Only files already bound to the target episode by an ordinary scan, without
  corrections, are eligible; no rebinding is offered.
- happy-dom, fake AVPlay and Android JVM tests do not decode media; the Node
  tests decode every served cut. Browser, physical Samsung, Android device and
  Apple acceptance remain.
- Reviewed automatic combined-download mapping is a separate G4 requirement.

## Verification scope

`tests/episode-parts*.test.ts` (Node, production handler, on-disk SQLite,
generated id-encoded media), `tests/episode-parts-web.test.tsx` (Bun),
`tests/episode-parts-tizen.test.ts` and
`clients/android/app/src/test/.../PartsContractTest.kt`. Run results, hashes and
mutation controls are under `episode-parts-implementation-evidence/` in the
goal report directory.
