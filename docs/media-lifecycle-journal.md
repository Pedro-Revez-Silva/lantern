# Recoverable lifecycle journal foundation

The private journal primitive records the evidence that reviewed library
quarantine and recovery will need. It is implemented and tested independently
of a filesystem consumer. **It never moves, unlinks or changes source files.**
There is no quarantine endpoint, startup activation or cleanup policy yet.
Operator staging-path reservations and a server-side preview are in preparation,
with no mounted filesystem-action consumer. [Media work claims](media-work-claims.md),
fresh permanent protections, activity checks, review/confirmation and the
filesystem effects still need to be integrated before actions can run.

## Storage and ownership

`MediaLifecycleJournal` accepts server-controlled paths and identities. Its
existing quarantine directory must be private, canonical, free of symlinks,
on the library's filesystem and separate from every supplied media, download,
cache and recording root. Callers must supply the full configured root list,
including offline roots. It refuses foreign root contents and a marker that
does not match the database instance, library and device.

The directory contains a private ownership marker, an immutable flock guard,
`items/` and `journal-v1.jsonl`. One process holds the lock while the journal
is open. Each operation rechecks the directory, marker and journal inode,
permissions, link count and size. A replaced pathname never redirects writes
to the new file. The primitive uses the existing Linux `flock` dependency;
the locking helper exits immediately. A reviewed filesystem effect explicitly
inherits the journal guard through `effectLease(check)` and retains that same
flock after a parent crash until the effect process exits. Ordinary media
encoders inherit no guard.

Entries name exact native files, relative library paths, fixed staging slots
and observed device, inode, size, nanosecond mtime and link count. These are
metadata identities, not content hashes. Paths and physical facts are internal
and must never become client DTOs. Source eligibility and complete hardlink
selection belong to the future reviewed planner.

## Records and database witnesses

Canonical JSON records have consecutive sequence numbers, a previous-record
hash and their own SHA-256. They bind the instance and library. Quarantine
intents contain at most 32 entries; recovery intents reference immutable
quarantine evidence. An operation keeps one epoch and action; outcomes match
their intent. Exact replays return their stored records without another append.
Different evidence or outcomes for the same operation are refused.

Writes append and fsync before returning a successful receipt. Directory
creation and first-file publication are also synced. The log is bounded to
16 MiB, 10,000 records and 64 KiB per line; descriptor reads enforce their
byte bounds even if a file grows after its stat. Invalid UTF-8, torn records,
noncanonical data, bad chains and inconsistent histories are preserved and
refused. No automatic truncation, repair or pruning exists.

The caller supplies the last head committed in SQLite. A journal that no
longer contains that exact witness is refused. A longer valid journal opens
for inspection and exact replay but cannot append new work until explicit
reconciliation. The future consumer must commit its reviewed database witness
before calling `acceptReconciledHead`; the journal cannot prove that separate
database transaction itself. Hashes detect inconsistent history and anchored
rollback; they do not authenticate malicious edits by an actor who controls
both the private journal and database.

Every queued operation reruns its authority/ownership guard, including after
filesystem waits. A failed write or fsync makes the owner refuse further work
until reopened for inspection. Close waits for queued I/O and descriptor
closure before releasing the flock. A failed close is not proof that work
ended. No SQLite transaction is held by this module; its caller must keep
filesystem promises outside database write transactions.

## Observation and recovery boundaries

`observe` only inspects source and staging metadata. It distinguishes a match,
a missing location, a changed identity and unsafe parent directories. A new
occupant is preserved; even a changed hardlink count remains uncertain. An
observation never repeats a filesystem action or establishes inactivity.

A complete consumer must still implement no-clobber staging/recovery,
post-effect verification, source and sidecar claims, immutable audit,
availability projection, crash/restore reconciliation and a separate purge
review. Receipt replay must inspect current locations rather than execute the
effect again. The primitive's recorded outcome is a caller assertion, not a
substitute for those fresh checks.

## Evidence

`tests/media-lifecycle-journal.test.ts` passes 12 checks using real disk files,
flocks, a real SQLite witness and separate processes. They cover replay,
occupied and linked locations, symlinks, rollback, truncation, malformed chains,
queue contention, fresh guards, failed fsync, close/drain and verified SIGKILL
after a durable intent and during a partial append. Fixture code performs the
staging/recovery moves; no product filesystem consumer is inferred from them.
Source hashes remain unchanged, and torn logs are never repaired.

Five scratch mutations are caught after a clean baseline: missing database
witness, bypassed ahead-of-database review, missing fsync, early unlock and a
missing chain check. Product files remain unchanged during those checks.

The same 12 checks also pass in an isolated Node 24 container with networking
disabled, read-only source/root and task-owned writable fixtures. The existing
image supplies the runtime; this code is mounted from the checkout. That is
unbundled compatibility evidence, not acceptance of a newly built image.

This is not image, browser, real-library, physical-device or full lifecycle
acceptance. [Implementation goals](implementation-goals.md) retain the remaining
work.
