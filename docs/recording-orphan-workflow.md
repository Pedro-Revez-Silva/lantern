# Reviewed recording-orphan staging and recovery

Unrestricted native server administrators can move exact **unreferenced**
recording archive assets into private archive storage after a review, and
return them unchanged. Nothing is deleted. It is off by default, separate from
recording hide/recovery, [permanent removal](recording-purge.md) and library
lifecycle, and never enables any of them or any automation.

Web: **Automation → Recording orphans**, beside (not inside) the polled job
list. API: `manage/recording-orphans/…` (private, strict, rate limited).
Code: `src/server/recording-orphan-workflow.ts`, `src/server/recording-orphan-http.ts`,
`src/lib/recording-orphans.ts`, `src/components/recording-orphans.tsx`.

## Before turning it on

- **Stop every older Lantern server process that uses this archive.** Older
  versions do not take the asset publication claims this workflow relies on in
  every path, do not understand the private orphan journal and would refuse it
  (or, if much older, ignore it). Two different versions must never share one
  archive while this feature is used.
- Reviewed recording hide/recovery must be on, with strict recording-viewer
  admission complete in this server process (the server refuses older players
  first). Turning orphan staging on never turns that on.
- A configured recording archive with an ownership identity, no pending orphan
  reconciliation and no pending recording-removal reconciliation after a
  restore.

The policy binds to the enabling administrator and the archive (root and
identity). If that administrator loses unrestricted rights, the archive
configuration changes or hide/recovery is turned off, staging **pauses
persistently** and never resumes on its own; review turning it on again.
A restore turns it off.

A dependency loss observed during confirmation also pauses the policy when
the confirmation is refused or its write transaction rolls back. Restoring
the dependency during cleanup does not reactivate that policy revision; a
new, explicitly reviewed activation is required.

## Choosing media

There is no archive-wide scan. Choose 1–8 exact media ids (the `HASH` in
`assets/HASH.bin`), for example from `bun run ops inspect` and
`bun run ops inspect-orphans` ([inspection](recording-orphans.md)), or by
[browsing bounded pages of archive names](recording-orphan-candidates.md) in the
same section (read-only, also while staging is off). An inspection result or a
listed name only identifies a selection; the review re-establishes every fact
itself and never trusts inspection, browsing, request paths or purposes.

A staging review holds the archive's exclusive lock and, per asset, requires:

- a single-link regular file at the published name, at most 24 MiB;
- **birth, change and modification times** all supported, positive, not in the
  future and strictly older than 24 hours;
- content that verifies against its id (streamed SHA-256 of base64);
- no payload, initialization or key reference from any recording, including
  hidden ones and trim copies; a permanently removed recording's raw reference
  protects too, and so does any recording-removal evidence for the hash;
- no publisher, reader, capture/trim owner, unknown, expired or physical-alias
  owner (all owners stay protective; the file must also predate every other
  archive owner); support budgets of 256 owner rows/resources apply;
- no unsettled orphan operation and no private copy of the same media.

Assets that fail are listed with a reason and left alone. Existing keeps
protect every recording that references media; unknown history is never
treated as inactivity, and nothing is deleted or relabelled to make media
eligible.

## Reviews, confirmation and receipts

Every action is a ten-minute review bound to the actor (profile and account),
the policy and archive, and each asset's exact device/inode, size and three
clocks. The dialog shows the safe choice first and focused and requires an
acknowledgement. Confirmation:

1. rechecks authority after the body, takes the archive's exclusive lock and
   re-verifies content and identity;
2. acquires one 30-second lifecycle owner over every asset scope and physical
   identity, with a synchronous recheck (rights, review expiry, policy, clocks,
   references, owners) under that SQLite write lock;
3. records the immutable operation, items and owner evidence before any effect;
4. runs the native no-clobber `move-v1` per asset with the archive lock inherited
   as fd 3, repeating the synchronous recheck (stat metadata only, never bytes)
   immediately before each permission;
5. records the observed result while exclusion is still held: `staged`,
   `returned`, `matching`, `not-moved`, `conflict` or `unknown`.

A lost or unverifiable helper report stays **unknown**; a later item is never
attempted after one. Losing rights, the review expiring or staging being turned
off stops later moves, but never erases a verified result. Confirming the same
review again returns the original operation's current state and never repeats an
effect; another actor cannot confirm or replay it. The reply waits at most a few
seconds; the operation list follows running work.

The web page remembers the exact confirmation before sending it, including
while its reply is pending. Leaving Automation or switching profiles does not
discard it. On returning, a pending write locks conflicting controls; a lost or
unreadable reply offers an explicit retry of that same review. No retry happens
automatically. Reloading the status and recent operations does not resolve an
unknown outcome, even when the list looks current: the exact receipt must be
checked by the same-review retry. This memory lasts for the current tab only.
Age-limited administrators have no orphan controls and send no orphan requests.

## Recovery

A staging operation's private files can be returned through their own review,
also while staging is off or paused and regardless of keeps. Recovery re-reads
the exact journal intent and private slot and returns the same inode to its
original name. A different file at that name is never overwritten (the asset is
left out). If identical, verified bytes were published again meanwhile, the
result is `matching`: the private copy stays and keeps using disk space, and the
operation reports it. Media referenced only by a permanently removed recording
is never put back. Recovery waits until the staging operation and its owners are
settled.

## Reconciliation

After a crash, Store closure, restart or restore, status shows why an explicit
reconciliation review is needed (`restored`, `interrupted`, `unverified`,
`owners`). It never moves bytes or retries an effect. Under the archive's
exclusive lock it:

- adopts orphan journals this database does not know (from after the backup),
  stagings before recoveries, recording what the archive shows;
- settles interrupted operations from their exact journal and observation;
- re-observes private files of every operation after a restore (`missing` when
  a backup was restored into a fresh archive);
- retires only this feature's exact expired owners through the ownership
  registry, which needs real exclusion of the original archive inode (a surviving
  helper's fd 3 keeps it busy). Unexpired owners need another review later.

Each review handles at most 32 operations per category and scans at most 4096
journal names; anything beyond that is reported as remaining work, never as
complete. An invalid orphan journal is preserved and refuses reconciliation.

## Recording removal, backups and storage

Orphan journals share the private archive layout with recording removal but
have their own format. Recording removal and return now recognize and fully
validate them instead of parsing them as removals: known ones coexist with
ordinary removals; an unknown one refuses new removals until orphan
reconciliation adopts it, while removal's own reconciliation proceeds without
adopting it (so neither reconciliation can block the other).

Backups contain the database and **referenced** media only (the existing
format); private orphan copies and journals are not copied. Restoring into a
fresh archive therefore reports them missing. Restoring a database over the
original archive lets reconciliation adopt later operations, and a later recovery
returns intact bytes. Private bytes and journals stay charged to archive usage.

## Limits and remaining work

At most 8 assets per review, 24 MiB each; 20 most recent operations listed (older
ones by id); 20 pending reviews per profile; 16 KiB bodies; 120 reads and 20
writes per minute per device. Linux `flock`, `/proc` descriptor paths and
filesystem birth times are required.

Permanent removal of staged private files is a separate, off-by-default reviewed
policy with a recovery window: [recording-orphan-purge.md](recording-orphan-purge.md).
Staging and recovery themselves never delete anything; a removed item is shown as
permanently removed and is never offered for recovery, and recovery refuses an
item whose removal is running, unsettled or unconfirmed.

Not implemented: other orphan classes (staging `.part` files,
catalogue/library and cache leftovers), library retention, native (Samsung and
Android) administration, and image, browser, network-filesystem and physical
device acceptance. Tests use generated files, on-disk SQLite, separate processes,
the real native helper and FFmpeg decoding of a generated captured recording;
happy-dom web tests are not browser acceptance.
