# Reviewed recording retention

Opt-in retention for finished recordings. It **proposes** recordings, or — only
with the completion basis and an explicit acknowledgement — **hides** them
through the existing reviewed, metadata-only hide
([recording-lifecycle.md](recording-lifecycle.md)). It never deletes, purges,
moves or unlinks media, never changes permanent-removal settings, never turns on
hide/recovery and never changes recording rows, tracks, fragments, events, trim
links, native identity, progress or viewing history.

Code: `src/server/recording-retention.ts` (schema, policy, eligibility, worker,
proposals, reviews, restore reference), `src/server/recording-retention-http.ts`
(router), `src/lib/recording-retention.ts` (DTOs and text) and
`src/components/recording-retention.tsx` (web, in Automation). Tests:
`tests/recording-retention*.test.ts(x)` with `tests/helpers/recording-retention*.{ts,mts}`.

## Policy and consent

- **Off by default.** No schema exists until an administrator prepares the first
  policy review. Status reads, startup (`startRecordingRetention` in
  `startBackgroundJobs`) and ordinary recording playback never create schema,
  enable anything or schedule a media action.
- **Who:** an active unrestricted native server administrator (manager profile
  of an active administrator account, no age limit, never the demo household).
  Everyone else receives one uniform 403 before any query, body, name or count.
- **Prerequisites** (refused with 409, never bypassed): configured recording
  storage; reviewed recording hide/recovery **active** with this process's local
  viewer cutover **complete**; no archive restore or reconciliation marker
  (`recording_purge_restored`, interrupted removal/return work, journal-ahead or
  stale owners).
- **Review:** `POST policy-previews` names `basis` (`completion` | `age`),
  `days` (7–3650 whole days), `mode` (`propose` | `hide`) and 1–32 exact owner
  profile ids chosen from `GET owners` (bounded pages of enabled native
  profiles, keyset by id with `?cursor=`; nothing is silently preselected). The
  review lists the owner names, the basis, the actual mode, what is never
  eligible and that hiding keeps bytes/history with recovery separate. It
  expires after ten minutes.
- **Confirm:** `{digest, acknowledge: true}` plus `unwatched: true` exactly
  when the basis is age and `automaticHide: true` exactly when the mode is hide.
  The age basis can never hide automatically (400). Confirmation re-reads
  authority, actor/account, the policy revision, owner fingerprint, storage
  fingerprint and hide-policy revision under the write lock.
- **Revisions:** every configure, disable, pause and restore increments the
  revision with an immutable event. A review binds the revision it was prepared
  against, so a stale disable never overwrites a newer activation. An exact
  repeat returns the original receipt with `replayed: true` and `superseded`
  when a newer decision replaced it.
- **Pause** (lazily on reads, passes and confirms; never self-resumes): the
  confirming administrator is demoted, disabled, given an age limit or loses
  the manager role (`administrator-changed`); a selected owner profile/account
  is disabled or changes (`owners-changed`); the hide policy is turned off or
  re-enabled at another revision (`hide-policy-changed`); recording storage
  changes (`storage-changed`). An observed change is retained even when the
  hide's transaction rolls back or a pause write fails. The pause is saved in a
  separate short transaction and cannot pause a newer reviewed revision. A
  paused policy needs a new reviewed policy.

## Eligibility (checked every pass, at every review and inside the hide commit)

Each candidate must be owned by a selected, still-active owner profile and be:
terminal, with **no** capture lease (even a stale one), a closed window, real
captured media on every track, currently available media with a readable
availability row, no pending trim (source or copy), no permanent keep (direct,
trim ancestry, native title/episode; a failing check is `protection-unknown`),
no conflicting media claim (active/paused viewers, the archive-wide legacy
fence, captures, trims, foreign, crashed, expired and untagged owners), and not
already decided under this policy revision.

Recording progress from **any** profile saved in the last 24 hours blocks it;
any unreadable, negative or future progress time is `activity-unreadable`.
Absent progress is never inactivity.

- **Completion basis:** the owner's own `dvr_progress` row with `completed=1`,
  finite position/duration, `duration>0`, `0.95·duration ≤ position ≤
duration+1` (a reset or partial row is not completion) and a positive valid
  `updated_at` **strictly** older than `now − days·86400000`. Another profile's
  completion proves nothing.
- **Age basis:** both `ends_at` and the recording row's `updated_at` strictly
  older than the cutoff. It explicitly includes unwatched recordings and only
  creates proposals.

Retention never alters progress or any other row to make something eligible.

## Worker and proposals

- One serial pass per process (`runRecordingRetentionPass`), and a durable
  cross-process lease (`recording_retention_worker`, 60 s, renewed per chunk).
  A live lease is never taken; an expired owner can neither hide nor publish.
- Each pass keyset-pages the selected owners in order (`profile_id, id`, an
  additive index `recording_retention_owner_scan`), at most 64 rows per chunk
  and 512 rows per pass, yielding to the event loop between chunks and between
  ≤8-recording batches. The cursor (revision, owner index, last id) is durable,
  so later passes continue and every row is eventually reached.
- Bounds: ≤64 proposed or ≤64 automatically hidden per pass; ≤64 items per
  proposal; ≤256 undecided proposed recordings per revision. At the cap the
  pass stops (`capped`) and keeps the cursor before the first undispatched
  candidate. Outcomes: `complete` (cycle finished), `more` (backlog; next pass
  in 5 minutes), `capped` (1 hour), `waiting`, `paused`, `off`,
  `superseded`, `failed`. Counts are this pass's bounded numbers, never an
  archive total. A full cycle repeats daily.
- No write transaction spans an await, I/O or probe. There is no fragment-graph
  scan, archive inventory or large sort under the write lock.

A **proposal** names exact recording ids under one policy revision and
authorizes nothing. `GET proposals` (10 per page) and `GET proposals/<id>`
(20 items per page, each with its current exact eligibility and safe reasons)
read them. `POST proposals/<id>/dismiss` `{items?: id[] (1–64), acknowledge:
true}` has no media effect; dismissed recordings are not proposed again under
that revision. A proposal whose revision is no longer current can only be
dismissed.

## Hiding

**Manual:** `POST review-previews` `{proposalId, items:[{id, revision}] (1–8)}`
captures the actual current basis/progress/media evidence, then creates the
existing reviewed hide (`previewRecordingHide`) and a retention review that
binds the actor, account, proposal, policy revision, hide review and digest.
`POST review-previews/<id>/confirm` `{digest, acknowledge: true}` makes the
attempt durable, then calls the existing `confirmRecordingReview` with a
server-owned `fresh` wrapper.

**Automatic** (completion + hide only): the worker durably records an attempt
(`preparing`, with decision rows), creates the reviewed hide as the policy's
confirming administrator (`ready`), and confirms it through the same function
and fences.

**Commit-time guard integration.** `confirmRecordingReview` invokes `fresh`
before claim acquisition, inside the claim's write transaction after its lock
wait, and inside the hide's own commit transaction. The wrapper re-validates,
every time: fresh administrator authority (the request's checked profile for a
manual review; the stored confirming administrator plus the worker lease for an
automatic one), the exact policy revision and dependencies, the prerequisites,
the proposal/item state or attempt state and every recording's exact snapshot
(recording row/fragment evidence, media revision, every profile's progress rows,
basis time) and eligibility. Claims are not consulted inside the wrapper (our own
lifecycle claim is present there); the hide path's own reasons, claim and
evidence stay authoritative. `recording-lifecycle.ts` is unchanged.

**Truthful replies.** The hide's own review is unique, so it can apply at most
once. A crash or lost reply is re-answered from the hide's receipt; an expired,
never-confirmed hide is retired (`refused`) and an attempt that never bound a
hide is `abandoned`; both allow a later decision. Status reads settle attempts
nobody owns (also while retention is off). Receipts (`GET reviews/<id>`, exact
confirm replays) stay readable after later decisions, off or restore, with fresh
authority and current `superseded` state. Recovery remains the separate existing
review; nothing recovers or purges automatically, and a recovered or dismissed
recording is not hidden or proposed again under the same revision. A new
reviewed policy may decide again.

## HTTP

Mounted at `/api/manage/recording-retention/`, 120 reads and 20 writes per
minute per device, `private, no-store` and `nosniff`. Strict UTF-8 JSON bodies
of at most 16 KiB (streamed). Writes take no query; reads accept only
`?cursor=` where they page.

| Method | Path                           | Body / query                                                                                                  |
| ------ | ------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| GET    | `status`                       | —                                                                                                             |
| GET    | `owners`                       | `?cursor=`                                                                                                    |
| GET    | `proposals`, `proposals/<id>`  | `?cursor=`                                                                                                    |
| GET    | `policy-previews/<id>`         | — (this actor's review: confirmed / expired)                                                                  |
| GET    | `reviews/<id>`                 | — (this actor's manual review and receipt)                                                                    |
| POST   | `policy-previews`              | `{action:'configure', expectedRevision, basis, days, mode, owners}` or `{action:'disable', expectedRevision}` |
| POST   | `policy-previews/<id>/confirm` | `{digest, acknowledge:true, unwatched?:true, automaticHide?:true}`                                            |
| POST   | `review-previews`              | `{proposalId, items:[{id, revision}] (1–8)}`                                                                  |
| POST   | `review-previews/<id>/confirm` | `{digest, acknowledge:true}`                                                                                  |
| POST   | `proposals/<id>/dismiss`       | `{items?:[id] (1–64), acknowledge:true}`                                                                      |

## Restore

`RECORDING_RETENTION_RESTORE_SQL`, repeated inline in `operations.ts`'s
restore transaction (marked island; a test keeps it identical and ordered) and
run **before** the lifecycle block that deletes unconfirmed reviewed hides:

1. delete unconfirmed policy reviews;
2. a retention review whose reviewed hide was already confirmed records that
   operation (truthful receipt);
3. delete other unconfirmed retention reviews;
4. close pending proposal items and proposals as `restored`;
5. clear the worker lease and cursor;
6. record a `restored` event and turn the policy off with a new revision.

Confirmed receipts, audit, decisions and hidden state are kept; nothing acts.
Old backups without retention tables are unaffected. The recording-purge
restore marker keeps retention refused until the archive is reconciled.

## Web

The **Recording retention** section is mounted in Automation beside library
recovery, outside the polled job list, for unrestricted native administrators
only (viewers, demo and age-limited profiles see nothing and send nothing). It
offers status (off/paused/why, prerequisites, the last pass's bounded counts,
backlog/cap), a policy form (paged owner choices, basis, days, mode — automatic
hiding is disabled for age), safe-first reviews (Keep current policy / Keep
media available / Keep proposal focused first, required acknowledgements
including the separate unwatched and automatic-hide ones), proposals with
paging, exact selection (≤8), hide reviews, dismissal and links to each
recording's page for recovery. A lost or unreadable write keeps its exact
request for this tab and profile across unmount; only the exact retry or an
explicit check of that review is offered, nothing replays automatically, and a
refused retry or failed check stays unknown. A dismissal check reads every
proposal page (at most four), requires every exact target and never treats a
missing item or unreadable page as settled. Late answers after unmount or a
profile change are ignored; duplicate presses are ignored.

## Limits and gaps

- Web, plus post-freeze Samsung controls validated only in a simulated TV
  (happy-dom, a fake key manager and the production handler; no physical TV)
  ([recording-retention-samsung.md](recording-retention-samsung.md)). Android
  retention controls are later G7 work; its players inherit the existing
  hidden-media refusals.
- Pause is detected lazily (reads, passes, confirms), not on a timer.
- Automatic hides are attributed to the confirming administrator and count
  toward that profile's pending-review limit for up to ten minutes when a
  confirmation is refused.
- The worker runs only in processes that call `startBackgroundJobs`, and only
  where that process's own viewer cutover is complete.
- Library retention proposals, orphan byte handling and image/browser/device
  acceptance remain separate requirements of the full goal. Verification uses
  happy-dom and generated media; it is not browser or device acceptance.
