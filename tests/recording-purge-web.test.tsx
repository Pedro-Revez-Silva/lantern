/**
 * Web permanent removal (docs/recording-purge.md) on the real recording page,
 * against the production handler, on-disk SQLite and the real compiled helper.
 * Only transport delays and lost replies are injected. JSX needs Bun:
 *   bun test --timeout 60000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/recording-purge-web.test.tsx
 * happy-dom does not decode media: nothing here is browser or playback acceptance.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { access } from 'node:fs/promises'
import { QueryClient } from '@tanstack/react-query'
import { browser, context, type Hooks } from './helpers/combined-web.tsx'
import { purgeFixture, type PurgeFixture } from './helpers/recording-purge.ts'
import { releaseHelper } from './helpers/library-quarantine.ts'
import { recordingPurgeIdle } from '../src/server/recording-purge.ts'

after(releaseHelper)
type Browser = Awaited<ReturnType<typeof browser>>
const PATH = '/api/manage/recording-purge'

async function setup(c: ReturnType<typeof context>) {
  const f = await purgeFixture(c.t as never)
  f.store.run(
    'UPDATE profiles SET disabled=CASE WHEN id=? THEN 0 ELSE 1 END WHERE account_id=?',
    f.owner.id,
    f.owner.accountId,
  )
  return f
}
async function page(f: PurgeFixture, recording: string, hooks: Hooks = {}) {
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

test('permanent removal: Cancel first and focused, acknowledgement, lost reply keeps the exact retry across unmount', async () => {
  const c = context()
  try {
    const f = await setup(c)
    const { resetRecordingPurgeMemory } = await import('../src/components/recording-purge.tsx')
    resetRecordingPurgeMemory()
    await f.prepare('A')
    let lose = false
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    })
    c.t.after(() => client.clear())
    const hooks: Hooks = {
      queryClient: client,
      after(path, method, response) {
        if (lose && method === 'POST' && /\/purge-previews\/[a-f0-9]{32}\/confirm$/.test(path)) {
          lose = false
          throw new TypeError('Lost committed reply')
        }
        return response
      },
    }
    let b = await page(f, f.ids.A, hooks)
    c.t.after(b.cleanup)
    await ready(b)
    assert.match(text(b), /Permanent removal is on\. Media must stay hidden for at least 7 days/)
    assert.match(text(b), /Media: hidden\./)
    await press(b, 'Review permanent removal')
    await b.settle(() => !!dialog(b), 'purge review')
    assert.equal(focused(b), 'Keep hidden media')
    const buttons = Array.from(dialog(b)!.querySelectorAll('button'))
      .map((x) => x.textContent?.trim())
      .filter(Boolean)
    assert.deepEqual(buttons, ['Keep hidden media', 'Permanently remove media'])
    assert.equal(b.buttonNamed('Permanently remove media')!.disabled, true, 'acknowledgement first')
    const shown = dialog(b)!.textContent!
    assert.match(shown, /Generated A/)
    assert.match(shown, /cannot be undone/)
    assert.match(shown, /Up to 2 media items/)
    for (const secret of [f.hashes.exclusive, f.hashes.key, f.recordingsRoot])
      assert.equal(shown.includes(secret), false)
    // A refresh of the polled detail never replaces the open review.
    await act(async () => {
      await client.invalidateQueries()
    })
    assert.ok(dialog(b), 'review survives a detail refresh')
    await acknowledge(b)
    lose = true
    await press(b, 'Permanently remove media')
    await b.settle(() => /did not confirm/.test(dialog(b)?.textContent ?? ''), 'unknown')
    assert.equal(focused(b), 'Confirm this same review again')
    assert.equal(
      Array.from(dialog(b)!.querySelectorAll('button')).some(
        (x) => x.textContent?.trim() === 'Keep hidden media',
      ),
      false,
      'an unknown outcome cannot be dismissed as a no-op',
    )
    const exact = writes(b).at(-1)!
    await recordingPurgeIdle(f.store)
    // Leave the page: the unknown outcome and its exact review survive.
    await b.cleanup()
    b = await page(f, f.ids.A, hooks)
    c.t.after(b.cleanup)
    await ready(b)
    await b.settle(() => /did not confirm/.test(dialog(b)?.textContent ?? ''), 'unknown again')
    await press(b, 'Confirm this same review again')
    await b.settle(() => /already applied/.test(text(b)), 'replayed receipt')
    const retry = writes(b).at(-1)!
    assert.equal(retry.path, exact.path)
    assert.deepEqual(retry.body, exact.body)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM recording_purge_operations')!.n, 1)
    await b.settle(() => /Media: permanently removed/.test(text(b)), 'purged status')
    assert.match(text(b), /2 media items removed/)
    assert.equal(
      await access(f.assetPath(f.hashes.exclusive)).then(
        () => true,
        () => false,
      ),
      false,
    )
    // Available media shows no removal section at all.
    await b.cleanup()
    b = await page(f, f.ids.B, hooks)
    c.t.after(b.cleanup)
    await b.settle(
      () => /Recording media availability/.test(b.container.textContent ?? ''),
      'B page',
    )
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(section(b), undefined)
  } finally {
    await c.done()
  }
})

test('turning removal on is reviewed with a bounded minimum hidden time; Keep current setting first', async () => {
  const c = context()
  try {
    const f = await setup(c)
    const { resetRecordingPurgeMemory } = await import('../src/components/recording-purge.tsx')
    resetRecordingPurgeMemory()
    await f.enable()
    await f.hide('A')
    const b = await page(f, f.ids.A)
    c.t.after(b.cleanup)
    await ready(b)
    assert.match(text(b), /Permanent removal is off/)
    const input = section(b)!.querySelector('input[type="number"]') as unknown as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        b.win.HTMLInputElement.prototype,
        'value',
      )!.set!
      setter.call(input, '0')
      input.dispatchEvent(new b.win.Event('input', { bubbles: true }) as never)
    })
    await press(b, 'Review turning on permanent removal')
    await b.settle(() => /1 to 365 whole days/.test(text(b)), 'bounded dwell')
    assert.equal(dialog(b), null)
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        b.win.HTMLInputElement.prototype,
        'value',
      )!.set!
      setter.call(input, '30')
      input.dispatchEvent(new b.win.Event('input', { bubbles: true }) as never)
    })
    await press(b, 'Review turning on permanent removal')
    await b.settle(() => !!dialog(b), 'policy review')
    assert.equal(focused(b), 'Keep current setting')
    assert.match(dialog(b)!.textContent!, /Minimum hidden time: 30 days/)
    await acknowledge(b)
    await press(b, 'Turn on')
    await b.settle(
      () => /Permanent removal is on\. Media must stay hidden for at least 30 days/.test(text(b)),
      'on',
    )
    assert.equal(
      f.store.one('SELECT dwell_ms FROM recording_purge_policy')!.dwell_ms,
      30 * 24 * 3600 * 1000,
    )
  } finally {
    await c.done()
  }
})
