# Absolute-number and air-date source aliases

Some sources name an episode only by an **absolute number** (`Show - 107`) or an
**air date** (`Show 2024-01-05`), with no season/episode marker. Lantern never
works out which native episode that is. A native administrator records a
reviewed alias that maps **one** coordinate of **one** reviewed numbering
source to **one existing** native episode of that series (or explicitly to
_do not match_). Library scans, release planning and download imports then use
that alias for files and releases found from then on.

This is not combined/split-file support, provider-identity migration, metadata
discovery, renumbering, episode-order inference or an upgrade policy.

## Trust model

- An alias is operator evidence, not inference. Lantern never computes an
  absolute number from season sizes, never guesses a season, never turns a date
  into a season, year, film or new title, and never creates or renumbers
  episodes or titles.
- Absolute and date coordinates **always** need an explicit alias, even for a
  source whose rule is _Native numbering_ (which only provides the default for
  `SxxExx`/`NxM`). A source set to _Review before matching_ uses no alias at all.
- Existing gates are unchanged: title/year or provider identity of a release,
  the Prowlarr indexer ID, the optional literal `-GROUP` suffix (longest match
  wins), audio/quality/seed policy and the requested native-season scope. An
  alias of absolute 7 to a known season-2 episode does not satisfy a
  season-1-only request. Recognising a coordinate never downloads or imports
  anything by itself.

## Recognised patterns (exhaustive)

Implemented in `src/lib/source-coordinates.ts` (`recognizeCoordinate`) and
combined with season markers in `src/server/series-matching.ts`
(`classifySourceNumbering`).

| Kind     | Form                                                                                                    | Examples                                                            |
| -------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| absolute | text, then `-` (space, hyphen, space), 2–4 digits, then end of name, whitespace, `[` or `(`             | `Show - 07 (1080p)`, `[Group] Show - 107 [ABCD1234]`, `Show - 1080` |
| date     | `YYYY-MM-DD` or `YYYY.MM.DD` (one separator kind), not next to other digits, year 1900–2099, a real day | `Show.Name.2024.01.05.Guest`, `Show - 2024-02-29 - Title`           |

Not an absolute number: single digits, 5+ digits, 4-digit years 1900–2099,
resolutions (`1080p`, `720i`), codec/version tokens (`x264`, `10bit`), bare
numbers without the `-` separator (`Show.107`, `Show E07`), a number at the
start of the name (`07 - Pilot`), or digits followed by letters (`07th`).

Recognised but **ambiguous** (kept for review, never matched): ranges and
combinations (`07-08`, `07 ~ 08`, `07 & 08`, `07+08`, `07 - 08`), versions
(`07v2`, `2024-01-05v2`, including separated date suffixes such as `.v2`), decimals (`07.5`), several coordinates or an absolute plus a date,
`batch`/`complete` wording, impossible dates (`2023-02-29`, `2024-04-31`) and
any absolute/date coordinate together with `SxxExx`, `NxM`, `Sxx`, `Season N`
or a season range. Calendar validity is checked arithmetically, not with
`Date.parse`.

Operator input is canonical: absolute `0`–`9999` (leading zeros dropped), date
strict `YYYY-MM-DD`.

## Where it applies

- **Release planning** (`seriesReleaseMatch`): a single-coordinate release maps
  through the alias of its Prowlarr source; `nativeSeasons` are the mapped
  episode's native season and the result carries `sourceCoordinate`
  (`sourceSeasons` stays empty). Packs/batches are not supported for these
  kinds.
- **Searches** (`sourceQueries`): a missing native episode targeted by an alias
  is searched as `<title> <year> <NN>` (absolute, padded to 2 digits) or
  `<title> <year> <YYYY MM DD>` on that source's indexer, never as an invented
  native season.
- **Download import** (`matchDownloadedEpisode`, `importDownload`, the
  background worker): each payload file's own name is matched; automatic import
  still needs every selected file to map uniquely inside the reviewed release
  scope.
- **Library scans** (`scanOne`): a **new** file in a _series_ or _mixed_ library
  whose name is one coordinate binds only when exactly one existing series has
  that exact name (and year, when the text before the coordinate has one; a
  date's own year is never used) and that series' library source has an alias
  to an existing episode. Leading `[Group]` tags are ignored for the name. An
  unmapped or ambiguous coordinate file is **skipped** (counted as skipped) —
  it never becomes a film, a local series or a new episode, and it does not
  fail the scan. _Movie_ libraries keep film parsing and ignore these forms, so
  a film named like `Name - 12` belongs in a movie library. Files already in the
  catalogue keep their binding.

## Workflow (web title page)

**Acquisition → Episode numbering and source aliases → Absolute numbers and air
dates** (native administrators; age access to the title is required). Choose the
numbering source in the existing selector, then the coordinate kind and value,
the exact known episode (nothing is preselected) or _Do not match this source
number_, and evidence. Typing writes nothing.

**Review mapping** shows the source, coordinate, current and proposed mapping and
effects: future-only matching, how many files already recorded with this exact
coordinate keep their episode, whether the target already has files (a new
match becomes another version), how many in-progress downloads of the series
must have their release reviewed again, and whether the source is paused.
**Keep current mapping** is first and focused; **Confirm mapping** needs the
acknowledgement. A lost reply offers **Confirm this review again** (applied at
most once) or **Reload mappings**; a replayed receipt reports the mapping as
stored now and whether a later change superseded it.

A review expires after 10 minutes and is bound to the administrator profile and
household, the title, the source and its exact revision, the coordinate, the
current alias state and the target episode's id/season/number (digest). One
pending review is kept per profile. Confirmation rechecks all of it, current
administrator rights and age access and the one-to-one rule inside the single
committing transaction; any difference refuses with no writes (400 invalid,
403 authority, 404 unavailable/hidden/superseded review, 409 changed/expired/
conflict). A profile switch on the device refuses (409).

## One-to-one and coexisting schemes

Each source keeps separate namespaces for legacy `SxxExx` aliases
(`episode_aliases`) and absolute/date aliases. A file or release name yields at
most one interpretation, because mixed numbering is ambiguous. One source may
not map two explicit coordinates — of any scheme, including legacy aliases — to
the same native episode (409, also enforced for legacy alias saves); another
source has its own namespace. Do-not-match replaces a mapping and frees its
episode; it is the way to retire an alias (rows are never deleted). Legacy
clients and payloads are unchanged: `SeriesSource.coordinates`,
`SeriesMatching.coordinateHistory` and `SeriesMatch.sourceCoordinate` are
optional additions, and there is no new source field to omit or reset.

## Effects, revisions and staleness

Confirming rotates the source revision. That changes `matchingSignature` and so
the series acquisition policy signature: cached search results, dispatches and
imports reviewed under the old signature are refused until searched or reviewed
again (existing policy-review flow). Import rechecks the signature after its
downloader/FFprobe awaits; a library scan rechecks every used source revision
and recomputes each new coordinate mapping inside its commit transaction. A
newly added, more-specific group source, a paused mapping or a changed target
refuses the entire library commit and asks for another scan. An unrelated
group source leaves the selected mapping valid. Preview, refusals
and replays leave revisions and signatures unchanged.

Existing file bindings, file/title/episode ids, progress, history, favourites,
requests, labels, versions, sidecars, reviewed bindings and probe reuse are
retained; an alias change never rebinds media. Use
[reviewed single-file binding correction](file-bindings.md) to move an
already-bound file.

## Provenance and storage

Created lazily by `src/server/source-coordinates.ts`:

- `episode_coordinate_aliases` — current alias per source/scheme/coordinate
  (null episode = do not match), with the change that set it.
- `episode_coordinate_previews` — expiring reviews (confirmed ones answer
  repeated confirmations for 24 hours).
- `episode_coordinate_changes` — append-only audit (triggers refuse UPDATE and
  DELETE): from/to state, base and new revision, actor, preview, evidence,
  time. Each change is also listed in the existing numbering history
  (`series_matching_audit`, action `coordinate-alias`).
- `file_episode_coordinates` — the exact coordinate, source and revision that
  bound a file, beside its `file_episode_sources` row, whose numeric
  `source_season`/`source_episode` stay NULL. Same-name library moves carry it
  with the binding. Old provenance rows are never rewritten.

Backups (SQLite online backup) and restarts keep all of it.

## API (native administrators)

| Method | Path                                                             | Result       |
| ------ | ---------------------------------------------------------------- | ------------ |
| GET    | `/api/series/:titleId/matching`                                  | context      |
| POST   | `/api/series/:titleId/matching/coordinates/previews`             | review (201) |
| POST   | `/api/series/:titleId/matching/coordinates/previews/:id/confirm` | receipt      |

Preview body (strict): `{ sourceId, sourceRevision, kind: 'absolute'|'date',
value, episodeId|null, evidence }`. Confirm body: `{ digest, acknowledge: true }`.
Writes are rate-limited per device. Responses carry catalogue names, ids,
source settings and evidence only — no paths, filenames, URLs or credentials;
viewer title/request payloads contain none of it. Samsung and other TV clients
need no change: they browse and play the correctly bound native episodes
through the existing catalogue and playback APIs.

## Limits

Combined/split files, absolute/date packs or batches, versioned (`v2`) releases,
bracket-prefix group matching (`[Group]` is not a source restriction), bulk
alias editing, absolute numbers without the `-` separator, non-ISO dates
(`05.01.2024`, `Jan 5 2024`), automatic upgrades and provider-identity
migration remain out of scope. Release identity still needs a TMDB id or exact
title and year in the release name.

## Verification

`tests/source-coordinates.test.ts` (23 Node tests including scenario subtests: recognition, review/confirm
boundaries, stale/expired/profile/authority/age refusals, one-to-one rules,
matching gates, automatic acquisition and import provenance, import and scan
races (including newly added source precedence), versioned-date dispatch refusal,
library scans, moves, restart and backup, legacy compatibility, viewer
privacy) and `tests/source-coordinates-web.test.tsx` (2 web tests: default,
cancel, confirm, lost reply, stale refusal, failed preview, profile switch).
No physical TV or real-library acceptance is claimed.
