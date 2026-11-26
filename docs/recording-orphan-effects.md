# Recording orphan staging and return boundary

The internal orphan filesystem primitive can stage at most eight exact archive
assets and return their exact private files. It has no API, policy, worker or
controls of its own: its only producer is the off-by-default
[reviewed orphan workflow](recording-orphan-workflow.md). The read-only
[orphan inspection](recording-orphans.md) result never authorizes a move.

The reviewed producer must prove current unrestricted administrative
authority, positive policy consent, age, complete references, permanent
protections, ownership and archive/restore state. It must acquire the exact
durable media claims before calling this primitive, record their provenance in
the acquisition transaction, and recheck those facts synchronously before each
native `go`. Neither journal creation nor a claim's expiry proves eligibility.

## Filesystem lifetime

`OrphanArchive` acquires an exclusive lock on the existing archive `.owner`
inode. Preparing a plan reads existing layout and content without creating
private storage. Execution rechecks exact device/inode, byte length, nanosecond
modification time, single-link identity and content before writing an intent.
Content verification streams through a 96 KiB buffer, carries short base64
groups between reads, and refuses growth or changed descriptor/name metadata.
Each selected asset is limited to 24 MiB. No database write transaction spans
these reads or a helper wait.

Every media effect uses the existing native no-clobber `move-v1` helper. The
archive lock is inherited as fd 3 and never explicitly unlocked. Shutdown
prevents further effects and waits for actual filesystem I/O, helper/output
closure and journal closure before releasing archive exclusion. A surviving
helper can therefore keep the archive unavailable after its coordinator dies.
An expired media claim stays protective; this module never retires claims.

## Exact ownership adapter

`recording-orphan-ownership.ts` supplies the producer's durable owner. Acquisition
records the exact plan, resource ordinals, hash/archive/physical scope and the
held root/marker inode binding in the same transaction as the claim. Its fresh
callback runs under that write lock. Immutable evidence is retained after release
and restore. A changed or missing scope is unknown and cannot be excluded from
the reference assessment.

The adapter's `close()` waits for the archive guard to finish before releasing
its claim. A failed release stops renewals and fences the old owner while leaving
the database row protective. Explicit settlement can retire only this feature's
exact expired rows, after taking exclusion on the original root and marker
inodes. A surviving helper's inherited fd 3 prevents that exclusion. If an exact
journal exists it must validate and match the owner and plan; foreign, changed
or invalid evidence is preserved. Settlement never moves bytes, rewrites a
journal or projects a successful operation.

At most 32 selected server-known operations are settled in one call. Callers
must page or select the relevant operations rather than treating a bounded
global page as complete. Layout validation examines only the three recognized
structural entries and a bounded marker; orphan effects and settlement open
the exact journal they need, without enumerating historical journals. Existing
recording removal reconciliation retains its separate full-inventory API.

`recordingOrphanMetadata` provides the bounded reference/owner assessment in the
same database snapshot, with an attested current owner excluded only from its
own scope. It does not prove source content/age, managed-journal state, authority
or policy consent. The ordinary inspection command retains all its conservative
rules and has no owner-exclusion argument. An owner with missing resource rows
is unknown, never evidence of inactivity.

Staging moves `assets/HASH.bin` to a fresh
`lifecycle/items/OPERATION/ITEM/main`. Recovery reads the exact stage journal and
returns its private inode to that exact published name. An occupied destination
is preserved. If it already contains verified identical bytes, recovery records
`matching` and leaves the private original in place, charged to storage. Nothing
in this boundary unlinks, copies, overwrites or purges media.

## Durable evidence

`lantern-recording-orphan-journal-v1` shares the private archive layout with
recording removals but has separate semantics. Older removal readers refuse it;
it is never represented as a recording purge or a recording return.

The exclusive, append-only journal contains an exact stage/recovery begin record,
the owning claim id and owner, every reviewed item, an fsynced intent before each
native permission, verified helper receipts, and a final observation of all
selected names. Records are canonical JSON with a sequence and SHA-256 chain.
Limits are eight items, 64 records, 64 KiB per record and 1 MiB per journal.
Decoded child counts are checked before schema traversal. A write/sync failure
poisons the writer: it cannot append again or issue another move.

A lost helper report stays unconfirmed even when the final observation locates
the original inode. Reads never retry effects. An independent recovery can use
the original exact intent only after the future producer has reconciled the
operation and all its ownership. Reusing an old execution plan never rewrites
its existing journal.

## Integration still required

This boundary is not the complete G7 orphan feature. Before mounting any producer:

- Add reviewed policy, exact-scope previews/confirm receipts and safe retry UI.
- Bind reference, keep, publication and source checks to the held claims; include
  separate-process publishers and authority changes after lock waits.
- Mount journal-aware reconciliation using the exact owner-settlement adapter,
  database restore adoption and coordination with recording purge/return readers.
- Keep staging, cache and library orphan classes separate; absence of a reference
  alone proves none of them eligible.
- Permanent removal of staged private files is a separate producer with its own
  reviewed policy, recovery window, distinct journal format and the native
  `purge-v1` ([recording-orphan-purge.md](recording-orphan-purge.md)). This
  primitive itself still never deletes retained bytes.

Tests use generated files, on-disk SQLite, real separate processes and the native
helper. Crash cases cover the fsynced begin, intent, receipt and final observation,
plus a real orphaned helper. They establish the primitive's byte and lock lifetime;
they do not establish a reviewed producer, backup/restore workflow, browser,
device, network-filesystem or real-archive acceptance.

Code: `src/server/recording-orphan-journal.ts`,
`src/server/recording-orphan-filesystem.ts`. Focused tests:
`tests/recording-orphan-{journal,filesystem,crash}.test.ts`.
