# Job event retention

Native administrators can opt in to trimming the **event log** of finished background
jobs (the "Job history" lines under each job in Manage requests → Keep things moving).
It is **off by default**, and nothing is removed until an administrator reviews and
confirms a policy.

## What is and is not removed

Only rows in `background_events` can be removed, and only when **all** of these hold at
deletion time:

- the job is `completed`, `failed` or `cancelled`;
- the job has no unexpired lease (`lease_until` is not in the future);
- the event is strictly older than the policy's UTC cutoff (`now − retentionDays`); an
  event exactly at the cutoff is kept;
- the event is outside the job's latest `keepPerJob` events. Latest is ordered by time
  newest first. When events share a timestamp, an event is kept if it is among the
  latest under _either_ tie-break (event id, or insertion order as used by the job list),
  so the history the app shows is always retained.

Everything else is always kept:

- every `background_jobs` row, including its state, message, attempts, signature, data
  payload association, schedule and lease. Job rows are live scheduler and
  deduplication state (`UNIQUE(kind,target)`); deleting them could resubmit work, so
  this feature never touches them;
- every event of `queued`, `running`, `waiting`, `retry` or `review` jobs;
- downloads and acquisition state, worker leases, automation settings, audit and
  identity events, requests, recordings, notifications, and personal viewing history.

Deleted events cannot be recovered except from a [backup](operations.md).

## Policy

| Setting         | Range  | Default |
| --------------- | ------ | ------- |
| `retentionDays` | 7–3650 | 90      |
| `keepPerJob`    | 10–100 | 10      |

The policy is ongoing: after confirmation, background passes keep removing events as
they age past the cutoff until retention is turned off.

## Workflow

The control sits in the native-administrator automation panel ("Job event retention").

1. **Review.** The administrator enters the settings and chooses _Review retention_
   (or _Review change_). The server records an expiring review (10 minutes) bound to the
   current profile, household and policy revision, and returns truthful counts as of
   that moment: events stored, events that would be removed now and from how many jobs,
   and events kept because their job is active/leased, newer than the cutoff, or among
   each job's latest. It also explains the bounded passes. Only this review row is
   written; no policy changes and nothing is deleted.
2. **Confirm.** The dialog states the permanent, automatic consequence and requires an
   explicit acknowledgement. Confirming applies the reviewed proposal exactly. Success is
   shown only after the server acknowledges.
3. **Turn off.** Any native administrator can turn retention off. It deletes nothing and
   repeating it is harmless.

Stale reviews are refused with `409`: expired, superseded by the same profile's newer
review, a mismatched digest, or a policy revision changed by another administrator or
by a pause. The UI closes the dialog, keeps the draft values and reloads the status.

If a confirmation's reply is lost (network failure or a server error), the UI says the
outcome is unknown and offers _Confirm this review again_, which resends the identical
review id and digest, and _Reload status_. The server applies a review at most once; a
repeated confirmation returns `replayed: true` with the current status. The UI
reports that returned state (or a newer successful refresh), including off or
paused; replay never re-enables a policy another administrator changed. Confirmed
reviews remain answerable for a day. The UI never silently retries or substitutes a
different proposal. Cancel, the close button and Escape cannot dismiss an
unconfirmed outcome; the same review remains available for exact retry or reload. Turning off has the same unknown-outcome handling.

## HTTP API

All routes require a fresh native administrator of the active profile (the public demo
household is always refused). The profile is rechecked after the body is read and again
inside the write transaction. Writes are limited to 20 per device per minute. Bodies are
strict JSON (unknown fields are rejected) up to 16 KiB.

| Method | Path                                                   | Body                                              |
| ------ | ------------------------------------------------------ | ------------------------------------------------- |
| GET    | `/api/manage/job-event-retention`                      | —                                                 |
| POST   | `/api/manage/job-event-retention/previews`             | `{ retentionDays, keepPerJob, expectedRevision }` |
| POST   | `/api/manage/job-event-retention/previews/:id/confirm` | `{ digest, acknowledge: true }`                   |
| POST   | `/api/manage/job-event-retention/disable`              | `{}`                                              |

Status reports the policy state (`off`, `on`, `paused`), settings, revision, who
confirmed it, the last pass (time, events removed, outcome `complete`/`more`/`paused`,
cutoff), the running total removed, and current event/job counts. Responses never
include event or job messages, titles, filesystem paths, provider addresses or
credentials. Types live in `src/lib/job-retention.ts`.

## Background passes

`startBackgroundJobs` starts one retention worker per store. While the policy is off a
pass only reads the policy row. Once on, a pass runs about every 60 minutes, or every
minute while a full batch was removed, and the first pass is scheduled right after
confirmation. Each pass:

- runs serially within the process and as one SQLite `BEGIN IMMEDIATE` transaction, so
  it is safe against other connections;
- rereads the policy and rechecks that the confirming administrator's profile and
  household are still enabled, a manager and an administrator. If not, the policy is
  **paused** (turned off with an explanation and a new revision) and nothing is
  removed. Regaining rights does not resume it; an administrator must review and
  confirm again;
- rechecks job states, leases and each job's latest events in the deleting statement,
  so a job revived, re-leased or given new events by another connection is protected;
- removes at most 500 events, oldest first.

Passes never change the policy revision, so a pending review stays valid while passes
run. Measured on a synthetic 200,000-event table, a backlog pass held the write lock for
about 0.3–0.4 s and a steady-state pass about 5 ms. An index on
`background_events(job_id,at,id)` and two side tables (`job_event_retention`,
`job_event_retention_previews`) are created lazily at startup or first use; existing
tables and rows are not recreated or rewritten.

## Backup and restore

Backups copy the whole SQLite database, so the policy and reviews are included.
`bun run ops restore` (`src/server/operations.ts`, a standalone CLI that does not
import this module) turns retention **off** with the message "Restored from backup;
review and confirm job event retention again." and clears pending reviews. This matters
because restore also cancels unfinished jobs, which would otherwise make their events
eligible. The statements are repeated inline from `disableRestoredJobEventRetention`
in `src/server/job-retention.ts`, and a test keeps both identical. Backups made before
this feature restore unchanged.

## Verification

- `tests/job-retention.test.ts`: off by default, no deletion or policy write on review,
  strict validation and authority, cutoff boundaries and tie ordering, active, review,
  retry and leased jobs, unchanged job rows/deduplication/idle reconciliation and all
  unrelated tables, bounded passes across a restart, cross-connection revival, leasing
  and policy changes, review expiry/supersession/digest/revision/replay, demoted or
  disabled administrators, turn-off, the worker, and backup/restore.
- `tests/job-retention-http.test.ts`: production `handleRequest` routes, strict bodies,
  no leaks, idempotent confirmation, slow-body profile switch, demotion and household
  disablement, and rate limits.
- `tests/job-retention-web.test.tsx` (Bun): the automation panel's review dialog, a lost
  confirmation reply retried exactly once, turn-off, and a stale review refused with the
  draft kept.

Independent production-browser and packaged-restore checks used only disposable synthetic data. Exactly 53 eligible events were removed while 130 events, eight jobs, three viewing-history rows and protected media/state were retained. Preview/Cancel, explicit confirmation, disable, expired-review refusal and restricted-profile controls passed. The browser bundle predates the final replay-notification fix; current component/handler tests cover replay after disabling, replacement or pause. The environment and owned tab were removed. See `job-retention-independent-qa.md` and `job-retention-review-resolution.md` under `/path/to/reports/`. No real job history was used.
