# Reviewed library quarantine and recovery

An unrestricted native server administrator can move exactly reviewed library
files into a library's private recovery storage, and later return them to their
exact original locations. **Moving and recovery never delete anything.**
Permanent deletion of a fully retained operation is a separate, off-by-default,
reviewed action: see [reviewed permanent removal](library-purge.md).
[Library retention](library-retention.md) separately proposes files for a reviewed
quarantine batch. Additional library orphan-byte actions remain future work.
HTTP is never deletion permission.

The controls are web only, on the request-management page (`/manage-requests`),
beside the background-job settings. Samsung and other players need no change: they already
refuse files that are unavailable.

## Configuration (operator only)

Lifecycle actions are unavailable unless a library descriptor in
`LANTERN_LIBRARIES` names its own private `quarantine` directory:

```json
[{ "id": "films", "name": "Films", "path": "/media/films", "quarantine": "/media/.lantern-films" }]
```

The directory must exist, be mode 0700, be canonical (no symlinks), sit on the
same filesystem **and mount** as the library, and be separate from every
library, download, cache, recording and demo root. Configured quarantine paths,
even invalid or offline ones, are excluded from scans and media serving. The
packaged image provides the move helper at `/usr/local/libexec/lantern-media-fs`;
no environment mapping is added for it (`StoreOptions.mediaFilesystemHelper` is
for local tests). Without a quarantine directory the library is read-only for
Lantern.

## Enabling: reviewed, persistent, off by default

1. Review turning library recovery actions on. The review explains that older or
   untracked players on this server are stopped and then refused, and that moved
   files are unavailable to everyone until recovered.
2. Cancel is first and focused. Acknowledge, then confirm within ten minutes.
3. Confirmation sets strict admission for VOD and recording players first, then
   drains known local untracked reads (`requireVodSourceOwnership` and
   `requireRecordingViewerLeases`). The policy is `draining` until that actually
   settles; a timeout is never treated as closure.

The decision is persisted. At server startup an enabled policy re-applies strict
admission before any media opens. **Turning the policy off stops new moves, but
strict admission stays in memory until the server restarts.** Recovery and
reconciliation of retained files stay available while the policy is off.

If the enabling administrator is demoted, disabled or gets an age limit, the
policy pauses. It never reactivates on its own; any unrestricted administrator
must review enabling it again. A restored database turns the policy off and
forgets unconfirmed reviews; the policy audit is kept.

Replays are once-only: confirming the same review again reports what is stored
now, including a newer decision (`superseded`), and never reapplies it.

Local cutover is not proof that other processes or crashed owners are quiescent.
Their claims stay protective and are never swept.

## Moving files to recovery storage

Choose up to 8 catalogue files of one library. The review expands current,
attested hard-link aliases and lists every catalogued caption file (at most 32
entries) with totals. It refuses download-client payloads, samples, symlinks,
unknown hard links, captions shared with unselected media, permanently kept or
unverifiable files, and any recent (6 hours) or unreadable viewing, version or
range progress. A missing keep or absent history never selects anything: the
administrator's explicit selection is the only basis. Any active, paused or
pending player, cache build, scan, import or conversion on the same source,
alias or library refuses.

Confirmation:

1. Rechecks the actor, review, configuration and sources, and takes the
   per-library journal flock. A journal ahead of its database witness, a restored
   database or changed roots refuses until reconciliation.
2. Takes an exclusive lifecycle claim and, in the same short transaction,
   records the immutable operation, its claim link, the confirmed review and
   `pending` availability, so every route already refuses the files.
3. Writes and fsyncs the exact journal intent, creates fresh private item
   directories, then moves each entry with the native no-clobber helper. The
   helper inherits the journal guard as fd 3 and keeps it until it actually
   exits, even if the server dies. There is no copy, unlink or overwrite path.
4. Observes both locations, appends the outcome and projects it.

Every move is preceded by a fresh synchronous check of authority, policy,
ownership, bindings, keeps and activity. The outcome is what was observed:
`quarantined`, `not-moved`, `partial` (some entries moved; nothing is rolled
back), `conflict` or `unknown`. Unknown files stay unavailable and protected.
Catalogue rows, probes, provenance, ranges and all personal history are kept.

A keep, permission or policy change stops any remaining moves. An already
completed helper report and exact location checks can still establish a partial
result; the change never authorizes another move. A genuinely missing or broken
report remains unknown and needs explicit reconciliation.

## Recovery

Recovery is a new review of a retained operation. It returns the retained
entries — media, aliases and captions together — to their exact original paths.
An occupied path, a changed original or a missing original folder refuses;
nothing is replaced, created or deleted. A keep added while files were retained
stays and does not prevent recovery (it prevents later moves). Recovery creates
no new catalogue identity, binding or attestation.

## Crashes, held storage and reconciliation

Nothing is ever replayed automatically. After a crash, files stay unavailable
and the library shows **Needs reconciliation**. If a move helper outlived its
server, the journal flock is still held: every action answers 503 (held) until
that helper exits.

A reconciliation review observes the validated journal and both locations under
the flock and lists each operation in safe terms (recorded and observed state,
titles, whether a lapsed old owner will be retired). Confirmation re-observes
under a fresh flock and records exactly that projection, the database witness
and the restore nonce. An old lifecycle owner is retired only when its id, owner
and complete scope match the immutable evidence, its lease lapsed, and the held
flock shows no helper of it is alive; an unrelated conflict rolls the
retirement back. Retained files then need a separate recovery review.

Reconciliation does not revisit an unknown historical operation once a newer
recovery or quarantine owns all its files. It preserves that history and cannot
replace a newer operation's file status. Current unknown files still offer
reconciliation; unrelated exact files remain reviewable.

After a database restore, every library with a journal must be reconciled.
Journal evidence the restored database cannot map exactly to existing files is
recorded as an unmapped `unknown` operation and stays protected; no title,
episode or history is invented. A torn, foreign or rolled-back journal, or
changed roots while evidence exists, stay held with no automatic action.

## API (private, unrestricted native administrators only)

Under `/api/manage/media-lifecycle/`. Everyone else, including demo, viewers and
age-limited administrators, receives one uniform 403 before any body is read.
Unknown or repeated query keys, writes with a query, malformed or non-UTF-8
bodies and bodies over 16 KiB of actual bytes refuse. Answers are
`private, no-store` with `nosniff`. Reads and writes are limited to 120 and 20
per device per minute. No answer contains paths, devices, inodes, helper or
journal facts, or other profiles' details.

| Method | Path                          | Body / query                  |
| ------ | ----------------------------- | ----------------------------- |
| GET    | `status`                      | —                             |
| GET    | `candidates`                  | `library`, optional `cursor`  |
| GET    | `operations`                  | `library`, optional `cursor`  |
| GET    | `operations/:id`              | —                             |
| POST   | `policy-previews`             | `{action, expectedRevision}`  |
| POST   | `quarantine-previews`         | `{fileIds, note?}`            |
| POST   | `recovery-previews`           | `{operationId, note?}`        |
| POST   | `reconciliation-previews`     | `{libraryId}`                 |
| POST   | `<kind>-previews/:id/confirm` | `{digest, acknowledge: true}` |

Pages hold at most 40 items. Reviews last ten minutes and belong to their
profile. An exact confirm replay returns the stored operation and its current
state; it never repeats an effect.

## Web behaviour

The section sits beside, not inside, the polled background-job list, so a
refresh never unmounts a pending review. Double presses are ignored. A lost or
unreadable confirmation keeps its exact request: only that exact retry or a
re-read of the current status is offered, and the dialog cannot be dismissed.
Late replies after unmount or a profile change are discarded; operation status
stays findable later. Profiles without unrestricted server administration make
no requests to these routes.

## Evidence and limits

Focused tests use the production handler, on-disk SQLite, generated media and
the actual compiled helper: `media-quarantine-effects`, `-policy`, `-crash`,
`-boundaries`, `-preview` and the Bun `media-quarantine-web` test. They cover
unavailability through raw, alias, ranged, caption and playback routes, exact
recovery to identical decoded bytes, owners and cross-connection claims,
separate-process lock waits, partial captions, aliases, occupied and missing
destinations, added keeps, replays and limits, SIGKILL at each effect boundary,
a parent killed while the real helper holds fd 3, and backups from before and
after a move. Crashed owners' 30-second leases are lapsed in the tests by
moving their server deadline rather than waiting.

Limits: a keep on a retained file makes `fileProtection` unknown for other
reviews until that file is recovered, so new moves refuse meanwhile. Strict
admission is in memory until restart after turning the policy off. Changed
library or recovery roots while evidence exists require restoring the previous
configuration. This is not image, browser, physical-device, network-filesystem
or real-library acceptance.
