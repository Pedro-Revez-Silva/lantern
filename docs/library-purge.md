# Reviewed permanent removal of retained library files

An unrestricted native server administrator can permanently delete the files
of **one** library quarantine operation that has stayed fully retained in
private recovery storage for at least the recovery window
([library quarantine](library-quarantine.md)). Each removal is its own review.
Nothing is ever removed automatically: not by quarantine, recovery, a missing
keep, watched status, polling, startup, reconciliation or a restore. HTTP is
never deletion permission and accepts no paths.

**Deleted files cannot be recovered** by Lantern, a restore or a
reconciliation. Catalogue rows, native file IDs, titles, episodes, versions,
captions' records, reviewed ranges, provenance, keeps and all viewing history
are kept and marked as deleted.

## Turning it on (off by default)

Permanent removal has its own reviewed setting, separate from library recovery
actions, and is off by default. Existing installations are not changed.

1. Library recovery actions must be on (strict viewer admission in force).
2. Review turning permanent removal on, choosing the recovery window: 1–365
   whole days, **7 by default**. The window is a minimum time in recovery
   storage, never evidence that nobody wants the files.
3. Cancel is first and focused. Acknowledge, then confirm within ten minutes.

Every change (on, off, a different window) is a new reviewed revision with an
immutable audit event; a removal reviewed under an older revision refuses. If
the enabling administrator is demoted, disabled or gets an age limit, removal
pauses and never resumes by itself. A restored database turns it off and forgets
unconfirmed setting reviews.

## Reviewing a removal

Only a quarantine operation whose state is `quarantined` (fully retained) is
offered, and only once its recovery window has passed. Partial, conflict or
unknown operations need recovery or reconciliation first. The window starts at
the operation's latest audit record (its projection or reconciliation).

The review lists the exact titles and native episodes, and counts media files,
linked names (hard-link aliases) and caption files, with an upper bound of
bytes whose last name is removed. Freed space is not promised: another copy, an
open file or a backup can still hold the bytes. Paths, devices, inodes, holds
and journal facts never leave the server. Preparing a review observes metadata
only; it writes nothing to media.

The review binds the actor, account, profile, library configuration, the exact
current identity of every retained entry (device, inode, size, mtime and link
count), catalogue bindings, captions and ranges, all current keeps, file
ownership, the recovery window and the setting revision. It refuses when:

- any keep protects a file (title, episode, file, combined range or a physical
  alias), including keeps added after the files were retained. A keep on
  **another** retained file is checked at its private location, so it neither
  counts as unprotected nor blocks unrelated removals; a file whose original
  path is empty for any other reason still makes protection unknown, and
  unknown refuses;
- an entry's link count is not exactly the number of its reviewed names (an
  unreviewed hard link exists anywhere on the filesystem);
- a player (active, paused or pending), cache build, scan, import, conversion or
  a foreign/crashed owner holds the files; an expired lease alone is never
  closure;
- recent or unreadable viewing activity, download-client payloads, samples, a
  restored database, a journal ahead of its witness or changed roots.

Confirm repeats every check after the body, lock and journal waits, under the
library journal flock, and again inside the claim transaction.

## The effect

1. An exclusive lifecycle claim is recorded atomically with the immutable
   operation (`action='purge'`), its claim link, the confirmed review and
   `pending` availability.
2. A v2 journal intent naming every slot, its private hold and exact identity
   is appended and fsynced **before any destructive step**.
3. For each entry (media and linked names first, then captions), a fresh
   synchronous guard rechecks authority, both settings and their revision, the
   window, ownership, bindings, every keep and activity; then the native helper
   (`lantern-media-fs purge-v1`) runs with the journal flock inherited as fd 3,
   so a dead parent cannot release exclusion. After a verified, closed report
   of removal, a removal receipt is appended and fsynced.
4. Both private locations are observed and the outcome is projected in one
   short transaction, with immutable tombstones (`media_purge_tombstones`).

No SQLite write transaction spans a helper, an fsync or an await.

### The helper's private hold

Linux has no "unlink this inode" call: `unlinkat` removes a name, has no
expected-inode argument (its only flag is `AT_REMOVEDIR`; an empty path with
`AT_EMPTY_PATH` is `EINVAL` — see the probe in the agent report), and an
`O_PATH` descriptor does not make a later name removal conditional. So the
helper:

1. verifies the private root (by device/inode, mode 0700, owner), the private
   item directory (beneath the root, no symlinks, same mount) and the entry's
   exact identity through an `O_PATH` descriptor;
2. after permission, creates a fresh, empty 0700 hold directory inside the item
   directory and moves the entry name into it with `RENAME_NOREPLACE`;
3. verifies that what arrived is the same inode as its descriptor, with
   unchanged identity, and that nothing re-occupied the entry name;
4. only then unlinks that single hold name, checks the inode lost exactly one
   link, removes the empty hold and syncs both directories.

Anything unexpected that arrived in the hold (for example a racing rename of the
entry name) is **never removed**: it stays in the hold and the outcome is
`held`, recorded as unknown. There is no copy, truncation, overwrite, retry or
Node unlink of media. `move-v1` and `--version` (`lantern.media-move 1`) are
unchanged; `--purge-version` prints `lantern.media-purge 1`.

**Boundary.** Between step 3 and step 4 only a process running as Lantern's user
or root could replace the hold's single name. Lantern's other processes are
excluded by the flock. Protection against arbitrary same-user or root
modification of private storage is not claimed.

## Outcomes

Each entry is `removed` only with a verified helper report (in memory or as a
journal receipt) **and** an observation that its slot and hold are both gone;
`retained` only when the exact inode is still in its slot, with the link count
its removed siblings explain, and no hold; otherwise `unknown`.

| Operation   | Meaning                                                                 |
| ----------- | ----------------------------------------------------------------------- |
| `purged`    | Every reviewed entry was removed.                                       |
| `partial`   | Some were removed, the rest are exactly retained. Nothing is undone.    |
| `not-moved` | Nothing was removed; files return to their exact prior owner.           |
| `unknown`   | Something could not be confirmed. Files stay unavailable and protected. |

Files become `purged` (every entry removed), `partially-purged`, `unknown`, or
return to `quarantined` (recoverable again). A partial removal can be followed
by a **new** review of exactly what remains; there is no automatic retry,
rollback or recovery of a removed entry, and recovery of a partly deleted
operation refuses.

Every raw, alias, ranged, caption and playback route refuses purged files. A
purged file's path stays refused forever, so a replacement placed there is never
re-attested by a scan; its former inode number no longer hides unrelated new
files (the full purge verified no name of it remained).

An exact repeated confirm, including after a lost reply, returns the original
operation and its current state without a second effect.

## Crashes, holds and reconciliation

A crashed purge leaves files `pending` and the library **Needs reconciliation**.
A helper that outlived its server holds the flock: every action answers 503
until it exits. Reconciliation observes only: it never repeats a removal.

- Intent written, nothing reported: `not-moved`, files recoverable.
- A removal completed but its report was lost (before the receipt): `unknown`
  for that entry and any sibling whose link count it no longer explains.
- Receipt written: that entry is `removed`; the rest are observed.
- An entry left in a hold (the helper was killed there): `unknown`; the bytes
  stay in the hold.

## Backups and journal format

Purge evidence is written as `lantern-quarantine-journal-v2` lines in the same
hash chain as v1 quarantine/recovery lines; a journal without purges stays
v1-only. A v1-only reader (an older Lantern) refuses a journal containing a v2
line with "invalid; it was preserved" (held, 503) instead of misreading it, so
an older server cannot act on that library until upgraded.

A restore performs no byte action and turns permanent removal off. A database
from **before** a purge sees the journal ahead and must be reconciled: the purge
is adopted from its receipts, files become `purged` and tombstones are recorded
again; it cannot materialize deleted files, clear tombstones or enable a
setting. A database from **after** a purge keeps its tombstones.

## API (private, unrestricted native administrators only)

Same rules as [library quarantine](library-quarantine.md#api-private-unrestricted-native-administrators-only):
uniform 403 before any body, strict bodies and queries, `private, no-store`.

| Method | Path                                | Body                                     |
| ------ | ----------------------------------- | ---------------------------------------- |
| POST   | `purge-policy-previews`             | `{action, expectedRevision, dwellDays?}` |
| POST   | `purge-policy-previews/:id/confirm` | `{digest, acknowledge: true}`            |
| POST   | `purge-previews`                    | `{operationId, note?}`                   |
| POST   | `purge-previews/:id/confirm`        | `{digest, acknowledge: true}`            |

`status` includes `purge`; operations include `purgeable` and `purgeEligibleAt`
(advisory; the review re-establishes every fact).

## Web

On `/manage-requests`, in the library recovery section: the permanent removal
setting with its recovery window, and **Review permanent removal** on eligible
retained operations. The dialog lists files and counts, focuses Cancel, and
requires acknowledging that deletion cannot be undone. A lost or unreadable
reply keeps the exact request (only that exact retry or a re-read), so success
is never assumed. Samsung and other players need no change.

## Evidence and limits

Focused tests use the production handler, on-disk SQLite, generated media and
the actual compiled helper: `media-purge-effects`, `-boundaries`, `-crash`,
`-helper` and the Bun `media-purge-web` test. They cover the dwell-qualified
purge with tombstones and unchanged rows, off/before-window refusals,
stale/expired/double/lost confirms, keeps at review, confirm, claim wait and
mid-effect, keeps on other retained files, link-count changes, owners and a
separate-process claim, uniform refusal, a source-name race preserving both
inodes, SIGKILL at intent/removal/receipt/projection, a parent killed while the
real helper holds fd 3 in the hold (with and without killing the helper), and
restores from before and after a purge.

Limits: a removal whose report was lost stays unknown forever (honest, not
resolvable by observation). After a partial recovery the remaining retained
files cannot be purged. Recording-archive deletion, automatic retention and
orphan byte actions remain separate work. This is not image, browser,
physical-device, network-filesystem or real-library acceptance.
