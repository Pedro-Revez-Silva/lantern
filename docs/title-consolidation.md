# Series consolidation

Lantern's library scan names a series after the file name before its episode number. When one show's files are named differently (for example a year in some of them), the scan catalogues it as several series, such as "Fragmented" and "Fragmented 2019". Libraries scanned before the scanner ignored a space-separated dash before the number can also hold a third series, "Fragmented -"; new files named that way keep joining it until it is consolidated, and afterwards join the remaining series. A native server administrator can consolidate them into one series after reviewing exactly what moves.

Code: `src/server/title-consolidation.ts`, `src/lib/title-consolidation.ts`, `src/components/title-consolidation.tsx`. Tests: `tests/title-consolidation.test.ts`.

## Where it is offered

The [Jellyfin migration](jellyfin-migration.md) review shows it for every Jellyfin series whose exactly matched episodes belong to several Lantern series. The proof is the Jellyfin series folder and the exact files both servers already hold. For each Lantern series the review lists those episodes, with Lantern's numbers and Jellyfin's where they differ. Nothing is chosen in advance; the administrator picks the series that remains.

The API is `POST /api/manage/title-consolidations/preview {survivorId, absorbedIds}` and `POST /api/manage/title-consolidations {survivorId, absorbedIds, digest, acknowledge?}`; `GET /api/manage/title-consolidations` lists the applied ones. Unrestricted native administrators only.

## What moves

- The episodes (with their ids and numbers) and the media file records of the other series. Files are not moved, renamed, copied or probed; their ids, paths and libraries stay the same.
- Live state attached to those series: progress, viewing history, per-version resume points, version label history, playback measurements, requests and request events, notifications, problem reports, playlist entries, reviewed file bindings, Seerr title links, Jellyfin/Seerr series links and Jellyfin season links (`<series>:<season>`, which become the same season of the remaining series).
- Favourites, watchlist entries, likes and hides and collection memberships move too; where the remaining series already has the same one for that profile or collection, it is kept once.

The series that no longer remain are kept, without episodes or files, and are hidden everywhere through the shared visibility service. A redirect records which series each now belongs to; the library scan follows it, so later files named like them join the remaining series instead of splitting the show again. Their own metadata (name, overview, artwork, seasons) stays with them and is not copied over.

## What is refused

Each refusal names the series and what to do, and nothing changes:

- not a series, a sample, already consolidated elsewhere, or the same series twice;
- the same season and episode number in two of the series (correct one file with [reviewed file binding correction](file-bindings.md) first);
- files in different Lantern libraries, or with no library, which could show one library's episodes to people limited to another;
- a series classified stricter than the remaining one (raise the remaining one's classification first);
- a series linked to a metadata provider or holding metadata imported from Jellyfin, which is kept unchanged (choose it as the one that remains), or two series linked to different Seerr titles;
- a series an administrator keeps permanently (remove the keep, or keep the remaining series);
- live bindings Lantern does not move: acquisition records and policies, unfinished downloads or background work, episode numbering sources, reviewed provider attachments, joined or combined episode parts, default version promotions, recording links and subtitle requests;
- progress recorded for a series itself, different likes and hides, or more than one request from the same profile;
- any other table that still refers to one of the series, directly or as a compound reference such as `<series>:<season>`, so a feature added later is never left pointing at a hidden series (audit and import-history tables are exempt and keep the old id as a record);
- a Jellyfin migration that is reading or applying.

A remaining series with a classification is applied to episodes that had none; the review says which profiles start seeing them and needs an explicit acceptance. A remaining series with a less strict or no classification makes those episodes stricter, which the review also states.

## Confirming

The review is bound to a digest of the series, episodes, moving rows, refusals and warnings. Confirming recomputes everything inside one transaction and refuses (`409`) if anything differs; it applies everything or nothing. Confirming the same review again returns the original receipt marked as already applied, so a lost reply is safe to retry. A Jellyfin migration reviewed before a consolidation cannot be confirmed afterwards; start a new one.

## Recovery and rollback boundary

There is no automatic undo. Each consolidation keeps a journal (`title_consolidations.snapshot`): the rows of the series that no longer remain, the key and original series of every moved row, and every duplicate it removed. With it, an administrator can trace or reverse a consolidation without restoring an older backup over newer viewing history.

Lantern versions before this feature ignore the redirects. Against a consolidated database they keep all moved episodes, files and viewing state with the remaining series, but they list the hidden series as empty, unavailable entries, and their library scan attaches a new file named like a hidden series to that hidden series again. Moving back to this version then shows the remaining series without that file; a new review of the same series offers a follow-up consolidation of the hidden series into the one that remains (the only consolidation allowed for an already consolidated series). Image-only rollback therefore deletes nothing (apart from the journalled duplicates the consolidation itself removed), but it is not invisible to users; prefer rolling forward.

## Not covered

- Films, and merging two different shows: refused or out of scope. The review never merges by name or year.
- Episodes with the same number in two of the series: refused, not merged.
- Older native web addresses of a hidden series show "not available".
- The Jellyfin-compatible API already resolves film and series ids through the redirects, and season ids that came from the Jellyfin migration move with their series. Season ids the compatible API created itself for a hidden series still point to it, and answer "not found", until its season id resolution also follows the redirects.
