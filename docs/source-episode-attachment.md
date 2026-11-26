# Adding uncatalogued episodes from a Jellyfin review

Lantern's library scan numbers an episode only from its file name (`Show.S01E02`, `1x02`). Files named `Show - Pilot Part Two.mkv`, `S01E03 - Show.mkv` (the number before the name) or `Show 004.mkv` stay uncatalogued, although Jellyfin knows them as single episodes. In the [Jellyfin migration](jellyfin-migration.md) review an unrestricted native administrator can add such files to the Lantern series they belong to, in checked batches.

Code: `src/server/source-episode-attachment.ts`, `src/lib/source-episode-attachment.ts`, `src/components/source-episode-attachment.tsx`. Tests: `tests/source-episode-attachment.test.ts`.

## What is offered

Under **No matching Lantern file**, every uncatalogued Jellyfin episode with one season and one episode number is offered. The administrator chooses up to 25, Lantern checks that batch, shows what each file becomes, and adds exactly that batch.

`POST /api/manage/jellyfin-migration/migrations/:id/attachments/preview {refs}` checks; `POST …/attachments {refs, digest}` adds. Both need a migration in review.

## What must be proved, for each file

- Jellyfin's item is complete (named, from this server, with its series), still has the reviewed fingerprint (one bounded read per batch), and gives one season and one episode. Multi-episode items (`IndexNumberEnd`) and items without numbers are refused.
- The file name agrees with Lantern's own classifier: a name Lantern can number itself (scan instead), a name with several, mixed or season-pack numbers (boundary review), or a name whose single number differs from Jellyfin's is refused. A name without numbers, a single absolute or date number, or a single season and episode written before the name with no separator (which the scan does not read) is accepted.
- The Jellyfin series maps to exactly one Lantern series through episode files both already hold (consolidate split series first), in the same Lantern library. Those files must still be present and bound to the episodes the review saw; a binding correction or a missing file since the review refuses the batch. Lantern never creates a series and never matches by name.
- The file is a regular file (not a link) inside the mapped library root, readable through the same media checks as the scan, not held back by retention, not kept as combined episodes, not already catalogued, and not a catalogued file that moved.
- Lantern's media prober reads it (container metadata only; this is not a playback test), and the file's device, inode, size and modification time are the same before and after probing.
- The episode: an existing Lantern episode with that season and number and no file is reused with its id and name; otherwise one is created with the scan's id convention (`<series>-s<season>e<number>`, named "Episode N"). An episode that already has a file is refused (another version is a separate review), as are two files of one batch for the same episode.

## Adding

Checking and adding are refused while a scan of the library is running, and hold an import claim on the library for their checks, so library lifecycle work refuses them in turn. Checking reads Jellyfin, the files and the prober; nothing is written. Adding repeats the checks (files and Jellyfin outside the database transaction), requires the same digest, then in one transaction rechecks the administrator, the review, the configuration, each file's identity, that no file was catalogued at the path, the series and the episode, and writes: the episode when new, the file (as an ordinary library file), its probe and catalogue identity, its sidecar subtitles, the Jellyfin episode and media-source links when not already linked elsewhere, and a provenance row (`source_episode_attachments`). A change anywhere refuses with 409 and writes nothing. Adding the same batch again returns the original receipt.

Files are never moved, renamed, copied or written. Further batches can be added from the same review, which can no longer be confirmed: when done, start a new migration and those episodes match exactly, so their watched state moves.

## Later scans and restores

The scan keeps an added file because its path is known: its title and episode stay, and a replaced file at the same path is probed again. Backups carry the new tables. Series consolidation keeps the provenance rows as a record of the original series.

## Not covered

Multi-episode files, combined or ambiguous names, unnumbered items, extra versions of an episode, series Lantern has not catalogued yet, and folder or name guesses.
