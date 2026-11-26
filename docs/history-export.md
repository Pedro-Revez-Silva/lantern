# Viewing-history export

A profile can download its own complete viewing history from Activity as one portable JSON file. The export is read-only. It never materializes events, inserts viewing sessions, overwrites progress, creates tables or calls external services.

## Modules

- `src/server/history-export.ts`: `buildHistoryExport` (snapshot and projection), `serializeHistoryExport` (byte limit) and the `routeHistoryExport` HTTP adapter.
- `src/lib/history-export.ts`: the format types, limits, `HISTORY_EXPORT_PATH`, `historyExportFilename` and the client-side `isHistoryExport` check.
- `src/components/history-export.tsx`: `HistoryExportButton`, mounted in `src/components/activity.tsx` under **Recent viewing**.

## Endpoint

`GET /api/history-export` returns the file for the device's active profile. It has no parameters. A profile, account or administrator cannot name another profile. The standard `profile` query parameter and the `X-Lantern-Profile` header only confirm the active profile, and a mismatch returns 409.

| Case                                                          | Status |
| ------------------------------------------------------------- | ------ |
| Complete export                                               | 200    |
| No session / no profile chosen                                | 401    |
| Demo household (`Demo profiles cannot export …`)              | 403    |
| Profile disabled or no longer on this device                  | 403    |
| Active profile, household or age limit changed during export  | 409    |
| Over a documented maximum (readable message, nothing is sent) | 413    |
| Any method other than `GET`                                   | 404    |

Response headers: `Content-Type: application/json; charset=utf-8`, `Content-Disposition: attachment; filename="lantern-viewing-history-YYYY-MM-DD.json"` (UTC export date, no profile name), `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff` and `Content-Length`.

### HTTP integration

`src/server/http.ts` mounts the adapter after the active-profile check and before the media-version adapter. It remains outside the `activity/*` adapter, which rejects unknown Activity paths. The wired block is:

```ts
import { routeHistoryExport } from './history-export.ts'

// Personal viewing-history export (owned by src/server/history-export.ts): read-only download.
if (path === 'history-export') {
  rateLimit(`history-export:${device}`, 6)
  const result = routeHistoryExport({ store, current, fresh: checkedProfile, method, path })
  if (result) return result
}
```

- `routeHistoryExport` returns a finished `Response` (not `{ status, body }`), because it sets its own attachment headers. Errors are thrown as `HttpError` for the normal JSON error path.
- Rate limit: 6 requests per device per minute (all methods). One export can read up to 100,000 rows, so this is lower than the `history-import` (30) and DVR rule (30) limits.
- Authentication, cookie/TV bearer sessions, the active-profile check and CORS for paired TVs are all the parent's existing behaviour. `GET` has no origin check, as for every other read. The response is private and never cached.
- `GET /api/history-export` does not collide with `GET /api/history` (exact match) or `history-import/*`.
- The production-handler test runs unconditionally. The web tests route every request through the real handler; the temporary integration shim and mount probe have been removed.

## Snapshot, scope and limits

- The adapter opens one SQLite read transaction (`BEGIN DEFERRED`, always rolled back). Its first read is `fresh()` (the parent's `checkedProfile`), so the profile check and every section come from the same snapshot. If the active profile, household or age limit differs from the one the request was authorized for, it fails with 409 instead of exporting a stale scope. Rows another connection commits after the snapshot starts are left out of this file and appear in the next.
- Ownership (`profile_id`) and the current age limit (`age_rating <= limit`, and unrated titles hidden when a limit is set) are applied in SQL before any limit. Age limits apply to imported records too.
- Maximums: 50,000 native entries (`HISTORY_EXPORT_MAX_EVENTS`), 50,000 imported records (`HISTORY_EXPORT_MAX_IMPORTED`) and 32 MiB serialized (`HISTORY_EXPORT_MAX_BYTES`). Counts are checked before rows are read, and the size before anything is sent. Over a maximum, the request fails with 413 and a readable message (“Your viewing history has 50,002 viewing entries, more than the 50,000 this server exports in one file. Nothing was downloaded. …”). There is no partial or truncated file, and `complete` is always `true` in a file that was sent.
- The legacy `GET /api/history` (100 rows) and the Activity pages are unchanged and not used.
- Ordering: `events` by `updatedAt DESC, id DESC` (the same keyset as Activity paging), so equal timestamps never skip or repeat rows. `importedRecords` by import time, newest first, with a unique internal tie-breaker. The same snapshot and export time give byte-identical output.

## Format (`lantern.viewing-history-export`, schema version 1)

```jsonc
{
  "format": "lantern.viewing-history-export",
  "schemaVersion": 1,
  "exportedAt": "2026-11-07T12:00:00.000Z", // when the file was made, not a viewing time
  "complete": true,
  "profile": { "name": "Owner" }, // the exporting profile only; no IDs
  "scope": { "ageLimit": null, "included": ["…"], "excluded": ["…"] },
  "units": { "positions": "seconds", "durations": "seconds", "timestamps": "UTC ISO 8601" },
  "counts": { "playbackSessions": 330, "manualChanges": 20, "importedRecords": 2 },
  "events": [
    {
      "id": "…", // the Lantern viewing-entry ID, stable across exports
      "source": "playback", // or "manual"
      "action": "played", // "played" | "marked-watched" | "marked-unwatched"
      "title": {
        "lanternId": "…",
        "name": "Family Film",
        "kind": "movie", // or "series"
        "year": 2001, // null when unknown
        "providerIds": { "tmdb": "100", "imdb": "tt0000100", "tvdb": null },
      },
      "episode": null, // series: { "lanternId", "season", "number", "name" }
      "completed": false,
      "reportedPositionSeconds": 1234.5, // null for manual changes
      "mediaDurationSeconds": 6000, // runtime of the media, null when unknown
      "startedAt": "2026-01-01T00:00:00.000Z",
      "updatedAt": "2026-01-01T00:00:00.000Z",
    },
  ],
  "importedRecords": [
    {
      "title": { "…": "…" },
      "episode": null,
      "completed": true,
      "sourcePositionSeconds": 0,
      "mediaDurationSeconds": 6000,
      "sourcePlayCount": 3,
      "sourceLastPlayedAt": "2024-03-04T05:06:07.000Z", // the source's own time, or null
      "importedAt": "2026-11-07T12:00:00.000Z", // when Lantern imported it
    },
  ],
}
```

### What each section means

- **`events`, `source: "playback"`**: a playback session Lantern recorded. `reportedPositionSeconds` is the last position the player reported. It is not time spent watching. The export contains no measured watch durations.
- **`events`, `source: "manual"`**: the profile chose Mark watched or Mark unwatched. Lantern stores the runtime or 0 as the position of such a row, which is not a playback position, so `reportedPositionSeconds` is `null`.
- **`importedRecords`**: one current record per imported source item (the latest import of that item), from `history_import_entries` with `kind = 'progress'`. It is provenance. It says what the other server reported at import time, not what happened in Lantern, and the item's current state in Lantern may differ. Imported state is never turned into `events`, sessions or durations. `sourceLastPlayedAt` stays `null` when the source gave none. It is never filled from the import time.
- Provider IDs come from the title's stored identities (`external_ids`, and the TMDB metadata link). They are validated (`tmdb`/`tvdb` numeric, `imdb` `tt…`) and are `null` otherwise. Unknown years, runtimes, episode details and unrecognisable stored timestamps are `null`. Nothing is invented.
- A series entry whose episode was later removed keeps its `lanternId` with `season`, `number` and `name` set to `null`.

### Never included

Other profiles' rows, names or IDs. The profile, account and device IDs, device tokens, session keys, credential hashes, passwords, tokens and secrets. File paths and filenames. Source server/user names, source keys, source item identifiers, import labels, bindings, previews, mappings and raw source payloads. Favourites (imported or native), requests, reports, notifications and recordings. Current resume positions (`progress`) as separate records. The export is built by explicit projection, not by serializing rows.

It is not an import format: `history-import` does not accept it. It contains no Jellyfin user IDs.

## Client behaviour

- **Download viewing history** sits under Recent viewing with a short note on scope: native sessions, watched/unwatched changes and imported history, each labelled; positions are not watch time; other profiles and titles outside the age limit are left out.
- Nothing is requested on render. A click requests the file through `app.request` (the normal profile header and access recovery), checks `isHistoryExport` (format, version, `complete`, counts), then saves it through a temporary Blob URL and a hidden `download` link. The link is removed at once and the URL is revoked a second later, or when the view unmounts.
- While busy, the button is disabled with `aria-busy` and the polite status reads “Preparing your viewing history…”. Afterwards it reports the counts. An error appears as an alert (“Your viewing history could not be downloaded. …”), and the button reads **Try downloading viewing history again**.
- A response that arrives after a profile switch, or after Activity closed, is discarded. `ActivityContent` is keyed by profile, and the component also tracks a run counter and the profile ID. The server rejects a stale profile header with 409.
- Load older, the pinned report, the Shell badge and per-profile list isolation are unchanged. Exporting does not touch any query.

## Tests

- `tests/history-export.test.ts` (Node, real SQLite, real `saveProgress`/`setWatched` and the real import preview/commit): 330 equal-timestamp playback rows plus 20 manual ones against the 100-row legacy cap, no duplicates, exact own set and stable order, byte-identical repeats; child age limit with 300 hidden rows, administrator owner limited to own rows, a limit change taking effect; playback vs manual labels and positions, imported records separate with source time vs import time and null missing dates, the age limit on imported records, and absent forbidden values and field names (source user/server, item keys, session keys, file path, password hash, username, device token, IDs); read-only (`total_changes()`, all table counts, progress and sessions unchanged, import tables not created); 413 at limit+1 for events, imported records and bytes, exact limit allowed, no open transaction left; demo 403, POST 404, other paths `null`; device profile switch, `checkedProfile` mismatch, age-limit change and profile disable during the export; a second connection inserting during the snapshot; response headers. The production-handler test runs unconditionally and covers 401, `?profile=`/header mismatch 409, rejected POST and attachment headers.
- `tests/history-export-web.test.tsx` (Bun, happy-dom, real AppProvider, router, Activity page and `handleRequest`): no request before the click, busy state, the saved file is complete beyond the first page, filename, link removal and URL revocation, Load older unaffected; an owner download held in flight across a switch to Child is never saved, then the child's own export obeys its age limit; 50,002 rows give a readable error, no file and a retry label.

## Limitations

- One file per request, built in memory up to 32 MiB (the JSON text is about twice that while it is made). Larger histories fail with guidance rather than being split or streamed.
- The client re-serializes the parsed JSON (indented) for saving, so the saved bytes differ from the response bytes but the content is identical.
- Imported favourites, current per-item progress and native favourites are not exported.
- An independent production browser saved and inspected an actual 39,534-byte file with 65 synthetic playback sessions and one manual change, beyond the first 50-entry page. It contained no other profile’s events and changed no history/progress. Physical Samsung and use by another application remain untested.
