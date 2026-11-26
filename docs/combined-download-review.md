# Reviewed import of a completed combined-episode download

Some downloads put two or more episodes in one file (`Show.S01E01-E04.mkv`).
The ordinary download import maps one file to one episode and refuses to map
one file to several. Product decision (2026-11-10) is to **review each
completed file's episode boundaries**: a native server administrator reviews
**one exact completed file of one tracked ordinary series download**,
explicitly choosing **two to eight** native episodes and their source-clock
cuts. Confirmation imports exactly that file as immutable reviewed episode
ranges ([combined-episode-segments.md](combined-episode-segments.md)), which
then play, resume and keep history per episode on the web, Samsung and Android
clients through the existing range contract.

A confirmation authorizes only that downloaded file and those cuts. Nothing
is inferred from filenames, embedded chapters, running time, another file or
another download, and nothing becomes a reusable rule. Global automatic
acquisition is unchanged.

Lantern does not prove which episodes the file holds or what its audio says:
the administrator's recorded evidence covers the content and audio meaning.
Lantern proves that every cut is an exact decoded frame of the unchanged file
the downloader verified, and that nothing outside the ranges is ever served.
Caption language and timing are not checked.

Code: `src/server/combined-downloads.ts` (inspection, review, confirmation,
status, HTTP adapter), `src/server/combined-download-origin.ts` (immutable
import record and the download-origin validity used at every media access),
`src/lib/combined-downloads.ts` (DTOs and wording),
`src/components/combined-downloads.tsx` (web review, mounted in the
acquisition panel). Shared islands: `payloadFiles` is exported from
`acquisition.ts`; `setValidity` in `episode-segments.ts` dispatches
download-origin registrations; one route/rate island in `http.ts`; one
restore island in `operations.ts`; `UNAVAILABLE_TEXT.download` in
`src/lib/combined-episodes.ts`.

## Who and what

- **Actor:** a signed-in native server administrator with the existing
  acquisition authority (`requireAdmin` + `requireAcquisitionAdmin`). The demo
  household, viewers and non-manager profiles are refused; a profile's age
  limit must allow the title. Rights are rechecked after the body is read,
  after every downloader/probe wait, after the source claim and inside the
  final write transaction.
- **Download:** a tracked ordinary (not reviewed-upgrade) series job in state
  `validating`, bound to the configured downloader backend and endpoint,
  whose recorded policy signature equals the title's current acquisition
  policy. Its torrent identity must be fully proven: metadata-complete, or
  both v1 and v2 hashes known (a magnet-only v1 identity that may hide a v2
  hash is refused).
- **File:** one index of the downloader's file list, complete and selected, a
  supported video (`.mkv/.mp4/.m4v/.webm/.mov`), whose payload-relative name
  maps under the configured download root to a canonical, non-symlink regular
  file with exactly one hard link, readable through the shared media
  authorization, whose size equals the downloader's report.
- **No provenance:** no `download_files` row for that job/index, no catalogue
  row at the path or with the deterministic id, no catalogue observation, scan
  record or binding correction of the path or device/inode, no range
  registration, multipart membership or earlier combined-download import.
  Nothing is ever deleted to make a file eligible.
- **Episodes:** two to eight distinct existing native episodes of the
  download's own title inside its reviewed season scope; nothing is
  preselected.
- **History:** no history of any chosen episode or of the file in any profile
  (disabled profiles, manual entries and reset-to-zero rows included):
  `progress`, `viewing_sessions`, `episode_segment_progress`,
  `episode_segment_viewings`, `media_version_progress`,
  `history_import_entries`, `history_import_mappings`; and no open or
  still-probing playback of the file or a chosen episode. Refusals are
  aggregate and name no profile or position.
- **Policy:** the probed resolution must meet the release label and the
  current minimum/maximum; an audio stream must exist. When no stream
  language tag matches the policy language, the administrator's evidence must
  cover the audio (evidence of at least 8 characters is always required).
- **Media:** exactly the range-registration limits (constant-frame-rate,
  progressive, SDR, square-pixel, unrotated video at 1–60 fps on an exact
  frame grid, contiguous audio covering every range, at most 200 000 frames)
  and the same bounded probes in the shared processing slots.

## Routes

All routes honour `X-Lantern-Profile`, are `private, no-store`, and take ids,
tokens and indexes only (never a path, URL or purpose). Every route refuses
query parameters; POST bodies are strict.

| Method | Path                                                      | Body                                                              | Response                       |
| ------ | --------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------ |
| GET    | `manage/combined-downloads/jobs/:jobId/candidates/:index` | —                                                                 | `CombinedDownloadFacts`        |
| POST   | `manage/combined-downloads/reviews`                       | `{ candidateId, ranges: [{episodeId,start,end} ×2–8], evidence }` | `CombinedDownloadReview` (201) |
| GET    | `manage/combined-downloads/reviews/:id`                   | —                                                                 | `CombinedDownloadStatus`       |
| POST   | `manage/combined-downloads/reviews/:id/cancel`            | `{}`                                                              | `{ ok: true }`                 |
| POST   | `manage/combined-downloads/reviews/:id/confirm`           | `{ digest, acknowledge: true }`                                   | `CombinedDownloadReceipt`      |

Rate limits: inspection 20/min, other reads 120/min, writes 30/min per device.

1. **Inspect** asks the bound downloader (outside any transaction) for the
   verified payload, checks every local and eligibility fact above, then —
   while the source is held by a media claim from before the first probe until
   every probe has closed — runs the import policy probe and the bounded frame
   timeline probe, rechecking everything after each wait. It writes only an
   expiring candidate token (ten minutes) and returns safe facts: payload name,
   size, duration, frames, frame rate, size, audio tracks with their tags and
   whether tags prove the policy language, caption counts, the scope's
   episodes, the torrent version and the number of other payload files.
2. **Review** normalises each range to exact frames, verifies boundary frames
   and audio coverage (shared `reviewRanges`), lists every range and every
   unplayed part (head, gaps, tail) and writes one pending review per profile
   (50 server-wide), valid for ten minutes. Its digest binds the review id,
   actor and account, the **full proof** (job, title, release, job policy
   digest, policy signature, season scope, downloader kind and endpoint, v1,
   v2 and identity completeness, downloader torrent id and save path, local
   root real path, device and inode and the mapping digest, the payload file
   list digest, the file index, name and size, the canonical path and stat
   identity), the timeline digest, the audio/quality assessment, the title,
   the displayed title snapshot, every episode snapshot and frame range, the
   evidence and the expiry. The review DTO keeps that title snapshot; a later
   title-name change refuses confirmation under the final write lock.
3. **Confirm** reads the pending review only to name the source, takes the
   source claim, asks the downloader again (outside any transaction) and
   requires exactly the same proof. Then, in one `BEGIN IMMEDIATE`
   transaction with the clock read **under the lock**, it rechecks the actor,
   the review (owner, digest, expiry), the job, binding, endpoint and stored
   identity, the root mapping and directory, the file identity and links, the
   absence of any provenance, the episodes exactly as reviewed, every
   profile's history and open playback, and the claim; any difference refuses
   with no writes. It then writes, atomically:
   - one `files` row: `source='download'`, `library_id` NULL, the series as
     title, **no episode** (never a whole-file version), the deterministic
     download id an ordinary import of that path would use;
   - its `catalogued_file_identities` observation;
   - one immutable `combined_episode_sets` registration whose `library_id` is
     the typed origin `download-origin:<importId>` and `library_digest` the
     attested root-mapping digest, and its 2–8 `episode_file_segments`
     (validated as ordered, nonoverlapping and distinct before commit);
   - one immutable `combined_download_imports` record with the full proof;
   - the job's `download_files` row for **this index only**, an
     `acquisition_audit` entry (`combined-file-import`), and the job's state:
     `imported` only when every selected payload video now has an import,
     otherwise it stays `validating` ("Some files are imported").

   The payload is never moved, copied, renamed, rewritten or deleted, the
   downloader is never mutated (seeding and tracker obligations are its own),
   and nothing is searched or dispatched. Confirming the same review again
   (lost reply, another connection or process) returns the original receipt
   with `replayed: true` and current availability after current permission
   checks; it is applied at most once and no other actor can use it.

   Each receipt echoes its immutable `reviewId` and `reviewDigest`, including
   after staging-receipt pruning. The web checks that exact binding, import/file/
   set identifiers, title identity, timestamp and ordered distinct episode and
   segment ids before settling an unresolved confirmation. An unreadable or
   mismatched reply leaves the exact request unknown. Older saved summaries
   without episode ids still require the exact immutable review digest.

4. **Status** (read-only) returns `confirmed` with the receipt, `pending`,
   `expired` (only one minute after the deadline, when no confirmation can
   still commit) or `absent` (cancelled, replaced or never this profile's),
   so an unknown outcome is settled without sending it again.

Other flows never accept these tokens or reviews (separate staging table), and
these routes never accept theirs.

## Playback, availability and isolation

Imported ranges are ordinary registered ranges: Auto only (Original, Remux,
Direct, `stream/:fileId` with or without `Range`, legacy `POST playback` and
legacy progress all refuse), episode-relative clocks, per-range grants,
progress, history and resume, clipped embedded text captions, range PGS/DVD/DVB
burn-in where supported, generic cache keys with re-authorization on every
hit. No sidecar captions are attached to a download range (ordinary download
import does not attach them either).

`setValidity` dispatches a download-origin registration to
`downloadOriginValid` at every access: the immutable origin record must match
the registration; the catalogue row must be a present `download` row without a
library at the attested path; the **current** configured download root,
downloader-side path and the root directory's real path, device and inode
must produce the attested digest; the file must be inside that root, a
canonical non-symlink regular file with the exact reviewed stat identity
(shared checks). No downloader is contacted, so completed imports play while
the downloader is down or after it forgot the torrent. A changed mapping, root
or file makes every range of that file unavailable (`unavailable: 'download'`
on the title's registration list) until the configuration is restored;
nothing is re-attested. Library registrations keep their unchanged library
check.

## Web

The acquisition panel (native administrators) shows **Review episode
boundaries** beside each completed, not yet imported file of a series
download. The review section is mounted once beside — not inside — the polled
job list, and all its state lives in a module store keyed by profile (and
title): polling, a job disappearing from the list, leaving the page and
switching profiles never lose an open review or a confirmation.

- Two empty rows to start (add up to eight, remove down to two); nothing is
  preselected; typing never sends a request; evidence is required.
- The review dialog lists each range's requested and exact frames, every
  unplayed part, the consequences, the Auto-only reason and the caption
  notice. **Keep current files** is first and focused and cancels the review;
  confirming needs the acknowledgement.
- The confirmation is remembered **before** it is sent (and in this tab's
  session storage, for a reload). While it is in flight or its outcome is
  unknown the dialog cannot be dismissed, no other review starts and the
  ordinary import of that file is disabled. A new visit, or a reload, with an
  unknown outcome performs one read-only status check of that exact review;
  only a validated receipt (or an authoritative `expired`/`absent`) settles
  it. Reloading the lists never does. Nothing is resent automatically;
  **Confirm this same review again** is explicit.
- A late answer settles only the profile that sent it and never updates or
  navigates another profile's screen.
- A definite refusal closes the dialog and keeps every choice with the reason
  and the next step ("review them again").

## Storage, restore and versions

Additive only: `combined_download_staging` (expiring candidate tokens and
reviews, confirmed reviews kept 24 hours for replay) and the immutable
`combined_download_imports` (no-update/no-delete triggers), created lazily
outside a transaction. Existing tables, rows and the version 1 → 2 range
storage upgrade are unchanged; a genuine version 1 database upgrades at
startup and then imports four ranges. Restore (operations.ts island) deletes
unconfirmed staging rows; import records, registrations, ranges, positions,
associations and confirmed receipts are kept; progress grants are dropped by
the existing range island.

**Mixed versions:** a server built before this contract reads
`download-origin:<id>` as a library id. It can never match a configured
library (library ids are `[a-z0-9-]`), so every imported range is unavailable
there (fail closed); its raw/whole-file guards still refuse the claimed file.
Run the import and serve it from builds that include this contract.

## Tests

- `tests/combined-downloads.test.ts` — two ranges end to end (facts, exact
  frames and parts, receipt and replay, one `download_files` row, payload
  bytes/stat unchanged, no downloader mutation or dispatch, title DTOs,
  status); four ranges (one adjacent pair): every chunk decoded (frames, part
  luma, tones, relative starts, second audio track, shortened final chunk),
  cache re-authorization across profiles, two profiles' independent
  progress/history, cross-range and early-completion refusal, clipped embedded
  captions, raw/HEAD/Range/legacy/original/remux/Direct/alias denial, ordinary
  import refused for that file and accepted for the other file; strict bodies,
  cross-flow tokens, digest/acknowledgement, viewer/second-admin/demo/age
  refusals and cancel; eligibility refusals each with its own reason (history
  in a disabled profile, manual history after review, stale completion,
  endpoint drift, mapping drift, unknown identity, hard link, policy change,
  expiry with grace, changed bytes, open playback, prior ordinary import).
- `tests/combined-downloads-lifecycle.test.ts` — hybrid and v2 identities;
  local availability with the downloader down, mapping and root-path drift
  failing closed and recovering, old-server fail-closed origin, immutable
  records; backup/restore; a genuine version 1 database.
- `tests/combined-downloads-races.test.ts` — separate-process write locks:
  expiry during the wait (409) and a control (200, then replay); rights,
  age and downloader binding changes during the wait; a competing ordinary
  import of the same file; two processes confirming one review (one import,
  one replay).
- `tests/combined-downloads-clients.test.ts` — the Samsung app source on each
  of four imported ranges (exact URL opened, first decoded frame, per-range
  saves and version keys); live download-range replies against the committed
  Android JVM contract fixtures.
- `tests/combined-downloads-web.test.tsx` (Bun) — safe review flow; lost reply
  through leaving, returning and a reload; in-flight confirmation across a
  profile switch; definite refusal keeping the draft; a list refresh removing
  the job.

## Limits

- Identity is a stat proof (device, inode, size, nanosecond mtime) plus the
  downloader's size report and the decoded frame timeline, not a content hash.
- The downloader is consulted at inspection and confirmation; between that
  check and the commit only local facts are rechecked.
- No sidecar captions for download ranges; caption language/timing and audio
  meaning are the administrator's evidence, not verified.
- No relocation, editing or undo; a moved payload makes its ranges
  unavailable. Changing the download-root mapping does the same until it is
  restored.
- happy-dom and fake AVPlay do not decode; real browsers, physical Samsung and
  Android decoding, APK/TV builds and images need separate acceptance. The
  Android client is covered by contract-fixture equivalence, not a JVM run.
