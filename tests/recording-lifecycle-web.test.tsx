/**
 * Web recording media hide/recovery (docs/recording-lifecycle.md) on the real
 * recording page, against the production handler and on-disk SQLite. Only
 * transport delays and lost replies are injected. JSX needs Bun:
 *   bun test --timeout 60000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/recording-lifecycle-web.test.tsx
 * happy-dom does not decode media: nothing here is browser or playback acceptance.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { QueryClient } from '@tanstack/react-query'
import { id } from '../src/server/store.ts'
import { keepMedia } from '../src/server/media-keep.ts'
import { browser, context, type Hooks } from './helpers/combined-web.tsx'
import { lifecycleFixture } from './helpers/recording-lifecycle.ts'

type Fixture = Awaited<ReturnType<typeof lifecycleFixture>>
type Browser = Awaited<ReturnType<typeof browser>>
const PATH = '/api/manage/recording-lifecycle'

async function setup(c: ReturnType<typeof context>) {
  const f = await lifecycleFixture(c.t)
  // The web app shows a picker when a device sees several profiles; keep one.
  f.store.run(
    'UPDATE profiles SET disabled=CASE WHEN id=? THEN 0 ELSE 1 END WHERE account_id=?',
    f.owner.id,
    f.owner.accountId,
  )
  return f
}
async function page(f: Fixture, recording: string, hooks: Hooks = {}) {
  const { RecordingPage } = await import('../src/components/recordings.tsx')
  const b = await browser(
    { store: f.store, raw: f.devices.get(f.owner.id) } as never,
    () => <RecordingPage id={recording} />,
    hooks,
  )
  return b
}
const section = (b: Browser) =>
  Array.from(b.win.document.querySelectorAll('section')).find((s) =>
    /Recording media availability/.test(s.querySelector('h2')?.textContent ?? ''),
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
/** The page's own player is a real tracked viewer: stop it explicitly first. */
const stopPlayer = async (b: Browser, f: Fixture, recording: string) => {
  // Wait until the page's player actually holds its viewer, then read again.
  await b.settle(
    () =>
      !!f.store.one(
        "SELECT 1 FROM media_claim_resources WHERE scope='recording' AND target_id=?",
        recording,
      ),
    'player viewer',
  )
  await press(b, 'Reload status')
  await b.settle(() => !!b.buttonNamed('Stop this page’s player to review hiding'), 'in use')
  assert.match(text(b), /Cannot hide now: A player/, 'this page’s own player is an owner')
  assert.equal(b.buttonNamed('Review hiding this media'), undefined)
  await press(b, 'Stop this page’s player to review hiding')
  await b.settle(() => !!b.buttonNamed('Review hiding this media'), 'hide control')
  assert.match(b.container.textContent ?? '', /Playback stopped for a media review/)
}
const ready = (b: Browser) =>
  b.settle(() => !!section(b) && !/Checking recording media status/.test(text(b)), 'status')

test('reviewed enable and hide: safe choice first, lost confirm keeps the exact retry across unmount', async () => {
  const c = context()
  try {
    const f = await setup(c)
    const { resetRecordingLifecycleMemory } =
      await import('../src/components/recording-lifecycle.tsx')
    resetRecordingLifecycleMemory()
    let lose = false
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    })
    c.t.after(() => client.clear())
    const hooks: Hooks = {
      queryClient: client,
      after(path, method, response) {
        if (lose && method === 'POST' && /\/hide-previews\/[a-f0-9]{32}\/confirm$/.test(path)) {
          lose = false
          throw new TypeError('Lost committed reply')
        }
        return response
      },
    }
    let b = await page(f, f.ids.A, hooks)
    c.t.after(b.cleanup)
    await ready(b)
    assert.match(text(b), /Recording media actions are off/)
    assert.match(text(b), /Cannot hide now: Recording media actions are off/)
    assert.equal(b.buttonNamed('Review hiding this media'), undefined)
    // Policy review: safe choice first and focused; confirm needs acknowledgement.
    await press(b, 'Review turning on recording media actions')
    await b.settle(() => !!dialog(b), 'policy review')
    assert.equal(focused(b), 'Keep current setting')
    const buttons = Array.from(dialog(b)!.querySelectorAll('button'))
      .map((x) => x.textContent?.trim())
      .filter(Boolean)
    assert.deepEqual(buttons, ['Keep current setting', 'Turn on'])
    assert.equal(b.buttonNamed('Turn on')!.disabled, true)
    await acknowledge(b)
    await press(b, 'Turn on')
    await b.settle(() => /Recording media actions are on\./.test(text(b)) && !dialog(b), 'on')
    await stopPlayer(b, f, f.ids.A)
    // A polled detail refresh never replaces the open review.
    await press(b, 'Review hiding this media')
    await b.settle(() => !!dialog(b), 'hide review')
    assert.equal(focused(b), 'Keep media available')
    assert.match(dialog(b)!.textContent!, /Generated A/)
    await act(async () => {
      await client.invalidateQueries()
    })
    assert.ok(dialog(b), 'review survives a detail refresh')
    await acknowledge(b)
    lose = true
    await press(b, 'Hide media')
    await b.settle(() => /did not confirm/.test(dialog(b)?.textContent ?? ''), 'unknown')
    assert.equal(focused(b), 'Confirm this same review again')
    assert.equal(
      Array.from(dialog(b)!.querySelectorAll('button')).some(
        (x) => x.textContent?.trim() === 'Keep media available',
      ),
      false,
      'an unknown outcome cannot be dismissed as a no-op',
    )
    const exact = writes(b).at(-1)!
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
    assert.equal(f.store.one('SELECT COUNT(*) n FROM recording_lifecycle_operations')!.n, 1)
    await b.settle(() => /Media: hidden by a reviewed operation/.test(text(b)), 'hidden status')
    // Reviewed recovery: "Keep media hidden" first.
    await press(b, 'Review recovering this media')
    await b.settle(() => !!dialog(b), 'recovery review')
    assert.equal(focused(b), 'Keep media hidden')
    await acknowledge(b)
    await press(b, 'Recover media')
    await b.settle(() => /Media: available\./.test(text(b)), 'recovered')
    assert.match(text(b), /made available again/)
    assert.equal(
      f.store.one('SELECT state FROM dvr_recording_media WHERE recording_id=?', f.ids.A)!.state,
      'available',
    )
  } finally {
    await c.done()
  }
})

test('a definite refusal closes the review with nothing applied; late replies after unmount are ignored', async () => {
  const c = context()
  try {
    const f = await setup(c)
    const { resetRecordingLifecycleMemory } =
      await import('../src/components/recording-lifecycle.tsx')
    resetRecordingLifecycleMemory()
    await f.enable()
    let b = await page(f, f.ids.B)
    c.t.after(b.cleanup)
    await ready(b)
    await stopPlayer(b, f, f.ids.B)
    await press(b, 'Review hiding this media')
    await b.settle(() => !!dialog(b), 'review')
    keepMedia(f.store, f.fresh, {
      scope: { kind: 'recording', id: f.ids.B },
      expectedRevision: 0,
      requestId: id(),
    })
    await acknowledge(b)
    await press(b, 'Hide media')
    await b.settle(() => !dialog(b) && /permanent keep/.test(text(b)), 'refused')
    assert.match(text(b), /Nothing was changed/)
    assert.equal((await f.status('B')).state, 'available')
    await b.cleanup()
    // Late success after leaving: nothing renders, the next visit reads the truth.
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    b = await page(f, f.ids.K, {
      async before(path, method) {
        if (method === 'POST' && /hide-previews\/[a-f0-9]{32}\/confirm$/.test(path)) await gate
      },
    })
    c.t.after(b.cleanup)
    await ready(b)
    await stopPlayer(b, f, f.ids.K)
    await press(b, 'Review hiding this media')
    await b.settle(() => !!dialog(b), 'review K')
    await acknowledge(b)
    await press(b, 'Hide media')
    await b.unmount()
    release()
    await new Promise((r) => setTimeout(r, 100))
    await b.cleanup()
    assert.equal((await f.status('K')).state, 'hidden')
    b = await page(f, f.ids.K)
    c.t.after(b.cleanup)
    await ready(b)
    assert.match(text(b), /Media: hidden/)
    assert.equal(dialog(b), null, 'no stale review or unknown outcome was remembered')
  } finally {
    await c.done()
  }
})

test('limited or non-administrator profiles see no management section and send no lifecycle request', async () => {
  const c = context()
  try {
    const f = await lifecycleFixture(c.t)
    f.store.run(
      'UPDATE profiles SET disabled=CASE WHEN id=? THEN 0 ELSE 1 END WHERE account_id=?',
      f.viewer,
      f.owner.accountId,
    )
    const { selectProfile } = await import('../src/server/domain.ts')
    await selectProfile(f.store, f.device, f.viewer)
    const b = await page(f, f.ids.A)
    c.t.after(b.cleanup)
    await b.settle(() => /Generated A/.test(b.container.textContent ?? ''), 'detail')
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(section(b), undefined)
    assert.equal(
      b.sent.some((s) => s.path.startsWith(PATH)),
      false,
    )
  } finally {
    await c.done()
  }
})

// ---- Independent review probe (appended to the worker's pinned web harness) ----
// Question: does an UNKNOWN confirmation outcome survive navigation when the
// navigation happens while the confirm request is still in flight?
// Contract (docs/recording-lifecycle.md, task): "An unconfirmed result keeps its
// exact review for this tab and profile even if the page unmounts."
// Transport-only fault: the confirm request is held, then fails like a dropped
// connection (TypeError) without reaching the server. Afterwards the exact same
// request bytes are delivered late (same review id/digest/profile), modelling a
// request the server processes after the client gave up.
async function lostConfirm(leaveWhileInFlight: boolean) {
  const c = context()
  try {
    const f = await setup(c)
    const { resetRecordingLifecycleMemory } =
      await import('../src/components/recording-lifecycle.tsx')
    resetRecordingLifecycleMemory()
    await f.enable()
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    let held = false
    const hooks: Hooks = {
      async before(path, method) {
        if (method === 'POST' && /\/hide-previews\/[a-f0-9]{32}\/confirm$/.test(path)) {
          held = true
          await gate
          throw new TypeError('Failed to fetch')
        }
      },
    }
    let b = await page(f, f.ids.K, hooks)
    c.t.after(b.cleanup)
    await ready(b)
    await stopPlayer(b, f, f.ids.K)
    await press(b, 'Review hiding this media')
    await b.settle(() => !!dialog(b), 'review')
    await acknowledge(b)
    await press(b, 'Hide media')
    await b.settle(() => held, 'confirm in flight')
    const sentConfirm = writes(b).at(-1)!
    if (leaveWhileInFlight) await b.unmount()
    await act(async () => {
      release()
      await new Promise((r) => setTimeout(r, 150))
    })
    const unknownBeforeLeave = /did not confirm/.test(dialog(b)?.textContent ?? '')
    await b.cleanup()
    // Return to the same recording in the same tab and profile.
    b = await page(f, f.ids.K)
    c.t.after(b.cleanup)
    await ready(b)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200))
    })
    const rememberedOnReturn = /did not confirm/.test(dialog(b)?.textContent ?? '')
    const shownOnReturn = text(b)
    // Leave again (closes this visit's own autoplay viewer), then the identical
    // request arrives late at the server and applies.
    await b.cleanup()
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200))
    })
    const reviewId = sentConfirm.path.split('/').at(-2)!
    const late = await f.confirm('hide', {
      id: reviewId,
      digest: String((sentConfirm.body as { digest: string }).digest),
    })
    const after = (await f.status('K')).state
    const out = {
      leaveWhileInFlight,
      unknownBeforeLeave,
      rememberedOnReturn,
      returnShowsAvailable: /Media: available\./.test(shownOnReturn),
      returnOffersNewReview: /Review hiding this media|Stop this page/.test(
        b.container.textContent ?? '',
      ),
      lateStatus: late.status,
      lateReplayed: late.body?.replayed,
      stateAfterLate: after,
    }
    return out
  } finally {
    await c.done()
  }
}
test('control: confirm lost while the page stays mounted is remembered across a later visit', async () => {
  const out = await lostConfirm(false)
  assert.equal(out.unknownBeforeLeave, true)
  assert.equal(out.rememberedOnReturn, true)
})
test('trigger: confirm lost after leaving the page mid-flight is still remembered on return', async () => {
  const out = await lostConfirm(true)
  assert.equal(
    out.rememberedOnReturn,
    true,
    'unknown outcome forgotten after in-flight navigation: ' + JSON.stringify(out),
  )
})

test('hidden terminal media describes unavailability instead of waiting for future capture', async () => {
  const c = context()
  try {
    const f = await setup(c)
    await f.enable()
    await f.hide('K')
    const b = await page(f, f.ids.K)
    c.t.after(b.cleanup)
    await ready(b)
    assert.match(b.container.textContent ?? '', /Recording media is unavailable/)
    assert.doesNotMatch(
      b.container.textContent ?? '',
      /Waiting for your programme|after the first fragments/,
    )
  } finally {
    await c.done()
  }
})
