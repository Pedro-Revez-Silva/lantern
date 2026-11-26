import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tvFixture, guideXml, listing } from './helpers/tv.ts'
import { refreshTv, tvGuide, classifyChannel } from '../src/server/tv.ts'
import { DvrWorker, scheduleRecording } from '../src/server/dvr.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { createDvrRule, evaluateDvrRules, settleDvrRules } from '../src/server/dvr-rules.ts'
import { captureGuidePolicyProblem } from '../src/server/guide-evidence.ts'
import { handleRequest } from '../src/server/http.ts'
const fresh = '<rating system="age"><value>6+</value></rating><new/>'
const repeat = '<rating system="age"><value>6+</value></rating><previously-shown/>'
const deferred = () => {
  let release!: () => void
  const promise = new Promise<void>((r) => (release = r))
  return { promise, release }
}
async function setup(t: TestContext) {
  const f = await tvFixture(t)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  f.state.playlistId = 'guide-family'
  const target = Math.floor(Date.now() / 1000) * 1000 + 600000
  const guide = (label: string) =>
    guideXml(
      listing(target - 1800000, target, 'Previous repeat', repeat) +
        listing(target, target + 3600000, 'Independent quiz', label),
    )
  f.state.guide = guide(fresh)
  await refreshTv(f.store, true)
  const channel = (await tvGuide(f.store, f.owner)).channels[0]
  classifyChannel(f.store, f.owner, channel.id, 6)
  t.after(() => settleDvrRules(f.store))
  const response = await handleRequest(
    f.store,
    f.request('dvr-rules', 'POST', {
      channelId: channel.id,
      title: 'Independent quiz',
      paddingBeforeSeconds: 1800,
      airingPolicy: 'guide-new-only',
    }),
  )
  assert.equal(response.status, 201)
  const rule = await response.json()
  const recording = f.store.one('SELECT * FROM dvr_recordings')!
  const worker = new DvrWorker(f.store)
  t.after(async () => {
    worker.stop()
    await worker.settled()
  })
  return { ...f, guide, rule, recording, worker }
}
test('capture startup rechecks guide corrections after the pending refresh before admission', async (t) => {
  const f = await setup(t)
  const entered = deferred(),
    hold = deferred()
  f.state.guide = f.guide(repeat)
  f.state.beforeGuide = async () => {
    entered.release()
    await hold.promise
  }
  const refreshing = refreshTv(f.store, true)
  await entered.promise
  assert.equal(captureGuidePolicyProblem(f.store, f.recording), null)
  await f.worker.tick()
  assert.equal(f.state.requests.filter((p) => p.includes('master')).length, 0)
  hold.release()
  await refreshing
  await f.worker.settled()
  const refusal = captureGuidePolicyProblem(f.store, f.recording),
    opens = f.state.requests.filter((p) => p.includes('master')).length
  const fragments = f.store.one('SELECT COUNT(*) n FROM dvr_fragments')!.n
  assert.match(refusal!, /repeat/)
  assert.equal(opens, 0)
  assert.equal(fragments, 0)
  assert.equal(f.store.one('SELECT state FROM dvr_recordings')!.state, 'blocked')
})
test('retry refuses an old blocked schedule while its automatic replacement captures', async (t) => {
  const f = await setup(t)
  f.state.guide = f.guide(repeat)
  await refreshTv(f.store, true)
  await f.worker.tick()
  await f.worker.settled()
  assert.equal(f.state.requests.filter((p) => p.includes('master')).length, 0)
  assert.equal(f.store.one('SELECT state FROM dvr_recordings')!.state, 'blocked')
  const entered = deferred(),
    hold = deferred()
  t.after(() => hold.release())
  f.state.beforeManifest = async () => {
    entered.release()
    await hold.promise
  }
  const history = f.store.all(
    'SELECT id FROM dvr_events WHERE recording_id=? ORDER BY id',
    f.recording.id,
  )
  f.state.guide = f.guide(fresh)
  await refreshTv(f.store, true)
  await evaluateDvrRules(f.store)
  const all = f.store.all('SELECT id,state FROM dvr_recordings')
  assert.equal(all.length, 2)
  const replacement = all.find((r) => r.id !== f.recording.id)!.id
  await f.worker.tick()
  await entered.promise
  try {
    const response = await handleRequest(
      f.store,
      f.request(`recordings/${f.recording.id}/control`, 'POST', { action: 'retry' }),
    )
    assert.equal(response.status, 409)
    assert.equal(
      f.store.one('SELECT state FROM dvr_recordings WHERE id=?', f.recording.id)!.state,
      'blocked',
    )
    assert.deepEqual(
      f.store.all('SELECT id FROM dvr_events WHERE recording_id=? ORDER BY id', f.recording.id),
      history,
    )
    assert.equal(
      f.store.one("SELECT COUNT(*) n FROM dvr_recordings WHERE state IN ('scheduled','recording')")!
        .n,
      1,
    )
  } finally {
    hold.release()
  }
  await f.worker.settled()
  const deadline = Date.now() + 4000
  while (
    f.store.one(
      'SELECT COUNT(*) n FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=?',
      replacement,
    )!.n === 0 &&
    Date.now() < deadline
  )
    await new Promise((r) => setTimeout(r, 10))
  assert.equal(
    f.store.one(
      'SELECT COUNT(DISTINCT t.recording_id) n FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id',
    )!.n,
    1,
  )
  assert.equal(
    f.store.one(
      'SELECT COUNT(*) n FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=?',
      f.recording.id,
    )!.n,
    0,
  )
})

test('relabel after provider acquisition preserves the accepted started-capture boundary', async (t) => {
  const f = await setup(t),
    entered = deferred(),
    hold = deferred()
  f.state.beforeManifest = async () => {
    entered.release()
    await hold.promise
  }
  await f.worker.tick()
  await entered.promise
  f.state.guide = f.guide(repeat)
  await refreshTv(f.store, true)
  hold.release()
  await f.worker.settled()
  assert.match(captureGuidePolicyProblem(f.store, f.recording)!, /repeat/)
  assert.ok(f.store.one('SELECT COUNT(*) n FROM dvr_fragments')!.n > 0)
})

test('capture startup rechecks the target after a closing tuner transport settles', async (t) => {
  const f = await setup(t),
    closed = deferred(),
    closing = deferred()
  t.after(() => closed.release())
  const response = await handleRequest(
    f.store,
    f.request(`tv/playback/${f.recording.channel_id}`, 'POST'),
  )
  assert.equal(response.status, 200)
  const playback = await response.json()
  const manager = liveManager(f.store),
    session = manager.sessions.get(playback.id)!
  // A controlled transport close on a real admitted slot drives the real retry/release path.
  // This tests startup ordering, not physical FFmpeg teardown.
  session.slot.transport = {
    error: new Error('fixture transport ended'),
    status: 'failed',
    mode: 'adaptive',
    bytes: 0,
    close: async () => {
      closing.release()
      await closed.promise
    },
  } as unknown as NonNullable<typeof session.slot.transport>
  try {
    await f.worker.tick()
    await closing.promise
    assert.equal(f.state.requests.filter((p) => p.includes('master')).length, 0)
    f.state.guide = f.guide(repeat)
    await refreshTv(f.store, true)
  } finally {
    closed.release()
  }
  await f.worker.settled()
  assert.equal(f.state.requests.filter((p) => p.includes('master')).length, 0)
  assert.equal(f.store.one('SELECT state FROM dvr_recordings')!.state, 'blocked')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_fragments')!.n, 0)
  assert.equal(manager.slots.size, 0)
})

test('another profile recording the same target does not prevent the owner retry', async (t) => {
  const f = await setup(t)
  f.state.guide = f.guide(repeat)
  await refreshTv(f.store, true)
  await f.worker.tick()
  await f.worker.settled()
  assert.equal(f.store.one('SELECT state FROM dvr_recordings')!.state, 'blocked')
  f.state.guide = f.guide(fresh)
  await refreshTv(f.store, true)
  const peer = await scheduleRecording(f.store, f.child, f.recording.channel_id, {
    programmeId: f.recording.programme_id,
  })
  const response = await handleRequest(
    f.store,
    f.request(`recordings/${f.recording.id}/control`, 'POST', { action: 'retry' }),
  )
  assert.equal(response.status, 200)
  assert.equal(
    f.store.one('SELECT profile_id FROM dvr_recordings WHERE id=?', peer.id)!.profile_id,
    f.child.id,
  )
  assert.equal(
    f.store.one('SELECT profile_id FROM dvr_recordings WHERE id=?', f.recording.id)!.profile_id,
    f.owner.id,
  )
  assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 2)
})
