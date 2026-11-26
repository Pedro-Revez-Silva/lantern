# Explicit permanent media protections

Native server administrators can record permanent keep protections through the
API and [web or Samsung controls](media-protections-ui.md). A protection changes
metadata only. It does not delete, move, scan, play or download media, and it
does not change viewing history. Retention, cleanup and orphan reconciliation
remain pending.

The registry supports native titles, episodes, catalogue files and DVR
recordings. A title protects its currently associated media. An episode also
protects an entire reviewed combined source containing its range. File keeps
follow recorded physical aliases. A recording and its reviewed trim descendants
inherit direct recording keeps and reviewed native-episode/title associations,
never a matching programme title. A keep on a trim does not protect its source. Other applicable
protections remain after one flag is removed. Unknown history never proves
inactivity, and an unprotected result is not permission to delete.

## Cleanup guard contract

The internal `fileProtection` guard returns `kept`, `unprotected` or `unknown`.
Future consumers must prepare catalogue identity observations before planning,
provide the candidate’s fresh identity and refuse `unknown`. Missing identity
tables, missing observations and offline or changed kept sources cannot prove
that a physical alias is unprotected. Guard reads create no tables or observations.
The older boolean `filePermanentlyKept` is a positive lookup for status, not a
cleanup eligibility result. Even `unprotected` still needs a separately reviewed
ownership, activity, identity and recovery check before any action. Disk probes
and filesystem actions must stay outside SQLite write transactions.

## API

All endpoints require the active native administrator profile; the demo
household is refused even with fixture administration overrides. Send the
normal authenticated Lantern request and `X-Lantern-Profile`. Current age
limits apply. Successful responses are `private, no-store` JSON with `nosniff`.
No response contains paths, device/inode facts or another profile's history.

| Method | Path                                                  | Fields                                                                                             | Result                                                                   |
| ------ | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| GET    | `/api/manage/media-keep?kind=title&id=…`              | Exactly one `kind` and `id`; kind is `title`, `episode`, `file` or `recording`                     | Current direct/effective protection and revision; creates no tables      |
| POST   | `/api/manage/media-keep/keep`                         | `scope: {kind,id}`, `expectedRevision`, `requestId` (32 lowercase hex characters), optional `note` | 201 when applied, 200 on exact replay                                    |
| POST   | `/api/manage/media-keep/release-previews`             | `scope`, `expectedRevision`, optional `note`                                                       | 201 with a ten-minute review and digest; protection stays on             |
| POST   | `/api/manage/media-keep/release-previews/:id/confirm` | `digest`, `acknowledge: true`                                                                      | Current protection plus the applied revision and replay/superseded flags |

Writes accept no query parameters. Bodies are strict and use the existing
16 KiB request limit; notes allow at most 1,000 characters. Unknown routes or
methods return 404. Invalid fields, unknown/repeated query parameters and
unacknowledged confirmations return 400. Reads and writes have separate
per-device limits of 120 and 20 requests per minute.

A positive keep is explicit, never a toggle. Use a new request ID for a new
intent, and resend the identical body after an unknown outcome. Reusing an ID
for a different actor or body is refused. A stale revision returns 409.

Removing a direct protection requires reviewing its current target and
revision, then acknowledging that other separately reviewed lifecycle actions
may become eligible. Expired reviews or changed target/actor/access/protection
facts are refused. Every write rechecks the profile after reading the body and
administrator authority inside its transaction. Repeated confirmation reports
the state stored now, including a newer keep; it never reapplies an old removal.

## Backup and restore

Backups retain protections, their append-only change records and confirmed
receipts. The production restore procedure removes unconfirmed release
reviews. It never removes a keep or acts on library bytes. Restored devices
must sign in again before recovering a confirmed receipt or preparing a new
removal review. Backups made before this registry also restore without
creating it.

The [foundation notes](media-keep.md) describe the original internal checkpoint;
this API and the production restore hook supersede their pending-wiring status.
Tests in `media-keep-http.test.ts` and `media-keep-restore.test.ts` exercise the
real handler and restore procedure with isolated fixtures. There is no current
browser, physical-device or complete lifecycle acceptance claim.
