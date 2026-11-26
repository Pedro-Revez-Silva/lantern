/**
 * Web recording retention (docs/recording-retention.md) in the real
 * Automation section against the production handler and on-disk SQLite. Only
 * transport delays, failures and lost replies are injected. JSX needs Bun:
 *   bun test --timeout 120000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/recording-retention-web.test.tsx
 * happy-dom is not browser, Media3, AVPlay or device acceptance.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { QueryClient } from '@tanstack/react-query'
import { runRecordingRetentionPass } from '../src/server/recording-retention.ts'
import { browser, context, type Hooks } from './helpers/combined-web.tsx'
import { retentionFixture, DAY } from './helpers/recording-retention.ts'

type Fixture = Awaited<ReturnType<typeof retentionFixture>>
type Browser = Awaited<ReturnType<typeof browser>>
const PATH = '/api/manage/recording-retention'

async function setup(c: ReturnType<typeof context>) {
  const f = await retentionFixture(c.t)
  await f.enable()
  // One enabled profile on the device so the app never shows the picker.
  f.store.run(
    'UPDATE profiles SET disabled=CASE WHEN id=? THEN 0 ELSE 1 END WHERE account_id=?',
    f.owner.id,
    f.owner.accountId,
  )
  return f
}
async function page(f: Fixture, hooks: Hooks = {}, raw = f.devices.get(f.owner.id)) {
  const { AutomationPanel } = await import('../src/components/automation.tsx')
  return browser({ store: f.store, raw } as never, () => <AutomationPanel />, hooks)
}
const section = (b: Browser) =>
  Array.from(b.win.document.querySelectorAll('section')).find((s) =>
    /Recording retention/.test(s.querySelector('h2')?.textContent ?? ''),
  ) as unknown as HTMLElement | undefined
const text = (b: Browser) => section(b)?.textContent ?? ''
const dialog = (b: Browser) =>
  b.win.document.querySelector('dialog') as unknown as HTMLElement | null
const focused = (b: Browser) =>
  (b.win.document.activeElement as unknown as HTMLElement | null)?.textContent?.trim()
const writes = (b: Browser) => b.sent.filter((s) => s.method === 'POST' && s.path.startsWith(PATH))
const press = async (b: Browser, label: string | RegExp) => {
  const button = b.buttonNamed(label)
  assert.ok(button, `Missing ${label}: ${b.container.textContent}`)
  assert.equal(button.disabled, false, `${label} is disabled`)
  await act(async () => button.focus())
  await b.fire(button, 'click')
}
const boxes = (b: Browser, root: HTMLElement | null = dialog(b)) =>
  Array.from(root!.querySelectorAll('input[type="checkbox"]')) as unknown as HTMLInputElement[]
const labelled = (b: Browser, label: RegExp) =>
  Array.from(b.win.document.querySelectorAll('label'))
    .find((l) => label.test(l.textContent ?? ''))
    ?.querySelector('input') as unknown as HTMLInputElement
const ready = (b: Browser) =>
  b.settle(() => !!section(b) && !/Checking recording retention/.test(text(b)), 'status')
const fresh = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })

test('policy review from the form: exact owners and basis, safe choice first, age needs the unwatched acknowledgement', async () => {
  const c = context()
  try {
    const f = await setup(c)
    const { resetRecordingRetentionMemory } =
      await import('../src/components/recording-retention.tsx')
    resetRecordingRetentionMemory()
    const b = await page(f)
    c.t.after(b.cleanup)
    await ready(b)
    assert.match(text(b), /Recording retention is off\./)
    await press(b, 'Set up a retention policy')
    await b.settle(() => !!labelled(b, new RegExp(f.owner.name)), 'owner choices')
    assert.equal(b.buttonNamed('Review this policy')!.disabled, true, 'no owner chosen yet')
    await b.fire(labelled(b, new RegExp(f.owner.name)), 'click')
    await b.fire(labelled(b, /older than the period/), 'click')
    assert.equal(labelled(b, /Hide them automatically/).disabled, true, 'age only proposes')
    const days = section(b)!.querySelector('input[type="number"]') as unknown as HTMLInputElement
    await b.type(days, '45')
    await press(b, 'Review this policy')
    await b.settle(() => !!dialog(b), 'policy review')
    assert.equal(focused(b), 'Keep current policy')
    const buttons = Array.from(dialog(b)!.querySelectorAll('button'))
      .map((x) => x.textContent?.trim())
      .filter(Boolean)
    assert.deepEqual(buttons, ['Keep current policy', 'Confirm policy'])
    assert.match(dialog(b)!.textContent!, /UNWATCHED/)
    assert.match(dialog(b)!.textContent!, new RegExp(`Recording owners: ${f.owner.name}`))
    assert.match(dialog(b)!.textContent!, /45 days/)
    const sent = writes(b).at(-1)!
    assert.deepEqual(sent.body, {
      action: 'configure',
      expectedRevision: 0,
      basis: 'age',
      days: 45,
      mode: 'propose',
      owners: [f.owner.id],
    })
    // Two separate acknowledgements.
    const [main, unwatched] = boxes(b)
    await b.fire(main, 'click')
    assert.equal(b.buttonNamed('Confirm policy')!.disabled, true)
    await b.fire(unwatched, 'click')
    await press(b, 'Confirm policy')
    await b.settle(() => !dialog(b) && /Recording retention is on/.test(text(b)), 'on')
    assert.match(text(b), /including unwatched ones/)
    assert.deepEqual(writes(b).at(-1)!.body, {
      digest: (writes(b).at(-1)!.body as any).digest,
      acknowledge: true,
      unwatched: true,
    })
    // Cancel keeps the current policy: nothing is sent.
    await press(b, 'Review turning retention off')
    await b.settle(() => !!dialog(b), 'disable review')
    assert.equal(focused(b), 'Keep current policy')
    const count = writes(b).length
    await press(b, 'Keep current policy')
    await b.settle(() => !dialog(b), 'closed')
    assert.equal(writes(b).length, count)
    assert.equal((await f.retentionStatus()).policy.state, 'active')
  } finally {
    await c.done()
  }
})

test('proposal review and hide: lost reply keeps the exact retry across unmount; refresh errors and refused retries stay unknown', async () => {
  const c = context()
  try {
    const f = await setup(c)
    const { resetRecordingRetentionMemory } =
      await import('../src/components/recording-retention.tsx')
    resetRecordingRetentionMemory()
    f.progress('A', f.owner.id, { at: Date.now() - 60 * DAY })
    f.progress('K', f.owner.id, { at: Date.now() - 60 * DAY })
    await f.configure({ basis: 'completion', days: 30 })
    await runRecordingRetentionPass(f.store)
    const native = f.native(),
      archive = await f.archive()
    let lose = false,
      failReads = false,
      refuse = false
    const client = fresh()
    c.t.after(() => client.clear())
    const hooks: Hooks = {
      queryClient: client,
      before(path, method) {
        if (failReads && method === 'GET' && path.startsWith(PATH))
          return Response.json({ error: 'Unavailable' }, { status: 503 })
        if (refuse && method === 'POST' && /review-previews\/[a-f0-9]{32}\/confirm$/.test(path))
          return Response.json({ error: 'Too many requests.' }, { status: 429 })
      },
      after(path, method, response) {
        if (lose && method === 'POST' && /review-previews\/[a-f0-9]{32}\/confirm$/.test(path)) {
          lose = false
          throw new TypeError('Lost committed reply')
        }
        return response
      },
    }
    let b = await page(f, hooks)
    c.t.after(b.cleanup)
    await ready(b)
    assert.match(text(b), /2 proposed recordings wait for a decision/)
    await press(b, 'Open proposal')
    await b.settle(() => /Generated A/.test(text(b)), 'items')
    assert.equal(b.buttonNamed(/Review hiding selected/)!.disabled, true)
    await b.fire(labelled(b, /Generated A/), 'click')
    await press(b, /Review hiding selected \(1 of up to 8\)/)
    await b.settle(() => !!dialog(b), 'hide review')
    assert.equal(focused(b), 'Keep media available')
    assert.match(dialog(b)!.textContent!, /completed by its owner/)
    assert.match(dialog(b)!.textContent!, /media stays on disk/)
    // A list refresh never replaces the open review.
    await act(async () => {
      await client.invalidateQueries()
    })
    assert.ok(dialog(b))
    await b.fire(boxes(b)[0], 'click')
    lose = true
    await press(b, 'Hide media')
    await b.settle(() => /did not confirm/.test(dialog(b)?.textContent ?? ''), 'unknown')
    assert.equal(focused(b), 'Send this exact request again')
    assert.equal(b.buttonNamed('Keep media available'), undefined, 'an unknown cannot be dismissed')
    assert.match(text(b), /unconfirmed, so the current state is not shown as settled/)
    assert.doesNotMatch(
      text(b),
      /Recording retention is on/,
      'no stale settled status while unknown',
    )
    const exact = writes(b).at(-1)!
    // Leave and return: the exact request survives; a failing refresh never drops it.
    await b.cleanup()
    failReads = true
    b = await page(f, hooks)
    c.t.after(b.cleanup)
    await b.settle(
      () => /did not confirm/.test(dialog(b)?.textContent ?? ''),
      'unknown after remount',
    )
    await press(b, 'Check whether it was applied')
    await b.settle(() => /could not check it/.test(dialog(b)?.textContent ?? ''), 'check failed')
    assert.ok(dialog(b), 'an unreadable check leaves it unknown')
    failReads = false
    // A refused retry leaves it unknown too.
    refuse = true
    await press(b, 'Send this exact request again')
    await b.settle(
      () => /That retry was refused/.test(dialog(b)?.textContent ?? ''),
      'refused retry',
    )
    assert.ok(/did not confirm/.test(dialog(b)!.textContent!))
    refuse = false
    // The exact retry, pressed twice quickly, sends once and answers the original receipt.
    const before = writes(b).length
    const retry = b.buttonNamed('Send this exact request again')!
    await act(async () => {
      retry.click()
      retry.click()
    })
    await b.settle(() => !dialog(b) && /already applied/.test(text(b)), 'replayed')
    assert.equal(writes(b).length, before + 1, 'duplicate press ignored')
    assert.equal(writes(b).at(-1)!.path, exact.path)
    assert.deepEqual(writes(b).at(-1)!.body, exact.body)
    assert.equal(f.operations(), 1)
    assert.equal(f.hideState(f.ids.A).state, 'hidden')
    assert.equal(f.native(), native)
    assert.deepEqual(await f.archive(), archive)
    // Dismissing the rest has no media effect; the recovery link is offered.
    await press(b, 'Open proposal')
    await b.settle(() => /Generated A · Guide admin · hidden/.test(text(b)), 'detail reloaded')
    assert.match(text(b), /Generated K · Guide admin · media available/)
    assert.ok(
      Array.from(section(b)!.querySelectorAll('a')).some((a) =>
        /Recording details and recovery/.test(a.textContent ?? ''),
      ),
    )
    await press(b, 'Dismiss every waiting recording')
    await b.settle(() => !!dialog(b), 'dismiss review')
    assert.equal(focused(b), 'Keep proposal')
    await b.fire(boxes(b)[0], 'click')
    await press(b, 'Dismiss')
    await b.settle(() => /Dismissed 1 proposed recordings/.test(text(b)), 'dismissed')
    assert.equal(f.hideState(f.ids.K).state, 'available')
  } finally {
    await c.done()
  }
})

test('late answers after unmount are ignored; viewers and other households get no section or request', async () => {
  const c = context()
  try {
    const f = await setup(c)
    const { resetRecordingRetentionMemory } =
      await import('../src/components/recording-retention.tsx')
    resetRecordingRetentionMemory()
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    let b = await page(f, {
      async before(path, method) {
        if (method === 'POST' && path.endsWith('/policy-previews')) await gate
      },
    })
    c.t.after(b.cleanup)
    await ready(b)
    await press(b, 'Set up a retention policy')
    await b.settle(() => !!labelled(b, new RegExp(f.owner.name)), 'owners')
    await b.fire(labelled(b, new RegExp(f.owner.name)), 'click')
    await press(b, 'Review this policy')
    await b.unmount()
    release()
    await new Promise((r) => setTimeout(r, 150))
    await b.cleanup()
    b = await page(f)
    c.t.after(b.cleanup)
    await ready(b)
    assert.equal(dialog(b), null, 'no late review appeared or was remembered')
    assert.match(text(b), /Recording retention is off/)
    await b.cleanup()
    // A viewer (non-manager) profile: no section and no retention request.
    f.store.run(
      'UPDATE profiles SET disabled=CASE WHEN id=? THEN 0 ELSE 1 END WHERE account_id=?',
      f.viewer,
      f.owner.accountId,
    )
    const { selectProfile } = await import('../src/server/domain.ts')
    await selectProfile(f.store, f.device, f.viewer)
    b = await page(f)
    c.t.after(b.cleanup)
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(section(b), undefined)
    assert.equal(
      b.sent.some((s) => s.path.startsWith(PATH)),
      false,
    )
    await b.cleanup()
    // Another household's manager (not a server administrator) gets nothing either.
    b = await page(f, {}, f.devices.get(f.otherManager))
    c.t.after(b.cleanup)
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(section(b), undefined)
    assert.equal(
      b.sent.some((s) => s.path.startsWith(PATH)),
      false,
    )
  } finally {
    await c.done()
  }
})
