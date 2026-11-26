# Reviewed library retention

Opt-in retention for external library files. It **proposes** files that every
enabled profile able to see them has positively completed, longer ago than a
chosen period. **Nothing moves until an administrator reviews and confirms a
batch**, and a confirmed batch goes through the existing reviewed library
quarantine ([library-quarantine.md](library-quarantine.md)): files move to
private recovery storage with exact recovery as a separate review. Retention
never deletes or purges media, never moves anything by itself, and never turns
on library recovery actions, permanent removal or any automation. Catalogue
rows, history, progress, version labels, provenance, identities and seeding
obligations are kept.

Code: `src/server/library-retention.ts` (schema, policy, eligibility, worker,
proposals, reviewed batches, restore reference), `src/server/library-retention-http.ts`
(router), `src/lib/library-retention.ts` (DTOs and text) and
`src/components/library-retention.tsx` (web, in Automation). Tests:
`tests/library-retention{,-quarantine,-env}.test.ts`, `tests/library-retention-web.test.tsx`
and `tests/helpers/library-retention.ts`.

## Policy and consent

- **Off by default.** No schema exists until an administrator prepares the first
  policy review. Status reads, startup (`startLibraryRetention` in
  `startBackgroundJobs`) and playback never create schema or schedule anything.
- **Who:** an active unrestricted native server administrator (manager profile
  of an active administrator account, no age limit, never the demo household).
  Everyone else receives one uniform 403 before any query, body, name or count.
- **Prerequisites** (409, never bypassed): reviewed library recovery actions
  **active** with this process's strict cutover complete; every selected library
  configured with private recovery storage, online and reconciled; at least one
  and at most 64 enabled native profiles.
- **Review:** `POST policy-previews` with
  `{action:'configure', expectedRevision, libraries (1–32 exact ids from GET
libraries), basis:'all-visible-profiles-completed', days (7–3650), mode:'propose'}`.
  The basis and mode are fixed; there is no age or inactivity basis and no
  automatic move. The review lists the every-profile meaning, the
  missing-history exclusion, the library names, the period, the current
  participant scope (counts of profiles and households, never names), the
  library recovery revision it depends on, that nothing moves without a batch
  review and that retention never deletes. Reviews expire after ten minutes.
- **Confirm:** `{digest, acknowledge:true}`. Authority, actor/account,
  policy revision, participant fingerprint, library configuration fingerprint
  and library-recovery revision are re-read under the write lock. A stale review
  (including a stale disable) never overwrites a newer decision. An exact repeat
  returns the stored receipt with `replayed` and `superseded`.
- **Pause** (lazily on reads, passes, reviews and confirms; never self-resumes):
  the confirming administrator is demoted, disabled, loses the manager role or
  gets an age limit (`administrator-changed`); an enabled native profile is
  added, removed, disabled or has its effective content limit changed, or the
  scope overflows (`participants-changed`); a selected library or its recovery
  storage descriptor changes (`libraries-changed`); library recovery actions are
  turned off, paused or re-enabled at another revision (`lifecycle-changed`).
  An observed change is persisted in a separate short transaction even when the
  refusing transaction rolls back, and an old observation never pauses a newer
  reviewed revision. A paused policy needs a new reviewed policy.

## Eligibility (every pass, every read, every review and before every move)

A **group** is one physical file: every catalogue file whose current recorded
identity is the same inode (catalogued hard-link aliases), at most 8. Each
group is evaluated at its first file id. It must be:

- present native library sources (`source='library'`, available, not sample) in
  one selected library; no download-client payload or link to one; no
  catalogued alias outside the library; a verified unique current identity; a
  link count equal to its catalogued aliases (no unknown links);
- not a part of a reviewed joined episode (single parts never move; the
  quarantine refuses them too) and, for a combined source, valid reviewed
  ranges;
- without pending downloads, active reviewed upgrades or attempts, unconfirmed
  binding, combined-range or parts reviews;
- reconciled storage; no permanent keep (direct, title, episode, range or
  alias) and no unknown protection; no conflicting media claim (any active,
  paused, legacy, foreign, crashed or expired owner);
- no viewing by **any** profile in the last 24 hours (progress, sessions,
  version or range progress); an unreadable or future time is ineligible; no
  watchlist or favourite on its titles by any profile;
- not already decided under this policy revision (proposed, attempted, moved or
  dismissed).

**Positive completion.** For each logical item the group represents (its whole
file, or every reviewed episode range of a combined source), the relevant
profiles are all enabled native profiles whose effective content limit lets
them see that title now. There must be at least one; each must have a
**valid positive completion through this exact file or range**, every one
strictly older than the period. Completion uses media-versions' attribution:
per-file and per-range rows are authoritative; an ordinary progress row newer
than all of them (a version-unaware write) belongs only to the exact upgrade
association or to an unambiguous sole whole-file version, and never to a range.
Valid means `completed=1`, finite position/duration, `0.95·duration ≤ position
≤ duration+1` and a past timestamp. Missing, reset, partial, imported
(`activity_order=0`), future or unattributable history makes the group
ineligible. A completed version never finishes another version. Requests and
interests are not treated as inactivity or as completion; their rows are bound
into the evidence so a change stales a review.

## Worker and proposals

- One serial pass per process (`runLibraryRetentionPass`) and a durable
  cross-process lease (`library_retention_worker`, 60 s). The lease is renewed
  per chunk and checked again inside each proposal transaction (after its lock
  wait, at commit). A live lease is never taken; an expired owner cannot publish.
- Keyset paging per selected library (`files(library_id,id)`, additive index
  `library_retention_scan`), at most 64 rows per chunk and 512 per pass, yielding
  between chunks. Physical facts (lstat, keep identity) are read between the SQL
  inspection and the proposal transaction, never inside a transaction; no content
  hash, probe, filesystem effect or global history scan happens.
- Bounds: ≤64 proposed groups per pass and per proposal, ≤256 undecided groups
  per revision. At a cap the cursor stays before the first undispatched group,
  so later passes continue there (no starvation). Outcomes: `complete` (daily
  next), `more` (5 minutes), `capped` (1 hour), `waiting`, `paused`, `off`,
  `superseded`, `failed`.
- A proposal names exact immutable groups and evidence digests under one
  revision and one library, and authorizes nothing. `GET proposals` (10 per
  page) and `GET proposals/<id>` (20 items per page) recompute each item's
  current eligibility (SQL facts; physical facts are rechecked at review).
  `POST proposals/<id>/dismiss` `{items?: groupId[] (1–64), acknowledge:true}`
  is idempotent; dismissed groups are not proposed again under that revision.

## Reviewed batches

`POST review-previews` `{proposalId, items:[{groupId, evidence}] (1–8 groups,
≤8 catalogue files)}` recaptures all current completion, profile, source,
protection and physical evidence (the `evidence` must match the proposal read),
then calls the existing `previewLibraryQuarantine` with a server-owned `fresh`
wrapper. The quarantine review must list exactly the proposed files. The answer
contains the full quarantine review (files, aliases, captions, bytes,
consequences) plus the retention basis. `POST review-previews/<id>/confirm`
`{digest, acknowledge:true}` first records the attempt durably (the groups are
held: `attempted`), then calls the existing `confirmLibraryAction`. The wrapper
re-validates fresh authority, actor binding, the policy revision and
dependencies, the proposal and attempt state, and every group's exact evidence
and eligibility each time the quarantine path asks for authority — before its
claim, inside its claim transaction after the lock wait and before every move.
The quarantine's own claim, keeper, activity, availability and identity guards
stay authoritative; there is no other filesystem path.

**Truthful outcomes.** The receipt is the quarantine operation's current
state: `quarantined`, `partial` (some entries moved; nothing rolled back),
`unknown`, `not-moved` or `conflict`. An observed move is never reported as
"nothing moved", even when eligibility changed afterwards (the next move is
refused). A settled `not-moved`/`conflict` returns the groups to proposed;
anything else decides them under this revision. Exact replays and
`GET reviews/<id>` answer from the attempt's one quarantine preview and its
exact operation (also while retention is off or paused, or after a newer
decision) and never run an effect again. A crash or lost reply never creates a
new quarantine preview: an unconfirmed preview that expired is retired as
refused (nothing moved; its claim never committed), and an attempt whose
quarantine committed is settled from that receipt. Recovery stays the separate
existing library recovery review; nothing is recovered or reproposed
automatically.

## HTTP

Mounted at `/api/manage/library-retention/`, 120 reads and 20 writes per minute
per device, `private, no-store` and `nosniff`. Strict UTF-8 JSON bodies of at
most 16 KiB. Writes take no query; reads accept only `?cursor=` where they page.

| Method | Path                           | Body / query                                                                                                     |
| ------ | ------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| GET    | `status`                       | —                                                                                                                |
| GET    | `libraries`                    | `?cursor=`                                                                                                       |
| GET    | `proposals`, `proposals/<id>`  | `?cursor=`                                                                                                       |
| GET    | `policy-previews/<id>`         | — (this actor's review)                                                                                          |
| GET    | `reviews/<id>`                 | — (this actor's batch review, state and receipt)                                                                 |
| POST   | `policy-previews`              | `{action:'configure', expectedRevision, libraries, basis, days, mode}` or `{action:'disable', expectedRevision}` |
| POST   | `policy-previews/<id>/confirm` | `{digest, acknowledge:true}`                                                                                     |
| POST   | `review-previews`              | `{proposalId, items:[{groupId, evidence}]}`                                                                      |
| POST   | `review-previews/<id>/confirm` | `{digest, acknowledge:true}`                                                                                     |
| POST   | `proposals/<id>/dismiss`       | `{items?:[groupId], acknowledge:true}`                                                                           |

Answers never contain paths, devices, inodes, other profiles' names, positions
or completion times; only counts and safe reason categories.

Policy and move receipts echo `reviewId` and `reviewDigest`. Move receipts also
echo `quarantineReviewId` and `quarantineReviewDigest`, tying the observed
operation to the exact reviewed quarantine. The web checks these echoes, the
policy action and applied revision, and the move's reviewed groups, files and
valid observed state before settling an unknown confirmation. A crossed or
unreadable status or retry leaves its exact request in tab storage.

The router observes stored policy dependencies even when authority is refused
after reading a streamed body. Restoring the administrator's rights does not
unpause that revision. A worker also rechecks its actual lease immediately
before committing proposals; expiry rolls back the proposal, item, decision
and audit writes together.

## Restore

`LIBRARY_RETENTION_RESTORE_SQL`, repeated inline in `operations.ts`'s restore
transaction (marked island; a test keeps it identical and ordered):

1. delete unconfirmed policy reviews;
2. a batch review whose quarantine preview was confirmed records that exact
   operation (truthful receipt);
3. other unconfirmed batch reviews become `abandoned` (kept, never usable);
4. pending proposal items and proposals close as `restored`;
5. the worker lease and cursor are cleared;
6. a `restored` event, and the policy turns off with a new revision.

Confirmed receipts, decisions, audit and actual file availability are kept.
Nothing acts and no filesystem work is replayed; the library quarantine restore
separately requires reconciliation. A new reviewed policy is needed afterwards.

## Web

The **Library retention** section is mounted in Automation beside library
recovery, outside the polled job list, for unrestricted native administrators
only (an unknown profile, viewers, demo and age-limited profiles see nothing and
send nothing). It offers status (off/paused/why, prerequisites, participant
counts, the last pass's bounded counts), a policy form (paged library choices,
whole days; basis and mode fixed), safe-first reviews (Keep current policy /
Keep files in place / Keep proposal focused first, required acknowledgement),
paged proposals, up to 8 exact selections within the 8-file bound, why each
item is not eligible, the full move review with basis, dismissal, receipts with
the current operation state and the operation to recover from in Library
recovery. Before a confirming write is sent its exact request is recorded for
the tab and original profile (memory and `sessionStorage`), so it survives
unmount, polling, profile switches and a tab reload; only the exact retry or an
explicit check of that exact review/proposal settles it. Nothing is resent
automatically; a refused retry, a failed or malformed check, or an absent item
on a page keeps the outcome unknown. Late answers after unmount or a profile
change are ignored; duplicate presses are ignored.

## Limits and remaining scope

- Web only: no Samsung/Android/Apple management UI in this slice (remaining
  scope). Their players already refuse unavailable files.
- Pause is detected lazily (reads, passes, reviews, confirms), not on a timer.
- Because an unrestricted administrator always takes part, "no relevant
  profile" cannot occur with a valid policy; the check still refuses it.
- Ordinary-progress completion of a multi-version item without an exact
  upgrade association is treated as ambiguous (never eligible).
- Physical facts in proposal reads are SQL-only; lstat and keep-identity
  observations happen in passes and at review.
- Verification uses generated media, the real compiled helper and happy-dom; it
  is not browser, device, network-filesystem or real-library acceptance.

## Packaged configuration check

The policy accepts the same raw `LANTERN_LIBRARIES` JSON as scanning and
library browsing. String configuration uses the shared validated descriptor
parser; existing embedded callers that pass arrays keep their fingerprints.
Malformed, duplicate or ambiguous JSON is refused before retention is
initialized.

A selected actual-launcher check on the integrated 1,136-input image passes
proposal, reviewed media-and-caption quarantine, exact recovery and no
reproposal after restart. Both original inodes, bytes and populated history
are preserved. A second visible profile without completion history prevents a
proposal. The fixture advances only its own server clock; it does not prove
real elapsed retention or a real-library/browser/device deployment. The
configuration regression and affected suites pass 29 host checks and two
Node 24 checks. See [verification](verification.md) and the
`library-retention-packaged-runtime/` report folder.
