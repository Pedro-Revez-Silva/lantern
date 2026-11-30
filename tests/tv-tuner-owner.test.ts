import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { BackgroundWorker } from '../src/server/jobs.ts'
import { changeRecording, DvrWorker, scheduleRecording, startDvr } from '../src/server/dvr.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { digest, HttpError, Store } from '../src/server/store.ts'
import { tvOwnership, tvTunerOwner } from '../src/server/tv-tuner-owner.ts'
import { catchupRuntime, prepareCatchupRuntime, refreshTv } from '../src/server/tv.ts'
import { tvFixture } from './helpers/tv.ts'

test('the Node follower accepts native provider retention without taking the tuner', () => {
  const ownership = tvOwnership({
    LANTERN_NATIVE_ROUTES: 'tv-playback',
    LANTERN_TV_TUNER_OWNER: 'lanternd',
    LANTERN_IPTV_TIMESHIFT_MINUTES: '1',
    LANTERN_IPTV_CATCHUP: 'reviewed',
  })
  assert.deepEqual(ownership, { tuner: 'lanternd', guide: false })
})

test('the Node follower leaves selected-programme tuning to the native owner', () => {
  assert.deepEqual(
    tvOwnership({
      LANTERN_NATIVE_ROUTES: 'tv-playback',
      LANTERN_TV_TUNER_OWNER: 'lanternd',
      LANTERN_IPTV_PROGRAM_SELECTIONS:
        '[{"channelId":"tv-000000000000000000000000","sourceRevision":"00000000000000000000000000000000","programmeId":7}]',
    }),
    { tuner: 'lanternd', guide: false },
  )
})

test('only the configured tuner owner can admit and capture in Node', async (t) => {
  const store = new Store(':memory:', {
    tvTunerOwner: 'lanternd',
    recordingsRoot: '/unused',
  })
  t.after(() => store.close())
  assert.equal(tvTunerOwner(undefined), 'node')
  assert.equal(tvTunerOwner('lanternd'), 'lanternd')
  assert.throws(() => tvTunerOwner('unknown'), HttpError)
  const manager = liveManager(store)
  assert.throws(
    () => manager.claim({ channel: 'c', profile: 'p', device: 'd', source: 's' }, () => {}),
    (error: unknown) => error instanceof HttpError && error.status === 503,
  )
  assert.equal(manager.slots.size, 0)
  const worker = startDvr(store)
  assert.ok(worker instanceof DvrWorker)
  worker.wake()
  await worker.tick()
})

test('refresh publishes only a digest of the committed provider address map', async (t) => {
  const f = await tvFixture(t)
  const { origin, state, store } = f
  const key = 'tv_playback_catalog_revision'
  const lookup = () => store.one('SELECT value FROM settings WHERE key=?', key)?.value
  await refreshTv(store, true)
  const channel = store.one('SELECT id FROM tv_channels WHERE present=1')!.id
  const original = digest(
    JSON.stringify([[channel, origin + '/master.m3u8?token=public-provider-fixture']]),
  )
  assert.equal(lookup(), original)
  state.root = '/other-master.m3u8'
  await refreshTv(store, true)
  const updated = lookup()
  assert.notEqual(updated, original)
  state.badPlaylist = true
  await refreshTv(store, true)
  assert.equal(lookup(), updated)
})

test('catch-up hint revisions change independently of the live provider address map', async (t) => {
  const { store, state, origin } = await tvFixture(t)
  const load = (days: string) =>
    `#EXTM3U\n#EXTINF:-1 tvg-id="family" catchup="append" catchup-source="&start={utc}" catchup-days="${days}",Family\n${origin}/master.m3u8`
  const playback = () =>
    store.one("SELECT value FROM settings WHERE key='tv_playback_catalog_revision'")?.value
  const catchup = () =>
    store.one("SELECT value FROM settings WHERE key='tv_catchup_catalog_revision'")?.value
  state.playlist = load('1')
  await refreshTv(store, true)
  const channel = store.one('SELECT id FROM tv_channels WHERE present=1')!.id
  const original = playback()
  assert.equal(catchup(), digest(JSON.stringify([[channel, 'append', '&start={utc}', '1']])))
  state.playlist = load('2')
  await refreshTv(store, true)
  assert.equal(playback(), original)
  assert.equal(catchup(), digest(JSON.stringify([[channel, 'append', '&start={utc}', '2']])))
  store.options.nativeTVGuide = true
  await prepareCatchupRuntime(store)
  assert.equal(catchupRuntime(store).hint(channel)?.days, '2')
  store.run("UPDATE settings SET value='stale' WHERE key='tv_catchup_catalog_revision'")
  await prepareCatchupRuntime(store)
  assert.equal(catchupRuntime(store).loaded(), false)
})

test('Node keeps the native guide catalogue and queued refresh job untouched', async (t) => {
  const { store, state } = await tvFixture(t)
  await refreshTv(store, true)
  const key = 'tv_playback_catalog_revision'
  const revision = store.one('SELECT value FROM settings WHERE key=?', key)?.value
  const generation = store.one("SELECT value FROM settings WHERE key='tv_updated_at'")?.value
  store.options.nativeTVGuide = true
  state.root = '/other-master.m3u8'
  await refreshTv(store, true)

  store.run(
    "INSERT INTO background_jobs (id,kind,target,state,signature) VALUES ('iptv-job','iptv','default','queued','fixture')",
  )
  const worker = new BackgroundWorker(store)
  assert.equal(await worker.runOnce(), false)
  assert.equal(store.one("SELECT state FROM background_jobs WHERE id='iptv-job'")?.state, 'queued')
  assert.equal(store.one('SELECT value FROM settings WHERE key=?', key)?.value, revision)
  assert.equal(store.one("SELECT value FROM settings WHERE key='tv_updated_at'")?.value, generation)
})

test('a Node follower cannot queue a retry for capture', async (t) => {
  const f = await tvFixture(t)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  const recording = await scheduleRecording(f.store, f.owner, f.channel.id, {
    durationSeconds: 120,
  })
  f.store.run("UPDATE dvr_recordings SET state='failed' WHERE id=?", recording.id)
  f.store.options.recordingsRoot = undefined
  f.store.options.tvTunerOwner = 'lanternd'

  assert.throws(
    () => changeRecording(f.store, f.owner, recording.id, 'retry'),
    (error: unknown) => error instanceof HttpError && error.status === 503,
  )
  assert.equal(
    f.store.one('SELECT state FROM dvr_recordings WHERE id=?', recording.id)?.state,
    'failed',
  )
})
