# Reviewed permanent removal of recording media

An unrestricted native server administrator can permanently delete the
generated media of 1–8 hidden recordings, one reviewed operation at a time.
Only media that no other recording, trim copy or capture uses is removed.
Recording details, tracks, fragments, events, progress, viewing history,
episode identity, trim links and catalogue rows are kept; the recordings are
marked as removed. **Removed media cannot be recovered** by Lantern, recovery
or a backup restore.

This is separate from [metadata-only hide and recovery](recording-lifecycle.md)
and from [library purge](library-purge.md). Nothing is removed automatically:
not by hiding, a policy, polling, startup, reconciliation or a restore.

Code: `src/server/recording-purge.ts` (schema, policy, reviews, effects,
reconciliation), `src/server/recording-purge-fs.ts` (private layout, journal,
observation, native helper), `src/server/recording-purge-http.ts` (router),
`src/lib/recording-purge.ts` (DTOs and text) and
`src/components/recording-purge.tsx` (web).

## Turning it on (off by default)

1. Reviewed recording media actions (hide/recovery) must be on, with strict
   recording-viewer admission complete in this server process.
2. Review turning permanent removal on, choosing a minimum hidden time of
   1–365 whole days (**7 by default**). It is a recovery window, never evidence
   that nobody wants the media.
3. Cancel is first and focused; acknowledge, then confirm within ten minutes.

Every change is a new revision with an immutable event. If the enabling
administrator is demoted, disabled or gets an age limit, removal pauses on the
next read or action and never resumes by itself. Turning it off stops new
removals and continuations; it undoes nothing. A restored database turns it
off. No existing setting enables deletion.

## Reviewing a removal

The client names exact server-issued recording ids, each with its current media
revision and the hide operation that hid it. Paths, hashes and owners are never
accepted or returned. A recording is eligible only when:

- recording storage is configured and the archive needs no reconciliation;
- it is hidden by a reviewed hide, at that exact operation and revision, for at
  least the minimum hidden time;
- it is terminal with no capture lease, and its window has ended;
- no permanent keep applies, directly, through trim ancestry or through a
  native title/episode keep (`recordingPermanentlyKept`);
- no queued, running or retrying trim uses it as source or copy;
- no conflicting media claim exists: tracked viewers (active or paused), the
  archive-wide fence of untracked older players, captures, trims, foreign,
  crashed, expired and untagged owners. Expiry never proves that I/O ended,
  and missing history never counts as inactivity.

The review shows titles, the number of removable items, how many shared items
stay, and an upper bound of bytes. It binds the actor, account, every
recording's row/fragment evidence, the keep fingerprint, the storage identity,
both policy revisions and the digest of the shared reference graph
(`recordingArchivePurgeCandidates`, the same reference rule backup and recovery use). Preparing
a review takes the archive's exclusive lock only to check that every journaled
removal is known to this database; it changes nothing.

## The effect

1. **Archive exclusion.** Confirm takes `RecordingArchiveLock` in `removal`
   (exclusive) mode on the immutable `.owner` marker **before** reading any
   journal or projection, and keeps it until every helper and descriptor has
   closed. Backups (shared), inventory and both repair paths therefore refuse
   while a removal runs, and vice versa.
2. **Recording ownership.** A positive `lifecycle` claim on every reviewed
   recording scope; the fresh checks run again under the write lock
   (`beforeAcquire`) and inside one short transaction that records the
   immutable operation, its items, `running` progress, the candidate list, and
   projects the recordings `purged` with the operation id and revision+1, only
   from the exact reviewed hide. That drops exactly their references; hidden
   and available recordings keep theirs.
3. **Journal.** A per-operation, append-only, hash-chained
   `lifecycle/journal/<operation>.jsonl` is created exclusively and fsynced.
4. **Bounded batches.** At most 64 assets at a time: an atomic `lifecycle`
   claim on exactly those asset scopes. An asset whose claim conflicts (a
   publisher pin from `putHeld`, a reader, a stale owner) is kept as **in
   use**. Under that ownership the shared graph is read again; an asset that is
   now used by anything else is kept as **shared**. Each remaining asset is
   read once to verify its content id (sha256 of its base64) and its exact
   identity (single link, device, inode, size, nanosecond mtime) before and
   after the read. A replacement, foreign hard link or corrupt file is
   preserved and recorded **unknown**.
5. A fsynced intent names every planned asset, its private item and identity.
6. Per asset, after a fresh synchronous guard (actor, both policies and their
   revisions, current permanent keeps, the claim, the lock, no restore marker): the native helper's
   no-clobber `move-v1` moves `assets/<hash>.bin` into
   `lifecycle/items/<operation>/<item>/main`, then `purge-v1` removes that
   single name through a fresh private hold. Both run with the archive lock
   **inherited as fd 3**, so a dead parent never releases archive exclusion
   while a helper may still act. After a verified, closed report, a receipt is
   fsynced. Then the outcome is observed and recorded.
7. After a batch's helpers, payload descriptors, receipts and observations have
   closed, its asset claims are released so same-hash publishers can proceed
   during later batches. The recording claim and archive lock stay held through
   operation settlement. A failed release leaves a protective row.

No SQLite write transaction spans file I/O, a helper, an fsync or an await;
loops yield so the 5-second capture and 15-second viewer heartbeats keep
running. A reply waits at most a few seconds and reports the current state;
effects continue in that process and the web page follows the operation.

### Publishers of a removed hash

A capture or trim that publishes the same bytes calls `putHeld`. If a removal
batch currently owns that exact asset (`recording_purge_claims` evidence), the
publisher waits (bounded, 60 s) instead of failing; after the batch settles the
name is free and the identical bytes are written again as a new file, then the
capture commits its reference. A publisher that pinned the asset first makes it
**in use**, so it is kept. Unrelated captures and viewers are unaffected: the
removal never claims the archive-wide parent.

### Boundary

As for library purge, between the helper's hold verification and its unlink
only a process running as Lantern's user or root could replace the hold's name;
Lantern's other processes are excluded by the archive lock. Arbitrary same-user
or root modification of private storage is outside the guarantee.

## Outcomes

| Item       | Meaning                                                                 |
| ---------- | ----------------------------------------------------------------------- |
| `removed`  | A verified helper report and receipt, and slot and hold are both gone.  |
| `shared`   | Used by another recording when rechecked; kept.                         |
| `in-use`   | Another owner held it; kept, still charged.                             |
| `retained` | Never attempted (stopped or refused first); the exact file is in place. |
| `staged`   | Moved to private storage but not removed; still charged.                |
| `unknown`  | Lost report, a hold, a replacement or foreign link; preserved forever.  |
| `missing`  | Already absent before this removal touched it.                          |

Operations are `purged` (nothing kept except shared), `partial`, `not-moved`
(nothing was removed: the recordings return to the exact prior hide, so they
can be recovered), `unknown` or `interrupted`. Retained, in-use and staged
bytes stay charged in `RecordingStorage.usage()` (which recognizes only this
structure, with physical alias dedup) until actually removed; cached usage is
invalidated after effects. A partial result is never rolled back or called
complete: a **new reviewed continuation** removes what remains (retained, in
use or staged). Unknown items are never retried. A purged recording is never
revived by recovery. `canContinue` is offered only when a continuation could
be confirmed: it is false once a permanent keep protects a recording of the
chain, the recordings are no longer purged by its root, or a reviewed return
touched the chain (continuation then refuses too).

When **nothing** of a removal chain was removed (for example a keep or another
stop arrived after a move), the separate
[reviewed return of staged media](recording-purge-return.md) moves the exact
private bytes back with the native no-clobber `move-v1` and returns the
recordings to their exact prior hidden state, from which the existing recovery
applies. It refuses whenever any required media of any recording was removed,
missing, foreign or unconfirmed, works with keeps and with removal off or
paused, and never deletes, copies or overwrites anything.

## Crashes, owners and reconciliation

An interrupted removal leaves its operation `running`, its claims protective
and the archive **Needs reconciliation**; new removals refuse. A helper that
outlived its server holds the archive lock, so every removal action, backup
and reconciliation refuses until it exits.

Reconciliation is its own review and never moves, removes or restores media. It
takes the exclusive archive lock, which positively excludes every removal's
helpers and reads (each removal holds that lock until all its I/O closed), and:

- settles interrupted operations from observation and their journal: an intent
  with nothing done is `retained`; a moved file is `staged`; a receipt with
  slot and hold gone is `removed`; a removal whose report was lost is
  `unknown`. An operation that removed nothing returns its recordings to the
  prior hide;
- adopts journaled operations this database does not know (a restored
  database over the live archive): the recordings are recorded `purged` when
  any of their media is removed or unconfirmed, under the journal's own
  operation id, so a newer operation's records are never taken over;
- retires stale purge owners only with exact immutable evidence
  (`recording_purge_claims`: id, owner and full resources), an expired lease
  and the exclusive lock. Purge, staging, helper and read owners are **never**
  tagged as recoverable metadata-only claims;
- settles interrupted [returns](recording-purge-return.md) and adopts unknown
  return journals after the removal journals they depend on;
- clears the restore marker.

Repeated restore/reconcile cycles are idempotent: an already known operation is
skipped and immutable evidence is never rewritten.

## Backups and restore

Backups take the shared lock before their snapshot, so they never overlap a
removal. Purged recordings use backup v2 (`recordingMedia`), whose references
come from the shared graph: purged-only media is not required, hidden media
still is. No fragment row is deleted.

Restore (`RECORDING_PURGE_RESTORE_SQL`, repeated inline in `operations.ts`)
turns removal off with a `restored` event, forgets unconfirmed reviews and marks
running operations `interrupted`, without any byte action or claim that media
returned. Whenever the restored database has recording rows it also sets
`recording_purge_restored`: recovery of hidden media and new removals wait for
an explicit reconciliation, because the database may be used with an archive
whose media was removed after the backup. A fresh restore into its own archive
reconciles to nothing and stays self-consistent. This marker also covers backups
taken before hide/recovery tables existed; reconciliation can initialize their
off defaults without enabling either policy. Shared-only removal decisions are
adopted as purged even when a later operation removed their shared bytes. A
bare begin record after restore cannot prove that nothing was moved.

## Mixed versions

The private layout has its own marker (`lifecycle/.lantern-recording-purge-v1`,
bound to the archive id), the journal its own format, and the database a
`recording_purge_schema` version. Anything else is refused and preserved.
Older Lantern binaries do not take the archive lock or understand `lifecycle/`;
an older binary refuses to open an archive that contains it on its next start.
**Stop every older binary sharing the database or archive before turning
removal on.**

## API (private, unrestricted native administrators only)

Uniform 403 before any body, strict bounded UTF-8 JSON bodies, no query
parameters, `private, no-store`; separate read/write rate limits.

| Method | Path                                     | Body                                              |
| ------ | ---------------------------------------- | ------------------------------------------------- |
| GET    | `manage/recording-purge/status`          | —                                                 |
| GET    | `manage/recording-purge/recordings/<id>` | —                                                 |
| GET    | `manage/recording-purge/operations/<id>` | —                                                 |
| POST   | `policy-previews` / `…/<id>/confirm`     | `{action, expectedRevision, dwellDays?}` / digest |
| POST   | `purge-previews` / `…/<id>/confirm`      | `{items:[{id,revision,operationId}], note?}`      |
| POST   | `continue-previews` / `…/<id>/confirm`   | `{operationId, note?}`                            |
| POST   | `reconcile-previews` / `…/<id>/confirm`  | `{note?}`                                         |

Every confirm takes `{digest, acknowledge: true}`. An exact repeat, including
after a lost reply, returns the original operation and its current truthful
state without a second effect.

## Web

A **Permanent removal** section on the details of a hidden or removed
recording (or any recording while the archive needs reconciliation), mounted
beside the polled detail. It shows the setting and minimum hidden time, the
operation's counts and charged bytes, and offers reviews for turning removal
on/off, removing, removing what remains and reconciliation. Cancel ("Keep
hidden media") is first and focused; confirming needs an acknowledgement that
deletion cannot be undone. A lost or unreadable reply keeps the exact review for
this tab and profile across polling, unmount and navigation and offers only the
same confirmation or a reload. **Samsung shows no removal controls**; hidden
and removed recordings there keep their existing availability text.

## Evidence and limits

Focused tests use the production handler, on-disk SQLite, generated archives
and the real compiled helper: `recording-purge`, `-crash`, `-media` and the Bun
`recording-purge-web` test. They cover off-by-default and uniform refusal,
dwell/keep/trim/owner/stale refusals, exact replay and concurrent confirms,
continuations, foreign links, a publisher of a removed hash, separate-process
SIGKILL at every effect/journal/database boundary, SIGSTOP, an orphaned helper
holding fd 3, Store close, mixed versions, usage accounting, and restores from
before and after a removal over the live and a separate archive. The media test
decodes captured generated programmes from their served URLs.

Limits: empty private item directories remain after removal (no media). The
candidate graph is re-read per batch using startup-built payload/init/key hash
indexes. Duplicate fragments of one track are skipped with composite index seeks.
A small partial index preserves refusal on malformed references elsewhere in the
archive. Missing or incompatible indexes refuse instead of being rebuilt during
a request; the full backup reference graph keeps its existing complete scope.
A lost removal report
stays unknown. Pause is detected lazily. Strict admission is per process. This
is not image, browser, physical-device, network-filesystem or real-archive
acceptance, and retention and orphan byte actions remain separate work.

### Startup and scale follow-up

The first startup of this version builds the hash lookup indexes and the invalid
reference index before requests or capture workers start. Existing fragment rows,
identities and media bytes are unchanged. Large databases can make this first
startup slower; run the upgrade with older servers stopped as required above.
Normal purge reviews and per-batch checks read selected hashes and distinct
sharing tracks instead of enumerating unrelated fragments.

An unexpected journal, helper or outcome-write failure leaves an interrupted
operation for explicit journal-backed reconciliation. Pending rows are not
assumed retained after such a failure. A keep that stops deletion after a move
no longer strands the media: the reviewed return
([recording-purge-return.md](recording-purge-return.md)) puts proved complete,
zero-removal media back. Default-off removal remains unaccepted until the
required independent review and integration checks are complete.
