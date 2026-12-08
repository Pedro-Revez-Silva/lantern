/**
 * Web library retention (docs/library-retention.md) in the real Automation
 * section against the production handler and on-disk SQLite. Only transport
 * delays, failures, malformed and lost replies are injected. JSX needs Bun:
 *   bun test --timeout 120000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/library-retention-web.test.tsx
 * happy-dom is not browser or device acceptance; no media decodes here.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { act, useEffect, useState, type ReactElement } from 'react'
import { QueryClient } from '@tanstack/react-query'
import { browser, context, type Hooks } from './helpers/combined-web.tsx'
import { DAY, libraryRetentionFixture } from './helpers/library-retention.ts'
import { releaseHelper } from './helpers/library-quarantine.ts'

type Fixture = Awaited<ReturnType<typeof libraryRetentionFixture>>
type Browser = Awaited<ReturnType<typeof browser>>
const PATH = '/api/manage/library-retention'

async function setup(c: ReturnType<typeof context>, names: string[] = [], helper = false) {
  const f = await libraryRetentionFixture(c.t, { helper })
  for (const name of names) await f.addFile(name)
  // One enabled profile per household on the device so the app never shows the picker.
  f.store.run("UPDATE profiles SET disabled=1 WHERE id IN ('viewer','kid')")
  for (const name of names)
    for (const p of [f.owner, f.guest]) f.watch(p, name, Date.now() - 60 * DAY)
  await f.enableLifecycle()
  return f
}
const gate = { open: true }
function Gated() {
  const [, tick] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 10)
    return () => clearInterval(timer)
  }, [])
  return gate.open ? <Panel /> : null
}
let Panel: () => ReactElement | null = () => null
async function page(f: Fixture, hooks: Hooks = {}, profile = f.owner) {
  const { AutomationPanel } = await import('../src/components/automation.tsx')
  Panel = AutomationPanel as never
  return browser({ store: f.store, raw: await f.device(profile) } as never, () => <Gated />, hooks)
}
const section = (b: Browser) =>
  Array.from(b.win.document.querySelectorAll('section')).find((s) =>
    /Library retention/.test(s.querySelector('h2')?.textContent ?? ''),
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
const labelled = (b: Browser, label: RegExp) =>
  Array.from(section(b)?.querySelectorAll('label') ?? [])
    .find((l) => label.test(l.textContent ?? ''))
    ?.querySelector('input') as unknown as HTMLInputElement
const ack = (b: Browser) =>
  b.fire(dialog(b)!.querySelector('input[type="checkbox"]') as unknown as HTMLInputElement, 'click')
const ready = (b: Browser) =>
  b.settle(() => !!section(b) && !/Checking library retention/.test(text(b)), 'status')
const fresh = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })

test('viewers, limited and non-administrator profiles see nothing and send nothing', async () => {
  const c = context()
  try {
    const f = await setup(c)
    for (const profile of [f.guest]) {
      const b = await page(f, {}, profile)
      await b.settle(
        () =>
          /Automatic acquisition|Background|jobs/i.test(b.container.textContent ?? '') ||
          b.sent.length > 0,
        'page',
      )
      await new Promise((done) => setTimeout(done, 200))
      assert.equal(section(b), undefined)
      assert.equal(b.sent.filter((s) => s.path.startsWith(PATH)).length, 0)
      await b.cleanup()
    }
  } finally {
    await c.done()
  }
})

test('policy review: libraries from pages, fixed basis and mode, safe choice first, acknowledgement required', async () => {
  const c = context()
  try {
    const f = await setup(c)
    const { resetLibraryRetentionMemory } = await import('../src/components/library-retention.tsx')
    resetLibraryRetentionMemory()
    const b = await page(f)
    c.t.after(b.cleanup)
    await ready(b)
    assert.match(text(b), /Library retention is off\./)
    await press(b, 'Set up library retention')
    await b.settle(() => !!labelled(b, /^Films/), 'library choices')
    assert.equal(b.buttonNamed('Review this policy')!.disabled, true)
    await b.fire(labelled(b, /^Films/), 'click')
    await press(b, 'Review this policy')
    await b.settle(() => !!dialog(b), 'policy review')
    assert.equal(focused(b), 'Keep current policy')
    assert.deepEqual(writes(b).at(-1)!.body, {
      action: 'configure',
      expectedRevision: 0,
      libraries: ['films'],
      basis: 'all-visible-profiles-completed',
      days: 30,
      mode: 'propose',
    })
    assert.match(dialog(b)!.textContent!, /NOT eligible/)
    assert.match(dialog(b)!.textContent!, /2 enabled profiles in 2 households/)
    assert.equal(b.buttonNamed('Confirm policy')!.disabled, true)
    await ack(b)
    await press(b, 'Confirm policy')
    await b.settle(() => !dialog(b) && /Library retention is on/.test(text(b)), 'on')
  } finally {
    await c.done()
  }
})

test('move review: lost reply is recorded before sending and survives unmount, profile switch and tab reload; malformed answers stay unknown', async () => {
  const c = context()
  try {
    const f = await setup(c, ['alpha', 'beta'], true)
    const { resetLibraryRetentionMemory } = await import('../src/components/library-retention.tsx')
    resetLibraryRetentionMemory()
    await f.configure(['films'], 30)
    await f.pass()
    let lose = false,
      malformed = false
    let crossedAnswers = 0
    let crossed: 'digest' | 'groups' | 'quarantine' | 'receipt' | 'state' | 'retry' | null = null
    const client = fresh()
    c.t.after(() => client.clear())
    const hooks: Hooks = {
      queryClient: client,
      before(path, method) {
        if (malformed && method === 'GET' && /\/reviews\/[a-f0-9]{32}$/.test(path))
          return new Response('{"review":', { status: 200 })
      },
      async after(path, method, response) {
        if (
          crossed &&
          ((method === 'GET' && /\/reviews\/[a-f0-9]{32}$/.test(path)) ||
            (crossed === 'retry' &&
              method === 'POST' &&
              /review-previews\/[a-f0-9]{32}\/confirm$/.test(path)))
        ) {
          const value = await response.clone().json()
          if (crossed === 'retry') value.reviewDigest = 'f'.repeat(64)
          else if (crossed === 'digest') value.review.digest = 'f'.repeat(64)
          else if (crossed === 'groups') value.review.groups = []
          else if (crossed === 'quarantine') value.review.quarantine.id = 'f'.repeat(32)
          else if (crossed === 'receipt') value.receipt.reviewId = 'f'.repeat(32)
          else value.receipt.quarantine.currentState = 'not-a-state'
          crossedAnswers++
          return Response.json(value)
        }
        if (lose && method === 'POST' && /review-previews\/[a-f0-9]{32}\/confirm$/.test(path)) {
          lose = false
          throw new TypeError('Lost committed reply')
        }
        return response
      },
    }
    let b = await page(f, hooks)
    await ready(b)
    await press(b, 'Open proposal')
    await b.settle(
      () =>
        !!labelled(b, /Film alpha/) &&
        Array.from(b.win.document.querySelectorAll('label')).filter((label) =>
          /Film alpha/.test(label.textContent ?? ''),
        ).length === 2,
      'the proposed and manual recovery choices for Film alpha',
    )
    await b.fire(labelled(b, /Film alpha/), 'click')
    await press(b, /Review moving selected \(1 of up to 8/)
    await b.settle(() => !!dialog(b), 'move review')
    assert.equal(focused(b), 'Keep files in place')
    assert.match(dialog(b)!.textContent!, /Retention basis/)
    assert.match(dialog(b)!.textContent!, /Film alpha/)
    assert.match(dialog(b)!.textContent!, /private recovery storage/)
    await ack(b)
    lose = true
    await press(b, 'Move to recovery storage')
    await b.settle(() => /did not confirm/.test(dialog(b)?.textContent ?? ''), 'unknown')
    assert.equal(focused(b), 'Send this exact request again')
    assert.equal(b.buttonNamed('Keep files in place'), undefined, 'an unknown cannot be dismissed')
    const exact = writes(b).at(-1)!
    const stored = Object.keys(b.win.sessionStorage).filter((k) =>
      k.startsWith('lantern:library-retention:pending:'),
    )
    assert.equal(stored.length, 1)
    const saved = b.win.sessionStorage.getItem(stored[0])!
    // Tab reload: a new window, fresh module memory, the same sessionStorage.
    await b.cleanup()
    resetLibraryRetentionMemory()
    gate.open = false
    b = await page(f, hooks)
    c.t.after(b.cleanup)
    ;(globalThis as any).sessionStorage.setItem(stored[0], saved)
    gate.open = true
    await b.settle(
      () => /did not confirm/.test(dialog(b)?.textContent ?? ''),
      'unknown after reload',
    )
    // Nothing was resent automatically.
    assert.equal(writes(b).length, 0)
    // A malformed status answer never settles it.
    malformed = true
    await press(b, 'Check whether it was applied')
    await b.settle(() => /could not check it/.test(dialog(b)?.textContent ?? ''), 'malformed')
    assert.ok(/did not confirm/.test(dialog(b)!.textContent!))
    malformed = false
    // Individually crossed fields cannot settle the remembered request, even
    // after the same tab reloads. The exact positive answer below still can.
    for (const field of ['digest', 'groups', 'quarantine', 'receipt', 'state', 'retry'] as const) {
      crossed = field
      const before = crossedAnswers
      const label =
        field === 'retry' ? 'Send this exact request again' : 'Check whether it was applied'
      await press(b, label)
      await b.settle(
        () => crossedAnswers === before + 1 && !b.buttonNamed(label)?.disabled,
        'crossed answer handled',
      )
      assert.ok(dialog(b), `${field} must keep the unknown confirmation`)
      assert.ok(b.win.sessionStorage.getItem(stored[0]), `${field} must keep tab storage`)
    }
    crossed = null
    await press(b, 'Check whether it was applied')
    await b.settle(() => !dialog(b) && /Current state: moved/.test(text(b)), 'settled')
    assert.equal(writes(b).length, 1, 'only the explicit identical retry was sent')
    assert.equal(f.store.one('SELECT COUNT(*) n FROM media_quarantine_operations')!.n, 1)
    void exact
  } finally {
    gate.open = true
    await c.done()
    await releaseHelper()
  }
})

for (const field of ['action', 'digest', 'revision', 'review'] as const)
  test(`a crossed policy ${field} receipt keeps uncertainty until an exact retry`, async () => {
    const c = context()
    try {
      const f = await setup(c)
      const { resetLibraryRetentionMemory } =
        await import('../src/components/library-retention.tsx')
      resetLibraryRetentionMemory()
      let cross = true
      let checkedCross = false
      const b = await page(f, {
        async after(path, method, response) {
          if (cross && method === 'GET' && /policy-previews\/[a-f0-9]{32}$/.test(path)) {
            const value = await response.clone().json()
            if (field === 'action') value.review.action = 'disable'
            else if (field === 'digest') value.review.digest = 'f'.repeat(64)
            else if (field === 'revision') value.appliedRevision = 999
            else value.review.id = 'f'.repeat(32)
            checkedCross = true
            return Response.json(value)
          }
          if (cross && method === 'POST' && /policy-previews\/[a-f0-9]{32}\/confirm$/.test(path)) {
            const value = await response.clone().json()
            if (field === 'action') value.action = 'disable'
            else if (field === 'digest') value.reviewDigest = 'f'.repeat(64)
            else if (field === 'revision') {
              value.appliedRevision = 999
              value.policy.revision = 999
            } else value.reviewId = 'f'.repeat(32)
            return Response.json(value)
          }
          return response
        },
      })
      c.t.after(b.cleanup)
      await ready(b)
      await press(b, 'Set up library retention')
      await b.settle(() => !!labelled(b, /^Films/), 'library choices')
      await b.fire(labelled(b, /^Films/), 'click')
      await press(b, 'Review this policy')
      await b.settle(() => !!dialog(b), 'review')
      await ack(b)
      await press(b, 'Confirm policy')
      await b.settle(
        () => !dialog(b) || /did not confirm/.test(dialog(b)?.textContent ?? ''),
        'crossed reply',
      )
      assert.ok(dialog(b), `${field} response may not discard the exact request`)
      assert.ok(
        Object.keys(b.win.sessionStorage).some((k) =>
          k.startsWith('lantern:library-retention:pending:'),
        ),
      )
      const original = writes(b).at(-1)!
      await press(b, 'Check whether it was applied')
      await b.settle(
        () => checkedCross && !b.buttonNamed('Check whether it was applied')?.disabled,
        'crossed policy status',
      )
      assert.ok(dialog(b), `${field} crossed status must also keep the unknown outcome`)
      cross = false
      await press(b, 'Send this exact request again')
      await b.settle(() => !dialog(b), 'exact replay settles')
      assert.deepEqual(writes(b).at(-1)!.body, original.body)
      assert.equal(writes(b).at(-1)!.path, original.path)
      assert.equal((await f.status()).policy.revision, 1)
    } finally {
      await c.done()
    }
  })
