# Viewing-history import

Lantern can import the **current per-user state** that Jellyfin keeps as `UserData`: resume position, the played flag, play count, last-played time and the favourite flag. The import works from a file. Lantern never contacts Jellyfin, never handles Jellyfin credentials, and never reads source media or paths.

Code: `src/server/history-import.ts` (server), `src/lib/history-import.ts` (shared types and limits), `src/components/history-import.tsx` (Settings UI). Tests: `tests/history-import.test.ts`, `tests/history-import-http.test.ts`, `tests/history-import-web.test.tsx`.

## What this is and is not

- Jellyfin stores a **snapshot** of each item's state, not an event log. Lantern imports that snapshot. It is **not** a full historical record: individual past plays, dates of earlier plays, watch durations and per-device sessions do not exist in the source and are not created.
- Imports **never create `viewing_sessions`**. The Activity page's "Recent viewing" list therefore keeps showing only activity recorded by Lantern. Imported entries are listed in Settings → Imported viewing history.
- `PlayCount` is stored as provenance only. It is never turned into sessions or durations.
- Missing user data means _unknown_, never _unwatched_. Items with no played flag, no resume position and no favourite are ignored. A source `Played=false` never resets Lantern state, and `IsFavorite=false` never removes a Lantern favourite.

## Accepted upload formats

The upload body is `POST /api/history-import/previews` with `{ "sourceUser": string(1–100), "snapshot": <one of the following> }`. Size limit: 4 MiB (UTF-8, streamed and enforced while reading). Item limit: 5000.

Any key anywhere in the file that matches `*token`, `password`, `passwd`, `secret`, `api_key`/`apikey`, `authorization`, `cookie` or `X-Emby-*`/`X-MediaBrowser-*` rejects the whole upload. This keeps authentication responses (`AuthenticationResult` with `AccessToken`) and similar data out.

### 1. Jellyfin items page (as exported)

This is the JSON returned by Jellyfin's user-scoped items endpoint for the user who is exporting. Example query (user data is included by default):

```
GET /Users/{userId}/Items?Recursive=true&IncludeItemTypes=Movie,Series,Episode&Fields=ProviderIds&EnableImages=false&StartIndex=0&Limit=5000
```

Shape: `{ "Items": BaseItemDto[], "TotalRecordCount": number }`. Fields Lantern reads:

| Item field                                                                              | Use                                               |
| --------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `Id`, `Type` (`Movie`/`Series`/`Episode`)                                               | Source item identity (required for every item)    |
| `ServerId`                                                                              | Source server identity (all items must share one) |
| `ProviderIds.Tmdb` / `Imdb` / `Tvdb`                                                    | Stable identity (see matching)                    |
| `SeriesId` → the `Series` item in the upload                                            | An episode's series identity, `DisplayOrder`      |
| `ParentIndexNumber`, `IndexNumber`, `IndexNumberEnd`                                    | Episode numbering as the source states it         |
| `RunTimeTicks`                                                                          | Runtime (10,000,000 ticks = 1 s)                  |
| `UserData.PlaybackPositionTicks`, `Played`, `PlayCount`, `IsFavorite`, `LastPlayedDate` | State                                             |

Every other field, including `Path`, `MediaSources`, `UserData.Key` and any user or profile ids, is discarded. These fields are never stored or echoed back. Other item types (seasons, music, collections) are ignored.

Episodes need their `Series` item **in the same upload**, because a Jellyfin episode carries no series provider ids. In the UI, choose several page files at once (for example a `IncludeItemTypes=Series` page plus a `Movie,Episode` page). The client merges their `Items` and sums `TotalRecordCount`. If `TotalRecordCount` is greater than the number of items uploaded, the preview is marked **partial**, and items on other pages are left unchanged.

### 2. Normalized snapshot `lantern.history-snapshot.v1`

All objects are strict, so unknown keys (for example `profileId`) reject the file.

```json
{
  "format": "lantern.history-snapshot.v1",
  "source": {
    "kind": "jellyfin",
    "server": "<opaque server id, 1–100>",
    "user": "<source user name, 1–100; must equal sourceUser>",
    "exportedAt": "2026-11-07T12:00:00Z"
  },
  "items": [
    {
      "key": "<stable source item id, 1–100>",
      "type": "movie | series | episode",
      "name": "optional display name",
      "providerIds": { "tmdb": "603", "imdb": "tt0133093", "tvdb": "…" },
      "series": { "name": "…", "providerIds": { "tmdb": "1399" }, "displayOrder": "aired" },
      "season": 1,
      "episode": 2,
      "episodeEnd": null,
      "runtimeTicks": 81600000000,
      "userData": {
        "played": true,
        "playCount": 1,
        "positionTicks": 0,
        "favorite": false,
        "lastPlayedAt": "2026-11-01T20:15:30.1234567Z"
      }
    }
  ]
}
```

`series` applies only to episodes. `season`, `episode`, `episodeEnd` and `runtimeTicks` may be `null` or omitted.

### Per-entry validation

A failing entry is marked **invalid**. It does not reject the whole file.

- Ticks must be safe non-negative integers no greater than 10 days. The position must not exceed the runtime by more than 1 s.
- `PlayCount` must be an integer from 0 to 1,000,000. Season and episode numbers must be integers from 0 to 10,000.
- Times must be ISO-8601 with an explicit zone; up to 7 fractional digits are allowed. `0001-01-01…` (.NET `MinValue`) means "never recorded" and is stored as unknown. Times before 1990, or later than the export time plus 5 minutes, are invalid. The export time is `exportedAt`, or the upload time for Jellyfin pages.
- If the same source `Id` appears twice with different values, that entry is invalid. Identical duplicates (from merged pages) are collapsed.

## Matching (identity only)

Names, years and paths are **never** used.

- **Movies / series:** matched by TMDB id (`title_metadata` or `titles.external_ids.tmdb`) or IMDb id (`external_ids.imdb`) of the same kind. The result is **ambiguous** if one id resolves to several titles or TMDB and IMDb disagree. It is **unmatched** if there is no id (TVDB-only exports say so), no title, or _any_ candidate is hidden by the profile's content limit. Hidden titles produce exactly the same message as missing ones.
- **Episodes** match automatically only when **all** of these hold:
  - the series matched by **TMDB** and has no reviewed local-series attachment;
  - the series `DisplayOrder` is empty, `aired` or `default`;
  - the season is 1 or higher;
  - there is no multi-episode range;
  - Lantern **already has** an episode with exactly that season/episode number.
    Otherwise the entry needs **review**: attached local series, IMDb-only series, DVD/absolute order, specials, missing numbers, multi-episode files, or an unloaded or missing season/episode. Lantern never creates episodes or renumbers them.
- **Review mapping:** for a review entry, the user explicitly picks an episode of the matched series. The server rejects episodes from other series. Mappings are saved per profile and source user, and reused on later imports. Choosing "Leave out" removes a saved mapping.
- Several source entries that target the same Lantern item are all **ambiguous**. None is picked.
- Episode favourites are **skipped** because Lantern favourites are per title. Series favourites import as title favourites.

Limitation: for an ordinary provider-numbered series without a reviewed attachment, when the series matched by TMDB in aired order, Lantern trusts the source's season/episode numbers. If a Jellyfin library names files in a different order than TMDB's aired order, this cannot be detected offline. The preview shows the Lantern `S/E · name` next to every match so it can be reviewed before confirming.

## Native state is preserved

For each matched progress entry:

| Lantern state for this profile/item                     | Result                                                    |
| ------------------------------------------------------- | --------------------------------------------------------- |
| none                                                    | **ready**                                                 |
| equal (same completion; position within 1 s)            | **already**                                               |
| written by an earlier import and untouched since        | ready if the source `lastPlayedAt` is newer, else already |
| anything else (native playback or manual watched state) | **conflict**, which keeps Lantern state                   |

A conflict is **overridable** only when the source `lastPlayedAt` is known and later than the Lantern row's `updated_at`. Replacing it needs an explicit per-entry choice (`overrides`). Unknown source times can never override.

Applied progress has these properties:

- Completed entries get `position = duration`, like _mark watched_. A resume position is clamped to the duration.
- `duration` is the source runtime, or else the present file's duration (or the movie title duration). A resume position with no known runtime is skipped.
- `activity_order = 0`, so imported state never outranks Lantern-recorded activity in Continue Watching.
- `updated_at` is the source's last-played time when known, otherwise the import time.
- Provenance (`history_import_entries`) always keeps `source_last_played_at` (nullable) and `imported_at` as separate values.

## Preview, review and commit

1. **Preview** (`POST /api/history-import/previews`): the server parses and normalizes the upload and stores it on the server, without source paths or raw ids. Source item keys are SHA-256 digests. The preview is computed against current Lantern state and bound to a SHA-256 **digest** of the full plan: entries, targets, values, decisions and binding.
   - A preview expires after **30 minutes**. Saving review choices extends this, up to 4 hours from creation.
   - Each profile has **one pending preview**; a new upload supersedes the previous one.
   - Each profile can create at most 60 previews per day.
2. **Review** (`POST …/previews/:id/decisions` with `{ digest, mappings: [{ref, episodeId|null}], overrides: [ref] }`): the posted digest must be current. The server validates the choices, recomputes the plan and returns a new digest. The body limit is 512 KiB.
3. **Commit** (`POST …/previews/:id/commit` with `{ digest, confirmBinding }`): this runs inside one `BEGIN IMMEDIATE` transaction.
   - It re-authenticates the active profile via `fresh()` after the body has been read.
   - It recomputes the plan and requires the identical digest. Changes to age limits, titles, native progress, mappings or binding all produce **409**: refresh and review again.
   - It applies all changes and writes provenance, the import record, mappings and the binding.
   - Any failure rolls everything back and leaves the preview pending, so the commit can be retried.
   - Committing an already committed preview with the same digest returns the original result with `duplicate: true` and writes nothing.
   - Re-importing the same snapshot reports **already**. Provenance is unique per `(profile, source user, source item, kind)`.
4. `GET …/previews/:id` re-evaluates the plan, `POST …/previews/:id/discard` deletes the preview, and `GET /api/history-import` returns the profile's links, pending preview, last 20 imports and last 50 visible imported records.

### Profile and source-user binding

- The target is always the **active authenticated profile** on the device (`X-Lantern-Profile` must match). No payload field can select a profile. To import for someone else, switch to their profile (PIN rules apply).
- A profile links to **one source user per source server**. The first commit needs explicit confirmation (`confirmBinding: true`, a checkbox in the UI). A preview for a different user on the same server shows `binding: "blocked"` and cannot be committed until the link is forgotten (`POST /api/history-import/sources/:ref/unlink`). Forgetting a link keeps imported state and provenance, but drops the reviewed mappings.
- The same source user may be linked by several profiles, for example a shared Jellyfin account. Each profile only ever sees its own links, previews, mappings and records. Previews owned by another profile return the same 404 as missing ones.
- Demo-household profiles cannot import.

## Storage

The tables are created by `ensureHistoryImportSchema` at startup and lazily on first use:

- `history_import_previews`: the normalized snapshot is cleared on commit, expiry or supersede. Uncommitted rows are pruned a day after expiry.
- `history_imports`: one row per commit, unique `preview_id`.
- `history_import_entries`: provenance.
- `history_import_bindings`
- `history_import_mappings`

## Wiring (done in `http.ts`)

The route is mounted after the `checkedProfile` definition: `routeHistoryImport({ store, current, fresh: checkedProfile, method, path, request })`. It receives the original `Request` and reads bodies itself with its own bounded streaming reader (4 MiB upload, 512 KiB decisions, 16 KiB others), because the common helper caps bodies at 16 KiB. Mutations are rate-limited to 30 per minute per device, and the normal `X-Lantern-Request`/origin checks apply. The UI section is mounted in Settings.

## Verification

```
node --experimental-strip-types --test tests/history-import.test.ts tests/history-import-http.test.ts
bun test --timeout 60000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/history-import-web.test.tsx
```

All fixtures are synthetic and offline. Acceptance against a real Jellyfin export is still a separate, manual step.

## Series with reviewed metadata attachment

A [reviewed provider attachment](metadata-attachment.md) preserves Lantern’s native episode order. Its provider coordinates are a snapshot of the attachment review, so an offline export cannot prove they still identify the same episodes after a provider order correction. Every previously unreviewed history item for such a series needs an explicit native-episode choice. The importer can reuse its own previously confirmed mapping for that exact source item; leaving an unreviewed item out writes no progress. The attachment alone never authorizes automatic episode history matching.

### Partial positions after a reviewed version upgrade

A title/episode that has a reviewed acquisition upgrade keeps source-specific
saved places. These upload formats identify the movie or episode, but do not
identify which file version the source position describes. Its partial position
is therefore shown as **skipped**, with the reason in the preview, rather than
assigned to the new default. Existing positions and import provenance are kept.
A promotion after preview changes the plan and refuses the old confirmation.

Title-level watched flags and favourites can still import; ordinary items keep
their existing behavior. A watched flag is not proof that a particular native
file version was decoded. Importing an exact per-file resume position would
need a separate source-bound version/timeline decision; that workflow is not
implemented by this guard.
