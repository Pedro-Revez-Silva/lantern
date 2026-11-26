# Reviewed conversion of catalogued files into episode ranges

A file that an ordinary library scan already catalogued as **one whole
episode** sometimes really holds two or more episodes. A native server
administrator can convert such a file into **two to eight reviewed,
immutable episode ranges**, each of a distinct existing episode of one existing
series. This is a separate, explicit contract next to the registration of
never-catalogued files ([combined-episode-segments.md](combined-episode-segments.md));
that registration, its provenance guard and its storage are unchanged.

After conversion the file plays exactly like a newly registered combined
file: each chosen episode plays only its own range, in a bounded Auto session
on its own clock, with its own resume and history, on the web and on the
Samsung client. Lantern does not prove which episodes the file holds: the
operator identifies them and the boundaries. Lantern proves that the
boundaries are exact decoded frames of the unchanged, catalogued file, that
nobody's history is moved, and that nothing outside a range is served.

Code: `src/server/combined-conversion.ts` (eligibility, review, confirmation,
immutable conversion record), `src/lib/combined-conversion.ts` (DTOs and
wording), `src/components/combined-conversion.tsx` (web panel). It reuses the
registration internals exported from `src/server/combined-episodes.ts`
(navigation tokens, bounded probes, exact-frame normalisation, review parts,
receipts) and the shared serving/versions/progress code unchanged.

A selected packaged-server run now covers conversion of an ordinarily scanned
and labelled file into eight ranges, exact decoded pictures and clipped
captions on every range, separate grants/history, raw denial and preserved
provenance. This uses generated media; browser/device and real-library
acceptance remain separate. See [verification](verification.md).

## What a conversion keeps and what it changes

The confirmation changes exactly one thing about the catalogue record: its
**binding**. `files.title_id` becomes the chosen series and `files.episode_id`
becomes `NULL` (the series container of the ranges, never a whole episode).
Everything else is kept and verified unchanged before commit:

- the same `files` row: id, rowid, path, MIME type, duration, resolution,
  presence, source and library; the bytes, path and stat identity on disk
  (nothing is moved, copied, renamed, probed again or rescanned);
- every `catalogued_file_identities` observation, the `library_probes` scan
  record of its path, `file_episode_sources` and `file_episode_coordinates`
  numbering/import proof, `download_files` records;
- `file_binding_current` and every `file_binding_corrections` audit row (a
  previous correction is kept as history; it can no longer take effect, see
  Scanner);
- the version label (`media_version_labels`) and its history
  (`media_version_events`); every range shows that label;
- the file's sidecar caption rows (`subtitles`), clipped per range.

It adds, in the same transaction, one immutable `combined_episode_sets`
registration (eligibility `previouslyCatalogued: true`), its
`episode_file_segments` ranges, and one immutable `combined_episode_conversions`
record: the conversion and review ids, the file id and rowid, the former and
new binding, the full **before** provenance snapshot (the row with rowid,
binding pointer, corrections, observations, scan record, numbering/coordinate
proof, label and label history, sidecars, download records), the **after**
row, the provenance digest, the physical identity, actor and time. Sets,
ranges and conversion records have no-update/no-delete triggers. Nothing is
deleted and nothing pretends the file was never catalogued.

Summaries and repeated confirmation receipts apply the administrator's current
age access to the former binding too. If that series is now hidden, the summary
says "Restricted series" and the receipt's `before` is `null`; neither returns
its name, episode facts or identifiers. The immutable audit remains unchanged.
Losing access to the new series still makes the registration and receipt
unavailable.

## Eligibility

All of these are checked when the file is inspected, after every probe, when
the review is created and again inside the confirming write transaction.
Nothing is deleted to make a file eligible; every refusal is aggregate and
never names a profile or a position.

- **Library and file:** a configured, online, valid `series` or `mixed`
  library with an unchanged configuration digest; the staged canonical path
  (no symlink) of a regular file with the exact staged device, inode, size and
  nanosecond mtime, and exactly **one** hard link.
- **Record:** exactly one `files` row at that path, the one the token was
  issued for, `source='library'`, present, in that library, bound to one
  episode of a series visible to the administrator. Film bindings, download
  imports and records outside the library are refused.
- **Ordinary scan proof:** the exact catalogue observation of these bytes at
  this path and an `ok` scan record (`library_probes`) with the same identity.
- **No ambiguity:** no other catalogue record, observation, scan record or
  binding correction refers to the same physical file (moves, renames, hard
  links), no correction or observation of this record describes other bytes
  (replacement in place), and no registration claims the path or inode.
- **No history, in any profile** (disabled profiles, manual entries and
  reset-to-zero rows included) of the **former episode** or of **any chosen
  episode**: `progress`, `viewing_sessions`, `media_version_progress` (also any
  per-version position of this file under any item), `episode_segment_progress`,
  `episode_segment_viewings`, `history_import_entries`,
  `history_import_mappings`.
- **No playback:** no open or still-probing session of the file, its path, the
  former episode or a chosen episode (starts are reserved before their first
  await, so a confirmation sees them; nobody is stopped).
- **Review facts unchanged:** the chosen series and every chosen episode as
  reviewed, the former episode as reviewed, the timeline digest, and the full
  provenance snapshot digest (so a label change, a new sidecar picked up by a
  rescan, a binding correction or a new observation since the review refuses).

## Flow and routes

The routes share the registration dispatch (`routeCombinedEpisodes`, so
`http.ts` is unchanged), its administrator check (`requireManager(admin)`, never
the demo household), `X-Lantern-Profile` handling, strict bodies, rate limits,
staging table, token limits and expiry. No client ever sends a path.

| Method | Path                                               | Body                                                                        | Response                            |
| ------ | -------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------- |
| GET    | `manage/combined-episodes/directories/:token`      | —                                                                           | entries add `conversionToken`       |
| GET    | `manage/combined-episodes/conversions/:token`      | —                                                                           | `CombinedConversionFacts`           |
| POST   | `manage/combined-episodes/conversions`             | `{ candidateId, titleId, ranges: [{episodeId,start,end} ×2–8], evidence? }` | `CombinedConversionPreview` (`201`) |
| POST   | `manage/combined-episodes/conversions/:id/cancel`  | `{}`                                                                        | `{ ok: true }`                      |
| POST   | `manage/combined-episodes/conversions/:id/confirm` | `{ digest, acknowledge: true }`                                             | `CombinedConversionReceipt`         |

1. **Browse.** The directory listing marks a catalogued file with exactly one
   catalogue record with an opaque, profile-bound, ten-minute
   `conversionToken` (staging `kind='candidate'`, `data.purpose='conversion'`).
   Its `token` stays `null` and its reason still says only previously
   uncatalogued files can be registered: the registration routes refuse a
   conversion token (`404`), and the conversion routes refuse a registration
   token.
2. **Inspect.** Eligibility first (no probe of an ineligible file), then the
   same bounded FFprobe timeline probe as registration in the shared playback
   processing slots, then everything again. Facts add the current binding,
   the file id and the retained provenance counts (observations, scan record,
   corrections, numbering/import proof, downloads, sidecars, label).
3. **Review.** The operator explicitly chooses the series (the title page) and
   one existing episode per range; nothing is preselected, not even the
   file's current episode. Times are normalised to exact frames, boundaries
   decoded and parts listed exactly as for registration. The review shows the
   old binding, the new one, whether the former episode is among the chosen
   ones, the retained provenance and the consequences. One pending review per
   profile (shared with registration), 50 server-wide; the digest binds the
   review, actor and household, library configuration digest, canonical path,
   stat identity, file id and rowid, provenance digest, former binding,
   timeline digest, series, every episode snapshot and frame range, evidence
   and expiry.
4. **Confirm.** One `BEGIN IMMEDIATE` transaction rechecks everything above;
   any difference refuses with no writes. Confirming the same review again
   (lost reply, or a second connection or process) returns the original
   outcome with `replayed: true` and the current availability, after current
   permission checks; it is applied at most once. `combined_episode_sets.file_id`
   and `combined_episode_conversions.file_id` are unique.

The web panel (series title page, administrators only, below the
registration panel) follows the same steps: **Convert a catalogued file**,
library, folders, **Review conversion of …** on a catalogued file. Refused
inspections and refused confirmations are shown in an alert and keep the
folder listing or the draft rows. While the frame check or a confirmation
runs, every control is disabled. In the review **Keep as it is** is first and
focused, the confirmation needs the acknowledgement, and while a confirmation
is pending or its outcome is unknown (network failure or a 5xx) the dialog
cannot be closed by its X button, Escape or the backdrop; **Confirm this
conversion again** is safe. Late answers after unmount or a profile change are
ignored (the section is keyed by profile and title).

## After conversion

- **Serving, versions and availability** are the registered-range contract
  (combined-episode-segments.md): `episodePlayables`, title/episode DTOs,
  request readiness, feed, next-up and version lists see only the ranges; the
  former whole-episode version disappears; ordering is by the unchanged
  `files.rowid`, then ordinal. `Episode.fileId` is null for a range-only
  episode.
- **Raw and whole-file access** to the same file id is refused exactly as for
  a registered file: `stream/:fileId` GET/HEAD/Range, sidecar `subtitles/:id`,
  legacy `POST playback`, `original`/`remux.mp4`, Direct/Remux modes, a missing
  or wrong `segmentId`, and catalogue aliases sharing the path or inode. A
  session opened before (impossible while eligible, but in general) fails its
  next authorisation because its binding no longer matches.
- **Progress and history** are per range with grants; the legacy whole-item
  progress route refuses range-managed episodes; nothing is recorded for the
  whole file. No whole-file position is ever adopted (none exists: eligibility
  requires none). History imports prepared before the conversion refuse at
  commit; new imports skip partial positions for range episodes.
- **File-binding corrections and download imports** refuse the claimed file
  (`claimByFile`/`assertUnclaimed`), including a correction previewed before
  the conversion.
- **Automatic acquisition** may react to the former episode becoming
  unavailable under its existing policies; nothing here prevents a
  replacement from being acquired.

## Scanner

The scanner recognises the registration by path or device+inode **before**
filename, source-numbering, coordinate or binding-correction matching, so a
previous reviewed correction can no longer take precedence. At the attested
path and identity it refreshes presence and sidecars only, and (new in this
increment) it keeps the scan record of every registered source's attested
path instead of deleting it, so the converted file's original probe survives
rescans. A scan that classified the file as a whole episode before the
conversion committed refuses its whole commit for that library ("registered
during the scan"; nothing in the library changes) and the next scan keeps the
conversion. Moves, renames, links and replacements of a converted file make
every range unavailable, as for any registration.

## Storage and restore

`combined_episode_conversions` is created lazily by the conversion routes
(`ensureConversionSchema`); databases without it behave as before and
`combinedRegistrations` lists no conversion summary. No existing table,
migration or immutable registration is rewritten; the version 1 → 2 range
storage upgrade is unchanged and runs before a conversion can exist. Backup
carries everything. Restore (`operations.ts`, unchanged) deletes unconfirmed
staging rows (conversion tokens and pending conversion reviews included) and
every progress grant, and keeps confirmed reviews, registrations, ranges,
conversion records, positions and associations. No restore SQL addition is
needed.

## Tests

- `tests/combined-conversion.test.ts` — ordinary scan, real label and file
  binding correction APIs, registration routes refusing conversion tokens and
  reviews, facts and review (old binding, retained provenance, every cut and
  part), wrong digest/acknowledgement, confirm writes exactly
  `combined_episode_conversions, combined_episode_sets,
combined_episode_staging, episode_file_segments, files` with the same row
  and rowid, before/after record and triggers, replay, source bytes and stat,
  rescan keeping the conversion, probe, observations and sidecars; every
  chunk of four converted ranges (adjacent, non-keyframe, shortened final
  chunk) decoded at both levels and both audio tracks with exact frames,
  lumas, tones and relative starts, cache re-authorisation, clipped
  SRT/VTT/embedded captions, PGS refusal, raw/HEAD/Range/sidecar/legacy/
  original/remux/Direct/former-identity/alias denial; per-range progress in
  two profiles, cross-range and early-completion refusals, legacy progress
  refusal, title DTOs.
- `tests/combined-conversion-lifecycle.test.ts` — reset-to-zero and
  per-version history in other/disabled profiles, manual and imported
  history of chosen episodes, open and still-probing playback, hard links,
  non-scan records, permissions and stale profile headers, strict bodies,
  moved and replaced-then-rescanned sources, stale former/chosen episodes,
  label, sidecar and correction changes, expiry, a correction and a history
  import prepared before the conversion, a scan classifying the file while
  another process holds its confirming transaction, two processes confirming
  the same review (one conversion, one replay), backup/restore.
- `tests/combined-conversion-compat.test.ts` — a genuine version 1 two-range
  database with a registration and positions upgraded as at startup, then a
  conversion in the same library; legacy receipt replay and resume intact.
- `tests/combined-conversion-web.test.tsx` (Bun) — the panel: old binding and
  provenance, nothing preselected, exact body without paths, review layout and
  consequences, Keep first and focused, acknowledgement, lost reply → safe
  replay with X/Escape/backdrop blocked, eligibility and stale refusals
  keeping the listing/draft, busy controls, a pending confirmation surviving an
  unmount; the web player on a converted range.
- `tests/combined-conversion-tizen.test.ts` — the unchanged packaged Samsung
  app plays each converted range by identity (the first chunk of the exact
  URL it opens is decoded server side: frames 18, 117, 211, 346) and saves
  per-range positions; no whole-file key.

## Limits

- Only files catalogued as one whole **episode** by an ordinary library scan
  can be converted; films, download-import records without a scan record and
  records with ambiguous physical history are refused. A moved file must be
  converted before it moves (its old record's observation keeps the inode).
- Identity is a stat proof (device, inode, size, nanosecond mtime), not a
  content hash, as for registration.
- The same media limits as registration: constant-frame-rate SDR square-pixel
  video at 1–60 fps, contiguous audio, Auto only; range PGS follows
  [range-pgs-captions.md](range-pgs-captions.md).
- No undo, edit or retarget of a conversion, and no conversion of history:
  files whose former or chosen episodes have any history are refused.
- Fake AVPlay and happy-dom do not decode; physical Samsung decoding, real
  browsers and HLS.js need separate acceptance.
- `GET conversions/:token` and `GET candidates/:token` both use the
  20-per-minute inspection limit. Conversion inspection uses a separate
  bucket so metadata reads and confirmation writes do not exhaust it.
  Lightweight metadata GETs retain their 120-per-minute budget;
  probes also remain bounded by the shared processing slots.
