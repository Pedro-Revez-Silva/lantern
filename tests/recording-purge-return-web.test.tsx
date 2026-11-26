/**
 * Web reviewed return of staged recording media (docs/recording-purge-return.md)
 * on the real recording page, against the production handler, on-disk SQLite
 * and the real compiled helper. Only transport delays and lost replies are
 * injected. JSX needs Bun:
 *   bun test --timeout 60000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/recording-purge-return-web.test.tsx
 * happy-dom decodes nothing: byte decoding is recording-purge-return-media.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { QueryClient } from '@tanstack/react-query'
import { browser, context, type Hooks } from './helpers/combined-web.tsx'
import { returnFixture, type ReturnFixture } from './helpers/recording-purge-return.ts'
import { releaseHelper } from './helpers/library-quarantine.ts'
import { recordingPurgeIdle } from '../src/server/recording-purge.ts'

after(releaseHelper)
type Browser = Awaited<ReturnType<typeof browser>>
const PATH = '/api/manage/recording-purge'
const CONFIRM = /\/return-previews\/[a-f0-9]{32}\/confirm$/

async function setup(c: ReturnType<typeof context>) {
  const f = await returnFixture(c.t as never)
  f.store.run(
    'UPDATE profiles SET disabled=CASE WHEN id=? THEN 0 ELSE 1 END WHERE account_id=?',
    f.owner.id,
    f.owner.accountId,
  )
  const { resetRecordingPurgeMemory } = await import('../src/components/recording-purge.tsx')
  resetRecordingPurgeMemory()
  await f.prepare('A')
  return f
}
async function page(f: ReturnFixture, recording: string, hooks: Hooks = {}) {
  const { RecordingPage } = await import('../src/components/recordings.tsx')
  return browser(
    { store: f.store, raw: f.devices.get(f.owner.id) } as never,
    () => <RecordingPage id={recording} />,
    hooks,
  )
}
const section = (b: Browser) =>
  Array.from(b.win.document.querySelectorAll('section')).find((s) =>
    /Permanent removal/.test(s.querySelector('h2')?.textContent ?? ''),
  ) as unknown as HTMLElement | undefined
const text = (b: Browser) => section(b)?.textContent ?? ''
const dialog = (b: Browser) =>
  b.win.document.querySelector('dialog') as unknown as HTMLElement | null
const focused = (b: Browser) =>
  (b.win.document.activeElement as unknown as HTMLElement | null)?.textContent?.trim()
const writes = (b: Browser) => b.sent.filter((s) => s.method === 'POST' && s.path.startsWith(PATH))
const buttons = (b: Browser) =>
  Array.from(dialog(b)!.querySelectorAll('button'))
    .map((x) => x.textContent?.trim())
    .filter(Boolean)
const press = async (b: Browser, label: string) => {
  const button = b.buttonNamed(label)
  assert.ok(button, `Missing ${label}: ${b.container.textContent}`)
  assert.equal(button.disabled, false, `${label} is disabled`)
  await act(async () => button.focus())
  await b.fire(button, 'click')
}
const acknowledge = async (b: Browser) => {
  const box = dialog(b)!.querySelector('input[type="checkbox"]') as unknown as HTMLInputElement
  await b.fire(box, 'click')
}
const ready = (b: Browser) =>
  b.settle(() => !!section(b) && !/Checking permanent removal status/.test(text(b)), 'status')
const client = (c: ReturnType<typeof context>) => {
  const q = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  })
  c.t.after(() => q.clear())
  return q
}

test('return: offered only for zero-removal media; Keep media private first; a lost reply keeps the exact retry across unmount without replay', async () => {
  const c = context()
  try {
    const f = await setup(c)
    await f.stage('keep', 'A')
    let lose = false
    const hooks: Hooks = {
      queryClient: client(c),
      after(path, method, response) {
        if (lose && method === 'POST' && CONFIRM.test(path)) {
          lose = false
          throw new TypeError('Lost committed reply')
        }
        return response
      },
    }
    let b = await page(f, f.ids.A, hooks)
    c.t.after(b.cleanup)
    await ready(b)
    assert.match(text(b), /Media: permanently removed/)
    assert.match(text(b), /None of this media was removed\. It can be returned/)
    assert.ok(!b.buttonNamed('Review removing what remains'), 'a keep blocks continuation')
    await press(b, 'Review returning kept media')
    await b.settle(() => !!dialog(b), 'return review')
    assert.equal(focused(b), 'Keep media private')
    assert.deepEqual(buttons(b), ['Keep media private', 'Return kept media'])
    assert.equal(b.buttonNamed('Return kept media')!.disabled, true, 'acknowledgement first')
    const shown = dialog(b)!.textContent!
    assert.match(shown, /Generated A/)
    assert.match(shown, /1 media item will be moved back unchanged/)
    assert.match(shown, /recover them separately/)
    for (const secret of [f.hashes.exclusive, f.hashes.key, f.recordingsRoot])
      assert.equal(shown.includes(secret), false)
    // Polling never replaces the open review.
    await act(async () => {
      await hooks.queryClient!.invalidateQueries()
    })
    assert.ok(dialog(b), 'review survives a refresh')
    await acknowledge(b)
    lose = true
    await press(b, 'Return kept media')
    await b.settle(() => /did not confirm/.test(dialog(b)?.textContent ?? ''), 'unknown')
    assert.equal(focused(b), 'Confirm this same review again')
    assert.equal(buttons(b).includes('Keep media private'), false, 'unknown cannot be dismissed')
    const exact = writes(b).at(-1)!
    await recordingPurgeIdle(f.store)
    // Leave and come back: the unknown outcome survives and nothing is replayed automatically.
    await b.cleanup()
    b = await page(f, f.ids.A, hooks)
    c.t.after(b.cleanup)
    await ready(b)
    await b.settle(() => /did not confirm/.test(dialog(b)?.textContent ?? ''), 'unknown again')
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(writes(b).length, 0, 'no automatic replay')
    assert.doesNotMatch(text(b), /Return confirmed/, 'no stale success')
    await press(b, 'Confirm this same review again')
    await b.settle(() => /already applied/.test(text(b)), 'replayed receipt')
    const retry = writes(b).at(-1)!
    assert.equal(retry.path, exact.path)
    assert.deepEqual(retry.body, exact.body)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM recording_purge_returns')!.n, 1)
    await b.settle(() => /Media: hidden\./.test(text(b)), 'hidden again')
    assert.match(text(b), /The recording is hidden again and can be recovered/)
    assert.ok(!b.buttonNamed('Review returning kept media'))
    assert.equal((await f.status('A')).state, 'hidden', 'not available until recovered')
  } finally {
    await c.done()
  }
})

test('return: a definite refusal keeps the stale review visible without confirmation; a late success after leaving is discarded', async () => {
  const c = context()
  try {
    const f = await setup(c)
    await f.stage('keep', 'A')
    let delay = 0
    const hooks: Hooks = {
      queryClient: client(c),
      async after(path, method, response) {
        if (delay && method === 'POST' && CONFIRM.test(path))
          await new Promise((r) => setTimeout(r, delay))
        return response
      },
    }
    let b = await page(f, f.ids.A, hooks)
    c.t.after(b.cleanup)
    await ready(b)
    await press(b, 'Review returning kept media')
    await b.settle(() => !!dialog(b), 'return review')
    // The plan changes underneath the open review: a same-hash publisher.
    const ticket = await f.storage.putHeld(f.bytes.exclusive, 'capture')
    ticket.release()
    await acknowledge(b)
    await press(b, 'Return kept media')
    await b.settle(() => /can no longer be confirmed/.test(dialog(b)?.textContent ?? ''), 'refusal')
    assert.ok(dialog(b), 'the stale review stays visible')
    assert.equal(b.buttonNamed('Return kept media')!.disabled, true)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM recording_purge_returns')!.n, 0)
    await press(b, 'Keep media private')
    await b.settle(() => !dialog(b), 'closed')
    // A fresh review now matches the published copy; its success reply arrives after leaving.
    await press(b, 'Review returning kept media')
    await b.settle(() => !!dialog(b), 'second review')
    assert.match(dialog(b)!.textContent!, /identical published copy/)
    await acknowledge(b)
    delay = 400
    const sending = press(b, 'Return kept media')
    await new Promise((r) => setTimeout(r, 50))
    await b.cleanup()
    await sending.catch(() => {})
    await new Promise((r) => setTimeout(r, 600))
    await recordingPurgeIdle(f.store)
    delay = 0
    b = await page(f, f.ids.A, hooks)
    c.t.after(b.cleanup)
    await ready(b)
    await b.settle(() => /Media: hidden\./.test(text(b)), 'server truth')
    assert.equal(dialog(b), null, 'a settled success is not remembered as unknown')
    assert.doesNotMatch(text(b), /Return confirmed/)
    assert.match(text(b), /identical published copy; nothing was overwritten/)
    assert.match(text(b), /still in private removal storage/)
  } finally {
    await c.done()
  }
})

test('return: nothing is offered when media was removed', async () => {
  const c = context()
  try {
    const f = await setup(c)
    await f.removeAll('A')
    const b = await page(f, f.ids.A)
    c.t.after(b.cleanup)
    await ready(b)
    assert.match(text(b), /Media: permanently removed/)
    assert.ok(!b.buttonNamed('Review returning kept media'))
    assert.doesNotMatch(text(b), /can be returned/)
  } finally {
    await c.done()
  }
})
