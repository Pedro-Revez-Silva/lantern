# Backups, restore and recording storage

The remaining work queue is in [implementation goals](implementation-goals.md). Linux live-cache ownership now uses a [crash-released kernel lease](cache-recovery.md); util-linux is included in the container image. Do not remove `.lock` from a running cache. Empty flock guards recover despite reused PIDs after an abrupt exit. Legacy PID-only locks remain refused: stop all older servers and configure a new empty cache on the first upgrade. Never run or roll back an older image concurrently against that cache. Cache files are derived data and remain outside media backups.

[Hardware encoding](hardware-encoding.md) is an explicit VAAPI deployment option for whole-file SDR Auto. The separate Compose override needs one render node, its group and a matching userspace driver. Software is the default; availability is proven by an encode/decode check in each server process, and failures are shown without automatic backend substitution.

The optional [ntfy alert transport](notification-ntfy.md) has a separate explicit enable switch, HTTPS topic and runtime bearer token. It shares the existing profile opt-in, destination-change hold and restore-disable safeguards. Implementation and loopback tests do not enable or contact a real destination.

[Deluge acquisition](deluge.md) is an explicit alternative to qBittorrent and Transmission. Configure its Web UI endpoint, runtime password and exact connected-host ID; jobs remain bound to that backend and daemon. Startup transactionally upgrades the downloader-binding constraint while preserving existing rows. A disconnected Web UI or different daemon refuses work, and a lost add response stays unknown until full-hash reconciliation. Deluge is never selected as a fallback.

Use `bun run ops` for local operator tasks. The command reads `.env` for `LANTERN_DB` and `LANTERN_RECORDINGS_ROOT`; explicit `--database` and `--recordings` override those paths. It never loads production service credentials into reports or contacts an external provider.

[Upcoming programme search](programme-search.md) uses the existing configured guide and refresh policy, with no extra setting or playback cache. Browsing claims no tuner; confirmed airings use the existing recording storage and admission limits. SQLite backups include reviewed-confirmation receipts. An identical retry reports the retained recording’s current state and never requeues a cancelled recording; scheduling again requires a new review.

[Strict provider-HLS pause/rewind](provider-hls-timeshift.md) uses the existing timeshift setting and live-cache allowance. A one-minute window reserves about 169 MB per channel; 30 minutes needs about 2.8 GB. The sampler adds provider polling/media traffic while sharing one logical tuner slot, and only overlapping reads coalesce. Its files and index are temporary derived cache, excluded from backups; ordinary DVR archives and capture stay independent. Unsupported streams or insufficient cache keep ordinary live available.

## Create and verify a backup

```sh
bun run ops backup --database /disk/lantern.sqlite --recordings /disk/recordings --destination /disk/backups/lantern-new
bun run ops verify --source /disk/backups/lantern-new
```

The destination must be new and separate from source data. SQLite's online-backup API captures a consistent database including WAL changes. The snapshot determines the exact set of published recording assets to copy, including initialization fragments and AES keys. These assets are immutable and recording deletion is disabled, so recording capture can continue during backup. Derived playback caches, uncommitted staging fragments, unreferenced assets, personal media folders, torrent payloads and service configuration are excluded. The optional [live pause/rewind window](live-timeshift.md) is another derived cache: its index is process-local, segments stay only in the private live cache, and restart/last-lease cleanup discards it. It is not part of a recording backup. Size the live cache for each active channel’s full requested window; a reservation that does not fit keeps ordinary live and reports buffering unavailable. A database referencing recordings requires its matching archive root; missing, corrupt, foreign-owned or symlinked assets fail the backup rather than producing an apparently complete archive.

[Recording availability and backup formats](recording-media-backups.md) share one effective archive-reference graph. Ordinary available recordings still emit v1; hidden/purged metadata requires v2, which old readers refuse before restoring. Hidden assets remain required and old backups cannot silently recreate purged-only media. These are read/backup prerequisites; no recording removal engine is enabled.

The completed bundle contains `lantern.sqlite`, referenced content-addressed assets and `manifest.json`. The manifest is written last and includes SHA-256 checksums; interrupted/incomplete bundles cannot pass verification. Verification also checks SQLite integrity/foreign keys, archive identity, unique asset references and each content address. Database copies/checksums stream in bounded chunks. Directories are private (0700) and files are private (0600).

Verification uses a private copy of the checksummed main database and needs temporary disk space for that copy. Both backup formats require a self-contained database. If verification reports a WAL outside the checksum, create a new backup from the original database. Earlier versions could approve such a bundle and omit the WAL contents during restore.

Backups contain password hashes, personal history and potentially recording decryption keys. Keep the bundle private and use encrypted storage/transport appropriate to the host. Verification detects damage and inconsistency; it is not an authenticated signature against an attacker who can replace both data and manifest.

## Restore into a new instance

```sh
bun run ops restore --source /disk/backups/lantern-new --destination /disk/lantern-restored
```

Restore first verifies the complete backup, then creates a new directory containing `lantern.sqlite` and, where applicable, `recordings/`. It refuses existing destinations and never overwrites the source instance. Asset bytes and the database checksum are checked again while copying.

Reviewed [multi-episode registrations](combined-episode-segments.md) and their per-range positions, viewing associations and confirmed receipts remain SQLite backup state. Old two-range storage upgrades transactionally at server startup to allow up to eight ranges; all existing rows and foreign-key relationships are retained. Restore accepts either storage version, keeps confirmed registrations and removes pending reviews/grants under the existing restore contract. External source media remains separate from the backup.

Reviewed [guide-to-native episode links and recording rules](dvr-episode-identity.md) are also backed up. Restore keeps confirmed links, change records and immutable recording identity snapshots, disables every native-episode rule and drops unconfirmed link/rule reviews. Rules need an explicit fresh review before they schedule again. Existing exact-title and manual captures keep their separate identities.

Reviewed [metadata attachment extensions](metadata-attachment-extensions.md) and provider-ID baseline evidence are append-only SQLite state and survive backup/restore. Restore removes unconfirmed extension previews; a restored installation requires a new review before adding links. Confirmed receipts, original decisions, native IDs and personal viewing state are retained.

Accounts, profiles, requests, catalogue identities, recording metadata, audit trails and personal playback positions survive. The installation key for [MPEG-TS source revisions](tv-program-selection.md) is in SQLite and survives the same restore. Programme selections remain external configuration; a new database creates a different key and requires review. Source, guide and age bindings must be reviewed when a selection changes. Reviewed [absolute/date source aliases](source-coordinate-aliases.md), their append-only changes and exact file-coordinate provenance are stored in SQLite and survive the same backup/restore; external source media is still configured and preserved separately. All device sign-ins and pending TV pairings are removed, automation configuration is disabled, and pending/running jobs are cancelled. Scheduled/active captures retain their media/history but become cancelled with a restore audit event; retry a still-valid window explicitly. Completed recordings and trimmed copies remain completed, with their provenance and private progress. Queued/running/retrying trims become cancelled and need a new review. No acquisition, capture or trim starts merely because data was restored.

[PGS caption burn-in](pgs-captions.md) uses the existing private playback cache and processing budget. Its extracted subtitle tracks and in-memory display index are derived data, excluded from backups; selection belongs to the playback session and adds no database migration. First selection reads the source track once under the documented byte/time limits. Cropped composition objects use the same budgets: the whole decoded bitmap counts even when only a tiny rectangle is visible. A fresh cache reconstructs it on demand. [Forced captions only](pgs-forced-captions.md) is an explicit per-track playback choice with a separate rendered-video identity; All retains its existing cache identity. It adds no stored display preference or backup requirement. [PGS on reviewed episode ranges](range-pgs-captions.md) uses the same extracted index and bounds, maps captions to exact source frames and separates captioned output with `range-pgs-frames-v2`; Off and whole-file keys stay unchanged.

Configure a stopped server with `LANTERN_DB` pointing to the restored database and `LANTERN_RECORDINGS_ROOT` to its matching archive. Use new empty playback/live caches and a separate private disk-backed trim workspace (`LANTERN_RECORDING_EDITS_ROOT`). Reconfigure external media/download roots and runtime secrets separately; those source files are not included or moved. Start the restored instance deliberately, sign in and check representative playback before enabling automation. Do not point two server writers at one database/archive.

## Inspect and repair missing recording media

```sh
bun run ops inspect --database /disk/lantern.sqlite --recordings /disk/recordings
bun run ops repair --database /disk/lantern.sqlite --recordings /disk/recordings --source /disk/backups/lantern-new
```

Inspection checks archive ownership and reports missing/damaged referenced hashes, unreferenced filenames and staging entries. It is read-only. Repair verifies the full backup and matching archive identity, then restores missing referenced assets using exclusive creation. A new recording not present in that backup remains reported missing. Damaged existing assets, staging and unreferenced files are preserved for operator diagnosis. These offline inspection/repair commands perform no deletion, overwrite, automatic retention or reconstruction of unavailable media. Stop capture while performing repairs or investigating filesystem changes.

An unused name can still belong to a publisher that has not committed its
recording reference. The separate [orphan evidence inspection](recording-orphans.md)
assesses up to 32 exact selected hashes with ownership, age, content and fresh
reference checks:

```sh
bun run ops inspect-orphans --database /disk/lantern.sqlite --recordings /disk/recordings --asset HASH_WITHOUT_BIN_SUFFIX
```

This command only observes. A candidate result never permits removal and the
command never clears an owner, repairs a reference or starts a lifecycle action.
Its explicit evidence budgets and managed-journal limits remain in the feature
contract; incomplete evidence stays unresolved.

## Recover damaged assets while preserving evidence

With **every archive writer stopped**, use a new private quarantine directory outside the database, archive and backup:

```sh
bun run ops recover --database /disk/lantern.sqlite --recordings /disk/recordings --source /disk/backups/lantern-new --quarantine /disk/recovery/incident-new
```

Recovery verifies the entire matching backup, copies each damaged original into quarantine, checks that its identity/content remained stable, and syncs a recovery journal before replacing the archive entry with verified bytes. Missing entries are created exclusively. Symlinks/non-regular assets, overlapping/existing quarantine destinations, changed files and insufficient free space fail safely. The quarantine and `recovery.jsonl` survive interruptions; inspect them before retrying with another new directory. Captured media unavailable in the backup remains reported unresolved. Database metadata, progress and history are unchanged. This command cannot reconstruct media absent from all backups, and does not reconcile or delete unreferenced/staging files.

## Monitor backups and server health

```sh
bun run ops status --database /disk/lantern.sqlite --recordings /disk/recordings --source /disk/backups/lantern-new --max-age-hours 48
```

Status is read-only and reports database integrity, queue/capture counts, archive damage/missing references, free disk space and verified backup age. Exit status is 0 for healthy checks, 2 for reported health failures and 1 for invalid/unreadable data. Backup freshness is checked only when `--source` is supplied; no backup is inferred from an omitted path. The command can be run by a local monitor, but no timer, external notification or off-host backup destination is configured automatically.

Native administrators also have a **Server status** panel under **Library and settings** with read-only database, queue/lease and recording-drive checks. It exposes configured-service flags without credentials, provider addresses or filesystem paths. Configuration flags do not establish live service availability. **Manage requests** offers filtered, cursor-paged job browsing beyond the latest 100 rows. Optional [job event retention](job-retention.md) is off by default and requires administrator preview and confirmation. It removes only eligible older events of finished jobs, preserving every job control row and each job’s recent history. Database backups include the policy and reviews; restore turns retention off and clears reviews so restored history cannot be pruned until another explicit confirmation. Media and personal viewing history are unaffected. The [job-event timeline export](job-event-export.md) is a separate read-only download of permitted stored chronology under current job filters. It excludes diagnostic messages, payloads, people and provider details; it cannot restore jobs or removed events.

The independent **Runtime metrics** panel and private `GET /api/manage/metrics` report observed shared-worker outcomes/durations, tuner/transport usage and media-slot/cache pressure. A thirty-second sampler keeps sixty samples; a separate 512-attempt ring summarizes up to thirty minutes, with explicit reduced coverage. Gauges read existing in-memory owners without filesystem checks, provider calls or lease changes. No title, channel, account, profile, device, file or provider identifier is included. Counters reset on process/Store restart and are absent from backups. The offline status CLI cannot observe another process’s memory; use the running server’s panel/API. See [semantics and limits](operational-metrics.md).

Integration tests exercise a live SQLite snapshot, complete recording recovery, retained profile progress, checksum corruption, existing destinations, path overlap, symlinks, missing-fragment repair and disabled restored sessions/work. This is a local restore rehearsal; external backup storage, disaster recovery on another host, service deployment and monitoring still require operational acceptance.

Raw live processing is selected with `LANTERN_IPTV_VIDEO_MODE=adaptive` or `copy`; unset keeps adaptive. The TV guide administration page reports the configured and running modes. Copy consumes the source bitrate and may need a larger cache, especially at 4K; a lower cap cannot invent a smaller rendition. Changing it invalidates live/DVR source bindings. See [the strict remux contract](tv-remux.md).

[Trimmed copies](dvr-edits.md) are published through the ordinary recording archive and count towards its allowance. Backups include their fragments and provenance through the same immutable asset inventory. Temporary decrypted reconstruction files are excluded. Scratch cleanup requires a non-symlink ownership marker matching this archive; unrelated files and foreign markers are preserved. Partial publication failures can leave unused content-addressed assets for read-only inspection; no automatic media removal is introduced.

[Provider tuner groups](tuner-groups.md) optionally partition live/DVR logical-channel capacity by original source origin through `LANTERN_IPTV_TUNER_GROUPS`. The global tuner limit still applies. Native administrators see safe used/limit status in TV guide settings. Invalid configuration blocks provider admission; forecasts explicitly refuse to promise availability when configuration or source bindings cannot be trusted. Budget/name changes preserve source identity; assignment changes require reviewing affected schedules/rules. These are channel-slot budgets, not HTTP/TCP connection limits.

[Provider HLS read sharing](provider-hls-pooling.md) is process-local and needs no configuration or backup changes. It bounds overlapping eligible raw reads to 64 entries, 256 attached requests and 64 MiB reserved, with a 30-second read deadline and 60-second replay bound. Native administrators see safe aggregate counts in TV guide settings; reading status never creates the pool. Completed responses are never reused. Private, compressed, oversized, unbounded media and saturated requests keep the direct path. This reduces duplicated overlapping reads without limiting all provider HTTP/TCP connections.

[Guide episode evidence](dvr-guide-evidence.md) is persisted with the guide, and new-only schedules retain their source-bound policy snapshot. Existing rules default to all-airings; no environment setting enables new-only automatically. Backups include these tables through SQLite. Restore keeps the existing disabled-rule/cancelled-recording behavior, and retried new-only recordings recheck their target broadcast. Provider labels are assertions, not proof of captured content; feeds without explicit new markers can produce no new-only schedules.

## Reviewed local-series metadata attachment

[Reviewed provider attachment](metadata-attachment.md) keeps native episode identities and numbering while attaching one TMDB series through explicit episode decisions. Its immutable attachment/mapping/audit tables and expiring reviews are included in the normal SQLite backup and isolated restore. It has no new environment variables and does not alter media files or viewing state. Provider season loading remains paused for attached series; provider replacement and later episode extension are separate work. Real TMDB and restored cross-host acceptance remain unverified for this slice.

Reviewed [combined episode ranges](combined-episode-segments.md) are backed up as database ownership, immutable frame ranges, catalogue identity observations, independent episode positions and source associations. External library media must still be mounted at the attested location; no source video is copied into the backup. Restore preserves these rows, clears every range-progress grant, and removes only unconfirmed navigation/candidate/review staging. Missing, moved, replaced or offline sources remain unavailable; restore never re-attests new bytes. Older missing files without an observed physical identity cannot gain invented historical provenance.

[AES-128 identity-key provider rewind](provider-hls-aes.md) uses the same cache and opt-in window. The sampler fetches a key afresh for every encrypted segment through the source origin policy and never stores keys or ciphertext on disk. Private/no-store key responses are transient; private/no-store media remains refused. HTTP/TLS and key-service configuration remain the operator’s responsibility. This adds no permanent recording or backup content.

[Reviewed conversion of a catalogued whole episode](existing-file-range-conversion.md) keeps the same file record and rowid, original scan/identity/correction/label/sidecar evidence, and an immutable before/after audit alongside the range registration. Backups retain those rows. Existing staging cleanup clears unconfirmed conversion tokens/reviews during restore; confirmed conversions/receipts stay. Missing or changed physical media is never re-attested, and a conversion cannot be undone by a rescan.

[Permanent media protections](media-protections.md) have a native-administrator API and [web/Samsung controls](media-protections-ui.md). Backups keep the flags, append-only changes and confirmed receipts; restore drops only pending protection-removal reviews. Keeps block new lifecycle moves; removing a flag is a reviewed metadata change, not permission to move or delete a file. Recording retention and separate library/recording purge policies are implemented off by default. Staged-orphan removal is undergoing independent review; library retention and native administration remain open.

[Reviewed tuner policy](dvr-tuner-policy.md) defaults to sharing without reservations. Administrators can explicitly review reservation or due-recording preemption; no environment variable enables it. Backups keep policy reviews, receipts and the bounded audit. Restore turns the policy off, clears pending reviews and keeps confirmed receipts; replays report current restored state. Lost administrator authority pauses it without automatic resumption. Runtime holds and private interruption reasons are process-local. No policy gives a recording permission to stop another recording.

[Media work claims](media-work-claims.md) fence library scans, capture/trim work, archive I/O/publication, direct file/sidecar reads, pending/paused VOD, shared cache work, downloaded-file import and reviewed binding/range operations against future lifecycle work. Backups may include active claims; restore clears these old-worker claims and their resource rows, preserving the source database. Ordinary expiry or process/database closure does not prove I/O ended, so claims are not automatically pruned. Claims alone are not permission to move media. The separately reviewed library recovery policy mounts the persistent cutover, journalled quarantine and explicit reconciliation; library purge has its own reviewed policy. Recording retention is implemented; library retention is in progress.

[Recording viewer lifetimes](recording-viewers.md) have server-side paused-viewer ownership. Older untracked reads conservatively block archive cleanup, and process-local viewer ids expire across restart. Web/Samsung/Android client integration is implemented. The explicit library recovery policy applies the persistent local cutover; archive cleanup and unresolved-owner reconciliation remain separate requirements.

The [lifecycle journal](media-lifecycle-journal.md) records synced private intent/outcome evidence and compares a saved database witness. [Library quarantine and recovery](library-quarantine.md) now mount its consumer behind an off-by-default, unrestricted-admin review. Configure a private recovery directory on the library's same mount through `LANTERN_LIBRARIES`; enabling strict admission drains older local players. Turning the policy off retains strict admission until restart. Restore turns the policy off and requires explicit reconciliation of journal evidence before any new move. Nothing is replayed or permanently deleted automatically. Occupied original paths refuse recovery without overwriting them. Independent review is complete; its bookkeeping findings are fixed and verified in the runtime image. Real-library and device acceptance remain separate.

The internal [Linux no-clobber move helper](media-filesystem.md) can move an exactly reviewed source into an empty destination on the same mount and sync directory changes. The explicit library recovery policy mounts its consumer. Permission sent without a verified reply requires journal reconciliation, never an automatic retry; an uncertain or occupied destination must be preserved. The Docker build supplies the helper without adding a runtime compiler. Automatic library retention remains unimplemented; permanent library removal requires the separate reviewed policy below.

[VOD ownership](playback-ownership.md) has strict confirmation and 60-second
tracked lifetimes, renewed every 15 seconds while playing or paused. Shared
builds retain their own source claims through actual process/output closure.
Bare/raw and unknown older-client lifetimes remain protective until an explicit
reviewed cutover. Restart, expiry or an unreadable stop never establishes that
source work closed. The journal's verified guard is inherited by each move
helper so parent death cannot release exclusion while the helper still runs.
These primitives do not enable media removal or replace reconciliation.

[Aligned provider variants](provider-hls-ladder.md) reserve a complete pause
window for each of two or three admitted variants before sampling begins.
Budget approximately 169 MB per variant for one minute. All variants must share
validated source clocks and cuts; one failed member stops the whole temporary
buffer. Ordinary live and DVR continue at the provider head.

[Reviewed library permanent removal](library-purge.md) has a separate off-by-default
policy, requires library recovery actions, and enforces a reviewed recovery
window (seven days by default). Verified removal retains catalogue/history and
writes durable tombstones. Restore switches the policy off; reconciliation
observes journal evidence and adopts proven tombstones without repeating a
deletion. Recovery cannot recreate removed bytes. Native deletion review is
complete; revised reconciliation image acceptance remains pending.

[Recording hide/recovery](recording-lifecycle.md) is separately off by default
and requires an unrestricted native administrator. Enabling persists strict
recording-viewer admission and waits for actual older-reader closure before
hides are allowed. Hide changes availability metadata only. Recovery reviews
the exact owning operation/revision and can run while the policy is off or
paused. Restore switches this policy off and removes unconfirmed reviews while
retaining hidden state, confirmed receipts and every archive byte. Turning the
policy off retains strict admission in the process until restart. Recording purge
and web retention have separate off-by-default implementations described below;
orphan byte actions remain unmounted.

Hide/recovery reservations are now released in the same transaction as their
metadata changes. A failed release rolls the decision back. Later management
reads/retries can settle only an expired reservation with the feature's exact,
immutable metadata-only id/owner/scope evidence. This owns no media I/O and is
separate from filesystem or viewer reconciliation; foreign, changed and unknown
owners stay protective. The [recording contract](recording-lifecycle.md) explains
this narrow remedy and retained backup evidence.

External-audio rewind admits the full three-member window before any child read, even when a viewer chooses one language or a low quality cap. Its first slice accepts one video version and two aligned clear AAC-TS tracks; other external-audio combinations keep their explicit refusal. See [the resource and format limits](provider-hls-audio.md). DVD caption rendering uses software Auto and requires supported palette/canvas/timing metadata; [its limits](dvd-bitmap-captions.md) remain explicit. Neither change enables media cleanup or downloads.

## Recording archive exclusion checkpoint

Current backup and inventory commands use a shared Linux lock on the archive's
existing `.owner` inode; repair and recovery require an exclusive lock. A busy
operation refuses promptly. No ownership file is rewritten, and a crashed parent
cannot release a lock still inherited by a reviewed filesystem helper. Keep the
marker in place. See [recording backup references](recording-media-backups.md).

These checks prepare recording purge; they do not enable it. Older binaries do
not take this lock, so they must be stopped before a future recording-removal
policy can operate on the same archive. The eight packaged CLI checks use only
generated fixtures. Actual removal, retention and orphan workflows remain separate.

Whole-file Auto now uses the [source-clock revision](whole-file-vod-clock.md).
Its `segment-clock-v3` entries replace affected derived segments within the
existing quota; source bytes and saved positions are not rewritten. A bounded
end-discovery refusal can require Original or a later retry. Original, Remux and
reviewed-range cache identities retain their existing paths. The verified image
checkpoint is isolated from the concurrently implemented recording-purge slice.

[Recording permanent removal](recording-purge.md) is a separate, off-by-default,
reviewed administrator action for hidden recordings after their recovery window.
Stop every older Lantern binary sharing the database or archive before enabling
it. Shared media remains, backups exclude removals, and restoring an older database
over an already-purged archive requires explicit reconciliation; it cannot restore
deleted bytes. No automatic retention or orphan cleanup is enabled by this slice.

Recording-purge review fixes preserve shared-only removal decisions after
restore, mark even pre-lifecycle backups for reconciliation and leave uncertain
outcome writes interrupted until the journal is read. Candidate planning uses
four indexes installed during startup; requests refuse missing or changed
indexes rather than rebuilding them under a live write lock. A reviewed
[return of intact staged bytes](recording-purge-return.md) is now implemented for
a removal stopped before unlinking. Independent review and packaged integration
acceptance remain required; recording purge stays unaccepted for use until those
checks are complete.

[Finite provider catch-up](provider-catchup.md) defaults off. The operator selector
`LANTERN_IPTV_CATCHUP=reviewed` permits administrators to review source-bound
archive candidates; it does not enable a playlist declaration by itself. Restore
turns decisions off and drops pending reviews while preserving receipts and the
audit trail. Catch-up uses its own tuner lease, never schedules a recording and
writes no viewing history or progress. Its finite TS/default/append slice is
implemented with synthetic checks. Independent access/lifetime review findings
are repaired and packaged server/media checks pass; real-provider, browser and
physical-device acceptance remains pending. Limited
profiles now require an explicitly declared guide stop. Existing guide rows
remain unknown until a fresh XMLTV source supplies that evidence; reopening the
database never promotes an inferred end.

A [staged-recording return](recording-purge-return.md) can follow reconciliation
after restoring a database from before hiding existed. That reviewed return
creates a fresh hidden receipt and audit entry; a separate recovery is still
required before playback. Verified extra private copies stay on disk and count
toward usage. Duplicate-copy returns use journal version 2; stop older binaries
first, because a version-1-only reader refuses the newer journal. A stopped
continuation preserves the previous private-slot identity and reconciliation
observes that slot rather than treating an absent published name as lost media.
No retention or orphan cleanup is enabled by these repairs.

## Reviewed recording retention

[Recording retention](recording-retention.md) is a separate, off-by-default policy
under Automation. An unrestricted native administrator selects exact owners,
completion or age, and a 7–3650-day threshold. Age only proposes and requires an
explicit unwatched acknowledgement. Automatic hiding additionally requires the
completion basis and its own acknowledgement. The hide/recovery policy must
already be active and older recording readers fully drained. Retention never
enables hide/recovery or permanent removal, and never moves or deletes bytes.

Current progress, permissions, storage, keeps, viewers, claims and media evidence
are checked again through the existing reviewed hide. Policies pause when their
confirmed dependencies change and never resume automatically. Restore turns
retention off with a new revision, clears unconfirmed reviews/pending proposals
and the worker lease, and keeps confirmed receipts, audit and hidden state. The
`RECORDING_RETENTION_RESTORE_SQL` island precedes the lifecycle restore block so
an already-confirmed hide can be adopted before pending hide reviews are cleared.

Both independent-review policy/UI findings are repaired and pass focused host/web and Node 24 verification. An observed dependency change remains paused after a refused or rolled-back attempt; checking an unknown dismissal covers every exact target across all proposal pages. Current application-image, browser and device acceptance remain pending.
Samsung/Android administration, library retention and orphan byte workflows are
not enabled by this recording-only slice.

## Reviewed joined episodes and server versions

[Joined episodes](episode-parts.md) are created by explicit review from an
episode's Version labels panel. Order and every audio/caption mapping are
selected per file. Confirmation preserves the catalogue/provenance rows and
records immutable membership. Whole-member, raw and sidecar access is refused;
the one Auto source uses its own total-time grant and history.

Restore retains membership, progress and viewing associations, and drops
pending reviews and grants through `PARTS_RESTORE_SQL`. Stop older Lantern
server binaries before using a database containing `episode_part_members`:
they do not enforce this membership and can offer members as ordinary versions.
Older client builds are refused by the current server's required contract.
Independent review is complete and its three expiry/numeric findings are
repaired. A database wait never extends an unconfirmed review or a progress
grant, and Android requires exact integer contracts. Apple support and current
package/device acceptance remain pending. [Per-file combined-download boundary
review](combined-download-review.md) is implemented with its initial review
findings repaired; independent media and current-image acceptance remain open.
