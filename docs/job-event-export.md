# Job-event timeline export

A native administrator can download the stored event timeline of background jobs from **Manage requests → Keep things moving** as one private JSON file. The file follows the jobs list's current **Job type** and **Job status** filters. It is a structured state timeline: identifiers, enums, counts and times. Free-text diagnostics (event and job messages) stay in the jobs list and are never exported.

The export is read-only. It never creates tables or indexes, materializes rows, queues, retries or cancels jobs, prunes events or changes the job event retention policy. It is **not a backup**: Lantern cannot import or restore it, and events that [job event retention](job-retention.md) already removed are gone and are not in it.

## Modules

- `src/server/job-event-export.ts`: `parseJobEventExportQuery` (strict filters), `buildJobEventExport` (snapshot, authority and projection), `serializeJobEventExport` (byte limit) and the `routeJobEventExport` HTTP adapter.
- `src/lib/job-event-export.ts`: format types, enums, limits, `JOB_EVENT_EXPORT_PATH`, `JOB_EVENT_EXPORT_FILENAME`, `jobEventExportPath` and the client-side `isJobEventExport` check.
- `src/components/job-event-export.tsx`: `JobEventExportButton`, mounted in `src/components/automation.tsx` under the job filters with the current `kind`/`state`, keyed by profile.

## Endpoint

`GET /api/manage/job-event-export[?kind=…][&state=…]`

- `kind`: `acquire`, `library` or `iptv`. `state`: `queued`, `running`, `waiting`, `retry`, `review`, `completed`, `failed` or `cancelled`. An empty value means all, as on the dashboard. `state` filters each job's **current** state, never the kind of its past events.
- Any other parameter, a repeated parameter or any other value is refused with 400. There are no date, cursor, limit, format or profile parameters. The parent's `profile` parameter and `X-Lantern-Profile` header only confirm the active profile: a mismatch returns 409 before the adapter runs, and a matching `profile` parameter is still an unknown parameter (400).

| Case                                                                      | Status |
| ------------------------------------------------------------------------- | ------ |
| Complete export                                                           | 200    |
| Invalid, unknown or repeated query parameter                              | 400    |
| No session / no profile chosen                                            | 401    |
| Demo household (always, even where demo administration is allowed)        | 403    |
| Not a household manager on a server-administrator account                 | 403    |
| Profile or account disabled, or no longer on this device                  | 403    |
| Active profile switched, or its effective age limit changed               | 409    |
| Over a documented maximum (readable guidance, nothing is sent)            | 413    |
| Rate limit (6 per device per minute, all methods)                         | 429    |
| A stored job or event value that cannot be exported safely (generic text) | 500    |
| Any method other than `GET`                                               | 404    |

Response headers: `Content-Type: application/json; charset=utf-8`, `Content-Disposition: attachment; filename="lantern-job-event-timeline.json"` (constant), `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff` and `Content-Length`. Errors use the normal JSON error body and carry no attachment header.

### HTTP integration

`src/server/http.ts` mounts the adapter next to the other native-admin `manage/*` routes, after `manage/job-event-retention` and before `manage/automation`:

```ts
import { routeJobEventExport } from './job-event-export.ts'

if (path === 'manage/job-event-export') {
  rateLimit(`job-event-export:${device}`, 6)
  const result = routeJobEventExport({
    store,
    current,
    fresh: checkedProfile,
    method,
    path,
    query: url.searchParams,
  })
  if (result) return result
}
```

The adapter returns a finished `Response` (it sets attachment headers) and throws `HttpError` for the normal JSON error path. No startup, option, environment or Docker change is needed.

## Authority, snapshot and scope

- `current` must be a native household manager on a server-administrator account, and never the demo household (`requireManager(…, admin)` plus an explicit demo refusal). This is checked before the query is parsed.
- The build opens one SQLite read transaction (`BEGIN DEFERRED`, always rolled back). Its first read is `fresh()` (the parent's `checkedProfile`), and the administrator check is repeated on that fresh profile inside the same snapshot. A profile switch, a different household or a changed effective age limit fails with 409; demotion (profile or account) or disabling fails with 403. The whole route is synchronous after that, so there is no later await to recheck around, and the reply is built from that snapshot only.
- Rows another connection inserts, deletes, prunes (including a running job event retention pass) or updates after the snapshot starts are not in this file and appear in the next. Tests commit such changes from a second connection in the middle of the read and require a byte-identical result.
- Visibility is applied in SQL before any count or limit, exactly as the jobs list shows jobs: the kind and current-state filters, then a title-bound job is included only when its title still exists and is within the profile's effective age limit (`age_rating <= limit`; unrated titles are hidden when a limit is set). Library and guide refresh jobs have no title and are always included for administrators.

## Limits

- At most 20,000 jobs (`JOB_EVENT_EXPORT_MAX_JOBS`), 50,000 events (`JOB_EVENT_EXPORT_MAX_EVENTS`) and 32 MiB serialized (`JOB_EVENT_EXPORT_MAX_BYTES`). Counts are checked before rows are read, and the size before anything is sent.
- Over a maximum the whole request fails with 413, for example: “These filters match 50,001 events, more than the 50,000 this server exports in one file. Nothing was downloaded. Choose a job type or status to export fewer.” There is never a partial or truncated file; `complete` is always `true` in a file that was sent.

## Format (`lantern.job-event-timeline`, schema version 1)

```jsonc
{
  "format": "lantern.job-event-timeline",
  "schemaVersion": 1,
  "exportedAt": "2026-11-08T12:00:00.000Z", // when the file was made; not a job time
  "complete": true,
  "backup": false,
  "scope": {
    "filters": { "kind": "acquire", "currentState": null },
    "ageLimit": null, // the exporting profile's effective limit
    "included": ["…"],
    "excluded": ["…"],
  },
  "units": { "timestamps": "UTC ISO 8601", "attempts": "count" },
  "order": { "jobs": "currentStateUpdatedAt DESC, id DESC", "events": "at ASC, id ASC" },
  "counts": { "jobs": 1, "events": 2 },
  "jobs": [
    {
      "id": "<32 hex>",
      "kind": "acquire", // acquire | library | iptv
      "titleId": "<Lantern title id>", // null for library and guide refresh
      "currentState": "review", // the job's state NOW, not a past event
      "currentStateUpdatedAt": "2026-11-08T11:59:00.000Z",
      "nextCheckAt": null, // only while queued, waiting or retrying
      "attempts": 4,
      "eventCount": 2,
    },
  ],
  "events": [
    {
      "id": "<32 hex>",
      "jobId": "<32 hex>",
      "eventKind": "started",
      "at": "2026-11-08T11:58:00.000Z",
    },
    {
      "id": "<32 hex>",
      "jobId": "<32 hex>",
      "eventKind": "review",
      "at": "2026-11-08T11:59:00.000Z",
    },
  ],
}
```

- `eventKind` is what the scheduler recorded at `at`: `started`, `recovered` (an expired lease was recovered), `retry` (an administrator chose Retry now), or the state a run finished in (`queued`, `waiting`, `review`, `completed`, `failed`, `cancelled`). It is not the job's current state, which is `jobs[].currentState`.
- `events` holds every stored event of the listed jobs, oldest first. Events with the same time are ordered by event id, which is deterministic but not necessarily the order they were written. The jobs list's ten-events-per-job display is not applied.
- `currentStateUpdatedAt` and `nextCheckAt` are null when the stored value is the column default (never written). No times, counts or history are invented beyond `exportedAt`.

## Privacy

Exported: opaque job and event identifiers, job kind, the opaque Lantern title id of acquisition jobs the profile can see, current state, attempt count, current-state and next-check times, event kind and time.

Never exported: event and job messages; job targets, `data` payloads and signatures; download, release, torrent or hash details; provider and downloader addresses; worker leases and owners; the administrator or profile behind an event (`actor_id`); account, profile, household, device or session data; title names and metadata; file names and paths; and anyone's viewing history.

Every emitted value is validated: identifiers against Lantern's opaque id patterns, kinds and states against the enums above, attempts as non-negative integers and times as integer milliseconds within the representable range. If a stored row in scope does not fit (for example a legacy or hand-edited value), the whole export fails with a generic 500 (“A stored background job or event could not be read safely, so nothing was downloaded. …”) that never repeats the value. A filter that leaves that row out still exports.

## Web client

The **Export job-event timeline** button sits under the job filters. It fetches only on an explicit click and states the current filter scope, that messages stay in the jobs list, that removed events cannot be exported and that the file is not a backup.

- While preparing, the button is busy and disabled. On a complete reply it creates a temporary Blob URL and a hidden download link, clicks it, removes the link and revokes the URL shortly after (or on unmount). It reports the event and job counts that were actually downloaded.
- A refusal (403, 409, 413, 429, 500) or a lost reply shows a readable error and saves nothing; the button offers **Try exporting the job-event timeline again**. There are no automatic retries or downloads.
- The click captures the profile and filters. A reply that arrives after either changed, or after the view closed, is discarded; a result shown for other filters is cleared. Switching away and back through cached filters never revives an earlier request or its busy/result state. The control is keyed by profile.
- The public demo sees the existing native-administrator notice and no export control.

## Verification

- `tests/job-event-export.test.ts` (Node, real SQLite, production `handleRequest`): headers, completeness and order with more than 300 equal-time events, every kind × state filter against the jobs list for an unrestricted and an age-limited administrator, account age limits and missing titles, strict query, demo/role/household/profile isolation, authority changes committed by a second connection mid-export, competing inserts/deletes/retention pass on a second connection (byte-identical snapshot), no writes or schema changes, count/job/size limits including the real 50,000 default, malformed rows never echoed, and the rate limit.
- `tests/job-event-export-web.test.tsx` (Bun, real `AppProvider` and `AutomationPanel`, transport and downloads captured): explicit click only, busy state, actual Blob contents and filename, link removal and URL revocation, discarded late replies after filter change, profile switch and unmount, size refusal, lost reply, rate-limit refusal and click-only retry.

Independent production-browser acceptance used synthetic data and preserved five actual downloaded JSON files: full, filtered, age-limited, empty and repaired-retry scopes. All ten Node and three web tests passed independently; no verified reachable defect was found. Saved files passed completeness, ordering, tie, count and privacy checks. The malformed-row intervention produced a generic 500 without a download, and the explicit retry succeeded after repair. All 384 events, six jobs, three viewing rows and media/state stayed unchanged, with retention off. The owned tab and exact environment were removed. Reports and downloaded evidence are in `job-event-export-independent-qa.md` and `job-event-export-independent-evidence/` under `/path/to/reports/`.
