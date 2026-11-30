# Reviewed provider attachment for a local series

A series that Lantern built from filenames has its **own native numbering**:
its episode ids, seasons and numbers come from local files, not from TMDB.
The ordinary **Link metadata** import refuses such a series, because reading
provider season/episode numbers as native numbers would silently change what
each native episode means. This workflow is the explicit alternative: a native
administrator attaches one TMDB series identity to **one previously local,
unlinked series**, and decides every provider episode by hand.

It is not a merge, a provider replacement, bulk matching, renumbering or
episode creation. Movies and series that already have a provider identity are
out of scope.

## What changes and what never does

Confirming an attachment writes, in one transaction:

- the provider identity (`title_metadata`, TMDB series id) with bounded title
  facts (original name/language, provider certification label, cast, trailer);
- the title's overview, genres and artwork (kept as they were when the provider
  has none) and `external_ids` (`tmdb`, and `imdb` when the provider lists it);
- the **name only** of each native episode linked to a provider episode;
- the reviewed decisions and an append-only audit (below).

Never changed: native episode ids, seasons and numbers; the native title name,
year, duration and **age classification** (a provider certification is shown
for information and is never applied, with or without an override row); files,
their bytes, bindings and provenance; sidecar and embedded subtitles; version
labels; source rules, aliases and coordinate aliases; acquisition records;
progress, viewing history, Continue Watching, requests and their native season
scope, lists, favourites and collections. No provider season summaries
(`title_seasons`) are written, so request and acquisition coordinates remain
native season numbers.

## Workflow (web title page, native administrators)

On a local series with episodes, **Match this title** is replaced by **Attach
provider episodes**.

1. Enter an explicit TMDB series id and **Load provider episodes**. Lantern
   fetches bounded facts (at most 40 seasons including specials, 300 episodes
   per season, 1500 episodes) through the server's metadata configuration.
   Loading writes nothing.
2. For **every** provider episode choose the exact Lantern episode it is, or
   **Leave unlinked**. Nothing is preselected and Lantern never proposes a
   match by number; **Leave every undecided episode unlinked** is an explicit
   bulk choice. A Lantern episode already chosen cannot be chosen twice.
   Lantern episodes left without a provider episode stay native-only. Provider rows are searchable and shown 20 at a time. The shared Lantern search offers 25 native choices at a time, plus each row’s existing choice. Pages and filters keep every draft decision; at most 560 options are rendered, independently of the full episode counts. The bulk unlinked action covers every undecided provider episode, including other pages.
3. Add evidence (5–2000 characters) and **Review attachment**. The review shows
   the identity change, kept name/year/classification, genre/overview/artwork
   and original-language before/after, every link with the episode rename,
   unlinked provider episodes, native-only episodes and effects (provider
   seasons paused, whether new library files will need a reviewed library
   numbering rule, downloads in progress). Full current/proposed overview text preserves line breaks. Poster and backdrop show public previews where safe and opaque references identifying the stored artwork address, not image-byte checksums. Private or unsupported addresses are never returned; their reference remains reviewable. It writes only an expiring review.
4. **Keep current identity** is first and focused. **Confirm attachment** needs
   the acknowledgement. A lost reply offers **Confirm this review again**
   (applied at most once) or **Reload series**; a replayed receipt reports the
   identity stored now and whether a later change superseded it. Its own link
   counts always describe this attachment; when reviewed extensions followed,
   the receipt adds their number and the cumulative counts stored now.

After confirmation the panel shows **Reviewed provider attachment** with the
decisions, actor, time and evidence.

## Review binding and refusals

A review expires after 10 minutes and is bound (digest) to the administrator
profile and household, the title, the TMDB id and a digest of the exact
provider facts, the native episode list revision (ids, seasons, numbers,
names), every stored title fact plus classification-lock state, the series
source revisions (`matchingSignature`), the metadata configuration (language,
country, endpoint — never the credential) and the sorted decisions. One pending
review is kept per profile and title.

Preview rechecks rights, the active profile, age access, eligibility, the
native revision and identity ownership after the request body has arrived and
again after the provider waits. Confirmation makes no provider call and
rechecks all of the above, plus expiry and digest, inside its single
transaction. Any difference refuses with no writes: 400 invalid decisions,
403 authority, 404 unavailable/hidden/another profile's review, 409 changed,
expired, conflicting or already linked, 422 provider series too large, 502/503
provider unavailable or not configured. A profile switch refuses (409).

Decisions must be complete and one-to-one: every provider episode exactly
once; each native target an existing episode **of this series**; no native
episode linked twice (combined/split content needs segment review); at least
one link. A provider identity already owned by another title (`title_metadata`,
another attachment or another series' `external_ids.tmdb`), a title that
records a different TMDB id, a series that is already attached or provider
linked, a series with stored provider season summaries or without local
episodes is refused. Adult or missing provider series are unavailable.

## Integration after attachment

- **Refresh** (`metadata/import` with the same id) updates the provider
  metadata record. It keeps the title's name, year, duration, overview, genres,
  artwork and classification, along with its native seasons and episodes.
  Replacing the established provider identity still requires a separate
  matching workflow.
- **Season loading is frozen.** `POST /api/metadata/:id/seasons/:n` and
  `loadSeason` refuse with 409 and contact no provider; background automatic
  acquisition skips provider season loading for the series. Provider
  coordinates therefore never create native episodes or overwrite native
  names/order. New provider episodes are added only through a separate reviewed
  extension ([metadata-attachment-extensions.md](metadata-attachment-extensions.md)),
  which links them to already-existing native episodes; until reviewed they
  stay absent.
- **History import** (Jellyfin, TMDB-matched series) requires a separate explicit native-episode choice for each previously unreviewed source item. Attachment decisions describe provider coordinates at attachment time; an offline history snapshot cannot prove that current provider order is unchanged. No attachment coordinate automatically authorizes watched/progress changes. The history importer can reuse its own previously confirmed source-item mapping, and unreviewed entries may be left out without writes.
- **Library scans:** the series is now provider-linked, so a new file for an
  episode Lantern does not know yet requires a reviewed library numbering rule
  (existing behaviour for provider-linked series); already bound files keep
  their binding. The review says when no such rule exists.
- **Acquisition:** release identity may now also match by TMDB id, and the
  original language from the provider can change the audio policy, which
  rotates the policy signature so earlier searches and dispatch reviews must be
  repeated. Title/source/audio/quality/seed/request gates are unchanged;
  release numbering still comes from reviewed series sources and aliases.
- Discovery shows the attached title as already in the catalogue.

## Storage and audit

Created lazily by `src/server/metadata-attachment.ts`:

- `metadata_attachments` — the reviewed mode of an attached title (unique
  provider id).
- `metadata_attachment_episodes` — one row per provider episode: native target
  (null = left unlinked), native season/number and name before/after at
  attachment time; native targets are unique per title.
- `metadata_attachment_changes` — append-only audit: actor, preview, provider
  and native revisions, safe before/after facts, counts, evidence, time.
- `metadata_attachment_previews` — expiring reviews; confirmed ones answer
  repeated confirmations for 24 hours.
- `metadata_attachment_episode_ids` (additive) — the stable TMDB episode id of
  each decided provider episode, recorded only when the reviewed facts listed a
  valid unique id for every episode. Attachments confirmed before this table
  existed have none; their first extension needs a reviewed baseline.

The first three and the id table refuse UPDATE and DELETE (triggers). Backups and restarts keep
them. Responses, errors and audit contain catalogue names, ids, numbers,
provider names/dates and evidence only — no credential, endpoint, path or
filename.

## API (native administrators)

| Method | Path                                                            | Result         |
| ------ | --------------------------------------------------------------- | -------------- |
| GET    | `/api/metadata-attachment/titles/:titleId`                      | context        |
| GET    | `/api/metadata-attachment/titles/:titleId/provider/:tmdbId`     | provider facts |
| POST   | `/api/metadata-attachment/titles/:titleId/previews`             | review (201)   |
| POST   | `/api/metadata-attachment/titles/:titleId/previews/:id/confirm` | receipt        |

Preview body (strict, ≤192 KiB): `{ providerId, providerDigest, nativeRevision,
links: [{ season, episode, episodeId }], unlinked: [{ season, episode }],
evidence }`. Confirm body: `{ digest, acknowledge: true }`. Rate-limited per
device (reads and writes separately). TV clients need no change: they browse
and play the same native episodes with the attached facts.

## Limits

No replacement or removal of an attachment, no change to any decision once
confirmed (later provider episodes are added only by the separate reviewed
extension), no bulk or cross-title merging, no movies, no provider-order playback
or renumbering. History export still labels episodes with native season/number
next to the TMDB id; consumers must not read those numbers as TMDB aired order.
Production-browser checks use synthetic loopback TMDB and local public artwork. Real TMDB and physical TV acceptance remain unverified.

## Verification

`tests/metadata-attachment.test.ts` (9 Node tests, production handler, on-disk
SQLite, loopback synthetic TMDB): write-nothing facts/review, exact attachment
with protected-table/hash and file-byte preservation, refresh/season
loading/background acquisition/restart, explicit history-import choices, stale
native/provider/title/source/configuration/expiry/digest refusals, one-to-one
and ownership refusals, immutability, rights/profile/age changes during
provider and body waits and at confirmation, replay with current state.
`tests/metadata-attachment-web.test.tsx` (5 web tests): no preselection,
write-nothing loading/choosing, focus and cancel, confirm, discarded late
provider answer, failed preview, stale refusal and lost-reply retry.

Root regression checks cover a real provider reorder through production history preview/commit, refusal to apply an unreviewed item, correct explicit choice and reuse. Web checks bound choices across provider/native search and pagination, including the supported 1500-provider/1500-native limit, and preserve one-to-one decisions across hidden pages.
