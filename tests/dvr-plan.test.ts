import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { forecastCaptures, type PlannedCapture } from '../src/lib/dvr-plan.ts'
import { dvrPlan, setRecordingPriority } from '../src/server/dvr-plan.ts'
import { DvrWorker, scheduleRecording, recordingDetails } from '../src/server/dvr.ts'
import { handleRequest } from '../src/server/http.ts'
import { selectProfile } from '../src/server/domain.ts'
import { classifyChannel, refreshTv, tvGuide } from '../src/server/tv.ts'
import { tvFixture } from './helpers/tv.ts'
import { Store } from '../src/server/store.ts'

const capture = (
  id: string,
  channelId: string,
  startsAt: number,
  endsAt: number,
  priority = 50,
  active = false,
): PlannedCapture => ({
  id,
  channelId,
  startsAt,
  endsAt,
  priority,
  active,
  sourceKey: 'source',
  createdAt: 0,
})
test('forecast gives due priorities a tuner, shares channels and resumes waiting captures after release', () => {
  const rows = [
    capture('low', 'one', 10, 40, 25),
    capture('high', 'two', 10, 30, 75),
    capture('shared', 'two', 15, 20, 0),
    capture('missed', 'three', 10, 20, 10),
  ]
  const forecast = new Map(forecastCaptures(rows, 1, 0).map((r) => [r.id, r]))
  assert.equal(forecast.get('high')!.captureStartsAt, 10)
  assert.equal(forecast.get('shared')!.captureStartsAt, 15)
  assert.equal(forecast.get('low')!.captureStartsAt, 30)
  assert.equal(forecast.get('low')!.state, 'delayed')
  assert.equal(forecast.get('missed')!.state, 'conflict')
})
test('future priorities never preempt an earlier or active capture, and different source bindings cannot share', () => {
  const rows = [capture('early', 'one', 5, 30, 0), capture('later', 'two', 10, 20, 100)]
  assert.equal(forecastCaptures(rows, 1, 0).find((r) => r.id === 'later')!.state, 'conflict')
  rows[0].active = true
  rows[1] = { ...capture('later', 'one', 0, 20, 100), sourceKey: 'new-source' }
  const forecast = forecastCaptures(rows, 1, 10)
  assert.equal(forecast.find((r) => r.id === 'early')!.state, 'capturing')
  assert.equal(forecast.find((r) => r.id === 'later')!.state, 'conflict')
  assert.equal(forecastCaptures(rows, 2, 10).find((r) => r.id === 'later')!.state, 'ready')
})

test('integrated priorities enforce fresh profile access, reject stale edits and survive restart', async (t) => {
  const f = await tvFixture(t, true)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  await refreshTv(f.store, true)
  const channel = (await tvGuide(f.store, f.owner)).channels[0]
  classifyChannel(f.store, f.owner, channel.id, 6)
  const r = await scheduleRecording(f.store, f.owner, channel.id, {
    durationSeconds: 60,
    priority: 25,
  })
  f.store.run(
    'UPDATE dvr_recordings SET starts_at=starts_at+3600000,ends_at=ends_at+3600000 WHERE id=?',
    r.id,
  )
  const response = await handleRequest(
    f.store,
    f.request(`recordings/${r.id}/priority`, 'POST', { priority: 80, expectedPriority: 25 }),
  )
  assert.equal(response.status, 200, await response.clone().text())
  assert.equal((await response.json()).priority, 80)
  assert.equal(
    (
      await handleRequest(
        f.store,
        f.request(`recordings/${r.id}/priority`, 'POST', { priority: 90, expectedPriority: 25 }),
      )
    ).status,
    409,
  )
  assert.equal(
    (
      await handleRequest(
        f.store,
        f.request(`recordings/${r.id}/priority`, 'POST', { priority: 101, expectedPriority: 80 }),
      )
    ).status,
    400,
  )
  const plan = await (await handleRequest(f.store, f.request('recordings/plan'))).json()
  assert.equal(plan.items[0].priority, 80)
  assert.equal(JSON.stringify(plan).includes('source_key'), false)
  await selectProfile(f.store, f.device, f.child.id)
  assert.equal(
    (
      await handleRequest(
        f.store,
        f.request(`recordings/${r.id}/priority`, 'POST', { priority: 90, expectedPriority: 80 }),
      )
    ).status,
    404,
  )
  assert.deepEqual(
    (await (await handleRequest(f.store, f.request('recordings/plan'))).json()).items,
    [],
  )
  const reopened = new Store(f.path, f.store.options)
  try {
    assert.equal(recordingDetails(reopened, f.owner, r.id).priority, 80)
    assert.equal(
      reopened.one(
        "SELECT COUNT(*) n FROM dvr_events WHERE recording_id=? AND kind='priority'",
        r.id,
      )!.n,
      1,
    )
  } finally {
    reopened.close()
  }
})

test('the plan hides restricted titles, includes other profiles only in tuner use, and does not promise a partial schedule', async (t) => {
  const f = await tvFixture(t)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  await refreshTv(f.store, true)
  const channel = (await tvGuide(f.store, f.owner)).channels[0]
  classifyChannel(f.store, f.owner, channel.id, 6)
  const r = await scheduleRecording(f.store, f.owner, channel.id, { durationSeconds: 60 })
  f.store.run(
    'UPDATE dvr_recordings SET profile_id=?,age_rating=18,title=? WHERE id=?',
    f.child.id,
    'Private adult title',
    r.id,
  )
  f.store.options.iptvTuners = 1
  f.store.run(
    "INSERT INTO tv_channels (id,guide_id,name,number,channel_group) VALUES ('other-tuner-channel','','Other channel',99,'')",
  )
  const now = Date.now()
  f.store.run(
    "INSERT INTO dvr_recordings (id,profile_id,channel_id,title,starts_at,ends_at,source_key,state,lease_until,created_at,updated_at) VALUES ('foreign-recording',?,'other-tuner-channel','Other private programme',?,?,'other-source','recording',?,?,?)",
    f.owner.id,
    now - 1000,
    now + 120000,
    now + 30000,
    now,
    now,
  )
  const plan = dvrPlan(f.store, f.child)
  assert.equal(plan.items[0].title, 'Restricted recording')
  assert.equal(plan.items[0].canEdit, false)
  assert.equal(plan.items[0].state, 'conflict')
  assert.equal(plan.items.length, 1)
  assert.equal(JSON.stringify(plan).includes('foreign-recording'), false)
  assert.equal(JSON.stringify(plan).includes('Other private programme'), false)
  assert.equal(JSON.stringify(plan).includes('Private adult title'), false)
  assert.throws(
    () => setRecordingPriority(f.store, f.child, r.id, 99, 50),
    /unavailable for this profile/,
  )
  const original = f.store.one('SELECT * FROM dvr_recordings WHERE id=?', r.id)!
  f.store.transaction(() => {
    for (let i = 0; i < 2000; i++)
      f.store.run(
        'INSERT INTO dvr_recordings (id,profile_id,channel_id,title,starts_at,ends_at,source_key,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
        `bulk-${i}`,
        f.owner.id,
        channel.id,
        'Private schedule',
        original.starts_at,
        original.ends_at,
        'source',
        0,
        0,
      )
  })
  const incomplete = dvrPlan(f.store, f.child)
  assert.equal(incomplete.complete, false)
  assert.deepEqual(incomplete.items, [])
})

test('the real worker claims the highest eligible priority first and never rewrites captured media', async (t) => {
  const f = await tvFixture(t)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  await refreshTv(f.store, true)
  const channel = (await tvGuide(f.store, f.owner)).channels[0]
  const low = await scheduleRecording(f.store, f.owner, channel.id, {
      durationSeconds: 60,
      priority: 0,
    }),
    high = await scheduleRecording(f.store, f.owner, channel.id, {
      durationSeconds: 60,
      priority: 100,
    })
  f.store.run('UPDATE profiles SET can_record=0 WHERE id=?', f.owner.id)
  const worker = new DvrWorker(f.store)
  await worker.tick()
  worker.stop()
  await worker.settled()
  assert.deepEqual(
    f.store
      .all("SELECT recording_id FROM dvr_events WHERE kind='started'")
      .map((r) => r.recording_id),
    [high.id],
  )
  assert.equal(recordingDetails(f.store, f.owner, low.id).state, 'scheduled')
  assert.equal(recordingDetails(f.store, f.owner, high.id).state, 'blocked')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_fragments')!.n, 0)
})
