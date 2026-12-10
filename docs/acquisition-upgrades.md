# Reviewed automatic quality and edition upgrades

A native acquisition administrator can review and confirm an automatic
upgrade for one exact film or one exact native episode. Lantern then finds one
better release, downloads it into its own server-owned folder, checks the
actual downloaded bytes, imports it and makes it the default for future
starts. The current version is always kept.

Nothing in this feature deletes, moves, renames, overwrites, unbinds, hides or
marks absent any former file, and nothing removes a payload from a
downloader. Files, bytes, hard links, labels, catalogue bindings, import
provenance, native IDs, source-numbering evidence, subtitles, seeding
obligations, and every profile's positions and history stay as they were.
Retiring an old version is a separate, later lifecycle review.

## Default behaviour is unchanged

- Ordinary request automation still completes an approved, available title
  before any provider call. A higher acquisition-policy minimum never starts a
  replacement on its own.
- No upgrade policy exists until an administrator confirms an exact review.
  Loading the status, the probe-backed review and cancelling write no policy,
  dispatch, job or label.
- Global acquisition automation must be on for any upgrade work. Confirming a
  policy never turns automation on.
- Demo profiles stay disconnected, even in fixtures that allow demo
  acquisition.

## Workflow

`src/components/acquisition-upgrades.tsx` (title page, next to the existing
acquisition panel, native administrators only):

1. **Status.** Each item (the film, or a page of at most 20 native episodes
   that have catalogued media or reviewed ranges) shows its current default
   source: version name, resolution, duration, container, reviewed edition (or
   "Edition not reviewed"), and whether it came from an upgrade. Items with a
   missing, unreadable or held version show why no upgrade can be reviewed.
2. **Draft.** Goal (better quality of the same cut, or a switch to one target
   edition), resolution range, dynamic range (SDR, HDR or either), minimum
   audio channels, optional release source words, and whether provider edition
   assertions are accepted. The draft survives failed or unreadable replies.
3. **Review** (`POST reviews`). The current source is probed with FFprobe
   under a held source claim. The review shows before/after facts, explicit
   conditions, what is kept, what changes for new starts, how many profiles
   (count only) keep resuming the current version, older-app behaviour and the
   completion rule. **Keep current** is first and focused. The review expires
   after ten minutes.
4. **Confirm** (`POST reviews/:id/confirm`, `{digest, acknowledge: true}`).
   Acknowledgement is required. Confirming the same review again replays its
   receipt (`replayed: true`); a lost or unreadable reply keeps the dialog
   open with "Confirm this same review again" and "Reload upgrade status".
   A pending or unknown confirmation cannot be dismissed with X, Escape or the
   backdrop. Page or profile switches discard late answers and never replay.
   No provider is contacted at confirmation.
5. **Background work.** One bounded step per policy runs under the existing
   worker/lease framework (`kind: 'upgrade'`): search, one dispatch, tracking,
   validation and promotion. Pause, Turn off and Check download (exact
   recovery) are available per item.

## Data contract

Server module: `src/server/acquisition-upgrades.ts`. Store-only default and
destination helpers: `src/server/acquisition-upgrade-defaults.ts`. Shared DTOs:
`src/lib/acquisition-upgrades.ts`. Schema is created at startup
(`ensureAcquisitionUpgradeSchema`, outside any caller transaction; a rolled-back
creation is never memoized).

| Table                               | Purpose                                                                                                                                |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `acquisition_upgrade_reviews`       | Expiring reviews (ten minutes), digest-bound to the profile/account; confirmed rows keep the receipt for replay.                       |
| `acquisition_upgrade_policies`      | One per item: state `active`, `paused`, `disabled` or `satisfied`, revision, reviewer, immutable intent and binding for that revision. |
| `acquisition_upgrade_events`        | Append-only audit: confirmed, paused, disable, dispatch, promoted, restored.                                                           |
| `acquisition_upgrade_attempts`      | Exactly one tracked attempt per policy revision (`UNIQUE(policy_id, policy_revision)`).                                                |
| `acquisition_upgrade_destinations`  | Immutable child destination bound to one upgrade job before its add.                                                                   |
| `media_default_promotions`          | Immutable record that a confirmed upgrade made a file the default of its item.                                                         |
| `media_default_resume_associations` | Immutable record of which former default a version-unaware position already belonged to at promotion time.                             |

### What a review binds

The actor and account; the exact native item; the current default source's
version key, file (or reviewed range) ID, parent library, device/inode/size/
nanosecond mtime, label revision, reviewed edition and catalogue-binding
revision; the probed facts; the title acquisition policy signature (language,
quality and source-numbering revisions); download root/client path, indexer
and downloader backend+endpoint; and the item's latest promotion. Device and
inode keys stay server-side.

Every bound fact is rechecked after the claim wait and inside the confirming
transaction (database facts only; filesystem metadata is read before the
transaction under the held claim). At every later worker step the full live
binding is checked again. Any difference **pauses** the policy with the
reason; queued downloads are not reinterpreted. A reviewer who loses
administrator rights, title access or the account pauses the policy, and
regained rights never resume it: a new review is required (new revision).

### Intent and evidence rules

- Release names only nominate candidates. Every ordinary rule stays in force:
  enabled Prowlarr torrent indexer, TMDB or exact title/year identity,
  original-language or [regional-audio](architecture.md#portugal-portuguese-pt-pt-films)
  label evidence, camera exclusion,
  acquisition-policy resolution limits, seeders, typed v1/v2 identities and
  the exact downloader binding. Release-name warnings are never waived.
- Quality goal: the candidate's declared height must exceed the current
  version's _actual_ nominal height and lie in the reviewed range. Edition
  goal: at least the current height (an upgrade never lowers quality).
- Dynamic range and source words are candidate evidence; HDR is verified from
  the bytes (PQ/HLG transfer or Dolby Vision side data; no transfer is SDR).
- Edition claims are read only from release text after the exact title (and
  year) identity, with the native episode's own name removed. Exactly one
  recognised claim is allowed; two claims or an unrecognised edition word
  (IMAX, uncut, final cut, ...) refuse the candidate. If the current version is
  unlabelled, a quality upgrade refuses any edition-claiming release and the
  cut stays unknown. A reviewed current edition requires the release to assert
  that same edition. An edition switch requires an accepted provider assertion
  of the target edition. Provider claims are shown as provider assertions and
  never become a label: neither file is labelled by an upgrade.
- Series: the release must map, through reviewed source numbering, to exactly
  this one native episode (no season packs, no other episodes). The single
  downloaded video file must map to it too; combined or multi-episode files are
  refused. No episode identity is inferred.

### Dispatch, destination and outcomes

Before any add the worker creates `<download root>/lantern-upgrades/<attempt>-<random>`
with an exclusive `mkdir` (a plain directory, not a symlink, under a plain
parent) and binds it, with the job, typed identity and downloader endpoint,
in the same transaction that reserves the attempt. Immediately before the
add, the root and child identity are checked again and the child must still be
empty, so no existing payload can be overwritten. The add carries the child
client path (`AddPlacement`): qBittorrent `savepath` (autoTMM off),
Transmission `download_dir`, Deluge `download_location`. Without a placement
every adapter keeps its original root. The candidate must be a new payload:
an identity already tracked for the title (including the current version's
own torrent) or already present in the downloader is set aside, never adopted.

Add outcomes follow the existing contract: a refusal before sending fails the
attempt; a lost reply becomes `unknown` and is reconciled only by full typed
identity at the bound backend, never resubmitted and never sent to another
backend. "Check download" performs that reconciliation. A new review of the
same item continues tracking an unfinished upgrade download instead of
submitting another.

Before import the downloader must report exactly the bound child as the save
path and the local folder must be the same directory (device/inode) inside
the current root. A backend that moved or ignored the destination cannot
import or promote. Ordinary request automation and ordinary manual import
never import an upgrade download.

### Validation and promotion

The incoming file is probed under its import claim; the former source is also
claimed (a held lifecycle operation makes the upgrade wait before any I/O).
The bytes must meet the reviewed range and the quality rule, match the
reviewed dynamic range and minimum channels, carry the required tagged audio
language and not fall below the release's advertised height. A refusal keeps
the download in the downloader and on disk and imports nothing; the attempt is
`refused` and does not retry by itself.

The ordinary import and the promotion commit in one transaction, after fresh
policy revision, actor, binding and claim checks: the new file row and import
provenance, the promotion row, the resume associations, the attempt
(`promoted`) and the policy (`satisfied`). The policy then stops; it never
upgrades again on its own, so there is no upgrade loop.

## Effective default and resume semantics

Without a promotion row nothing changes. With one, the upgraded file leads its
own item for `titleDto`, `media-versions` lists and the admin version view;
other ordering stays catalogue order. Labels and file IDs are unchanged;
unlabelled display names follow the new order ("Version 1" is the default).

- Open sessions keep streaming exactly what they opened.
- A profile part-way through the former default (version-aware row or a
  version-unaware ordinary position) keeps resuming that exact source.
- A version-unaware position written before the promotion stays attributed to
  the former default through its recorded association (matched by its exact
  global activity order). Nothing is copied to the upgrade; it starts at zero.
- A profile that had finished the former default (or never moved from zero)
  before the promotion, and every new profile, starts the upgrade.
- Later explicit choices of either version are remembered as usual.
- Older apps that only send bare `progress/:id` are refused with an update
  explanation for upgraded items (`409`), because they cannot name the source.
  `Title.fileId`/`Episode.fileId` for such an item name the profile's effective
  file, so an older app resumes the right source. Manual watched actions stay
  item-level actions.
- No progress or viewing-history row is written or rewritten by an upgrade.

Web, Samsung and Android already open `selectedVersionKey` from
`media-versions/:id`, so they need no change; no new field is required, and
older servers simply have no upgrade routes.

## HTTP routes

`manage/acquisition-upgrades/…` (http.ts), private `no-store`, `nosniff`,
captured-profile checks, 60 reads / 20 writes per minute per device, strict
schemas, fatal UTF-8 decoding, 8 KiB bodies, 512-byte queries with known keys
only. Responses carry no paths, URLs, credentials, device/inode keys or other
profiles' history.

| Method | Path                                                  | Result                |
| ------ | ----------------------------------------------------- | --------------------- |
| GET    | `titles/:titleId?cursor&limit`                        | `UpgradeStatus`       |
| POST   | `reviews` `{titleId, episodeId, intent}`              | `UpgradeReview` (201) |
| POST   | `reviews/:id/confirm` `{digest, acknowledge: true}`   | `UpgradeReceipt`      |
| POST   | `reviews/:id/cancel` `{}`                             | `{cancelled}`         |
| POST   | `policies/:id/pause` / `disable` `{expectedRevision}` | `UpgradePolicy`       |
| POST   | `attempts/:id/reconcile` `{}`                         | `UpgradeAttempt`      |

## Backup and restore

Backups contain every table. `restoreBackup` (operations CLI, inline copy of
`ACQUISITION_UPGRADE_RESTORE_SQL`) removes unconfirmed reviews, records a
`restored` event and pauses active policies. Attempts, download jobs including
unknown outcomes, destinations, promotions, resume associations and audit are
kept; no reviewed association is undone.

## Tests

Fixture-only evidence (generated media, on-disk SQLite, loopback Prowlarr and
downloader models; never deployed-service acceptance):
`tests/acquisition-upgrades*.test.ts` and
`tests/acquisition-upgrades-web.test.tsx` (Bun, happy-dom).

## Limits

- Edition identity is never verified from bytes; only provider assertions or
  later operator labels name a cut.
- Season packs and combined downloads are not upgrade sources; the reviewed
  combined-download mapping is separate.
- A version-unaware app that predates version support can still open the
  upgraded file for an episode that only plays from a reviewed range; it cannot
  save progress for it.
- File-binding review effects still describe the default by catalogue order.
- An empty destination folder from an interrupted dispatch is kept; it is
  never reused.

## Refused payloads and later binding corrections

A definitive validation refusal ends local download tracking as failed, keeping
the refused attempt, identity, destination and downloader payload intact. A new
review can choose a different release; the refused payload is never resubmitted
or adopted. Explicit refresh cannot revive a refused job. Unknown submission
outcomes remain active and are reconciled without a second add.

File-binding reviews use the same promoted defaults as playback on both sides
of a correction. A completed policy reports its historical promotion; it does
not promise that a later correction left that file as the current default, and
a correction never re-enables the policy.
