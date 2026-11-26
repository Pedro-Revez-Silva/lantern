import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tvFixture } from './helpers/tv.ts'
import { handleRequest } from '../src/server/http.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import type { TransportOutput } from '../src/server/tv-transport.ts'
import { selectProfile } from '../src/server/domain.ts'

async function closingChannel(f: Awaited<ReturnType<typeof tvFixture>>) {
  const first = await handleRequest(f.store, f.request(`tv/playback/${f.channel.id}`, 'POST'))
  assert.equal(first.status, 200)
  const lease = (await first.json()) as { id: string }
  const manager = liveManager(f.store),
    slot = manager.sessions.get(lease.id)!.slot
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  // Hold only cleanup on a real slot/lease; no provider needs opening to prove admission.
  slot.transport = { status: 'ready', error: null, close: () => gate } as unknown as TransportOutput
  manager.release(lease.id)
  assert.ok(slot.closing)
  return { manager, slot, release }
}

test('an explicit retune waits for the previous healthy pipeline cleanup while keeping its tuner charged', async (t) => {
  const f = await tvFixture(t)
  f.store.options.iptvTuners = 1
  const held = await closingChannel(f)
  try {
    let settled = false
    const pending = handleRequest(f.store, f.request(`tv/playback/${f.channel.id}`, 'POST')).then(
      (r) => {
        settled = true
        return r
      },
    )
    await new Promise((resolve) => setImmediate(resolve))
    const wasPending = !settled
    assert.equal(held.manager.slots.size, 1)
    assert.throws(
      () =>
        held.manager.claim(
          { channel: 'other', source: 'other', device: f.device, profile: f.owner.id },
          () => {},
        ),
      /tuners are busy/,
    )
    held.release()
    const response = await pending
    assert.equal(wasPending, true, 'a healthy closing pipeline must not cause an immediate refusal')
    assert.equal(response.status, 200)
    assert.equal(held.manager.slots.size, 1)
    assert.notEqual([...held.manager.slots.values()][0], held.slot)
    const lease = (await response.json()) as { id: string }
    held.manager.release(lease.id)
    assert.equal(held.manager.slots.size, 0)
  } finally {
    held.release()
  }
})

test('explicit retunes recheck profile, access and source after the cleanup wait', async (t) => {
  const f = await tvFixture(t),
    originalPlaylist = f.store.options.iptvPlaylist
  for (const change of ['profile', 'disabled', 'age', 'source'] as const) {
    const held = await closingChannel(f)
    try {
      let settled = false
      const pending = handleRequest(f.store, f.request(`tv/playback/${f.channel.id}`, 'POST')).then(
        (r) => {
          settled = true
          return r
        },
      )
      await new Promise((resolve) => setImmediate(resolve))
      const wasPending = !settled
      if (change === 'profile') await selectProfile(f.store, f.device, f.child.id)
      if (change === 'disabled')
        f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.owner.id)
      if (change === 'age') f.store.run('UPDATE profiles SET age_limit=0 WHERE id=?', f.owner.id)
      if (change === 'source') f.store.options.iptvPlaylist = originalPlaylist + '?changed'
      held.release()
      const response = await pending
      assert.equal(wasPending, true, change)
      assert.equal(
        response.status,
        change === 'profile' || change === 'source' ? 409 : change === 'age' ? 404 : 403,
        change,
      )
      assert.equal(held.manager.sessions.size, 0, change)
      assert.equal(held.manager.slots.size, 0, change)
    } finally {
      held.release()
      f.store.run('UPDATE profiles SET disabled=0,age_limit=NULL WHERE id=?', f.owner.id)
      f.store.options.iptvPlaylist = originalPlaylist
      await selectProfile(f.store, f.device, f.owner.id)
    }
  }
  assert.ok(
    !f.state.requests.some((p) => p.includes('master.m3u8')),
    'the refused retunes open no media',
  )
})
