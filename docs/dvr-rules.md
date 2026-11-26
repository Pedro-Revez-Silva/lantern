# Recurring programme recording rules

A recording rule records every future guide programme on **one chosen channel** whose title is **exactly equal** to the rule title after normalisation. Normalisation is Unicode NFKC, lower-casing and whitespace collapsing (`normalizeProgrammeTitle` in `src/lib/dvr-rules.ts`). Punctuation, accents, suffixes such as “: Special”, and language variants all count. Guide episode labels are unverified provider assertions, so Lantern does not infer that differently titled programmes belong to one series. With the default airing policy, **All matching airings**, repeats with the same title are recorded. The opt-in **Only guide-labelled new broadcasts** policy schedules only airings the guide explicitly labels new (`<new/>` with no repeat label). It skips unknown, conflicting and repeat airings. See [`dvr-guide-evidence.md`](dvr-guide-evidence.md).

Each schedule goes through `scheduleRecording` in `src/server/dvr.ts`. Permission, padding, window, seven-day horizon, ten-recording limit and duplicate-programme checks therefore stay in one place. Capture uses the existing DVR worker. The rules module never captures media.

## Integration for the parent

Status: the HTTP adapter, startup/scheduled refresh hooks and web UI placements below are integrated. A real API test covers creation waking the worker, duplicate prevention and profile boundaries. Restore disables retained rules with an audit event.

### Server startup and jobs (`src/server/jobs.ts`)

```ts
import { startDvrRules, wakeDvrRules } from './dvr-rules.ts'
// in startBackgroundJobs(store), next to startDvr(store):
startDvrRules(store) // creates schema, evaluates now and every 5 minutes (unref'd timer)
// after a successful scheduledTvRefresh(store) in the TV refresh job:
wakeDvrRules(store)
```

`ensureDvrRuleSchema(store)` is idempotent and is called lazily by every export. The parent may also call it from the `Store` constructor if it wants all tables created eagerly. Tests and shutdown can await `settleDvrRules(store)`. The worker registers a `store.disposers` stop and an HMR dispose, like `startDvr`.

### HTTP (`src/server/http.ts`)

The simplest option is the adapter. Put it inside the authenticated section, near the `recordings` routes, with the same `current`, `fresh` and `device`:

```ts
import { routeDvrRules } from './dvr-rules.ts'
const fresh = () => {
  const p = active(store, device)
  if (p.id !== current.id) fail(409, 'The active profile changed.')
  return p
}
const rules = await routeDvrRules({
  store,
  current,
  fresh,
  device,
  method,
  path,
  query: url.searchParams,
  parse: (schema) => body(request, schema),
})
if (rules) return json(rules.body, rules.status)
```

If you would rather wire the routes by hand, use these exports:

| Method / path                      | Body schema (strict zod, exported) | Call                                                   | Response                |
| ---------------------------------- | ---------------------------------- | ------------------------------------------------------ | ----------------------- |
| `GET /api/dvr-rules[?own=true]`    | –                                  | `dvrRules(store, current, query)`                      | `DvrRules`              |
| `POST /api/dvr-rules`              | `dvrRuleCreateSchema`              | `await createDvrRule(store, fresh(), input, device)`   | 201 `DvrRule`           |
| `GET /api/dvr-rules/:id`           | –                                  | `dvrRuleDetails(store, current, id)`                   | `DvrRule`               |
| `POST /api/dvr-rules/:id`          | `dvrRuleEditSchema`                | `await editDvrRule(store, fresh(), id, input, device)` | `DvrRule`               |
| `POST /api/dvr-rules/:id/evaluate` | `dvrRuleEvaluateSchema` (`{}`)     | `await evaluateDvrRuleNow(store, fresh(), id)`         | `DvrRule`               |
| `POST /api/dvr-rules/:id/delete`   | `dvrRuleDeleteSchema`              | `await deleteDvrRule(store, fresh(), id, input)`       | `{ ok: true, stopped }` |

Request bodies (`DvrRuleCreate`, `DvrRuleEdit` and `DvrRuleDelete` in `src/lib/dvr-rules.ts`):

- Create: `{ channelId, programmeId?, title?, paddingBeforeSeconds? (0–1800), paddingAfterSeconds? (0–3600), priority? (0–100, default 50), airingPolicy? ('all-airings' default | 'guide-new-only') }`. Supply exactly one of `programmeId` and `title`. Only profiles without a content limit may use free-text `title`. Limited profiles must start from a guide programme they are allowed to see.
- Edit: `{ title?, paddingBeforeSeconds?, paddingAfterSeconds?, priority?, airingPolicy?, enabled?, cancelScheduled?, expectedRevision? }`. At least one of the first six fields is required. An omitted `airingPolicy` keeps the saved one. Changing it requires `canEdit`. `cancelScheduled` is allowed only with `enabled: false`. Changing the title or padding requires `canEdit`. Changing the priority requires `canPrioritize` (manage and an unrestricted view, so a content-limited owner may change it). A mismatched `expectedRevision` (the DTO's `revision`) is refused with 409. `enabled: true` is the explicit review step: it rechecks the owner and channel after the asynchronous source refresh and **binds the current channel source**.
- Delete: `{ cancelScheduled?, expectedRevision? }`.

The exported functions apply the same strict schemas to direct callers, not only the HTTP adapter, with field-specific 400 messages.

Error statuses follow `HttpError`: 400 validation, 403 permission, 404 not visible, 409 conflict or state.

The parent should also route any new `src/lib/dvr-rules.ts` types through `types.ts` if it wants them re-exported. They are standalone today.

### UI

`src/components/dvr-rules.tsx` exports:

- `RecordAllAirings({ channelId, channelName, programme })`. This guide action fits next to `RecordChannel` for a programme in `tv.tsx`, for example `<RecordAllAirings channelId={c.id} channelName={c.name} programme={p} />`. It hides itself for profiles that cannot record, demo profiles and restricted programmes, and it is disabled until `recordingsConfigured`. Unlimited profiles can edit the title (sending `title`). Otherwise it sends `programmeId`.
- `DvrRulesSection()` belongs on the recordings page, above or below the recording list in `recordings.tsx`. It uses `useData('dvr-rules')`, has an “Only mine” filter for managers, and offers check guide, enable/disable (with an optional stop of unstarted recordings), edit and delete actions through `Modal`.

Mutations invalidate the `dvr-rules`, `dvr-rule`, `recordings` and `recordings-home` query keys. The component reuses existing CSS classes (`recording-card`, `recordings-grid`, `access-form`, `inline-fields`, `checkbox-label`, `field-hint`). A `.recordings-rules` section class is available for spacing if wanted.

## Behaviour

**Ownership and permissions.** A rule belongs to the profile that creates it. Creation needs configured recording storage, an enabled profile and household, the independent recording permission (`canRecord`), a channel the owner may view, and a current matched guide. Demo profiles and demo channels are refused. Each profile may own 25 rules. An owner may have only one rule per normalised title and channel. The owner, a manager of the owner's household and a native administrator manager can view, disable, enable, check and delete a rule. Other profiles get 404. Title and padding edits additionally need an unrestricted view of the rule and a viewer without a content limit.

**Masking.** Non-owners see `Restricted rule` with no matches when their content limit does not permit the channel classification and every programme the rule has matched. Unknown classifications count as not permitted. Owners keep their own title. Individual matches that are restricted for the viewer show `Restricted programme` with a null `programmeId`. Event messages contain no titles. DTOs never include source keys, stream URLs or provider tokens.

**Evaluation.** A pass refreshes TV non-forcibly, then evaluates up to 100 enabled rules, oldest evaluation first. For each rule it revalidates the owner, the channel, the owner's channel ceiling and the source binding. Then it looks at up to 20 programmes on the channel with an exact title match that **start after now** and within seven days. Started or missed programmes are never queued.

- Programmes with no known end are recorded as `skipped`.
- Programmes the owner's limits do not permit, including unknown classifications, are `skipped` and never passed to `scheduleRecording`. They are re-checked later, so a rating correction can make one schedulable.
- A broadcast is `duplicate` when it is already covered: the same guide entry, a rule recording a viewer stopped, or another of the owner's recordings whose window fully contains it. A partial overlap does not count.
- Scheduling failures, such as the ten-recording limit or storage problems, are `skipped` with the message and retried on later passes.

**Duplicate prevention across refreshes and restarts.** Match rows are unique per `(rule, programme)` and persist in SQLite. Guide programme identities are stable while the guide's channel, start and title stay the same. Before calling `scheduleRecording`, a programme is claimed in a transaction (`pending`). Passes are serialised per store. Pending claims left by a crashed process are linked to the recording they created or released for retry. `scheduleRecording`'s own same-programme check is a final guard.

If a guide correction moves a broadcast, its identity changes. In that case the earlier schedule is replaced, and only when all of these hold: the old schedule is still `scheduled` and has not started, it was created by this rule, its old guide entry no longer exists, and the corrected entry overlaps it. The replacement is scheduled first, and the old match becomes `superseded`. If the guide simply drops a programme, existing schedules are left untouched.

**Revalidation after async work.** `scheduleRecording` now reloads its owner after the refresh, preventing a permission revocation from creating a new schedule. The rules evaluator blocks the rule immediately when that attempt fails. After it returns, the rules module rechecks the rule revision and enabled state, the owner, the channel, the source binding (the rule's and the new recording's `source_key`) and the programme's current title and classification. If anything changed, it stops the new recording with `changeRecording(…, 'stop')`, which is the existing path and adds a DVR event. The match is marked `skipped` with the reason, and owner or source problems block the rule.

**Blocked and source binding.** A rule is `blocked` while its owner cannot record, its channel is unavailable or restricted for the owner, or `recordingConfigurationKey` differs from the bound key. Blocked rules keep their schedules. They resume automatically once the same conditions return, for example when permission is restored. A changed source never rebinds silently. Re-enabling the rule (`enabled: true`) is the explicit rebind. While the guide is unavailable, the rule stays active, nothing is checked, and its message says so.

**Disable, edit, delete.** Disabling stops new schedules and keeps all recordings, captured media, history and matches. With `cancelScheduled`, recordings the rule created that have not started are stopped through `changeRecording`. Their matches are released, so re-enabling can schedule those broadcasts again. A recording a viewer stopped individually is never recreated. Title, padding and priority edits apply only to future schedules: existing schedules keep their window and priority, including ones a viewer tuned individually. Deleting removes the rule, its matches and its events. Recordings and their own events are kept.

**Priority.** Each rule has a priority from 0 to 100 (default 50). It is stored in `dvr_rules.priority`, which `ensureDvrRuleSchema` adds lazily and idempotently to older databases, where existing rules get 50. Every recording the evaluator schedules gets the rule's priority at that moment. Changing the priority bumps the rule revision, so an evaluation already running stops before creating schedules with the old value. It never rewrites existing recordings. The DVR worker and forecast treat rule recordings exactly like manual ones (see `dvr-planning.md`).

**Bounds.** 25 rules per profile, 100 rules per pass, 20 candidates per rule per pass, a seven-day horizon, 50 events per rule, and matches older than 30 days pruned beyond the newest 100. The list returns at most 100 rules with five matches each; details return 50 matches and 10 events. The existing ten scheduled or active recordings per profile still applies.

## Verification

`tests/dvr-rules.test.ts` has 12 tests, using real SQLite, the local IPTV and XMLTV fixture server, and the real `scheduleRecording` and `changeRecording`. They cover:

- exact normalisation
- scheduling only future, bounded, exact matches with padding
- no duplicates across repeated, concurrent and forced-refresh passes, and after a persistent-database restart
- crash-left pending claims
- restricted, unknown and unbounded programmes, including a later rating correction
- permission revoked during a guide refresh (blocked, then resumed)
- permission revoked while `scheduleRecording` awaits an in-flight refresh (compensating stop)
- disable/enable/delete preserving history, released schedules, and viewer-stopped broadcasts staying stopped
- a source change blocking until explicit rebind, with no provider URLs in DTOs
- guide-correction supersession
- manual-recording duplicates and the profile limit
- cross-household, administrator and limited-manager masking and controls
- strict HTTP adapter validation and the background worker

Priority, migration, the Samsung client and the web dialogs are covered in `tests/tizen-rules.test.ts` and `tests/dvr-rules-web.test.tsx` (see `tizen-rules.md`).

Not covered: real IPTV providers and multiple server writers. The design assumes the existing single writer per database.

## Limitations

- Matching is exact title on one channel only. There is no verified series or episode identity, no fuzzy matching, no cross-channel rules and no episode-level deduplication. The opt-in new-broadcast policy relies on the guide's explicit labels only (see [`dvr-guide-evidence.md`](dvr-guide-evidence.md)).
- The rule priority is not preemptive. It orders due recordings and the advisory forecast like manual priorities, and never interrupts a running capture.
- Two profiles with rules for the same broadcast each get their own recording, matching manual scheduling semantics.
- The compensating stop uses `changeRecording`, so the recording's message reads “Stopped by a viewer”. The rule match records the real reason.
- Padding and title edits do not move existing schedules.
- A guide correction is only treated as a move when the old guide entry has disappeared and the new one overlaps it.
