# Recording media hide and recovery

Reviewed, reversible hiding of finished recordings' media. Hiding is
**metadata only**. No recording file moves, no recording file is deleted, and
no recording history is removed. This slice does **not** implement purge,
retention or orphan reconciliation. Those actions do not exist yet and cannot
be enabled.

Code: `src/server/recording-lifecycle.ts` (schema, policy, reviews, confirms),
`src/server/recording-lifecycle-http.ts` (router), `src/lib/recording-lifecycle.ts`
(DTOs and text), `src/components/recording-lifecycle.tsx` (web) and
`clients/tizen/recording-lifecycle.ts` (Samsung). Reading media state and
backup references stays in `src/server/recording-media.ts`; see
[recording-media-backups.md](recording-media-backups.md).

## Who and when

- **Off by default.** There is no environment switch. Before the first review,
  no schema exists and startup does nothing.
- **Unrestricted native server administrators only.** That means an active
  manager profile of an active administrator account with no age limit, and
  never the demo household. Everyone else gets the same refusal before any
  request body is read, and no names or counts leak.
- The recording policy is **separate from library recovery**. A recording-only
  install needs no media library and no library quarantine.
- **Turning it on** is an expiring review (10 minutes), bound to the actor and
  account, with a digest and an acknowledgement. Confirming saves the decision
  first (`draining`). It then switches this process to strict recording-viewer
  admission (`requireRecordingViewerLeases`) and drains known local older
  readers. The policy becomes `active` only when that drain has actually
  finished. The confirm reply waits at most about 2 seconds, and a reply that
  stops waiting is never treated as closure. Hides wait until the drain ends.
  Other processes that share the database apply their own strict admission
  when they first read or act on the policy. At startup, a saved `active` or
  `draining` policy reapplies strict admission before any media opens.
- **Pausing.** The policy pauses if the administrator who turned it on is
  demoted, disabled, gets an age limit or loses the manager role. The check
  runs on the next policy read or action, not on a timer. A paused policy
  never resumes by itself; it needs a new review. Hides are refused while the
  policy is off, paused or draining.
- **Turning off or pausing** stops new hides only. Hidden recordings stay
  hidden. Strict admission for older players stays on in this process until
  the server restarts, and the UI says so.
- **Recovery stays available while the policy is off or paused.** It only makes
  media available again, still needs its own expiring review, and still holds
  a positive claim. When a process is not in strict mode, older players hold
  an archive-wide fence, so recovery can be refused as "in use" until they
  stop.

## Hide (1–8 exact recordings per review)

The client names exact server-issued recording ids and their current media
revisions. Nothing is preselected, and paths, asset hashes and claim owners are
never accepted. A recording can be hidden only if all of these hold:

- recording storage is configured;
- the recording is in a terminal state with no capture lease, and its
  recording window has ended;
- it has captured media on every track;
- it is currently available;
- no queued, running or retrying trim uses it as source or copy;
- no permanent keep applies (`recordingPermanentlyKept`), whether set
  directly, through trim ancestry, or through a native title or episode keep;
- no conflicting media claim exists.

The last check covers tracked viewers, both active and paused (heartbeats
renew the viewer), and the archive-wide fence of untracked older players. It
also covers captures, trims and claims from other processes, including
expired claims and untagged legacy recording claims. Their expiry never proves
that I/O ended; old or missing progress never counts as inactivity.

This feature's own hide/recovery reservations are an explicit metadata-only
exception: they own no file, read or process. Their exact id, owner and complete
recording scopes are recorded atomically at acquisition. Successful decisions
release the reservation inside the same SQLite transaction as the availability
change. A release failure rolls that change back. After a failed or crashed
attempt, a later management read or retry can retire only an expired reservation
whose owner and full scopes still match that immutable metadata-only evidence.
Foreign, changed, untagged and filesystem owners remain protected. Backup keeps
the evidence; restore's existing claim reset drops old active reservations.

Confirming (`acknowledge: true` plus the digest) runs these checks again three
times: after the request body is read, under the write lock inside
`acquireMediaClaim(…'lifecycle', recordingMediaScope(id)…)` with
`beforeAcquire`, and at commit after `claim.check()`. Each pass checks rights,
policy, expiry and evidence. The evidence is the recording row, its fragment
count and last fragment, the relevant keep rows, and the storage root and
archive identity. While the lifecycle claim is held, viewer opens, captures
and trims of that recording are refused. After commit,
`dvr_recording_media.state='hidden'`, and these refuse the recording:

- every media URL (master, track, shared, init and key assets, GET and HEAD);
- new viewer opens;
- trims (guard in `trimProblem`);
- retries (guard in `changeRecording`).

Hidden media still counts as an archive reference, so shared payload, init and
key assets stay required for other recordings and for backups.

Hide and recovery never write `dvr_recordings`, tracks, fragments, events,
trim jobs or links, progress, viewing or catalogue rows. Receipts are
append-only: `recording_lifecycle_operations`, `…_operation_items` and
`…_audit` have triggers that refuse UPDATE and DELETE.

## Recovery

A recovery review names the hide operation and 1–8 recordings that are
currently hidden **by that operation, at that revision**. It never overwrites
a later hide, recovery, purge or another operation's projection. Recovery sets
`available` and changes nothing else, so saved positions and history are
exactly as before. A keep added while a recording was hidden does not block
recovery, and a keep is never consent to delete. Recovery never restarts a
capture or a trim. A recovery whose rights, storage, keep fingerprint,
evidence, operation or revision changed is refused, and nothing is written
apart from claim bookkeeping.

## Replays and unknown outcomes

Confirming the same review again returns the stored receipt with
`replayed: true`. Each item in the receipt shows its current actual state and
`superseded` when a later decision changed it, and nothing is applied twice.
Two identical concurrent confirms apply once.

On the web, the section sits next to the detail that refreshes every 5
seconds, not inside it. An unconfirmed result keeps its exact review for this
tab and profile even if the page unmounts. Close, Escape and the backdrop
cannot dismiss it. The page offers only the same confirmation or a reload.
Remote Back is blocked and an explicit Leave is offered. Late replies after
navigation, unmount or a profile change are ignored. Every review shows the
safe choice ("Keep media available", "Keep media hidden" or "Keep current
setting") first and focused, and confirming needs an acknowledgement.

Samsung (post-freeze source, validated only in a simulated TV with no
physical-TV acceptance; see
[recording-retention-samsung.md](recording-retention-samsung.md)) records each
confirmation in the TV key manager before sending it, so an unknown outcome
survives leaving, profile switches and app reloads. It also offers the reviewed
policy on/off from Recording schedule › Recording media management. Receipts
must name the exact review (`reviewId`, `digest`). Lifecycle unknowns settle
only through the identical explicit retry.

The web detail page's own player is a real tracked viewer, so it blocks
hiding. "Stop this page's player to review hiding" stops only that player
locally, then reads the status again. The server still decides from the
actual owners.

## HTTP

The router is mounted at `/api/manage/recording-lifecycle/`. Reads and writes
have separate rate limits (120 and 20 per minute per device). Query
parameters are refused, and responses are `private, no-store` with
`nosniff`. Request bodies are strict UTF-8 JSON of at most 16 KiB, measured
while streaming rather than trusted from `Content-Length`.

| Method | Path                             | Body                                                 |
| ------ | -------------------------------- | ---------------------------------------------------- |
| GET    | `status`                         | —                                                    |
| GET    | `recordings/<id>`                | —                                                    |
| GET    | `operations/<id>`                | —                                                    |
| POST   | `policy-previews`                | `{action:'enable'\|'disable', expectedRevision}`     |
| POST   | `policy-previews/<id>/confirm`   | `{digest, acknowledge:true}`                         |
| POST   | `hide-previews`                  | `{items:[{id, revision}] (1–8), note?}`              |
| POST   | `hide-previews/<id>/confirm`     | `{digest, acknowledge:true}`                         |
| POST   | `recovery-previews`              | `{operationId, items:[{id, revision}] (1–8), note?}` |
| POST   | `recovery-previews/<id>/confirm` | `{digest, acknowledge:true}`                         |

## Schema, backup and restore

The schema is created only by the first policy review. If a
`dvr_recording_media` table already exists without the `operation_id`,
`revision` and `updated_at` columns, the review refuses with 503 and changes
nothing. Readers keep the contract in `recording-media.ts`: a missing row
means available, and only `purged` drops references.

Backups use v2 whenever any recording is hidden, and every hidden byte is
kept (see recording-media-backups.md). Restore
(`RECORDING_LIFECYCLE_RESTORE_SQL`, repeated inline in `operations.ts`) does
the following:

- turns the policy off and records a `restored` event;
- removes unconfirmed policy and hide/recovery reviews;
- clears media claims;
- keeps hidden state, receipts and evidence.

## Limits and next dependencies

- No purge, retention or orphan action exists. A future purge must:
  - use its own reviewed operation and keep the history rows;
  - compute exclusive assets against the effective references;
  - serialize with `RecordingStorage.writes` and pinned hashes;
  - journal before any filesystem effect;
  - extend the storage layout and backup v2.

  It must never overwrite this feature's projections without matching
  operation and revision checks.

- Pause is detected lazily, and draining is per process. Another process
  becomes strict only once it reads or acts on the policy, or at its own
  startup.
- UI tests use happy-dom with simulated players and remote. They are not
  browser, AVPlay or physical-device acceptance.

Management status and per-recording reads recheck current unrestricted administrator authority after metadata-claim settlement, because that maintenance transaction can wait behind another SQLite writer. A revocation committed during the wait refuses the private response. This narrow follow-up is verified with separate-process SQLite contention and second-connection regressions.
