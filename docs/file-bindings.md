# Reviewed file binding correction

Sometimes one file ends up under the wrong catalogue item: a film scanned as
another film, an episode file numbered as the wrong episode, or a file that is
really an episode of a series filed as a film (or the reverse). A native server
administrator can correct **one file at a time** from the web title page. TV
clients (including Samsung) only see the result: the corrected title/episode
in browsing, playback, requests and subtitle evidence.

## What it does — and does not do

A correction changes only which existing catalogue item one physical file
belongs to (`files.title_id` / `files.episode_id`).

- The target must already exist: an existing film, or one **exact, known**
  episode of an existing series. Lantern never creates titles or episodes,
  never renumbers native ids and never guesses an episode. Episodes that are
  not loaded yet must first be loaded on the series page (no provider is
  contacted by the correction).
- Same-series episode corrections, cross-title corrections and film ↔ series
  corrections are all supported. Combined/split files, absolute or date
  numbering, provider migrations and batch or automatic corrections are not.
- **Metadata only.** The file is not renamed, moved, copied, deleted, probed or
  re-encoded. Its id, bytes, location, library, sidecar subtitles and embedded
  tracks stay the same. The playback cache is not invalidated.

## Workflow

1. On the title page, **Correct a file's catalogue item** lists every file
   currently bound to the title with safe facts only (version name, resolution,
   duration, container, size, library name) — never paths or filenames. Files
   that are missing, unreadable, outside the authorized library/download
   folders, in an offline or invalid library, not regular files (for example a
   symlink), catalogued twice, or demo samples cannot be corrected.
2. **Correct item** → search the existing catalogue by title name → choose the
   title → for a series, choose the exact episode. Nothing is pre-selected.
3. **Review correction** shows the change and its consequences. Reviewing
   writes only a short-lived review record.
4. Tick the acknowledgement and **Confirm correction**. **Keep current
   binding** is the safe default.

A review expires after 10 minutes and is bound to the administrator profile
and household, the file's exact physical identity (device, inode, size,
nanosecond modification time — not a content hash), the current binding and
its revision, and the chosen target. Confirmation rechecks all of it, plus the
administrator's current rights and age access, library validity and target
visibility, inside the single committing transaction. Any difference refuses
(409 changed/expired, 403 authority, 404 hidden or gone) and writes nothing;
review again.

If the reply to a confirmation is lost, the page says so and offers to
**Confirm this review again** (safe: applied at most once) or to reload the
file list as stored now. It never offers a cancel that would pretend to undo
an unknown outcome. Confirming an already-confirmed review returns its original
receipt marked as already confirmed, together with the file's binding **now**
— including when a later correction has changed it again.

## Effects on retained state

- **Viewing history and progress** of every profile stay with the old title or
  episode; nothing is copied, merged or reset. The corrected item starts
  without that file's earlier progress.
- **Version labels and label history** stay with the physical file and move
  with it to the corrected item. Review the label there if it no longer fits.
- **Remembered version and per-version resume** recorded for the file stay
  attached to the old item (it then reports its remembered version as
  unavailable) and never apply to the corrected item. The first time a profile
  plays the file under its corrected identity, that file's per-version resume
  describes the corrected item from then on (one per-version row per profile
  and file).
- **Open players** for the file stop on their next request and must be
  reopened; old-item version playback and progress requests for this file are
  refused.
- **Availability, default version and request readiness** are recalculated
  from the files each item now has. The review shows whether the old item or
  title becomes unavailable, whether the file becomes the corrected item's
  default, and how many active requests each title has. Requesters of the
  corrected title may then receive the usual "available" notification; the
  correction itself sends nothing.
- **Requests, lists, favourites, collections, feedback, problem reports** and
  both catalogue entries are unchanged. Old items are never deleted.
- **Acquisition origin** stays as historical proof: the original download job,
  its import record and the original numbering snapshot are not rewritten to
  claim they proved the new item. A later re-import of that payload cannot take
  the file back (it refuses). The correction itself makes no provider calls or
  download dispatches. Existing approved requests remain active; if acquisition
  automation is enabled, it can seek and dispatch replacement media when the
  correction leaves requested content unavailable.

## Audit and scans

Every correction is appended to an audit log that cannot be edited or deleted:
old and new binding, revision, administrator, the file's physical identity,
time, an optional reason, and a record of the retained import/numbering proof
and whether the new binding supersedes the original numbering snapshot. The
title page shows the file's binding history to native administrators, with
items hidden from the viewing profile's age limit redacted.

Library rescans keep a reviewed binding even when the filename still looks
like the former film, series or episode, and never create episodes from it. A
scan that was already classifying files when a correction was confirmed
commits nothing for that library and asks for another scan. A same-name move
of the file inside its library carries the reviewed binding to the new file
entry (recorded as a carried binding). Returning to an earlier path carries the
latest review of those physical bytes instead of restoring that path’s older
binding. A continuously present hard-linked path keeps its own binding.

Backups and restores include the correction, its current binding and audit.

## API (native server administrators)

| Method | Path                                             | Result                          |
| ------ | ------------------------------------------------ | ------------------------------- |
| GET    | `/api/manage/file-bindings/titles/:titleId`      | files of a title with history   |
| GET    | `/api/manage/file-bindings/targets?q=`           | existing titles matching a name |
| GET    | `/api/manage/file-bindings/targets/:titleId`     | known seasons and episodes      |
| POST   | `/api/manage/file-bindings/previews`             | review (201)                    |
| POST   | `/api/manage/file-bindings/previews/:id/confirm` | receipt                         |

Preview body: `{ fileId, expectedRevision, targetTitleId, targetEpisodeId, note? }`
(`targetEpisodeId` is `null` for a film). Confirm body:
`{ digest, acknowledge: true }`. Bodies are strict; writes are rate-limited per
device. Responses contain catalogue names, ids and safe file facts only.

Storage: `file_binding_current` (reviewed binding and revision per file),
`file_binding_corrections` (append-only audit) and `file_binding_previews`
(expiring reviews), created lazily. Implementation:
`src/server/file-bindings.ts`, scanner handling in `src/server/library.ts`.

## Verification

The final integration checkpoint passes 505 Node tests and 24 web tests. Independent review covered production HTTP/SQLite boundaries and reproduced the historical-path case now protected by restart/return-path regressions. Browser acceptance exercised three corrections, exact episode selection, rescan, expiry refusal and restricted roles while preserving media and unrelated records. That image predates the final scanner and replacement-acquisition copy fixes; those are checked separately. The final-image focus recheck verifies the safe initial action in Chromium at desktop and 375px, with Cancel preserving all bindings. Physical Samsung and real-library acceptance remain separate.

Default-change effects account for reviewed acquisition promotions, including
the target after the correction. Catalogue order applies when no surviving
promotion names an available version. Personal source-specific resume positions
remain attached to their existing files.
