# Media work claims

The lifecycle foundation now has internal cross-connection operation claims.
Library scans acquire a claim for each library before reading it, keep it while
traversing and probing, and check it again inside their catalogue commit. A
conflicting lifecycle claim refuses a new scan. A lost scan claim refuses the
whole library commit, preserving existing files, catalogue and personal state.
Claims do not grant access or authorize any filesystem action.

Recording capture acquires its recording claim before taking the worker lease
or opening a provider. A conflicting maintenance operation leaves it scheduled
for retry. Trim analysis protects its source, and the trim worker holds both
source and future-copy claims through rendering, publication and workspace
cleanup. Losing ownership stops further publication. Existing worker authority,
guide/source checks and tuner policy still apply.

Archive reads are claimed until their file descriptor closes. Asset writes are
claimed while queued and written. Capture and trim publication use held asset
pins that span writing the bytes through committing their database references,
including initialization fragments and encryption keys. The commit rechecks
each pin. Identical concurrent publishers share bytes but retain independent
pins, so one cannot release another's protection. An abandoned write can leave
an unreferenced asset; it is retained for later reviewed reconciliation.

Whole-file stream bodies also hold file claims from open through actual
descriptor closure. They carry the observed physical identity and parent library,
so maintenance on another catalogue alias or the library conflicts too. Reads
are demand-driven, in chunks of at most 64 KiB, with no prefetched chunk while
there is no demand. HEAD checks protection without opening a body; malformed
ranges retain their existing 416 response and leave no claim.

The stream rechecks its current profile/access, catalogue binding, authorized
path, physical stat identity and claim after waits and before delivering each
chunk. Source changes or revocation discard the pending bytes. Cancellation
waits for a pending open/read and actual descriptor close before releasing
protection. A failed close leaves an unresolved claim. These are metadata
identity checks (device, inode, size and nanosecond modification time), not
content hashes or guarantees about bytes already delivered to a viewer.

Sidecar subtitle reads claim both their own physical source and the parent media
file, including its aliases. They use the same bounded reader and current-profile
checks before returning converted text. The existing 2 MB bound, SRT conversion
and combined-file raw-caption refusal remain in effect.

Reviewed catalogue changes hold their source too. Single-file binding
correction, never-catalogued range registration and catalogued-file range
conversion take an ordinary `conversion` claim on the native file ID (for a
registration candidate, the ID its registration would create), the parent
library and the observed device/inode. Inspection and review hold it from before
any FFprobe run (binding review runs none) until every probe has closed,
including output a descendant inherited, and write their review under it. Losing
ownership starts no further probe and refuses the review; the claim is released
only after the running probe closes. Confirmation claims the same scope in its
own short transaction, then rereads the actor and source and checks ownership
inside its write transaction. A maintenance hold or lost claim writes no
binding, registration, range, caption, audit or provenance change. A confirmed
review replays from its receipt without new ownership or probes. Commit-time
stat, realpath and folder checks stay metadata-only. The binding list, folder
browser and registration view take no claims.

Downloaded-file import also holds each native or future file ID, its recorded
parent library when present, and its physical identity before FFprobe starts.
All prepared files stay held through the one import transaction; losing any
owner refuses the whole commit. Acquisition authority, current device/profile,
title access, downloader binding and policy are rechecked after waits and inside
the commit. Cancellation or the existing probe timeout requests termination,
then waits for the process and inherited output to close before releasing
protection. Closing the database leaves the unresolved row protective. These
claims do not grant Lantern ownership of downloader payloads: cleanup still
excludes them, and import never moves or deletes their bytes.

[Explicit recording viewer leases](recording-viewers.md) now have server/API
ownership for playing and paused lifetimes, separate from progress/history.
Per-pull checks and pending-read counters keep the recording held until resource
work settles. Compatible untracked reads leave a conservative archive-wide
unknown-lifetime fence. Web and Samsung now maintain those lifetimes while
playing and paused. Independent client review and the reviewed/persistent
strict-protocol activation policy remain pending; no cleanup can bypass that
unknown fence. Archive lifecycle must use parent-bound exact recording/asset scopes;
whole-archive operations can claim the reserved parent. Capture, trim, asset
I/O/publication and viewers share that namespace. Historical recording/asset
owners without a parent tag also block whole-archive maintenance without any
rewrite of their rows. A fresh compatible recording read can recover from a
lost owner while leaving its predecessor protective; cutover drains all known
local predecessors before releasing them.

The SQLite claim and resource tables support library, file, recording and asset
scopes. Library scopes cover their members. File resources can carry the
observed device/inode to fence physical aliases across IDs and libraries.
Ordinary owners can share a source; lifecycle claims conflict in both directions.
A batch of at most 64 resources is acquired atomically in a short transaction.
Owner tokens are process-private and never appear in client responses.

Claims renew during work. Renewal acquires the write lock and rechecks the
current deadline before extending it, so a lock wait cannot resurrect an expired
owner. Expiry prevents further commits or renewal but does
**not** prove that a process or pending read has ended. Expired and abandoned
claims stay protective until their owner releases them after its I/O settles,
or a future reconciliation proves they are abandoned. A closed database alone
is insufficient. A failed release also leaves the row protective. There is no
automatic pruning of these safety records.

An interrupted library probe requests termination after its existing timeout or
abort, then waits for the child's `close` event before releasing its claim.
Inherited output handles must close too. The timeout bounds the kill request;
an uninterruptible OS operation can keep the claim held longer. This wait is
asynchronous and does not hold a database write transaction.

Backups can contain in-flight claims. Production restore clears those old-worker
claims and their resource rows without modifying the source database or media.
Backups predating the tables still restore. A future filesystem lifecycle engine
must separately reconcile its journal after restore before permitting actions;
clearing claims never provides that authorization.

Scan, capture, trim analysis/execution, archive file I/O/publication, direct
file/sidecar reads and reviewed binding, range registration and conversion are
integrated so far, including downloaded-file import and web/Samsung recording
viewer lifetimes. VOD playback/cache and other native client lifetimes still
need their ownership hooks. A short archive
read claim is not proof of an entire viewing session or of time watched.
Cleanup must also hold every relevant parent
library and physical alias, validate permanent keeps and ownership, and perform
fresh activity and identity checks. No cleanup, purge, retention or orphan action
is enabled by this foundation. See [permanent protections](media-protections.md)
and the [remaining implementation goals](implementation-goals.md).

The [private filesystem journal](media-lifecycle-journal.md) now records bounded,
synced intent/outcome evidence and detects divergence from a database witness.
Its observation API never moves media or retries an effect. Reviewed consumers,
availability projection and filesystem recovery/purge remain unimplemented.

The focused tests exercise real SQLite, separate processes and a crashed owner;
actual scans verify the commit fence and unchanged media. Actual DVR/trim
workers verify held publication, cancelled ownership, decoded generated capture
and unchanged source state. Handler tests verify exact raw/ranged bytes, caption
conversion, actual descriptor cleanup, physical-alias conflicts and late
profile/binding/identity refusal. Held I/O is simulated around real file handles;
the raw byte fixture is not a codec test. A synthetic child process verifies delayed output
closure, not codec behavior. Reviewed binding, registration and conversion tests
use the production handlers with generated media, peer holds on IDs, libraries
and aliases, and a separate process holding the commit lock while expiring the
claim. Actual backup and restore tests cover the inline CLI hook. Browser and physical-device acceptance are separate.
