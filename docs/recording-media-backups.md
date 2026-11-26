# Recording availability and backup references

The archive readers and backup format now support retained recording history
whose media is hidden or purged. **This is a prerequisite, not a removal engine.**
It does not enable removal, retention or orphan actions, and operators should
not edit availability rows manually. Reviewed metadata-only hide and recovery
are implemented separately in [recording-lifecycle.md](recording-lifecycle.md).

## One reference definition

`src/server/recording-media.ts` is dependency-free except for SQLite types and
writes no schema. A missing `dvr_recording_media` table or recording row means
`available`. Known states are `available`, `hidden` and `purged`; unsupported,
ambiguous or orphaned metadata refuses archive operations.

Hidden recordings retain every payload, initialization fragment and encryption
key reference. Only an explicit purged recording stops contributing references.
Assets shared with any available or hidden recording remain required. Missing
track membership is conservative and does not establish that an asset is unused.
Backup, verification, inspection and both recovery paths use this same graph.
Recovery from an older backup does not recreate purged-only media.

The read-only `recordingArchivePurgeGraph` helper partitions a proposed set of
up to eight recordings into shared and exclusive payload/init/key hashes. All
its reads use one SQLite snapshot. It changes no media state or history and
does not authorize deletion; an eventual purge must recheck it under its
publication barrier and exclude every outstanding asset pin.

## Backup and removal exclusion

On Linux, online backup takes a shared `flock` on the archive's immutable
`.owner` inode before taking its SQLite snapshot. It keeps the descriptor until
every asset and the completion manifest have been written and closed. Multiple
backups and read-only inventory can share the lock. Both repair paths take an
exclusive lock, which future reviewed byte removal must also acquire. A busy
archive refuses promptly; no retry or file action runs automatically.

The guard verifies the marker's identity, link count and contents and the held
directory's identity. It neither creates a lock file nor rewrites ownership.
A reviewed filesystem helper can explicitly inherit the descriptor, keeping
exclusion after the parent crashes until that helper exits. Closing releases
only that descriptor; code must never call `LOCK_UN` or unlink the marker.

This lock coordinates current backup/recovery commands and future removal. It
does not replace recording/asset media claims, publisher pins, the write queue
or a durable purge journal. Ordinary capture and playback remain independent
of this archive-wide backup lock. Older Lantern binaries do not take it; stop
them before enabling a future removal policy against the same archive.

Recording details and history remain readable. Hidden/purged recordings report
`available: false`; viewer admission and all master, track, asset and HEAD reads
refuse. In-progress response bodies repeat the current availability check before
each pull. Availability changes do not write progress or rewrite capture history.
Existing clients already use the `available` field.

## Backup formats

- `lantern-backup-v1` remains the emitted format when every recording is available.
  Existing v1 bundles still verify and restore.
- `lantern-backup-v2` is emitted when any recording is hidden or purged. Its
  `recordingMedia` section contains protocol 1 and the exact ordered list of
  unavailable recording IDs/states from the database snapshot. The snapshot
  checksum, reference set and this metadata must all agree. Missing, extra,
  duplicated, downgraded or contradictory metadata refuses verification.
- Old v1 readers reject v2 before creating a restore destination. Changing a
  v2 manifest label to v1 cannot bypass the current verifier, even when all
  assets happen to be shared and the reference counts are identical.

A v2 restore preserves native recording/track/fragment/progress rows and their
availability, copying only still-required assets. An entirely purged archive
can therefore restore with no media assets and its history intact. Existing
restore rules still revoke sign-ins and pause background work.

## Verification and remaining work

Seven new generated-fixture checks cover shared/hidden/purged payload/init/key
graphs, v1 compatibility, strict v2 binding, old-backup recovery, entirely purged
archives, schema rollback and actual viewer-body revocation. They pass alongside
22 existing affected Node checks and three recording-player web checks. An
additional probe runs the exact pre-change v1 reader against a new v2 bundle
and verifies refusal before any destination is created. The frozen 578-input
validation passes typecheck and preserves its inputs and owned cleanup.

These fixtures model the future producer by inserting private availability rows;
they do not prove a reviewed hide/purge workflow. The actual producer, irreversible
effects, asset/publication/backup-owner coordination, retention, orphan actions,
independent review and the actual producer's image acceptance remain required before recording
cleanup exists. No real service, user media or physical device was used.

The frozen runtime image additionally passes five checks through its packaged
CLI and compiled handler: v1 backup compatibility, v2 graph/metadata, verified
restore, purge-aware recovery and unavailable recording routes. The Docker
package includes the new dependency-free source module used by the offline CLI.
Its hash matches the frozen source, all inputs remain unchanged and owned
containers/volumes/scratch are removed. These tests use generated byte assets;
no recording deletion engine or physical decoder acceptance is inferred.
