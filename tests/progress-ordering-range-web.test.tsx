/**
 * Ordered progress saves across a range attempt handoff (src/lib/playback-progress.ts):
 * production PlayerPage/VodVideo/AppProvider, handler and SQLite over the generated
 * combined-episode fixture. A partial is held BEFORE the handler; an audio reopen
 * disposes that attempt. Its final keeps the old attempt's own range grant, waits
 * behind the held partial, precedes the new attempt's first save, and its stop
 * follows it. happy-dom media: not browser or decoder acceptance. JSX needs Bun:
 *   bun test --timeout 120000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/progress-ordering-range-web.test.tsx
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { combinedFixture, register, seg } from './helpers/combined-episodes.ts'
import { browser, context, singleProfile } from './helpers/combined-web.tsx'

const δ = 1024 / 48000

test(
  'range handoff: a held partial, an audio reopen and the old attempt’s final with its own grant, in order',
  { timeout: 120000 },
  async () => {
    const c = context()
    const f = await combinedFixture(c.t)
    const { receipt } = await register(f)
    singleProfile(f)
    const a = seg(receipt, 'show-e1')
    const { PlayerPage } = await import('../src/components/player.tsx')
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let held = false
    const b = await browser(f, () => <PlayerPage id="show" episode="show-e1" />, {
      before: async (path, method) => {
        if (method === 'POST' && /progress$/.test(path) && !held) {
          held = true
          await gate
        }
      },
    })
    const playbacks = () => b.sent.filter((r) => r.method === 'POST' && /playback$/.test(r.path))
    const progress = () => b.sent.filter((r) => r.method === 'POST' && /progress$/.test(r.path))
    const stops = () => b.sent.filter((r) => r.method === 'POST' && /\/stop$/.test(r.path))
    const index = (r: object) => b.sent.indexOf(r as (typeof b.sent)[number])
    try {
      await b.settle(
        () => b.win.document.querySelectorAll('video track').length >= 3,
        'range session',
      )
      const video = () => b.query<HTMLVideoElement>('video')!
      await b.fire(video(), 'loadedmetadata')
      video().currentTime = 5.5 + δ
      await b.fire(video(), 'pause')
      await b.settle(() => held, 'partial held before the handler')
      const partial = progress()[0].body!
      assert.equal(partial.segmentId, a)
      assert.match(String(partial.grant), /^[a-f0-9]{48}$/)
      // The last observed clock of the first attempt, then an audio reopen disposes it.
      video().currentTime = 7.5 + δ
      await b.fire(video(), 'timeupdate')
      await b.type(b.query<HTMLSelectElement>('#audio-track')!, '2')
      await b.settle(() => playbacks().length === 2, 'audio reopen')
      await act(async () => {
        await new Promise((r) => setTimeout(r, 300))
      })
      // GATE: nothing after the held partial was sent; the old attempt's stop waits for its final.
      assert.equal(progress().length, 1, 'the disposal final waits behind the held partial')
      assert.equal(stops().length, 0, 'the old attempt is not stopped before its final save')
      release()
      await b.settle(() => progress().length >= 2, 'old final sent')
      const final = progress()[1]
      assert.deepEqual(
        [final.body!.segmentId, final.body!.grant, final.body!.position],
        [a, partial.grant, 7.5],
        'the final carries the old attempt’s own range, grant and last clock',
      )
      await b.settle(() => stops().length === 1, 'old attempt stopped')
      assert.ok(index(stops()[0]) > index(final), 'stop after the final')
      // The new attempt saves after the old final, with its own grant.
      await b.settle(
        () => b.win.document.querySelectorAll('video track').length >= 3,
        'new session',
      )
      await b.fire(video(), 'loadedmetadata')
      video().currentTime = 9.5 + δ
      await b.fire(video(), 'pause')
      await b.settle(() => progress().length >= 3, 'new attempt save')
      const fresh = progress()[2]
      assert.ok(index(fresh) > index(final))
      assert.equal(fresh.body!.segmentId, a)
      assert.notEqual(fresh.body!.grant, partial.grant, 'a new attempt uses its own grant')
      await b.settle(
        () =>
          f.store.one('SELECT position FROM episode_segment_progress WHERE segment_id=?', a)
            ?.position === 9.5,
        'latest position persisted',
      )
    } finally {
      release()
      await b.cleanup()
      await c.done()
    }
  },
)
