/**
 * Reviewed recording media hide/recovery through the production handler,
 * on-disk SQLite and a generated archive (docs/recording-lifecycle.md).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { id } from '../src/server/store.ts'
import { keepMedia, ensureMediaKeepSchema } from '../src/server/media-keep.ts'
import { ensureEpisodeIdentitySchema } from '../src/server/episode-identity.ts'
import { lifecycleFixture, BASE } from './helpers/recording-lifecycle.ts'

const REFUSED = 'Recording media actions require an unrestricted native server administrator.'
const tables = (f: Awaited<ReturnType<typeof lifecycleFixture>>) =>
  f.store
    .all(
      "SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'recording_lifecycle%' OR name='dvr_recording_media') ORDER BY name",
    )
    .map((r) => r.name)

test('off by default: reads create nothing, ordinary playback and trims are unchanged', async (t) => {
  const f = await lifecycleFixture(t)
  const status = await f.life('status')
  assert.equal(status.status, 200)
  assert.equal(status.headers.get('Cache-Control'), 'private, no-store')
  assert.equal(status.headers.get('X-Content-Type-Options'), 'nosniff')
  assert.equal(status.body.policy.state, 'off')
  assert.equal(status.body.policy.strictAdmission, false)
  assert.equal(status.body.configured, true)
  const a = await f.status('A')
  assert.equal(a.state, 'available')
  assert.equal(a.revision, 0)
  assert.equal(a.canHide, false)
  assert.deepEqual(a.hideReasons, ['policy-off'])
  const refused = await f.life('hide-previews', 'POST', { items: [{ id: f.ids.A, revision: 0 }] })
  assert.equal(refused.status, 409)
  assert.match(refused.body.error, /off/)
  assert.deepEqual(tables(f), [], 'no schema or producer without an explicit review')
  // Ordinary recording playback, viewers and trims keep working.
  assert.equal((await f.call(`recordings/${f.ids.A}/master.m3u8`)).status, 200)
  const viewer = await f.call(`recordings/${f.ids.A}/viewer`, 'POST', {})
  assert.equal(viewer.status, 201)
  assert.equal(
    (await f.call(`recordings/${f.ids.A}/viewer/${viewer.body.id}`, 'DELETE', {})).status,
    200,
  )
  const trim = await f.call(`recording-edits?recording=${f.ids.A}`)
  assert.equal(trim.body.canTrim, true)
  assert.deepEqual(tables(f), [])
})

test('uniform refusal before any body for limited, non-manager, other-household and demo callers', async (t) => {
  const f = await lifecycleFixture(t)
  const before = f.evidence()
  for (const profile of [f.child.id, f.viewer, f.otherManager])
    for (const [path, method, body] of [
      ['status', 'GET', null],
      [`recordings/${f.ids.A}`, 'GET', null],
      [`recordings/${'0'.repeat(32)}`, 'GET', null],
      ['operations/' + '1'.repeat(32), 'GET', null],
      ['hide-previews', 'POST', '{not json'],
      ['policy-previews', 'POST', '\xff'],
      [`hide-previews/${'2'.repeat(32)}/confirm`, 'POST', '{}'],
      ['unknown', 'GET', null],
    ] as const) {
      const r = await f.raw(`${BASE}/${path}`, { method, body, profile })
      assert.equal(r.status, 403, `${profile} ${path}`)
      assert.equal(r.body.error, REFUSED)
      assert.equal(r.text.includes('Generated'), false)
    }
  // Demo household (never a native server administrator), checked at the authority function.
  const { recordingLifecycleAdministrator } = await import('../src/server/recording-lifecycle.ts')
  assert.throws(
    () =>
      recordingLifecycleAdministrator(f.store, () => ({
        ...f.fresh(),
        accountId: 'demo-household',
      })),
    (e: any) => e.status === 403 && e.message === REFUSED,
  )
  assert.equal(f.evidence(), before)
  // Exact query names: none are accepted.
  assert.equal((await f.call(`${BASE}/status?profile=${f.owner.id}`)).status, 400)
  assert.equal((await f.call(`${BASE}/recordings/${f.ids.A}?path=/x`)).status, 400)
  assert.equal((await f.life('hide-previews?x=1', 'POST', {})).status, 400)
  assert.equal((await f.life('status', 'DELETE', {})).status, 404)
})

test('reviewed enable, metadata-only hide of shared media, exact replay and reviewed recovery', async (t) => {
  const f = await lifecycleFixture(t)
  const native = f.native(),
    archive = await f.archive()
  const enabled = await f.enable()
  assert.equal(enabled.replayed, false)
  assert.equal(enabled.policy.state, 'active')
  assert.equal(enabled.policy.localCutover, 'complete')
  assert.equal(enabled.policy.strictAdmission, true)
  const a = await f.status('A')
  assert.equal(a.canHide, true, JSON.stringify(a))
  const review = await f.hideReview('A', 'B')
  assert.equal(review.status, 201)
  assert.equal(review.body.items.length, 2)
  assert.equal(review.body.expiresAt - Date.now() <= 600000, true)
  assert.equal(review.text.includes(f.recordingsRoot), false)
  assert.equal(review.text.includes(f.hashes.shared), false)
  // Acknowledgement and digest are required.
  assert.equal(
    (
      await f.life(`hide-previews/${review.body.id}/confirm`, 'POST', {
        digest: review.body.digest,
      })
    ).status,
    400,
  )
  assert.equal(
    (
      await f.life(`hide-previews/${review.body.id}/confirm`, 'POST', {
        digest: 'f'.repeat(64),
        acknowledge: true,
      })
    ).status,
    409,
  )
  const hidden = await f.confirm('hide', review.body)
  assert.equal(hidden.status, 200, hidden.text)
  assert.equal(hidden.body.replayed, false)
  const op = hidden.body.operation
  assert.deepEqual(
    op.items.map((i: any) => [i.recordingId, i.applied, i.current, i.superseded]),
    [
      [f.ids.A, 'hidden', 'hidden', false],
      [f.ids.B, 'hidden', 'hidden', false],
    ],
  )
  assert.equal(f.native(), native, 'native rows are byte-for-byte unchanged')
  assert.deepEqual(await f.archive(), archive, 'no archive file moved, changed or vanished')
  // Every media URL refuses for hidden recordings, including guessed shared/init/key assets.
  for (const key of ['A', 'B'] as const)
    for (const path of [
      'master.m3u8',
      `track/${f.tracks[key]}`,
      `asset/${f.hashes.shared}`,
      `asset/${f.hashes.init}`,
      `asset/${f.hashes.key}`,
    ])
      for (const method of ['GET', 'HEAD'])
        assert.equal(
          (await f.call(`recordings/${f.ids[key]}/${path}`, method)).status,
          404,
          `${key} ${path} ${method}`,
        )
  assert.equal((await f.call(`recordings/${f.ids.A}/viewer`, 'POST', {})).status, 409)
  assert.equal((await f.call(`recordings/${f.ids.A}`)).body.available, false)
  const trim = await f.call(`recording-edits?recording=${f.ids.A}`)
  assert.equal(trim.body.canTrim, false)
  // Strict admission: untracked reads are refused; the trim copy, which shares
  // the payload and init segment, still plays through a tracked viewer.
  assert.equal((await f.call(`recordings/${f.ids.T}/asset/${f.hashes.shared}`)).status, 409)
  const copy = await f.call(`recordings/${f.ids.T}/viewer`, 'POST', {})
  assert.equal(copy.status, 201)
  for (const hash of [f.hashes.shared, f.hashes.init]) {
    const r = await f.call(
      `recordings/${f.ids.T}/asset/${hash}?profile=${f.owner.id}&viewer=${copy.body.id}`,
    )
    assert.equal(r.status, 200)
  }
  await f.call(`recordings/${f.ids.T}/viewer/${copy.body.id}`, 'DELETE', {})
  const statusA = await f.status('A')
  assert.equal(statusA.state, 'hidden')
  assert.equal(statusA.operationId, op.id)
  assert.equal(statusA.canRecover, true)
  assert.deepEqual(statusA.hideReasons, ['already-hidden'])
  // Exact replay: the durable receipt, never a second application.
  const evidence = f.evidence()
  const again = await f.confirm('hide', review.body)
  assert.equal(again.body.replayed, true)
  assert.equal(again.body.operation.id, op.id)
  assert.equal(f.evidence(), evidence)
  // Recovery of only A from that exact operation.
  const recovery = await f.recoveryReview(op.id, 'A')
  assert.equal(recovery.status, 201, recovery.text)
  assert.equal(recovery.body.operationId, op.id)
  const recovered = await f.confirm('recovery', recovery.body)
  assert.equal(recovered.status, 200, recovered.text)
  assert.equal(recovered.body.operation.items[0].current, 'available')
  const opened = await f.call(`recordings/${f.ids.A}/viewer`, 'POST', {})
  assert.equal(opened.status, 201)
  const q = `?profile=${f.owner.id}&viewer=${opened.body.id}`
  assert.equal((await f.call(`recordings/${f.ids.A}/master.m3u8${q}`)).status, 200)
  const key = await f.call(`recordings/${f.ids.A}/asset/${f.hashes.key}${q}`)
  assert.equal(key.status, 200)
  await f.call(`recordings/${f.ids.A}/viewer/${opened.body.id}`, 'DELETE', {})
  assert.equal((await f.call(`recordings/${f.ids.B}/master.m3u8`)).status, 404)
  assert.equal(
    f.store.one('SELECT position FROM dvr_progress WHERE recording_id=?', f.ids.A)!.position,
    3.5,
  )
  assert.equal(f.native(), native)
  assert.deepEqual(await f.archive(), archive)
  // A stale replay of the original hide reports the later recovery, and never rehides.
  const stale = await f.confirm('hide', review.body)
  assert.equal(stale.body.replayed, true)
  assert.equal(stale.body.operation.superseded, true)
  assert.deepEqual(
    stale.body.operation.items.map((i: any) => [i.current, i.superseded]),
    [
      ['available', true],
      ['hidden', false],
    ],
  )
  assert.equal((await f.call(`recordings/${f.ids.A}`)).body.available, true)
  const replayRecovery = await f.confirm('recovery', recovery.body)
  assert.equal(replayRecovery.body.replayed, true)
  // The operation is readable by id; unknown ids are refused identically.
  const read = await f.life(`operations/${op.id}`)
  assert.equal(read.body.superseded, true)
  assert.equal((await f.life(`operations/${'9'.repeat(32)}`)).status, 404)
  // Receipts and evidence are immutable.
  assert.throws(() => f.store.run('DELETE FROM recording_lifecycle_audit'), /immutable/)
  assert.throws(
    () => f.store.run("UPDATE recording_lifecycle_operations SET note='x'"),
    /immutable/,
  )
})

test('recovery never overwrites a later decision; stale and other-operation recoveries refuse atomically', async (t) => {
  const f = await lifecycleFixture(t)
  await f.enable()
  const first = (await f.hide('B')).operation
  const old = await f.recoveryReview(first.id, 'B')
  assert.equal(old.status, 201)
  // Another review recovers B, then B is hidden again by a later operation.
  const other = await f.recoveryReview(first.id, 'B')
  assert.equal((await f.confirm('recovery', other.body)).status, 200)
  const second = (await f.hide('B')).operation
  const evidence = f.evidence()
  const stale = await f.confirm('recovery', old.body)
  assert.equal(stale.status, 409, stale.text)
  assert.equal(f.evidence(), evidence, 'no writes')
  assert.equal((await f.status('B')).operationId, second.id)
  // A recovery naming the wrong operation is refused.
  const wrong = await f.recoveryReview(first.id, 'B')
  assert.equal(wrong.status, 409)
  const missing = await f.life('recovery-previews', 'POST', {
    operationId: '3'.repeat(32),
    items: [{ id: f.ids.B, revision: 3 }],
  })
  assert.equal(missing.status, 404)
  // Wrong revision refuses.
  const revision = await f.life('recovery-previews', 'POST', {
    operationId: second.id,
    items: [{ id: f.ids.B, revision: 1 }],
  })
  assert.equal(revision.status, 409)
})

test('keeps refuse hides through trim ancestry and native title keeps; a keep never blocks recovery', async (t) => {
  const f = await lifecycleFixture(t)
  await f.enable()
  ensureMediaKeepSchema(f.store)
  keepMedia(f.store, f.fresh, {
    scope: { kind: 'recording', id: f.ids.A },
    expectedRevision: 0,
    requestId: id(),
  })
  for (const key of ['A', 'T'] as const) {
    const s = await f.status(key)
    assert.equal(s.kept, true, key)
    assert.equal(s.hideReasons.includes('kept'), true, key)
    const refused = await f.hideReview(key)
    assert.equal(refused.status, 409, key)
  }
  assert.equal((await f.status('B')).kept, false, 'a shared asset is not a keep')
  // Native title keep through the recorded-episode identity.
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
  assert.equal((await f.status('K')).kept, false)
  const review = await f.hideReview('K')
  assert.equal(review.status, 201)
  f.store.run(
    "INSERT INTO media_keep_current VALUES ('title','kept-title',1,1,?,?)",
    id(),
    Date.now(),
  )
  const evidence = f.evidence()
  const refused = await f.confirm('hide', review.body)
  assert.equal(refused.status, 409, 'a keep made after the review refuses at confirm')
  assert.match(refused.body.error, /permanent keep/)
  assert.equal(f.evidence(), evidence)
  // Hidden recordings may be recovered after a new keep.
  const hidden = (await f.hide('B')).operation
  keepMedia(f.store, f.fresh, {
    scope: { kind: 'recording', id: f.ids.B },
    expectedRevision: 0,
    requestId: id(),
  })
  const recovery = await f.recoveryReview(hidden.id, 'B')
  assert.equal(recovery.status, 201, recovery.text)
  assert.equal((await f.confirm('recovery', recovery.body)).status, 200)
  assert.equal((await f.status('B')).state, 'available')
})

test('confirm rechecks expiry, actor, rights, source and storage; refusals preserve media decisions', async (t) => {
  const f = await lifecycleFixture(t)
  await f.enable()
  const cases: [string, () => void, () => void, number][] = [
    [
      'expired',
      () => f.store.run('UPDATE recording_lifecycle_reviews SET expires_at=1'),
      () => {},
      409,
    ],
    [
      'title edited',
      () => f.store.run("UPDATE dvr_recordings SET title='Changed' WHERE id=?", f.ids.B),
      () => f.store.run("UPDATE dvr_recordings SET title='Generated B' WHERE id=?", f.ids.B),
      409,
    ],
    [
      'storage removed',
      () => {
        f.store.options.recordingsRoot = undefined
      },
      () => {
        f.store.options.recordingsRoot = f.recordingsRoot
      },
      409,
    ],
    [
      'age limited',
      () => f.store.run('UPDATE profiles SET age_limit=16 WHERE id=?', f.owner.id),
      () => f.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', f.owner.id),
      403,
    ],
  ]
  for (const [name, change, undo, status] of cases) {
    const review = await f.hideReview('B')
    assert.equal(review.status, 201, name + review.text)
    change()
    const evidence = f.evidence()
    const r = await f.confirm('hide', review.body)
    assert.equal(r.status, status, `${name}: ${r.text}`)
    if (name === 'age limited') {
      const [oldEvents, ...oldDecisions] = JSON.parse(evidence),
        [events, ...decisions] = JSON.parse(f.evidence())
      assert.deepEqual(decisions, oldDecisions, 'refusal creates no media decision')
      assert.deepEqual(events.slice(0, -1), oldEvents)
      assert.equal(events.length, oldEvents.length + 1)
      assert.equal(events.at(-1).action, 'paused')
      assert.equal(events.at(-1).reason, 'administrator-changed')
    } else assert.equal(f.evidence(), evidence, name)
    undo()
    assert.equal((await f.status('B')).state, 'available', name)
    if (name === 'age limited') {
      assert.equal((await f.life('status')).body.policy.state, 'paused')
      await f.enable()
    }
  }
  // Another administrator cannot confirm someone else's review.
  const second = id()
  f.store.run(
    'INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,?,?,1)',
    second,
    f.owner.accountId,
    'Second admin',
    'red',
  )
  const { attachAccount, selectProfile } = await import('../src/server/domain.ts')
  const { digest } = await import('../src/server/store.ts')
  const raw = id() + id()
  f.store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', digest(raw), Date.now() + 1e6)
  attachAccount(f.store, digest(raw), f.owner.accountId)
  await selectProfile(f.store, digest(raw), second)
  f.devices.set(second, raw)
  const review = await f.hideReview('B')
  assert.equal((await f.confirm('hide', review.body, second)).status, 404)
  // Bad bodies.
  for (const body of ['', '{', '\xff\xfe', JSON.stringify({ items: [] })])
    assert.equal((await f.raw(`${BASE}/hide-previews`, { method: 'POST', body })).status, 400, body)
  const big = JSON.stringify({ items: [{ id: f.ids.B, revision: 0 }], note: 'x'.repeat(20000) })
  assert.equal((await f.raw(`${BASE}/hide-previews`, { method: 'POST', body: big })).status, 413)
  // An undeclared, streamed oversize body is measured, not trusted.
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < 20; i++) c.enqueue(new TextEncoder().encode(' '.repeat(1000)))
      c.close()
    },
  })
  const { handleRequest } = await import('../src/server/http.ts')
  const streamed = await handleRequest(
    f.store,
    new Request(`http://lantern.local/api/${BASE}/hide-previews`, {
      method: 'POST',
      headers: {
        Cookie: `lantern_device=${f.devices.get(f.owner.id)}`,
        'X-Lantern-Request': '1',
        'X-Lantern-Profile': f.owner.id,
        Origin: 'http://lantern.local',
      },
      body: stream,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' }),
  )
  assert.equal(streamed.status, 413)
  // Duplicates and too many targets.
  assert.equal(
    (
      await f.life('hide-previews', 'POST', {
        items: [
          { id: f.ids.B, revision: 0 },
          { id: f.ids.B, revision: 0 },
        ],
      })
    ).status,
    400,
  )
  assert.equal(
    (
      await f.life('hide-previews', 'POST', {
        items: Array.from({ length: 9 }, () => ({ id: id(), revision: 0 })),
      })
    ).status,
    400,
  )
  assert.equal(
    (await f.life('hide-previews', 'POST', { items: [{ id: id(), revision: 0 }] })).status,
    404,
  )
  assert.equal(
    (await f.life('hide-previews', 'POST', { items: [{ id: f.ids.B, revision: 0, path: '/x' }] }))
      .status,
    400,
  )
})

test('terminal ended window and no pending trim are required; retry and trims never revive hidden media', async (t) => {
  const f = await lifecycleFixture(t)
  await f.enable()
  f.store.run("UPDATE dvr_recordings SET state='recording' WHERE id=?", f.ids.K)
  assert.deepEqual((await f.status('K')).hideReasons, ['not-finished'])
  f.store.run(
    "UPDATE dvr_recordings SET state='cancelled',ends_at=? WHERE id=?",
    Date.now() + 600000,
    f.ids.K,
  )
  assert.deepEqual((await f.status('K')).hideReasons, ['window-open'])
  // Ordinary retry still works for an available recording.
  f.store.run('UPDATE dvr_recordings SET ends_at=10000 WHERE id=?', f.ids.K)
  f.store.run(
    "INSERT INTO dvr_edit_jobs (id,source_id,requester_id,requested_start,requested_end,start_time,end_time,source_revision,confirmation,copy_title,state,phase,message,created_at,updated_at) VALUES (?,?,?,0,1,0,1,'r','c2','x','queued','waiting','',0,0)",
    id(),
    f.ids.K,
    f.owner.id,
  )
  assert.deepEqual((await f.status('K')).hideReasons, ['trim-pending'])
  f.store.run("UPDATE dvr_edit_jobs SET state='cancelled' WHERE confirmation='c2'")
  const op = (await f.hide('K')).operation
  // Fixture clock skew: even a reopened window never retries hidden media.
  f.store.run('UPDATE dvr_recordings SET ends_at=? WHERE id=?', Date.now() + 600000, f.ids.K)
  const retry = await f.call(`recordings/${f.ids.K}/control`, 'POST', { action: 'retry' })
  assert.equal(retry.status, 409, retry.text)
  assert.equal(
    f.store.one('SELECT state FROM dvr_recordings WHERE id=?', f.ids.K)!.state,
    'cancelled',
  )
  const trim = await f.call(`recording-edits?recording=${f.ids.K}`)
  assert.equal(trim.body.canTrim, false)
  assert.match(trim.body.reason, /unavailable/)
  // Recovery restores availability but never restarts capture.
  f.store.run('UPDATE dvr_recordings SET ends_at=10000 WHERE id=?', f.ids.K)
  const recovery = await f.recoveryReview(op.id, 'K')
  assert.equal((await f.confirm('recovery', recovery.body)).status, 200)
  assert.equal(
    f.store.one('SELECT state FROM dvr_recordings WHERE id=?', f.ids.K)!.state,
    'cancelled',
  )
})

test('policy pauses when the enabling administrator loses authority, never auto-resumes; recovery stays available', async (t) => {
  const f = await lifecycleFixture(t)
  await f.enable()
  const op = (await f.hide('B')).operation
  // Pausing is detected on the next policy read or action (never on a timer).
  f.store.run('UPDATE profiles SET is_manager=0 WHERE id=?', f.owner.id)
  const { recordingLifecyclePolicy } = await import('../src/server/recording-lifecycle.ts')
  assert.equal(recordingLifecyclePolicy(f.store).state, 'paused')
  f.store.run('UPDATE profiles SET is_manager=1 WHERE id=?', f.owner.id)
  const status = await f.life('status')
  assert.equal(status.body.policy.state, 'paused', 'no automatic resume')
  assert.equal(status.body.policy.strictAdmission, true, 'process admission stays strict')
  assert.deepEqual((await f.status('A')).hideReasons, ['policy-paused'])
  const recovery = await f.recoveryReview(op.id, 'B')
  assert.equal(recovery.status, 201)
  assert.equal((await f.confirm('recovery', recovery.body)).status, 200)
  // Disable: hides stop, hidden state is kept, admission remains strict until restart.
  await f.enable()
  const second = (await f.hide('B')).operation
  const policy = (await f.life('status')).body.policy
  const review = await f.life('policy-previews', 'POST', {
    action: 'disable',
    expectedRevision: policy.revision,
  })
  assert.equal(review.status, 201)
  assert.match(review.body.explanation, /until it restarts/)
  const off = await f.life(`policy-previews/${review.body.id}/confirm`, 'POST', {
    digest: review.body.digest,
    acknowledge: true,
  })
  assert.equal(off.body.policy.state, 'off')
  assert.equal(off.body.policy.strictAdmission, true)
  assert.equal((await f.status('B')).state, 'hidden')
  assert.equal((await f.status('B')).operationId, second.id)
  assert.equal((await f.hideReview('A')).status, 409)
  // An age limit on the enabling account pauses too.
  await f.enable()
  f.store.run('UPDATE accounts SET age_limit=16 WHERE id=?', f.owner.accountId)
  assert.equal(recordingLifecyclePolicy(f.store).state, 'paused')
  f.store.run('UPDATE accounts SET age_limit=NULL WHERE id=?', f.owner.accountId)
  assert.equal((await f.life('status')).body.policy.state, 'paused')
  const events = f.store.all('SELECT action FROM recording_lifecycle_policy_events ORDER BY rowid')
  assert.deepEqual(
    events.map((e) => e.action),
    ['enable', 'paused', 'enable', 'disable', 'enable', 'paused'],
  )
})
