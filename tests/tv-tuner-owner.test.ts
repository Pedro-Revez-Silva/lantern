import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DvrWorker, startDvr } from '../src/server/dvr.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { digest, HttpError, Store } from '../src/server/store.ts'
import { tvTunerOwner } from '../src/server/tv-tuner-owner.ts'
import { refreshTv } from '../src/server/tv.ts'
import { tvFixture } from './helpers/tv.ts'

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
