# Guide episode evidence and new-broadcast rules

Lantern reads explicit episode, repeat and new labels from the XMLTV guide and
stores them as **source assertions**. They are not verified media, series or
episode identity. Recurring recording rules ([`dvr-rules.md`](dvr-rules.md))
can opt in to an airing policy that records only airings the guide explicitly
labels as new. Matching is still exact title on one channel. This slice adds no
series matching, renamed-title matching, cross-channel identity or episode-level
deduplication.

## What the parser accepts

The rules follow the official XMLTV DTD (`xmltv.dtd` in
[official XMLTV DTD](https://github.com/XMLTV/xmltv/blob/master/xmltv.dtd)), checked against the
upstream Schedules Direct grabber `grab/zz_sdjson/tv_grab_zz_sdjson`. The code
is `guideEvidence` and `parseXmltvNs` in `src/lib/guide-evidence.ts`, called
from `parseXmltvDocument` in `src/server/tv-guide.ts`.

| XMLTV field                                                                    | DTD meaning                                                                                                 | How Lantern uses it                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<new/>`                                                                       | Empty element marking the first broadcast of a new show.                                                    | The only **positive** newness label. Content, attributes or children make it malformed, so it counts as unknown.                                                                                                                                                                                              |
| `<previously-shown/>`                                                          | Indicates an earlier showing; absence provides no positive newness guarantee.                               | A repeat label. Its `start` and `channel` attributes are ignored and not stored.                                                                                                                                                                                                                              |
| `<new/>` together with `<previously-shown/>`                                   | —                                                                                                           | `conflicting`. A malformed `<new>` next to a repeat label is also conflicting.                                                                                                                                                                                                                                |
| `<premiere>`                                                                   | Meaning is unspecified; it may label the first showing of a run.                                            | Shown as a label. It **never** counts as new.                                                                                                                                                                                                                                                                 |
| `episode-num system="xmltv_ns"`                                                | `season.episode.part`, each zero-based, optionally `index/total`, any field may be omitted, spaces allowed. | Exactly three dot-separated fields, each 1–5 digits with index < total. Shown one-based, so `1 . 1 . 0/1` is S2 E2 and `0 . 12/13 . 0/3` is S1 E13 of 13, part 1 of 3. A two-field value such as `0.4`, a total without an index, or non-numeric text is `invalid`. Two disagreeing values are `conflicting`. |
| `episode-num` with no system, or `system="onscreen"`                           | The default system: text copied from the credits.                                                           | Shown as a label, for example `S01E05`, if it is at most 32 printable characters and contains no URL. It is never parsed into numbers. Two different labels are dropped.                                                                                                                                      |
| `episode-num` systems `dd_progid`, `thetvdb.com`, `themoviedb.org`, `imdb.com` | Provider or metadatabase identifiers. The last three are listed in the DTD (proposed in 2013).              | Kept **server-side only** when the format matches: `dd_progid` is `EP\|SH\|MV\|SP` + 8 digits + optional dot + 4 digits; `thetvdb.com` is `series/N` or `episode/N`; `themoviedb.org` is `movie/N`; `imdb.com` is `title/ttN`. At most 8 are stored. They are not used for matching in this slice.            |
| Any other system, malformed identifier or overlong value                       | —                                                                                                           | Counted as unsupported and not stored.                                                                                                                                                                                                                                                                        |

Newness is never inferred from a title, first appearance, numbering, `date`,
`last-chance`, missing `previously-shown`, viewing history, existing recordings
or missing data. An optional field that is bad never rejects the guide. More
than 16 `episode-num` elements, values over 200 characters and child elements
only make that programme's coordinates `invalid`. The parser's existing
protections are unchanged: 40 MB limit, no entity declarations, XML
validation, `processEntities: false`, and the rating, channel and programme
bounds.

Many feeds, including the Schedules Direct grabber, never emit `<new/>`. They
mark repeats only and leave first runs unlabelled. On those feeds every airing
is unknown or a repeat, so a new-only rule schedules nothing. The UI says this
depends on the provider's guide data.

## Storage and source trust

- `tv_guide_episode_evidence` holds the parsed evidence for each guide
  programme. `saveGuideDocument` replaces it with the guide, and it cascades
  with `tv_guide_programmes`.
- `rebuildGuide` projects it into `tv_programme_episode_evidence` for each
  channel. The rows are keyed by the **unchanged** broadcast programme id,
  which is still the channel/start/title digest. They are tagged with
  `guideEvidenceNamespace` = digest(configured guide source key + guide channel
  id).
- The namespace is stable across ordinary refreshes of the same feed. It is not
  derived from guide content, budgets or display names. A different configured
  feed, or a channel remapped to another guide channel, is a different
  namespace, so provider assertions from another source are never trusted as
  the old one. Existing source fingerprints (`recordingConfigurationKey`,
  `sourceSignature`, `guideKey`) are unchanged. Changing the guide URL already
  blocks rules until they are re-enabled.
- Evidence always reflects the current guide. Labels a later refresh removes
  are not remembered. Older databases have no rows until the next guide
  refresh, so their airings are unknown.

## Public exposure and masking

`TvProgramme.guideEpisode` (`GuideEpisodeLabel`) contains only `newness`,
`premiere`, the one-based `coordinates` with their status, and the bounded
on-screen label. It is present only when the guide supplied evidence.
Identifiers, internal notes, namespaces, URLs and source keys never leave the
server. `classifyProgramme` removes `guideEpisode` from a restricted programme,
exactly like its title and description. Rule match messages that come from
guide labels read `Not scheduled.` when the match is restricted for the viewer.
Rule summaries contain no evidence counts.

## Airing policy

`DvrRule.airingPolicy` takes one of two values. It is stored in
`dvr_rules.airing_policy`, which `ensureDvrRuleSchema` adds lazily with default
`all-airings`.

- `all-airings` ("All matching airings") is the default, listed first. Behaviour
  is unchanged: repeats are recorded.
- `guide-new-only` ("Only guide-labelled new broadcasts") requires a
  well-formed `<new/>` with no repeat label, from the channel's current guide
  namespace. Unknown, conflicting, repeat, missing and other-source airings are
  `skipped` with a readable reason (`guideSkipReasons`). Skipped rows are
  rechecked on every pass, so a later correction can still schedule them.

Contracts (`dvrRuleCreateSchema` and `dvrRuleEditSchema`, both strict) accept
an optional `airingPolicy`. Direct server calls validate the same way. An
invalid value returns 400 "Choose all matching airings or only guide-labelled
new broadcasts.". If an edit omits the field, as older clients do, the saved
policy is kept. Changing it needs `canEdit`. A content-limited owner or manager
with priority-only rights gets 403, so a priority-only edit cannot broaden a
rule. Every edit uses the existing revision and `expectedRevision` checks.

A stored value this server does not recognise blocks the rule until it is
edited. A policy change only affects schedules created afterwards. Existing
schedules, captures and manual recordings are never rewritten or stopped.
Each schedule keeps the policy it was created with.

## Rechecks, snapshot and capture start

1. **Evaluation.** `evaluateDvrRules` reads the current evidence for each
   candidate after the owner, channel, source and classification checks.
2. **Scheduling.** The rule passes `airingPolicy` to `scheduleRecording`. After
   its asynchronous refresh, `scheduleRecording` rechecks eligibility in the
   insert transaction (`newOnlyCheck`) and fails with the reason if the airing
   is no longer eligible. In the same transaction it writes the snapshot row
   `dvr_recording_guide_policy` (recording, rule, policy, target programme id,
   namespace). The rule's post-schedule recheck also verifies eligibility and
   the snapshot, and stops the new recording through the existing compensating
   path if either fails. A guide correction during the await therefore cannot
   schedule an ineligible airing.
3. **Capture start.** `DvrWorker.capture` runs `captureGuidePolicyProblem` on
   every capture (re)start: first start, retries and lease recovery. It runs
   early and again after the asynchronous guide refresh and previous-transport
   cleanup, synchronously before tuner/provider acquisition. The admission gate
   is separate from the ongoing owner/lease checks, so it is not repeated during
   an already acquired capture. The check looks up the snapshot's
   **target broadcast** by id. That broadcast may not be on air yet, for
   example during padding before, when a repeat is still showing. The target
   must still be listed on the channel's matched, current guide, labelled new,
   with the snapshot's namespace. Otherwise capture fails with 403 and the
   recording becomes `blocked` (or `partial` if earlier fragments exist). The
   message reads "Not captured: this schedule records only broadcasts the guide
   labels as new. … Retry to check the guide again." Normal message clearing,
   leases, retries, content and tuner gates and archive formats are unchanged.
   Manual, legacy, trimmed and all-airings recordings have no new-only snapshot
   and are never rechecked.
4. **Release.** A refusal is noted on the snapshot (`refused_at`). On its next
   pass the rule releases that airing to `skipped`, so a later correction can
   schedule a fresh recording while the programme has not started. A recheck
   that passes clears the note.

A retry of an old refused schedule returns 409 if another scheduled, active or
complete recording already covers that profile/channel/broadcast. The old
recording and its history are preserved. This prevents a retry from duplicating
its automatic replacement; another profile’s independent recording and manual
recordings without a target retain their existing behavior. It is not episode
identity deduplication across different broadcasts.

**Accepted boundary.** Guide labels describe a schedule, not media. Lantern
does not recheck them mid-capture and cannot prove what the captured stream
contains. A late relabel after capture has started does not stop it.

Backup restore is unchanged: rules come back disabled and scheduled recordings
cancelled. Snapshots are restored with their recordings and are rechecked if a
viewer retries.

## UI

- **Web.** `src/components/dvr-rules.tsx` adds an "Airings to record" radio
  group with the default first and the selected policy's explanation. It
  appears on create, and on edit only with `canEdit`. Edits send `airingPolicy`
  only when it changed. Rule cards show the policy and the skip reasons.
  `src/components/tv.tsx` shows `guideEpisodeText` (for example "S1 E5 · Guide:
  new") for now/next and later programmes.
- **Samsung.** `clients/tizen/main.ts` adds **Airings · …** on rule creation and
  editing (`canEdit` only). It opens **Which airings should this rule record?**,
  which explains both policies. **All matching airings** is first and focused.
  Back keeps the draft (padding, priority, title) and the current choice, and
  focus returns to the airings control. The review page shows `Airings · old →
new` and states that existing schedules keep their choice. Channel pages show
  the guide label after each programme. Rule details show the policy. Busy
  guards, page and profile guards, revision checks and Back behaviour are
  unchanged.

## Verification

- `tests/dvr-guide-evidence.test.ts` (Node, 9 tests): the DTD's xmltv_ns
  examples and the malformed forms; new, repeat, conflicting, malformed and
  premiere labels; onscreen labels, identifiers and bounds; one bad field
  leaving the guide valid; a projection that keeps broadcast ids, survives
  refresh and is isolated across feeds and remappings; owner HTTP DTOs without
  identifiers or namespaces; child masking; new-only versus repeats; a later
  correction; restart; older-client edits; a policy switch leaving existing
  snapshots; a relabel during the scheduling await; strict direct and HTTP
  validation; stale revisions; content-limited 403; old-database migration;
  masked skip reasons; the real `DvrWorker` refusing a relabelled target
  before any provider request, then capturing after a correction with a repeat
  on air during padding; and fail-closed unknown, conflicting, moved,
  unavailable and other-namespace evidence, with manual recordings unaffected.
- `tests/tizen-guide-evidence.test.ts` (Node, 2 tests): the packaged `TvApp`
  over the real `handleRequest`. Covers guide labels, the default-first focused
  choice, Back keeping drafts, the double-press guard, saved policy and skip
  reasons, priority-only edits omitting the policy, reviewed switches, a stale
  revision refused, a late create reply after Back, and the limited-owner edit
  without an airings control.
- `tests/dvr-guide-evidence-web.test.tsx` (Bun, 1 test): default and
  explanations, the sent and persisted policy, an omitted field on
  priority-only edits, an explicit switch, and a stale refusal.

The final integration passes **589 Node tests and 31 web tests**, TypeScript,
formatting, production image/routing and unsigned Chromium 85 package builds.
Independent source review found two capture/retry races. Root added five real
worker/handler regressions (two fail before the fixes), including controlled
transport-close ordering and independent-profile behavior. All 87 affected
checks pass. The transport-close fixture exercises the real slot manager with
a controlled close implementation; it does not establish physical FFmpeg
teardown timing.

Original-image web QA passed guide filtering/corrections, capture refusal and
recovery, and actual decoding of retained H.264/AAC fragments. Its native pairing
did not finish. Root final-image checks completed pairing and the actual native
policy flow: remote choice, default, Back-preserved draft, one new-only schedule
plus four skips, reviewed change to all five airings, and a limited manager’s
priority-only edit preserving policy and existing schedules. Final 375px rule
actions have clear gaps and no overflow; native content fits 1920px. All exact
fixtures, volumes, tabs and scratch were removed with media/personal
state/history unchanged. See [verification](verification.md) for the separate
original-image/final-fix evidence.

Not covered: real XMLTV providers, multiple server writers, physical Samsung,
AVPlay, actual Chromium 85 runtime, complete programme/assembled recording
playback and every pending-save timing race.

## Remaining gaps

- No verified series identity, renamed-title matching, cross-channel rules or
  episode-level duplicate suppression. Stored provider identifiers are a
  foundation for a later reviewed deduplication increment and are not used for
  matching yet.
- Feeds that only label repeats give new-only rules nothing to schedule.
  `<premiere>` and missing repeat labels are deliberately not treated as new.
- Evidence follows the latest guide. There is no history of earlier assertions.
- Capture-time trust is a snapshot check at each capture start, not proof of
  content.
