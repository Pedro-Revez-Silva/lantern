# Reviewed guide episode links and native-episode recording rules

This increment lets a native administrator **explicitly link** a programme
guide's episode-scoped identifier to one existing Lantern episode, and lets a
recording-permitted profile record **Lantern episodes** of one series across
an explicit set of channels. Each Lantern episode is scheduled at most once per
profile across all of these rules, broadcasts and channels.

This identity workflow is separate from the implemented
[reviewed tuner reservation and preemption policy](dvr-tuner-policy.md).
Exact-title rules
([`dvr-rules.md`](dvr-rules.md)) and their endpoints are unchanged apart from
sharing the 25-rule limit.

## Trust model

- A guide identifier is the guide provider's **assertion** about one broadcast.
  A reviewed link is an administrator's **decision** that this identifier, from
  this trusted guide source, means this Lantern episode. Neither verifies what
  is broadcast, its language, or that a recording contains the whole episode.
- Lantern never derives a Lantern episode from a title, guide season/episode
  numbers, on-screen labels or years. The guide's numbers and the Lantern
  episode can differ: the acceptance fixture links guide `S1E2` to native
  `S3E7` on purpose. Nothing is preselected when reviewing.
- Matching uses the identifier, not the title. A renamed airing that carries the
  same identifier still matches.

## Supported evidence classes

The guide parser ([`dvr-guide-evidence.md`](dvr-guide-evidence.md)) is
unchanged. Of the identifiers it stores, only these name one episode
(`episodeScopedIdentifier` in `src/lib/dvr-episode-identity.ts`):

| Guide system  | Accepted as episode identity                                              | Never episode identity                                                     |
| ------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `dd_progid`   | `EP` + 8 digits + 4-digit episode suffix other than `0000` (dot optional) | `SH…`, `MV…`, `SP…`, `EP…0000`                                             |
| `thetvdb.com` | `episode/N` (N ≥ 1, leading zeros dropped)                                | `series/N`                                                                 |
| others        | —                                                                         | `themoviedb.org movie/N`, `imdb.com title/ttN`, on-screen text, `xmltv_ns` |

A broadcast with two different values of the same system is **ambiguous** and
never matches. A broadcast whose `xmltv_ns` coordinates are malformed or
conflicting cannot be linked.

## Identity key, namespace and guard

- **Namespace**: `guideEvidenceNamespace` (configured guide source key + guide
  channel + programme-selection binding of the Lantern channel). Two Lantern
  channels mapped to the same guide channel without a programme selection share
  a namespace; a different guide URL, a remapped guide channel or a selected
  programme is a different namespace, so its identifiers need their own review.
- **Identity key**: `digest(namespace, system, canonical value)`, server-side
  only. One identity key has at most one **current** link (unique partial
  index). Several identity keys (other namespaces, systems or providers) may
  link to the same Lantern episode; that is what makes cross-channel and
  cross-provider deduplication possible.
- **Guard**: the guide's own `xmltv_ns` assertion for that identifier at review
  time (`status`, season, episode, part; totals ignored). A later broadcast
  carrying the same identifier with different coordinates is treated as a
  possible provider reuse and **skipped**, never re-pointed.
- **Native guard**: the link stores the episode's series, season and number. If
  the catalogue row no longer has them, the link is stale and skipped. No
  catalogue id, number, file, metadata mapping, request, progress or history is
  ever changed by this feature.

`programmeIdentity` in `src/server/episode-identity.ts` resolves a broadcast
now: unavailable guide, missing broadcast, other namespace, no supported
identifier, ambiguous identifiers, no reviewed link, reviewed identifiers that
link to different Lantern episodes, coordinate drift and a stale native episode
each return a viewer-safe reason. There is no fallback.

## Administrator workflow (web)

**TV guide settings → Guide episode links** (native administrator managers
only; demo profiles are refused).

1. The list shows current or upcoming (seven days) broadcasts visible to the
   administrator that carry a supported identifier, one entry per distinct
   identifier (its earliest airing), 30 per page with keyset paging and an
   optional title filter. Each entry shows guide facts (title, channel, time,
   guide numbering), the identifier _class_ and how many listed airings carry
   it, and its current link. Raw identifiers, namespaces, source keys and URLs
   are never sent; the entry carries an opaque handle `<programmeId>.<slot>`.
2. **Review link** asks for a Lantern series (search) and season, then one exact
   episode. **Review retiring the current link** is offered when one exists.
3. The review page shows the guide's assertion and the decision separately,
   its effects (future-only; unstarted schedules from the current link are
   rechecked at capture start; captures keep their identity), the assertion
   wording, and expires after ten minutes. **Keep current link** is focused;
   confirming needs an explicit acknowledgement.
4. Confirmation runs in one write transaction: the active profile is re-resolved
   and must still be a native administrator with the same age access; the
   review must be its own (profile and household), unexpired, digest-matching;
   the broadcast's facts, namespace, identifier, guard, the current link and
   the target episode (series, season, number, visibility) must be exactly as
   reviewed. A repeated confirmation (lost reply) returns the original change
   with `replayed: true` and the link **as stored now**, including whether a
   later change superseded it. It is applied at most once.

Corrections and retirements are new reviews. The old link row becomes
`superseded` or `retired`; link rows and the append-only change log
(`dvr_episode_link_changes`) are protected by triggers. Recording snapshots are
never rewritten.

Link management is web-only. The Samsung client uses the reviewed links through
rules.

## Native-episode recording rules

Created and managed by the **owning profile only** (recording permission,
enabled profile and household, not demo). Managers and administrators do not
see other profiles' episode rules in this increment.

A rule has:

- one Lantern series the owner may see;
- an explicit, non-empty set of 1–16 channels the owner may see with a current
  matched guide; each channel's `recordingConfigurationKey` is bound at
  confirmation;
- either **all episodes of the series, including episodes added later**, or an
  **explicit list** of 1–50 exact episodes. Choosing every listed episode is
  still an explicit list and never widens to later episodes;
- the existing airing policy (`all-airings` default, or `guide-new-only`),
  padding (0–30 / 0–60 minutes) and priority (0–100).

Create, change and re-enable all go through **review then confirm** (same
ten-minute expiry, digest and acknowledgement). Confirmation first does the
ordinary non-forced guide refresh, then one write transaction re-resolves the
active profile and its recording rights, the series and episodes, every
channel's **current** source key against the reviewed one, the rule revision
and the shared limit. A replayed confirmation returns the rule as stored now:
if someone disabled or deleted it since, the receipt says so (`superseded`,
`rule: null`), never a fresh success. Disable and delete are direct writes with
`expectedRevision`; both keep recordings, snapshots, captured media and
history, and can optionally stop the rule's unstarted recordings.

An enabled rule with no reviewed links schedules nothing and says so.

### Evaluation and deduplication

The background worker (`startDvrEpisodeRules`, started from
`startBackgroundJobs`) evaluates up to 100 enabled rules every five minutes and
is woken after every write to `dvr-episodes/…`, after a rule confirmation and
after scheduled or explicit administrator TV refresh. Installing the code schedules nothing: rules
exist only after an explicit confirmation.

Evaluation yields to the event loop between rules and after bounded batches
of 32 row/match operations. Rights, source bindings, rule revision and enabled
state are checked again after a batch yield. Capture heartbeats, live leases
and HTTP continue to run during a large pass; scheduling still performs its
fresh transaction checks. Rules rotate by `evaluated_at`, so more than 100
enabled rules require further passes rather than being starved forever.

For each rule:

1. Rule-level checks block the whole rule (with an event) until they clear or
   the rule is reviewed again: owner rights, series missing or not visible, any
   chosen channel missing, restricted or with a changed source binding. Budget
   and name changes do not change `recordingConfigurationKey`, so they do not
   block.
2. Up to 2,000 guide rows with evidence on the chosen channels starting in the
   next seven days are examined. A canonical identifier prefilter limits
   `programmeIdentity` resolution to rows with a current reviewed link naming
   this series. Full current-guide/source/link checks remain authoritative. Only airings whose
   reviewed link names an episode of this series (and in scope) are
   candidates. Airings a link attributes to this series but that fail
   (conflict, drift, stale native episode) are recorded as skipped with the
   reason; unrelated airings are only counted.
3. Airings with no end time, outside the owner's content limits, or (with
   `guide-new-only`) without a positive new label are skipped.
4. Within this rule, the **earliest eligible airing** for each Lantern episode
   is chosen. Ties go to the lower channel number, then the channel id, then
   the programme id. Across separate rules, the first rule to schedule claims
   the episode; there is no global earliest-airing ordering across rules.
5. **Claim**: an episode is claimed for the owner by any of the owner's
   recordings with an identity snapshot for that episode in state `scheduled`,
   `recording` or `complete`. A claimed episode is not scheduled again; its
   airings become `duplicate`. Partial, failed, blocked and cancelled recordings
   do not claim. Manual and exact-title recordings have no snapshot and are
   never reinterpreted; another profile's recordings are never consulted.
6. **Same-airing suppression**: an airing whose own rule recording was stopped,
   failed or ended partial is not retried automatically (another airing of the
   episode can still be scheduled). A schedule refused at capture start on its
   identity or new-only snapshot releases that airing so a later correction can
   schedule it again.
   Suppression reads the recording's immutable rule/airing snapshot, so
   replacing or pruning a match projection cannot make that airing return.
7. Scheduling goes through `scheduleRecording` with a `ReviewedAiringCheck`.
   `verify` runs inside the insert transaction after `BEGIN IMMEDIATE`, with
   the owner re-resolved there: the rule is still enabled at the evaluated
   revision, the channel's bound source key equals the current one, the
   broadcast still resolves to the same link and episode, the episode is still
   in scope, the owner may see the series, and no claim exists. `remember`
   inserts the immutable snapshot in that same transaction. Two connections or
   processes therefore cannot both schedule one episode. Existing permission,
   padding, horizon, ten-recording and same-programme checks still apply.
8. If the owner already recorded that exact airing manually, the airing is
   marked covered; it is not a claim on the episode. Other failures (for
   example the ten-recording limit) are skipped and retried on later passes,
   with the next airing of the same episode tried in the same pass.

At most 20 new schedules per rule per pass. Matches older than 30 days beyond
the newest 100 are pruned. A manual recording of another airing remains
possible at any time.

### Snapshots, capture start and retries

`dvr_recording_episode_identity` stores, per scheduled recording: owner, rule,
broadcast, channel, link id, identity key, namespace, identifier class, guard,
series, episode, native season/number and names, and the source key. Only its
`refused_at`/`refused_reason` columns may change (trigger-enforced).

`DvrWorker.capture` runs `captureEpisodeIdentityProblem` next to the existing
new-only check at every capture (re)start: before the source refresh and again
synchronously after the refresh and previous-transport cleanup, before any
tuner or provider open. It requires the **same current link** (a correction or
retirement creates a new link and blocks), the same namespace, guard and
episode, the native episode unchanged and visible to the owner, and no other
`recording`/`complete` recording of the owner for that episode. A refusal is a
403, so the recording becomes `blocked` (or `partial` with earlier fragments),
with the message "Not captured: this schedule records a reviewed Lantern
episode link. … Retry to check the guide again." Recordings without a snapshot
are untouched; the check only reads `sqlite_master` and never creates a table.

This is a **capture-start assertion**, not content verification. Ongoing access
during a capture is the existing owner, lease and guide-classification checks.
A later link change never relabels a running or completed capture.

`changeRecording(…, 'retry')` additionally refuses (409 "Another recording
already covers this Lantern episode…") while another recording of the owner
claims the snapshot's episode, so a refused schedule cannot be retried into a
duplicate of its automatic replacement.

### Shared limit

`ownedRecordingRules` in `src/server/dvr-rules.ts` counts exact-title rules plus
native-episode rules (enabled or disabled). Both creation paths check it inside
their write transaction against the existing 25-rule limit.

## HTTP API

All under `/api/dvr-episodes/`, dispatched from `src/server/http.ts` after
`checkedProfile` (rate limit 120 GET / 30 writes per device per minute). Bodies
are strict zod schemas; unknown query parameters are refused. Writes call
`checkedProfile` again after reading the body.

| Method / path                        | Who                 | Body / query                                                                                                                                              | Response                        |
| ------------------------------------ | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `GET links/candidates`               | native admin        | `q?`, `cursor?`                                                                                                                                           | `EpisodeLinkCandidates`         |
| `GET links`                          | native admin        | `titleId?`                                                                                                                                                | `EpisodeLinkList`               |
| `GET links/history`                  | native admin        | –                                                                                                                                                         | `EpisodeLinkHistoryEntry[]`     |
| `POST links/previews`                | native admin        | `{ handle, episodeId \| null }`                                                                                                                           | 201 `EpisodeLinkPreview`        |
| `POST links/previews/:id/confirm`    | the reviewing admin | `{ digest, acknowledge: true }`                                                                                                                           | `EpisodeLinkReceipt`            |
| `GET series`                         | any native profile  | `q?`                                                                                                                                                      | `{ items: {id,name,year}[] }`   |
| `GET series/:titleId`                | any native profile  | `season?`                                                                                                                                                 | `EpisodeRuleChoices`            |
| `GET rules`                          | owner               | `titleId?`                                                                                                                                                | `EpisodeRules`                  |
| `GET rules/:id`                      | owner               | –                                                                                                                                                         | `EpisodeRule`                   |
| `POST rules/previews`                | owner (can record)  | `{ titleId, channelIds[1–16], scope: {kind:'all'} \| {kind:'episodes', episodeIds[1–50]}, airingPolicy, padding…, priority, ruleId?, expectedRevision? }` | 201 `EpisodeRulePreview`        |
| `POST rules/previews/:id/confirm`    | the reviewing owner | `{ digest, acknowledge: true }`                                                                                                                           | `EpisodeRuleReceipt`            |
| `POST rules/:id/disable`, `…/delete` | owner               | `{ cancelScheduled?, expectedRevision }`                                                                                                                  | `EpisodeRule` / `{ok, stopped}` |
| `POST rules/:id/evaluate`            | owner               | `{}`                                                                                                                                                      | `EpisodeRule`                   |

Types live in the browser-safe companion `src/lib/dvr-episode-identity.ts`;
`src/lib/types.ts` is unchanged. Reviews of one profile cannot be confirmed by
another profile or household (uniform 404).

## Schema

Side tables only, created idempotently by `ensureEpisodeIdentitySchema` outside
transactions (`EPISODE_IDENTITY_SCHEMA` in `src/server/episode-identity.ts`):
`dvr_episode_links`, `dvr_episode_link_changes`, `dvr_episode_link_previews`,
`dvr_recording_episode_identity`, `dvr_episode_rules`,
`dvr_episode_rule_channels`, `dvr_episode_rule_episodes`,
`dvr_episode_rule_matches`, `dvr_episode_rule_events`,
`dvr_episode_rule_previews`. No foreign key points at catalogue tables, so
catalogue maintenance is never blocked; snapshots reference `dvr_recordings`.

## Backup and restore

`restoreBackup` in `src/server/operations.ts` repeats the reference statements
of `EPISODE_IDENTITY_RESTORE_SQL` / `disableRestoredEpisodeRules` inline (the CLI
stays standalone). Confirmed links, the link change log and recording snapshots
are kept; every native-episode rule comes back disabled with a `restored`
event; unconfirmed link and rule reviews are removed. Recordings are cancelled
by the existing restore contract. Nothing is scheduled until a rule is reviewed
and enabled again. A test proves the inline SQL and the helper produce the same
database.

## UI

- **Web.** `src/components/dvr-episode-identity.tsx`:
  `EpisodeLinksPanel` (TV guide settings, native administrators),
  `EpisodeRecordingRules` (series details page) and `EpisodeRulesSection`
  (recordings page). The rule editor needs an explicit channel selection and an
  explicit episode scope (nothing is preselected for a new rule), shows how
  many covered episodes have usable links, and keeps the draft when the server
  refuses a review. Every async step is token-guarded: late success or failure
  after closing, a new page or a profile switch is discarded. Unknown
  confirmation outcomes offer **Confirm this review again** and **Reload**.
- **Samsung.** `clients/tizen/main.ts` (rule region) with helpers in
  `clients/tizen/episode-rules.ts`: **Episode recording rules** on series
  details and **Episode rules** on Recordings. Channels, episodes (per season)
  and airings each have their own bounded page with in-place toggles; Back
  keeps the draft and returns focus to its control. The review page focuses
  **Keep editing**; an unknown outcome shows **Confirm this review again** and
  **Reload rules**; a refusal returns to the retained draft with the reason.
  Every network step uses `pageRequest`, which discards late success or failure
  after Back or a profile change.

## Verification

- `tests/dvr-episode-identity.test.ts` (Node, 8 tests, real SQLite and
  handler): identifier classes; the baseline's two legacy schedules followed by
  one identity schedule across two channels, the renamed repeat covered, a
  distinct episode scheduled separately, decoys never matching, no identifier
  or source in DTOs, protected state unchanged and no stream opened; conflict,
  drift, missing, ambiguous, native drift, series access, namespace change,
  correction and retirement refusals, playlist source change blocking and
  permission revocation; two SQLite connections racing one episode (one
  schedule) and a truthful replay after a disable; the real `DvrWorker` with
  generated local HLS refusing a drifted schedule before any provider request,
  scheduling the other airing, refusing the duplicate retry, capturing the
  current head and keeping its snapshot through a later correction; subset,
  explicit-list, all-with-future-additions, cross-rule deduplication, another
  household's isolation and the shared 25-rule limit through both endpoints;
  restore CLI/helper equivalence; strict HTTP, admin-only review, expiry, a
  guide change between review and confirm, and a profile switch while a write
  body is delayed.
- `tests/dvr-episode-identity-web.test.tsx` (Bun, 1 test): the admin review
  with separate guide/native facts, focused keep, acknowledgement, a double
  press sending one confirmation, a lost reply then exact replay; late success
  and late rejection discarded after a page change; explicit channels and
  scope, rule receipt, explicit scope change, keep-editing draft and a stale
  revision refusal keeping the draft; the recordings section.
- `tests/dvr-episode-identity-tizen.test.ts` (Node, 1 test, packaged `TvApp`):
  remote creation from series details with bounded pages, focus return,
  retained drafts, a double press, an unknown outcome and replay, late success
  and rejection after Back, a stale revision refusal and the Recordings entry.
- The baseline evidence test
  (`reports/…/dvr-native-identity-baseline.test.ts`) still passes.

Not covered: real XMLTV providers or Schedules Direct/TheTVDB data, physical
Samsung hardware or AVPlay, real browser layout, multiple server processes on
separate hosts (two connections in one process were tested), the
post-refresh capture gate under an injected mid-refresh guide change (it runs
the same function as the tested pre-refresh gate), and content verification of
any capture.

## Limits

- Identity is only as good as the provider identifier and the administrator's
  review. A provider that reuses an identifier **with the same coordinates** for
  different content cannot be detected.
- Feeds without episode-scoped identifiers give these rules nothing to record.
- One rule's channels are blocked together when any chosen channel changes its
  source; review the rule to rebind.
- Episode rules are owner-only; household managers cannot manage them yet.
- Link management is web-only.
- Recordings remain guide-schedule captures. A recorded archive is not native
  library availability, watched state, a complete episode or a language
  guarantee.
