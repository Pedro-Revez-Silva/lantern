# Reviewed return of staged recording media

A [permanent removal](recording-purge.md) moves each asset into private storage
before it removes it. If a permanent keep, a pause, a lost actor or any other
stop arrives after a move but before any removal, the media still exists in
full but the recording is projected `purged` and nothing can play or recover
it. This reviewed action returns those exact private bytes to the archive and
puts the recordings back in their **exact prior hidden state**. If a restored
database predates that hide, the reviewed return creates a new hidden state
with its own receipt instead. It never recovers, plays, removes or enables anything: the existing explicit recovery
action is still needed afterwards.

It is not a rollback. If any required media of any recording in the removal
was removed, is missing, foreign or unconfirmed, the return refuses and nothing
changes. It never creates, copies or invents media.

Code: `src/server/recording-purge-return.ts` (schema, review, effects, settle,
reconciliation hooks), `src/server/recording-purge-return-fs.ts` (journal,
observation, content verification), routes in `recording-purge-http.ts`,
DTOs/text in `src/lib/recording-purge-return.ts`, web in
`src/components/recording-purge.tsx`.

## Who and when

Unrestricted native server administrators only (the hide/recovery rule, fresh
after the body, after every lock or claim wait and inside every commit). Demo,
viewers, age-limited or limited managers receive the uniform refusal before any
body is read. It works with permanent keeps, with removal off or paused and with
hide/recovery off; it never changes either policy.

A **removal chain** is the removal operation that owns the recordings' `purged`
projection (a reviewed removal or an adopted one) and every continuation of it.
The chain can be reviewed for return only when:

- recording storage is configured and the archive needs no reconciliation;
- every operation of the chain is settled (none running or interrupted) and no
  other return of this chain is running;
- **no** asset row of any chain operation is `removed`, `unknown`, `missing` or
  `pending`;
- each recording is still `purged` by the chain root at the exact revision the
  root recorded, terminal with no capture lease, with no active trim and no
  conflicting media owner;
- the root recorded a prior state of `hidden` by a reviewed hide that still
  exists, or reconciliation adopted the removal into a database that predates
  the hide and recorded its prior `available` state. In that case the review
  explicitly describes the new hidden state; playback still needs recovery;
- **every** payload, initialization and key asset referenced by every recording
  of the chain (not only the chain's own candidates, see F1) is either published
  as a regular single-link file, or is a private item of this chain whose slot
  is the exact recorded inode with verified content. Media staged by a different
  chain does not count: return that chain first.
- for a staged item whose published name already exists, those bytes verify as
  the same content id (a publisher recreated them). They are never overwritten
  or removed; the private copy stays charged. Any other occupant is a
  **conflict**: everything is preserved and the review refuses.

The recording page shows an advisory **Review returning kept media** offer from
database facts only; the review re-establishes everything from the filesystem.

## Review and confirm

`POST manage/recording-purge/return-previews` `{operationId, note?}` with the
chain root id. The review binds the actor and account, the chain and every
operation state, a digest of every chain asset row, each recording's
availability row, revision, prior hide and source evidence, the archive and
storage identity, every required asset's identity and the plan:

| Plan       | Meaning                                                                  |
| ---------- | ------------------------------------------------------------------------ |
| `move`     | Private slot verified, published name absent: will be returned           |
| `matching` | Published bytes already equal: nothing moves, the copy stays             |
| `in-place` | Already published as this exact inode (never moved, or returned earlier) |

The review lasts ten minutes. Cancel ("Keep media private") is first and
focused; confirming needs an acknowledgement that the recordings stay hidden.
`POST …/return-previews/<id>/confirm` `{digest, acknowledge: true}`. An exact
repeat (including after a lost reply) returns the original return and its
current truthful state, with no second effect. `GET …/returns/<id>` reads one.

Confirm takes the archive's **exclusive** lock first and keeps it until every
helper and descriptor closed, checks every journal is known, recomputes the
whole snapshot from the filesystem (metadata only) and compares it to the
review, then takes a positive `lifecycle` claim on every recording scope whose
`beforeAcquire` fence rechecks the review, the lock and every database fact. One
short transaction records the immutable return, its recordings, its items as
`pending` and `running` progress. Recordings stay `purged` while it runs.

## Effects

1. A fresh synchronous guard before every step: store open, the same
   unrestricted actor, no restore marker, the recording claim and the archive
   lock. Policies and keeps are not consulted: a keep added during a return
   does not stop it.
2. A per-return hash-chained, fsynced journal
   `lifecycle/journal/<return>.jsonl` in its own format
   (`lantern-recording-purge-return-journal-v1`, or `v2` when a hash has multiple
   private copies) is created exclusively with a
   `begin` record naming the root, the chain and the recordings.
3. Batches of at most 64 items: an atomic `lifecycle` claim on exactly those
   asset scopes, recorded in `recording_purge_claims` so same-hash publishers
   wait (an owner that conflicts makes the item `in-use`). Under that ownership
   each private slot is read once and must match its identity and content id
   before and after; the published name is re-inspected (absent → move; equal
   content → matching; anything else → conflict, and the return stops).
4. A fsynced `intent` names every item of the batch and its action.
5. Per `move`: the native no-clobber `move-v1` renames
   `lifecycle/items/<owner>/<item>/main` to `assets/<hash>.bin` with the exact
   identity, the archive lock **inherited as fd 3**. A verified, closed `moved`
   report is followed by a fsynced `receipt`. The outcome is then observed.
6. After a batch's helpers and observations closed, its asset claims are
   released. The recording claim and lock stay held through settlement.

Item outcomes: `returned` (the exact inode is published and the slot is empty;
proved by observation even without a receipt), `matching`, `in-place`,
`staged` (still private, nothing done), `in-use`, `conflict`, `unknown`. Any
outcome other than `returned` or `matching` stops later effects. If one hash has
several verified private copies, the first supplies the absent published name.
Every other copy must match that published content and stays private, counted
separately by its owner and item id. No copy is overwritten or removed.

**Settlement.** After the batches, every required asset of every recording is
checked again under the exclusive lock (metadata only). Only when every item is
`returned` or `matching` and the required set is complete does one transaction
move each recording from `purged` (root, exact revision) to `hidden` with the
prior hide operation and revision+1, and record the return `returned`.
Otherwise it is `not-returned` (or `unknown`) and the recordings stay `purged`.
A later return review plans only what is still private; already returned items
count as `returned`. An unexpected journal, helper or database failure leaves
the return `interrupted` for explicit reconciliation; pending items are never
guessed.

No SQLite write transaction spans file I/O, a helper, an fsync or an await. No
Node rename, copy, link or unlink of media; no `purge-v1`; nothing is ever
deleted, and the removal chain's history and charges are not rewritten.

## After a return

The recordings are `hidden` by their original hide. The removal chain cannot be
continued any more (`canContinue` is false and continuation refuses). Recovery
is the existing reviewed recovery of that hide. A `matching` item's private
copy stays in private storage and stays charged; it is reported as still
private. Recording rows, tracks, fragments, events, progress, history, episode
identity, trim links, catalogue rows and source bytes are unchanged.

A keep now also makes `canContinue` false, because continuation would refuse.

## Crashes, restore and reconciliation

An interrupted return (another process died, the store closed, a pause or a
database fault) leaves its operation `running`/`interrupted`, its claims
protective and the archive **Needs reconciliation**. An orphaned helper still
holds the inherited archive lock, so every action, backup and reconciliation
refuses until it exits. Reconciliation (the existing review) also:

- settles interrupted returns from observation and their journal, then
  re-checks the required set; only a complete, proved return projects the
  recordings hidden;
- adopts return journals this database does not know (a restored database over
  the live archive), after the purge journals it depends on are adopted. A
  proved complete return restores the root's recorded prior state of each
  recording that the restored database still shows as purged by that root. If a
  restored database predates the hide, that prior state is its own `available`
  state; the purge adoption makes the same choice when nothing was removed.
  Absent bytes are never treated as returned and nothing is retried;
- retires stale return owners only with exact `recording_purge_claims` evidence,
  an expired lease and the exclusive lock, never through the metadata-only
  expired-claim path.

Restore (`RECORDING_PURGE_RETURN_RESTORE_SQL`, inline in `operations.ts`) drops
unconfirmed return reviews and marks running returns `interrupted`, keeping
receipts and evidence. Restore also sets the existing restored marker, so every
return waits for reconciliation. A return journal, once known, is never adopted
again.

A continuation stopped before touching an inherited private item keeps that
item staged. Reconciliation observes its recorded private slot, including when
no new intent was written; it never assumes the published name is its location.

## Mixed versions

Return journals use the purge journal directory and naming but a different
format. Version 2 preserves a distinct identity for every private copy; readers
that only understand version 1 refuse version 2 before any action. An older
Lantern with removal but without this action treats an unknown
journal as journal-ahead, and its reconciliation refuses that journal as
invalid and preserves it: it never misreads a return as a removal. Capture,
playback, usage and backups of such an older binary are unaffected. The return
tables have their own `recording_purge_return_schema` version. Stop older
binaries before using removal or return, as for removal itself.

## Limits

A restored database from before the hide can review a new return after
reconciliation. Its return creates a fresh hide receipt and audit entry; it
never invents the old hide or rewrites the adopted prior state. An already
completed return adopted from its journal still restores the prior state of
that restored database, as described above. `matching` private copies are not
removed by any action. Content is read
during review and again inside each batch. This is not image, browser, device,
network-filesystem or real-archive acceptance.
