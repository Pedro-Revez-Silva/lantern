# Reviewed permanent removal of staged recording orphans

Unrestricted native server administrators can permanently delete exact private
files that a [reviewed orphan staging](recording-orphan-workflow.md) already
moved out of the recording archive, after a recovery window. **Removed files
cannot be recovered** by Lantern, an orphan recovery or a backup restore.

It is off by default and a separate reviewed setting. It is never inferred from
orphan staging, hide/recovery, ordinary [recording removal](recording-purge.md),
automation, a restore or a read, and it never enables any of them. Nothing is
removed automatically; there is no worker.

Web: **Automation → Permanent removal of staged orphans**, a sibling of
Recording orphans and outside the polled job list. API:
`manage/recording-orphan-purge/…` (private, strict, rate limited). Code:
`src/server/recording-orphan-purge.ts` (schema, policy, reviews, effects,
reconciliation), `recording-orphan-purge-filesystem.ts` (archive session and
native effect), `recording-orphan-purge-journal.ts` (evidence format),
`recording-orphan-purge-http.ts`, `src/lib/recording-orphan-purge.ts`,
`src/components/recording-orphan-purge.tsx`.

## Turning it on

- Stop every older Lantern server process that uses this archive. Older
  binaries do not recognize the removal journal and refuse it (see Mixed
  versions).
- Orphan staging must be on (not paused), and reviewed hide/recovery must be on
  with strict recording-viewer admission complete in this server process.
- A configured archive with an identity, and no pending orphan, removal or
  recording-removal reconciliation.

The review shows the exact action, the recovery window (1–365 whole days, **7 by
default**), an expiry of ten minutes, Cancel first and focused, and needs an
acknowledgement. Every change is a new revision with an immutable event. The
policy binds the enabling administrator, the archive fingerprint and the exact
active staging revision. If that administrator loses unrestricted rights, the
archive changes, staging changes revision or is paused/turned off, or hide/
recovery is turned off, removal **pauses persistently** and never resumes on its
own; turning it on again is a new review. A loss observed during a refused or
rolled-back confirmation also pauses it (a newer, explicitly reviewed activation
is never paused by that older observation). A restore turns it off.

## Reviewing a removal

The client names one known staging operation and 1–8 of its media ids (and an
optional note). Paths, devices, owners, helper commands, purposes and
identities are never accepted. `GET …/candidates` lists the newest 20 stagings
with confirmed private items (database facts only, nothing preselected).

The review holds the archive's exclusive lock, reads the exact stage journal,
and per item requires:

- the stage journal's own item with a `staged` receipt, its staging settled and
  verified (no running/interrupted/unverified orphan work on the media, no live
  staging owner) and the item still `private` (or `both`);
- the exact private slot `lifecycle/items/STAGE/ITEM/main`: a single-link regular
  file with the journal's device/inode/size/mtime, at most 24 MiB, content that
  verifies against its id (streamed SHA-256 of base64), unchanged while read;
- the recovery window: the staging's recorded time and the slot's change time
  (the staging move) are both older than the whole window; clocks positive and
  not in the future;
- no payload, initialization or key reference from any recording, including
  hidden and permanently removed ones (trim copies are recordings too), no
  recording-removal evidence for the hash, no restore marker, and no publisher,
  reader, capture/trim, unknown, expired, foreign or physical-alias owner
  (`recordingOrphanMetadata`, bounded and indexed; missing indexes, history or
  owner proof are unknown, never "unreferenced");
- no earlier removal of the item that is running, unsettled, unknown or done.

Items that fail are listed with a reason and left alone. The review shows exact
ids, counts and bytes, whether identical bytes are published again (that
published file is never an argument of the effect and is never touched), and the
irreversible consequence. Removal never makes a referenced or kept hash eligible:
keeps protect media through the recordings that reference it.

## Confirmation and effects

`POST …/purge-previews/<id>/confirm {digest, acknowledge: true}`:

1. Authority after the body; the archive's exclusive `.owner` flock; the exact
   stage journal, identity, clocks and content are re-verified (no database
   transaction spans these reads).
2. One positive 30-second lifecycle owner on every asset scope and physical
   identity through the exact orphan ownership registry (immutable evidence with
   plan action `purge`), acquired with a synchronous fence under its write lock:
   actor/profile/account, review expiry, the exact policy, staging, lifecycle and
   archive revisions, and every item fact above.
3. One short transaction (repeating the fence) records the immutable operation,
   its items and `pending` outcomes before any effect.
4. A distinct fsynced journal (`begin`), then per item, in order: the synchronous
   fence again, an fsynced `intent`, and the **unchanged native `purge-v1`** of
   only that private name through a fresh hold `.hold-<operation>`, with the
   archive lock inherited as fd 3. The fence runs again at the helper's `ready`,
   immediately before `go`. Only a verified, closed `purged` report **and** a
   fresh observation of an absent slot and hold establish `removed`; then an
   fsynced `receipt` and a short projection while exclusion is still held.
5. A final outcome record; the owner and the lock are released only after every
   read, helper, output and journal closed. A failed release leaves a fenced,
   protective owner for exact settlement.

A keep/reference/authority/policy change before a `go` stops that item and every
later one (`retained`, untouched). A permission already sent completes as
granted and is reported truthfully. A lost or unverifiable report is `unknown`
even if the bytes are gone; it is never retried. Unexpected files and holds are
preserved. A projection or lock timeout after a receipt never downgrades
anything: the operation is left `interrupted` with `pending` outcomes for
explicit reconciliation, which reads the journal. Outcomes are final once set
(a database trigger refuses rewriting them).

Item outcomes: `removed`, `retained` (still private, recoverable through its
staging's own reviewed recovery, also with removal off or paused) and `unknown`.
Operations: `complete`, `partial`, `not-removed`, `unknown`, `interrupted`. An
exact repeat (also after a lost reply) returns the original operation; another
actor cannot replay it. A new review can cover remaining eligible items; removed
or unknown ones are refused. The reply waits at most a few seconds.

The staging's own item follows a removal: `removed` items are shown as
"permanently removed" (location `missing`), unknown ones `unknown`; retained
items keep their private location. A staging's recovery refuses items with a
running, unsettled, unknown or completed removal; a removal refuses items whose
recovery is running or unsettled; the exclusive archive lock and asset owners
serialize both.

## Crashes, restore and reconciliation

A crash, Store close or stopped helper leaves the operation `running`/
`interrupted`, its owner protective and status **Needs reconciliation**. A
surviving helper keeps the archive lock through fd 3, so every action and
reconciliation refuses until it exits. Reconciliation is its own review; under
the exclusive lock it records observations only:

- settles interrupted operations from the journal and observation: a receipt
  with slot and hold absent is `removed`; an intent with the exact private file
  in place (no hold) is `retained`; anything else (a hold, a lost report, an
  absent journal without the file) is `unknown`; no intent is `retained`;
- adopts removal journals this database does not know (bounded: 32 per review,
  4096 names scanned) — only after the orphan reconciliation adopted their
  staging, so stagings are always adopted first; until then they are reported
  as waiting and the restore marker stays;
- re-applies the final outcomes ("tombstones") of every operation after a restore;
- retires only this feature's exact expired owners through the shared registry
  (which needs real exclusion of the original archive inode).

Restore (`RECORDING_ORPHAN_PURGE_RESTORE_SQL`, inline in `operations.ts`) turns
removal off with a `restored` event, drops unconfirmed reviews, marks running
operations interrupted and unverified, and sets a marker whenever the restored
database has recordings (also for backups that predate this feature). Receipts,
audit and evidence stay. Restoring over the original archive: orphan
reconciliation, then removal reconciliation adopt everything and converge in one
pass each; a second pass has nothing to do. Restoring into a fresh archive never
invents a removal or a recovery: known receipts stay, unknown/interrupted work is
`unknown`, and private items are `missing` and not recoverable. Removed media is
never revived.

## Mixed versions

`lantern-recording-orphan-purge-journal-v1` shares the private archive layout
with recording removal and orphan staging but is a distinct strict format:
canonical JSON, sequence, SHA-256 chain, archive/operation binding, claim
binding, full membership (items owned by their staging) and transitions (one
intent each, in reviewed order; a receipt only after its intent; a final outcome
consistent with the receipts). Limits: 8 items, 64 records, 64 KiB per record, 1
MiB per journal. Staging/recovery, recording-removal and return readers refuse
it. Older binaries: orphan staging ignores it (never adopts it as staging);
recording removal treats it as an unknown journal and refuses new removals; its
reconciliation refuses it as invalid and preserves it. This version's recording
removal recognizes known ones and gates on unknown ones until removal
reconciliation adopts them. Owner evidence with plan action `purge` is
undecodable to older binaries, which keep it protective.

## API

Uniform 403 before any body, no query parameters, 16 KiB strict bodies,
`private, no-store`, 120 reads / 20 writes per minute per device.

| Method | Path                                    | Body                                      |
| ------ | --------------------------------------- | ----------------------------------------- |
| GET    | `status`, `operations`, `candidates`    | —                                         |
| GET    | `operations/<id>`                       | —                                         |
| POST   | `policy-previews` / `…/<id>/confirm`    | `{action, expectedRevision, windowDays?}` |
| POST   | `purge-previews` / `…/<id>/confirm`     | `{operationId, hashes: [1–8 ids], note?}` |
| POST   | `reconcile-previews` / `…/<id>/confirm` | `{note?}`                                 |

Every confirm takes `{digest, acknowledge: true}`.

## Web

Policy review (with the recovery window), selection of private files per
staging (unchecked by default, at most 8 of one staging), the exact removal
review (Keep these files first and focused, an irreversible acknowledgement),
results (complete, partial, unknown) with the next action (return kept files
through Recording orphans, or reconcile). A confirmation is remembered before it
is sent in a per-profile, tab-wide registry: a pending one locks conflicting
controls across navigation and remounts; a lost or unreadable answer is settled
only by an explicit retry of the exact same review, never by a reload, a bounded
list or another profile, and never resent automatically. A definite refusal
keeps the selection. Limited, demo, viewer and other-household profiles get no
section and send no requests. There are no Samsung or Android controls; native
administration of this feature is not implemented.

## Limits and evidence

Linux `flock`, `/proc` descriptor paths and filesystem birth/change times are
required. Empty private item directories remain after removal. Tests use
generated files, on-disk SQLite, real separate processes and the real compiled
helper (including a real helper stopped after its move into the hold by an
LD_PRELOAD interposer, keeping fd 3), plus FFmpeg decoding of a generated
captured recording. happy-dom web tests are not browser acceptance; there is no
image, browser, network-filesystem, real-archive or device acceptance.
