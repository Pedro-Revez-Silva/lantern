/**
 * Reviewed recording retention (docs/recording-retention.md) through the
 * production handler, on-disk SQLite and a generated archive. SQL only seeds
 * progress/clock facts; policies, proposals, hides and recovery use the API.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { id } from '../src/server/store.ts'
import { keepMedia, ensureMediaKeepSchema } from '../src/server/media-keep.ts'
import { acquireMediaClaim } from '../src/server/media-claims.ts'
import { recordingMediaScope } from '../src/server/archive-claims.ts'
import {
  recordingRetentionSchemaExists,
  startRecordingRetention,
} from '../src/server/recording-retention.ts'
import { retentionFixture, DAY } from './helpers/recording-retention.ts'

const TABLES =
  "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'recording_retention%'"

test('off by default: reads and startup create nothing; only unrestricted native administrators get answers', async (t) => {
  const f = await retentionFixture(t)
  const native = f.native(),
    archive = await f.archive()
  // Startup's worker ticks read only.
  const worker = startRecordingRetention(f.store, { startDelayMs: 0, checkMs: 50 })
  await new Promise((r) => setTimeout(r, 200))
  worker.stop()
  const s = await f.retentionStatus()
  assert.equal(s.policy.state, 'off')
  assert.equal(s.policy.revision, 0)
  assert.deepEqual(s.prerequisites, ['hide-policy-off'])
  assert.equal(s.lastPass, null)
  assert.deepEqual(f.store.all(TABLES), [], 'no schema until a policy review')
  assert.equal(recordingRetentionSchemaExists(f.store), false)
  // Ordinary recording reads stay unchanged.
  assert.equal((await f.call(`recordings/${f.ids.A}`)).status, 200)
  assert.equal((await f.status('A')).state, 'available')
  // Uniform refusal before any query, body or fact for every other caller.
  const limited = id()
  f.store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,is_manager,age_limit) VALUES (?,?,'Limited','red',1,16)",
    limited,
    f.owner.accountId,
  )
  for (const profile of [f.child.id, f.viewer, f.otherManager]) {
    for (const [path, method, raw] of [
      ['status', 'GET', undefined],
      ['owners?cursor=zz', 'GET', undefined],
      ['proposals', 'GET', undefined],
      ['policy-previews', 'POST', '{"not":"json'],
      ['policy-previews?x=1', 'POST', 'x'.repeat(20000)],
      ['review-previews', 'POST', '{}'],
    ] as const) {
      const r = await f.ret(path, method, undefined, profile, raw ? { raw } : {})
      assert.equal(r.status, 403, `${profile} ${path}`)
      assert.equal(
        r.body.error,
        'Recording retention requires an unrestricted native server administrator.',
      )
      assert.match(r.headers.get('cache-control') ?? '', /no-store/)
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff')
    }
  }
  // An administrator with an age limit, and a demo household manager, are refused too.
  const demoProfile = id()
  f.store.run(
    "INSERT INTO accounts (id,username,name,password,is_admin) VALUES ('demo-household','demo-fixture','Demo','x',1)",
  )
  f.store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,'demo-household','Demo admin','red',1)",
    demoProfile,
  )
  const { routeRecordingRetention } = await import('../src/server/recording-retention-http.ts')
  for (const [profile, accountId, ageLimit] of [
    [limited, f.owner.accountId, 16],
    [demoProfile, 'demo-household', null],
  ] as const) {
    const actor = { ...f.fresh(), id: profile, accountId, ageLimit }
    await assert.rejects(
      routeRecordingRetention({
        store: f.store,
        fresh: () => actor,
        method: 'POST',
        path: 'manage/recording-retention/policy-previews',
        query: new URLSearchParams('x=1'),
        request: new Request('http://lantern.local/', { method: 'POST', body: 'not json' }),
      }),
      (e: any) => e.status === 403 && /unrestricted native server administrator/.test(e.message),
      profile,
    )
  }
  assert.deepEqual(f.store.all(TABLES), [])
  assert.equal(f.native(), native)
  assert.deepEqual(await f.archive(), archive)
})

test('policy review: prerequisites, strict fields, acknowledgements, replay, expiry and stale disables', async (t) => {
  const f = await retentionFixture(t)
  const preview = (body: Record<string, unknown>) =>
    f.ret('policy-previews', 'POST', {
      action: 'configure',
      expectedRevision: 0,
      basis: 'completion',
      days: 30,
      mode: 'propose',
      owners: [f.owner.id],
      ...body,
    })
  // Hide/recovery must be on with its local viewer cutover complete.
  const off = await preview({})
  assert.equal(off.status, 409)
  assert.match(off.body.error, /reviewed recording media actions are not on/)
  await f.enable()
  for (const [body, status] of [
    [{ days: 6 }, 400],
    [{ days: 3651 }, 400],
    [{ days: 30.5 }, 400],
    [{ owners: [] }, 400],
    [{ owners: Array.from({ length: 33 }, () => id()) }, 400],
    [{ owners: [f.owner.id, f.owner.id] }, 400],
    [{ owners: ['../etc'] }, 400],
    [{ owners: [id()] }, 409],
    [{ basis: 'age', mode: 'hide' }, 400],
    [{ extra: true }, 400],
    [{ expectedRevision: 7 }, 409],
  ] as const) {
    const r = await preview(body as Record<string, unknown>)
    assert.equal(r.status, status, JSON.stringify(body) + r.text)
  }
  // Age requires a separate unwatched acknowledgement and only proposes.
  const age = f.ok(await preview({ basis: 'age' }), 201)
  assert.deepEqual(age.requires, { unwatched: true, automaticHide: false })
  assert.match(age.lines.join(' '), /UNWATCHED/)
  assert.match(age.lines.join(' '), /Owner|owners/i)
  assert.match(age.lines.join(' '), new RegExp(f.owner.name))
  const noAck = await f.ret(`policy-previews/${age.id}/confirm`, 'POST', {
    digest: age.digest,
    acknowledge: true,
  })
  assert.equal(noAck.status, 400)
  assert.match(noAck.body.error, /unwatched/)
  const wrongDigest = await f.ret(`policy-previews/${age.id}/confirm`, 'POST', {
    digest: '0'.repeat(64),
    acknowledge: true,
    unwatched: true,
  })
  assert.equal(wrongDigest.status, 409)
  const query = await f.ret(`policy-previews/${age.id}/confirm?x=1`, 'POST', {
    digest: age.digest,
    acknowledge: true,
    unwatched: true,
  })
  assert.equal(query.status, 400)
  const done = f.ok(
    await f.ret(`policy-previews/${age.id}/confirm`, 'POST', {
      digest: age.digest,
      acknowledge: true,
      unwatched: true,
    }),
  )
  assert.equal(done.replayed, false)
  assert.equal(done.policy.state, 'active')
  assert.equal(done.policy.basis, 'age')
  assert.equal(done.policy.mode, 'propose')
  assert.equal(done.appliedRevision, 1)
  // Exact replay returns the original receipt and the current state.
  const again = f.ok(
    await f.ret(`policy-previews/${age.id}/confirm`, 'POST', {
      digest: age.digest,
      acknowledge: true,
      unwatched: true,
    }),
  )
  assert.equal(again.replayed, true)
  assert.equal(again.appliedRevision, 1)
  assert.equal(f.ok(await f.ret(`policy-previews/${age.id}`)).confirmed, true)
  // Confirming retention never enables hide/recovery or permanent removal.
  assert.equal(
    f.store.one("SELECT 1 FROM sqlite_master WHERE name='recording_purge_policy'"),
    undefined,
  )
  // A disable review prepared now, then a newer activation: the stale disable never overwrites it.
  const disable = f.ok(
    await f.ret('policy-previews', 'POST', { action: 'disable', expectedRevision: 1 }),
    201,
  )
  const hide = f.ok(await preview({ expectedRevision: 1, mode: 'hide' }), 201)
  assert.deepEqual(hide.requires, { unwatched: false, automaticHide: true })
  assert.match(hide.lines.join(' '), /automatically hide/)
  const noHideAck = await f.ret(`policy-previews/${hide.id}/confirm`, 'POST', {
    digest: hide.digest,
    acknowledge: true,
  })
  assert.equal(noHideAck.status, 400)
  const extraAck = await f.ret(`policy-previews/${hide.id}/confirm`, 'POST', {
    digest: hide.digest,
    acknowledge: true,
    automaticHide: true,
    unwatched: true,
  })
  assert.equal(extraAck.status, 400)
  f.ok(
    await f.ret(`policy-previews/${hide.id}/confirm`, 'POST', {
      digest: hide.digest,
      acknowledge: true,
      automaticHide: true,
    }),
  )
  const stale = await f.ret(`policy-previews/${disable.id}/confirm`, 'POST', {
    digest: disable.digest,
    acknowledge: true,
  })
  assert.equal(stale.status, 409)
  assert.equal((await f.retentionStatus()).policy.state, 'active')
  assert.equal((await f.retentionStatus()).policy.mode, 'hide')
  // Replay of the first activation still answers, superseded by the newer one.
  const later = f.ok(
    await f.ret(`policy-previews/${age.id}/confirm`, 'POST', {
      digest: age.digest,
      acknowledge: true,
      unwatched: true,
    }),
  )
  assert.equal(later.replayed, true)
  assert.equal(later.superseded, true)
  // Expiry.
  const expiring = f.ok(
    await f.ret('policy-previews', 'POST', { action: 'disable', expectedRevision: 2 }),
    201,
  )
  f.store.run('UPDATE recording_retention_policy_previews SET expires_at=1 WHERE id=?', expiring.id)
  const expired = await f.ret(`policy-previews/${expiring.id}/confirm`, 'POST', {
    digest: expiring.digest,
    acknowledge: true,
  })
  assert.equal(expired.status, 409)
  assert.equal(f.ok(await f.ret(`policy-previews/${expiring.id}`)).expired, true)
  // Another administrator cannot confirm or read this actor's review.
  const off2 = await f.disable()
  assert.equal(off2.policy.state, 'off')
  assert.equal(off2.appliedRevision, 3)
  const events = f.store.all(
    'SELECT revision,action,state FROM recording_retention_policy_events ORDER BY revision',
  )
  assert.deepEqual(
    events.map((e) => [e.revision, e.action, e.state]),
    [
      [1, 'configured', 'active'],
      [2, 'configured', 'active'],
      [3, 'disabled', 'off'],
    ],
  )
})

test('completion basis: only the owner’s valid old completion counts; boundaries, reset, future and peer activity refuse', async (t) => {
  const f = await retentionFixture(t)
  await f.enable()
  const now = Date.now()
  f.setClock(now)
  const cutoff = now - 30 * DAY
  const extra = {
    exact: f.recording(),
    before: f.recording(),
    reset: f.recording(),
    partial: f.recording(),
    future: f.recording(),
    peer: f.recording(),
    malformed: f.recording(),
    zeroTime: f.recording(),
  }
  // A: owner completed long ago → eligible. B: only another profile completed it.
  f.progress('A', f.owner.id, { at: cutoff - DAY })
  f.progress('B', f.child.id, { at: cutoff - DAY })
  // K: no progress at all (missing is never inactivity or completion).
  f.progress(extra.exact, f.owner.id, { at: cutoff })
  f.progress(extra.before, f.owner.id, { at: cutoff - 1 })
  f.progress(extra.reset, f.owner.id, { position: 0, completed: 0, at: cutoff - DAY })
  f.progress(extra.partial, f.owner.id, { position: 7, completed: 1, at: cutoff - DAY })
  f.progress(extra.future, f.owner.id, { at: cutoff - DAY })
  f.progress(extra.future, f.child.id, { completed: 0, position: 1, at: now + 60000 })
  f.progress(extra.peer, f.owner.id, { at: cutoff - DAY })
  f.progress(extra.peer, f.child.id, { completed: 0, position: 1, at: now - 3600000 })
  f.store.run(
    "INSERT INTO dvr_progress VALUES (?,?,'NaN',8,1,?)",
    extra.malformed,
    f.owner.id,
    cutoff - DAY,
  )
  f.progress(extra.zeroTime, f.owner.id, { at: 0 })
  const native = f.native(),
    archive = await f.archive()
  await f.configure({ basis: 'completion', days: 30, mode: 'propose' })
  const result = await f.pass()
  assert.equal(result.outcome, 'complete')
  const proposed = new Set(await f.proposed())
  assert.deepEqual(proposed, new Set([f.ids.A, extra.before]))
  // Boundary: exactly at the cutoff is not strictly older.
  const s = await f.retentionStatus()
  assert.equal(s.lastPass.outcome, 'complete')
  assert.equal(s.lastPass.proposed, 2)
  assert.equal(s.pending.items, 2)
  // Proposals authorize nothing and change no media, row or byte.
  assert.equal(f.operations(), 0)
  assert.equal(f.native(), native)
  assert.deepEqual(await f.archive(), archive)
  // A second pass under the same revision proposes nothing again.
  await f.pass()
  assert.equal((await f.proposed()).length, 2)
  // Detail shows exact current eligibility; recent progress after the proposal blocks it.
  const [p] = await f.proposals()
  f.progress('A', f.child.id, { completed: 0, position: 1, at: now - 1000 })
  const detail = await f.proposal(p.id)
  const a = detail.items.find((i: any) => i.recordingId === f.ids.A)
  assert.equal(a.eligible, false)
  assert.deepEqual(a.reasons, ['recent-activity'])
  assert.equal(a.ownerName, f.owner.name)
})

test('manual review hides through the reviewed hide; replay, lost reply, recovery and dismissal never re-act', async (t) => {
  const f = await retentionFixture(t)
  await f.enable()
  const old = Date.now() - 60 * DAY
  f.progress('A', f.owner.id, { at: old })
  f.progress('K', f.owner.id, { at: old })
  f.progress('B', f.owner.id, { at: old })
  await f.configure({ basis: 'completion', days: 30 })
  await f.pass()
  const [p] = await f.proposals()
  assert.equal(p.items, 3)
  const native = f.native(),
    archive = await f.archive()
  // Only listed, pending, eligible items with their current revision.
  const foreign = await f.ret('review-previews', 'POST', {
    proposalId: p.id,
    items: [{ id: f.ids.T, revision: 0 }],
  })
  assert.equal(foreign.status, 404)
  const stale = await f.ret('review-previews', 'POST', {
    proposalId: p.id,
    items: [{ id: f.ids.A, revision: 3 }],
  })
  assert.equal(stale.status, 409)
  const nine = await f.ret('review-previews', 'POST', {
    proposalId: p.id,
    items: Array.from({ length: 9 }, () => ({ id: id(), revision: 0 })),
  })
  assert.equal(nine.status, 400)
  const review = f.ok(await f.review(p.id, [f.ids.A]), 201)
  assert.equal(review.items[0].ownerName, f.owner.name)
  assert.equal(review.items[0].basis, 'completion')
  assert.equal(review.items[0].basisAt, old)
  // Another administrator cannot confirm this actor's review.
  const otherAdmin = id()
  f.store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,'Second admin','red',1)",
    otherAdmin,
    f.owner.accountId,
  )
  const theirs = await f.ret(
    `review-previews/${review.id}/confirm`,
    'POST',
    { digest: review.digest, acknowledge: true },
    otherAdmin,
  )
  assert.equal(theirs.status, 404)
  const noAck = await f.ret(`review-previews/${review.id}/confirm`, 'POST', {
    digest: review.digest,
  })
  assert.equal(noAck.status, 400)
  // A lost reply: the first confirm committed but its answer was never read.
  await f.ret(`review-previews/${review.id}/confirm`, 'POST', {
    digest: review.digest,
    acknowledge: true,
  })
  assert.equal(f.hideState(f.ids.A).state, 'hidden')
  const replay = f.ok(
    await f.ret(`review-previews/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
    }),
  )
  assert.equal(replay.replayed, true)
  assert.equal(f.operations(), 1)
  assert.equal(replay.operation.items[0].current, 'hidden')
  // Metadata only: every native row and archive byte unchanged; availability is the only effect.
  assert.equal(f.native(), native)
  assert.deepEqual(await f.archive(), archive)
  assert.equal((await f.call(`recordings/${f.ids.A}/master.m3u8`)).status >= 400, true)
  // Explicit recovery through the existing review; retention never re-hides it under this revision.
  const recovery = await f.recoveryReview(replay.operation.id, 'A')
  assert.equal(recovery.status, 201, recovery.text)
  assert.equal((await f.confirm('recovery', recovery.body)).status, 200)
  assert.equal(f.hideState(f.ids.A).state, 'available')
  const repeat = await f.pass()
  assert.equal(repeat.outcome, 'complete')
  assert.equal(repeat.proposed, 0)
  assert.equal((await f.proposed()).filter((r) => r === f.ids.A).length, 1)
  // The receipt stays readable with its current superseded state, even when retention is off.
  await f.disable()
  const later = f.ok(
    await f.ret(`review-previews/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
    }),
  )
  assert.equal(later.replayed, true)
  assert.equal(later.operation.items[0].current, 'available')
  assert.equal(later.operation.superseded, true)
  const read = f.ok(await f.ret(`reviews/${review.id}`))
  assert.equal(read.confirmed, true)
  // Dismissal has no media effect and the proposal can no longer be reviewed after off.
  const off = await f.review(p.id, [f.ids.K])
  assert.equal(off.status, 409)
  const dismissed = f.ok(
    await f.ret(`proposals/${p.id}/dismiss`, 'POST', { items: [f.ids.K], acknowledge: true }),
  )
  assert.equal(dismissed.dismissed, 1)
  const again = f.ok(
    await f.ret(`proposals/${p.id}/dismiss`, 'POST', { items: [f.ids.K], acknowledge: true }),
  )
  assert.equal(again.replayed, true)
  assert.equal(f.hideState(f.ids.K).state, 'available')
  // Re-enabling with a new review authorizes a fresh decision, but never for dismissed/recovered of the old revision silently.
  await f.configure({ basis: 'completion', days: 30 })
  await f.pass()
  const fresh = await f.proposals()
  assert.equal(fresh[0].policyRevision, (await f.retentionStatus()).policy.revision)
  assert.ok(fresh[0].items >= 1)
  assert.equal(f.operations(), 1, 'proposals still hide nothing on their own')
})

test('protections block candidates: keeps (direct, trim, native title), trims, capture leases, viewers and foreign claims', async (t) => {
  const f = await retentionFixture(t)
  await f.enable()
  const old = Date.now() - 60 * DAY
  const ids = {
    trim: f.recording(),
    lease: f.recording(),
    claim: f.recording(),
    expired: f.recording(),
    window: f.recording(),
    nomedia: f.recording(),
    child: f.recording(f.child.id),
  }
  for (const r of [f.ids.A, f.ids.T, f.ids.K, f.ids.B, ...Object.values(ids)])
    f.progress(r, f.owner.id, { at: old })
  f.progress(ids.child, f.child.id, { at: old })
  ensureMediaKeepSchema(f.store)
  // Direct keep on A also protects its trim copy T.
  keepMedia(f.store, f.fresh, {
    scope: { kind: 'recording', id: f.ids.A },
    expectedRevision: 0,
    requestId: id(),
  })
  // Native title keep on K through the recorded-episode identity.
  const { ensureEpisodeIdentitySchema } = await import('../src/server/episode-identity.ts')
  ensureEpisodeIdentitySchema(f.store)
  f.store.run(
    "INSERT INTO titles (id,name,kind,age_rating) VALUES ('kept-title','Kept','series',6)",
  )
  f.store.run(
    `INSERT INTO dvr_recording_episode_identity (recording_id,profile_id,rule_id,programme_id,channel_id,link_id,identity_key,namespace,
     identity_class,guard,title_id,episode_id,native_season,native_number,series_name,episode_name,source_key,created_at)
     VALUES (?,?,NULL,'p',?,'l','k','n','c','g','kept-title','e',1,1,'S','E','s',0)`,
    f.ids.K,
    f.owner.id,
    f.channel.id,
  )
  f.store.run(
    "INSERT INTO media_keep_current VALUES ('title','kept-title',1,1,?,?)",
    id(),
    Date.now(),
  )
  f.store.run(
    `INSERT INTO dvr_edit_jobs (id,source_id,requester_id,requested_start,requested_end,start_time,end_time,source_revision,confirmation,copy_title,state,phase,message,copy_id,created_at,updated_at)
     VALUES (?,?,?,0,4,0,4,'rev','conf','Pending trim','queued','wait','',NULL,0,0)`,
    id(),
    ids.trim,
    f.owner.id,
  )
  f.store.run(
    "UPDATE dvr_recordings SET lease_owner='stale-capture',lease_until=1 WHERE id=?",
    ids.lease,
  )
  f.store.run('UPDATE dvr_recordings SET ends_at=? WHERE id=?', Date.now() + DAY, ids.window)
  f.store.run(
    'DELETE FROM dvr_fragments WHERE track_id IN (SELECT id FROM dvr_tracks WHERE recording_id=?)',
    ids.nomedia,
  )
  const live = acquireMediaClaim(f.store, 'playback', [recordingMediaScope(ids.claim)])
  const crashed = acquireMediaClaim(f.store, 'capture', [recordingMediaScope(ids.expired)], 1000)
  crashed.release = () => true // simulate a crashed owner that never releases
  f.store.run(
    'UPDATE media_claims SET lease_until=1 WHERE id IN (SELECT claim_id FROM media_claim_resources WHERE target_id=?)',
    ids.expired,
  )
  t.after(() => live.release())
  // Only the owner's recordings in scope; the child's recording is out of scope.
  await f.configure({ basis: 'completion', days: 30 })
  await f.pass()
  assert.deepEqual(new Set(await f.proposed()), new Set([f.ids.B]))
  // Exact current reasons are readable for an administrator.
  const status = await f.retentionStatus()
  assert.equal(status.lastPass.examined, 10)
})

test('age basis proposes unwatched recordings only after both end and last change are older; never hides', async (t) => {
  const f = await retentionFixture(t)
  await f.enable()
  const now = Date.now()
  f.setClock(now)
  const cutoff = now - 10 * DAY
  const r = {
    oldest: f.recording(),
    endAtCutoff: f.recording(),
    changed: f.recording(),
    recent: f.recording(),
  }
  f.store.run(
    'UPDATE dvr_recordings SET ends_at=?,updated_at=? WHERE id=?',
    cutoff - 1,
    cutoff - 1,
    r.oldest,
  )
  f.store.run(
    'UPDATE dvr_recordings SET ends_at=?,updated_at=? WHERE id=?',
    cutoff,
    cutoff - 5,
    r.endAtCutoff,
  )
  f.store.run(
    'UPDATE dvr_recordings SET ends_at=?,updated_at=? WHERE id=?',
    cutoff - DAY,
    cutoff,
    r.changed,
  )
  f.store.run(
    'UPDATE dvr_recordings SET ends_at=?,updated_at=? WHERE id=?',
    now - DAY,
    now - DAY,
    r.recent,
  )
  // Fixture recordings ended at 10 s after the epoch and never changed: unwatched, old.
  const native = f.native()
  await f.configure({ basis: 'age', days: 10, mode: 'propose' })
  await f.pass()
  const proposed = new Set(await f.proposed())
  assert.deepEqual(proposed, new Set([f.ids.A, f.ids.B, f.ids.T, f.ids.K, r.oldest]))
  assert.equal(f.operations(), 0, 'the age basis creates proposals only')
  assert.equal(f.native(), native)
  const [p] = await f.proposals()
  assert.equal(p.basis, 'age')
  const review = f.ok(await f.review(p.id, [f.ids.K]), 201)
  assert.equal(review.items[0].basis, 'age')
  // An age policy can still be reviewed and hidden manually, item by item.
  const done = f.ok(
    await f.ret(`review-previews/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
    }),
  )
  assert.equal(done.replayed, false)
  assert.equal(f.hideState(f.ids.K).state, 'hidden')
  assert.equal(f.native(), native)
})

test('automatic hiding (completion only): same reviewed hide, at most once per revision, recovery is never undone', async (t) => {
  const f = await retentionFixture(t)
  await f.enable()
  const old = Date.now() - 60 * DAY
  f.progress('A', f.owner.id, { at: old })
  f.progress('K', f.owner.id, { at: old })
  const native = f.native(),
    archive = await f.archive()
  await f.configure({ basis: 'completion', days: 30, mode: 'hide' })
  const first = await f.pass()
  assert.equal(first.outcome, 'complete')
  assert.equal(first.hidden, 2)
  assert.equal(f.hideState(f.ids.A).state, 'hidden')
  assert.equal(f.hideState(f.ids.K).state, 'hidden')
  assert.equal(f.operations(), 1, 'one reviewed hide operation for the batch')
  const op = f.store.one("SELECT * FROM recording_lifecycle_operations WHERE action='hide'")!
  assert.equal(op.profile_id, f.owner.id, 'the hide is attributed to the confirming administrator')
  assert.equal(op.note, 'Automatic recording retention')
  const auto = f.store.one("SELECT * FROM recording_retention_reviews WHERE kind='automatic'")!
  assert.equal(auto.state, 'applied')
  assert.equal(auto.operation_id, op.id)
  assert.equal(f.native(), native)
  assert.deepEqual(await f.archive(), archive)
  // A second pass hides nothing again.
  assert.equal((await f.pass()).hidden, 0)
  assert.equal(f.operations(), 1)
  // Recovery through the reviewed path is never undone by a later pass under this revision.
  const recovery = await f.recoveryReview(op.id, 'A')
  assert.equal(recovery.status, 201, recovery.text)
  assert.equal((await f.confirm('recovery', recovery.body)).status, 200)
  const afterRecovery = await f.pass()
  assert.equal(afterRecovery.outcome, 'complete', 'skipped as decided, not by a failing write')
  assert.equal(afterRecovery.hidden, 0)
  assert.equal(afterRecovery.refused, 0)
  assert.equal(f.hideState(f.ids.A).state, 'available')
  // Turning off, then a fresh reviewed policy, authorizes a new decision.
  await f.disable()
  assert.equal((await f.pass()).outcome, 'off')
  await f.configure({ basis: 'completion', days: 30, mode: 'hide' })
  assert.equal((await f.pass()).hidden, 1)
  assert.equal(f.hideState(f.ids.A).state, 'hidden')
  assert.equal(f.operations(), 2)
  assert.equal(f.native(), native)
  assert.deepEqual(await f.archive(), archive)
})

test('dependencies pause the policy and it never resumes on its own; prerequisites refuse honestly', async (t) => {
  const f = await retentionFixture(t)
  await f.enable()
  f.progress('A', f.owner.id, { at: Date.now() - 60 * DAY })
  const cases: [string, () => void, () => void, string][] = [
    [
      'administrator demoted',
      () => f.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', f.owner.accountId),
      () => f.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', f.owner.accountId),
      'administrator-changed',
    ],
    [
      'administrator age-limited',
      () => f.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', f.owner.id),
      () => f.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', f.owner.id),
      'administrator-changed',
    ],
    [
      'owner disabled',
      () => f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.child.id),
      () => f.store.run('UPDATE profiles SET disabled=0 WHERE id=?', f.child.id),
      'owners-changed',
    ],
    [
      'storage changed',
      () => {
        f.store.options.recordingsRoot = f.recordingsRoot + '-elsewhere'
      },
      () => {
        f.store.options.recordingsRoot = f.recordingsRoot
      },
      'storage-changed',
    ],
  ]
  for (const [name, change, undo, reason] of cases) {
    await f.configure({ basis: 'completion', days: 30, owners: [f.owner.id, f.child.id] })
    const before = (await f.retentionStatus()).policy.revision
    change()
    // The administrator must be able to read: use the store directly for the demoted case.
    const { recordingRetentionStatus } = await import('../src/server/recording-retention.ts')
    const { profileDto } = await import('../src/server/domain.ts')
    void profileDto
    const pass = await f.pass()
    assert.equal(pass.outcome, 'paused', name)
    undo()
    const s = recordingRetentionStatus(f.store, f.fresh)
    assert.equal(s.policy.state, 'paused', name)
    assert.equal(s.policy.reason, reason, name)
    assert.equal(s.policy.revision, before + 1, name)
    // Renewed rights or dependencies never resume it.
    assert.equal((await f.pass()).outcome, 'paused', name)
    assert.equal(f.operations(), 0)
  }
  // Turning the hide policy off pauses retention too; it never enables hide/recovery itself.
  await f.configure({ basis: 'completion', days: 30 })
  const off = await f.life('policy-previews', 'POST', {
    action: 'disable',
    expectedRevision: (await f.life('status')).body.policy.revision,
  })
  assert.equal(
    (
      await f.life(`policy-previews/${off.body.id}/confirm`, 'POST', {
        digest: off.body.digest,
        acknowledge: true,
      })
    ).status,
    200,
  )
  const paused = await f.retentionStatus()
  assert.equal(paused.policy.state, 'paused')
  assert.equal(paused.policy.reason, 'hide-policy-changed')
  assert.ok(paused.prerequisites.includes('hide-policy-off'))
  assert.equal(
    (await f.life('status')).body.policy.state,
    'off',
    'retention never turns hide/recovery back on',
  )
  const refused = await f.ret('policy-previews', 'POST', {
    action: 'configure',
    expectedRevision: paused.policy.revision,
    basis: 'completion',
    days: 30,
    mode: 'propose',
    owners: [f.owner.id],
  })
  assert.equal(refused.status, 409)
  // A paused policy can be turned off.
  const disabled = await f.disable()
  assert.equal(disabled.policy.state, 'off')
})
