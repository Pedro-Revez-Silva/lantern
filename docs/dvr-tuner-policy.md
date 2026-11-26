# Tuner reservation and recording-first policy

A native server administrator can choose how recordings and live TV share the
configured tuners (`LANTERN_IPTV_TUNERS` and any [provider tuner groups](tuner-groups.md)).
Budgets count logical live channels, not provider HTTP/TCP connections. The
policy is global, reviewed and opt-in; there is no environment setting.

| Mode                                | Effect                                                                                                                                                                                                                     |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Share tuners without reservations   | Default and original behaviour. First come, first served; a capture that finds every tuner busy retries later. Nothing is reserved or stopped.                                                                             |
| Keep tuners for upcoming recordings | A **new independent** live channel is refused when it would make an eligible recording due within the lead time start later or lose its window. Channels already playing are never stopped.                                |
| Recordings may stop live TV         | The same headroom, and a **due** capture holding the DVR worker's database lease may stop live-only channels to fit. Another recording, a channel shared with a recording or a pending capture admission is never stopped. |

The lead time is a whole number of seconds from 0 to 300 (draft default 120).
Saved recording windows already include padding; it is not added again. With 0
nothing is kept free ahead of time; recordings only get preference once due.
Priority orders recordings exactly as the worker does; it never gives one
recording the right to interrupt another, whatever their priorities.

This is headroom admission, not a guarantee: provider failures, late schedule
changes, permissions or too few tuners can still prevent a capture, and the
recording forecast stays optimistic. The forecast (web and Samsung) shows the
current mode and lead time only — never another household's schedule.

## Review, change, disable

`/api/manage/tuner-policy` (native server administrators; the demo household and
every other profile are refused):

- `GET` — current state, effective mode, lead, revision, confirming
  administrator and safe aggregate impact (open live channels and viewers,
  channels a recording uses, eligible imminent captures, live-only channels a
  due capture could stop). Counts only: no names, channels, programmes, ids or
  sources. Reading never creates a live manager, pipeline or provider read.
- `POST previews` `{ mode: 'reserve' | 'preempt', leadSeconds, expectedRevision }`
  (strict) — an expiring ten-minute review bound to the profile, household,
  revision and digest. Writes only the review.
- `POST previews/:id/confirm` `{ digest, acknowledge: true }` — rechecks the
  administrator after the body and the SQLite write lock. Repeating the exact
  request returns the current status with `replayed`, plus `superseded` when a
  later decision replaced it; a stale review is never re-applied.
- `POST disable` `{ expectedRevision }` — turns off the revision the
  administrator saw (`disabled`, or `already-off`). A lost reply retried with the
  same revision answers `replayed` and `superseded`, never overwriting a newer
  activation by another administrator; an unrelated stale revision is refused.

Web (TV guide settings → Recordings and live TV tuners) and Samsung (Recordings →
Recording conflicts and priorities → Tuner policy) show the three modes, a
bounded lead field, the global/ongoing impact and that stopping live TV loses
its pause buffer. The review is Keep-first (the safe button comes first and
takes focus) and needs an explicit acknowledgement. Unknown outcomes offer the
exact same confirmation or turn-off again; drafts survive refusals; presses
while busy are ignored; late replies after Back or a profile change are dropped.

If the confirming administrator is disabled, demoted or loses the household,
the policy is **paused** (effective `share`) at the next admission decision,
status read or DVR worker tick, and restored rights do not resume it. Mode
changes affect future decisions only; running recordings and stopped live
sessions are unchanged. A [backup restore](operations.md) turns the policy off,
clears pending reviews and keeps confirmed receipts and the bounded audit trail
(`operations.ts` repeats the exact `TUNER_POLICY_RESTORE_SQL` inline).

## Reservation

Every new live slot — explicit playback, implicit/legacy stream and HEAD
requests, query-flag variants — passes the same synchronous gate inside the live
manager's claim, after the global and group limits. Attaching to an existing
channel is never gated, so same-channel viewers keep working under a lowered
limit. Resource tokens and native/snapshot resources need an existing lease.

The gate loads a bounded fresh global set (at most 256 rows) of running captures
and scheduled captures due within the lead (retry times included) without any
provider fetch. Without a configured recordings root, it returns no eligible
captures: leftover schedules cannot reserve tuners while recording is disabled.
Each must still pass: owner profile/household enabled with
recording permission, age access and current-programme access (for due ones),
the configuration binding (`recordingConfigurationKey`) of a loaded source,
programme selection, guide new-only evidence and reviewed native-episode
identity. Ineligible captures reserve nothing. Each eligible capture is
normalized to the ACTUAL live identity the manager uses (`channelSourceKey` and
server group) — the two keys differ and are never compared directly.

The pure core (`src/server/dvr-tuner-planning.ts`) simulates the window with
actual slots occupied (capture-only slots release at their capture end), running
captures protected, priority, sharing, non-overlapping windows and both
global/group budgets, with and without the candidate. The candidate is refused
only if an otherwise possible capture starts later or not at all; an already
impossible capture never blocks live TV. More rows than the bound, or invalid
input, refuses new independent live channels with an honest message instead of
admitting them unconstrained.

## Due-time preemption

Only `openRecordingSource` called by the DVR worker with its DB lease of a due
capture can request it, through server-owned capture purpose metadata (never a
request field or the `recording:` device string). Capture admissions are
serialized (at most 32 queued). While one waits, a hold charges its intended
capacity so no new viewer can take the freed tuner. Each round rechecks the DB
lease, owner, source binding, guide and native identity, and the current mode
before deciding, before every release and after every wait; after admission the
lease and guide/identity gates run again immediately before the provider open.

The core first waits for relevant closing slots, then chooses the minimal
sufficient set of live-only victims that actually solve the global/group
constraint (fewest displaced leases, then slot age and key). If protected,
closing or invalid occupancy makes success impossible, nobody is stopped and the
capture keeps the legacy busy retry. Cancellation, lost rights or a source/guide
change during a wait releases the hold without further stops; a policy turned
off during a wait stops nobody else (an already freed tuner may be used).

Teardown is real: a released slot stays charged until its native transport, its
provider sampler/archive and every owned provider or local response read
(`fenceRead`/`fenceBody`, at most 512 per slot) have settled; the slot abort
cancels those reads and the wait is bounded (10 s per slot, 20 s per capture
wait). Fenced bodies are demand-driven and never read ahead of the consumer.
Source, MPEG-programme, HLS sharing, AES key, clock and timeshift gates are
unchanged, and a capture still records only from the current head.

A stopped viewer's own profile and device (only) get HTTP 410 with code
`tuner-preempted` and the message that a recording needed the tuner, on
heartbeat, stream/resource, native and pause/rewind requests, for 15 minutes
(bounded to 1024 entries; an explicit stop forgets it). Guessed tokens, other
profiles and other households see the ordinary expiry. Web and Samsung stop
playback and pending pause/rewind actions and wait for an explicit **Retry**;
nothing reclaims the tuner automatically. Eviction writes no viewing history,
progress, catalogue, request or recording change.

## Verification and limits

`tests/dvr-tuner-policy*.test.ts(x)` cover the review API, restore and SQLite
contention; every admission path and eligibility gate; holds, fences, exact
victim counts, protected/shared captures and waits; production preemption with
FFmpeg-generated media, the real worker, a decoded current-head capture, a held
provider response and native pipeline drain; and the web/Samsung flows through
the production handler. Scratch-copy mutations of the main guards fail those
tests. AVPlay, hls.js and providers are loopback fakes: this is not real-provider,
contractual connection-count or physical Samsung acceptance.
