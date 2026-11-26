/**
 * Web recording-orphan workflow (docs/recording-orphan-workflow.md) in the real
 * Automation section against the production handler, on-disk SQLite and the
 * real compiled native helper. Only lost or unreadable replies are injected.
 * JSX needs Bun:
 *   bun test --timeout 120000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/recording-orphan-workflow-web.test.tsx
 * happy-dom does not decode media: nothing here is browser or device acceptance.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { lstat, readFile } from 'node:fs/promises'
import { QueryClient } from '@tanstack/react-query'
import { digest } from '../src/server/store.ts'
import { selectProfile } from '../src/server/domain.ts'
import { recordingOrphanIdle } from '../src/server/recording-orphan-workflow.ts'
import { browser, context, type Hooks } from './helpers/combined-web.tsx'
import { releaseHelper } from './helpers/library-quarantine.ts'
import {
  orphanWorkflowFixture,
  type OrphanWorkflowFixture,
} from './helpers/recording-orphan-workflow.ts'

after(releaseHelper)
type Browser = Awaited<ReturnType<typeof browser>>
const PATH = '/api/manage/recording-orphans'

async function setup(c: ReturnType<typeof context>) {
  const f = await orphanWorkflowFixture(c.t as never)
  await f.prepare()
  only(f, f.owner.id)
  return f
}
/** One enabled profile on the account so the app never shows the picker. */
function only(f: OrphanWorkflowFixture, profile: string) {
  f.store.run(
    'UPDATE profiles SET disabled=CASE WHEN id=? THEN 0 ELSE 1 END WHERE account_id=?',
    profile,
    f.owner.accountId,
  )
}
async function page(f: OrphanWorkflowFixture, hooks: Hooks = {}, raw = f.devices.get(f.owner.id)) {
  const { AutomationPanel } = await import('../src/components/automation.tsx')
  return browser({ store: f.store, raw } as never, () => <AutomationPanel />, hooks)
}
const section = (b: Browser) =>
  Array.from(b.win.document.querySelectorAll('section')).find((s) =>
    /Recording orphans/.test(s.querySelector('h2')?.textContent ?? ''),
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
const acknowledge = async (b: Browser) =>
  b.fire(dialog(b)!.querySelector('input[type="checkbox"]'), 'click')
const ready = (b: Browser) =>
  b.settle(() => !!section(b) && !/Checking orphan media status/.test(text(b)), 'status')
const enter = async (b: Browser, value: string) => {
  const area = section(b)!.querySelector('textarea') as unknown as HTMLTextAreaElement
  const setter = Object.getOwnPropertyDescriptor(b.win.HTMLTextAreaElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(area, value)
    area.dispatchEvent(new b.win.Event('input', { bubbles: true }) as unknown as Event)
  })
}
const client = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })

test('staging: safe choice first and focused, acknowledgement, a lost reply keeps the exact retry across unmount and profile switches', async () => {
  const c = context()
  try {
    const f = await setup(c)
    const { resetRecordingOrphanMemory } = await import('../src/components/recording-orphans.tsx')
    resetRecordingOrphanMemory()
    const inode = (await lstat(f.published(f.orphans.one), { bigint: true })).ino
    let lose = false
    const hooks: Hooks = {
      queryClient: client(),
      after(path, method, response) {
        if (lose && method === 'POST' && /\/stage-previews\/[a-f0-9]{32}\/confirm$/.test(path)) {
          lose = false
          throw new TypeError('Lost committed reply')
        }
        return response
      },
    }
    let b = await page(f, hooks)
    c.t.after(b.cleanup)
    await ready(b)
    assert.match(text(b), /Orphan staging is on\./)
    await enter(b, `${f.orphans.one}\n${f.hashes.shared}.bin`)
    await press(b, 'Review staging')
    await b.settle(() => !!dialog(b), 'stage review')
    assert.equal(focused(b), 'Leave files in place')
    assert.deepEqual(
      Array.from(dialog(b)!.querySelectorAll('button'))
        .map((x) => x.textContent?.trim())
        .filter(Boolean),
      ['Leave files in place', 'Stage these files'],
    )
    assert.equal(b.buttonNamed('Stage these files')!.disabled, true, 'acknowledgement first')
    const shown = dialog(b)!.textContent!
    assert.match(shown, /Nothing is deleted/)
    assert.match(shown, /is left alone: A recording uses this media/)
    for (const secret of [f.recordingsRoot, 'lifecycle/', String(inode)])
      assert.equal(shown.includes(secret), false, secret)
    // A refresh of the polled job list never replaces the open review.
    await act(async () => {
      await hooks.queryClient!.invalidateQueries()
    })
    assert.ok(dialog(b), 'review survives a refresh')
    await acknowledge(b)
    lose = true
    await press(b, 'Stage these files')
    await b.settle(() => /did not confirm/.test(dialog(b)?.textContent ?? ''), 'unknown')
    assert.equal(focused(b), 'Confirm this same review again')
    assert.equal(b.buttonNamed('Leave files in place'), undefined, 'unknown is not dismissible')
    await recordingOrphanIdle(f.store)
    // The move did happen; the page still says only that it is unconfirmed.
    await assert.rejects(lstat(f.published(f.orphans.one)))
    const sent = writes(b).length
    await b.unmount()
    await b.cleanup()
    // Another profile on this device: no section, no requests, nothing replayed.
    only(f, f.viewer)
    const device = digest(f.devices.get(f.owner.id)!)
    await selectProfile(f.store, device, f.viewer)
    b = await page(f, { queryClient: client() })
    c.t.after(b.cleanup)
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(section(b), undefined)
    assert.equal(
      b.sent.some((s) => s.path.startsWith(PATH)),
      false,
    )
    await b.cleanup()
    // Back to the original profile: the exact unknown review is still the only offer.
    only(f, f.owner.id)
    await selectProfile(f.store, device, f.owner.id)
    b = await page(f, { queryClient: client() })
    c.t.after(b.cleanup)
    await ready(b)
    await b.settle(() => /did not confirm/.test(dialog(b)?.textContent ?? ''), 'remembered')
    assert.equal(writes(b).length, 0, 'nothing resent automatically')
    void sent
    await press(b, 'Confirm this same review again')
    await b.settle(() => /already applied/.test(text(b)), 'replayed receipt')
    assert.equal(dialog(b), null)
    assert.match(text(b), /1 file moved to private storage/)
    assert.equal(
      writes(b).filter((w) => /confirm$/.test(w.path)).length,
      1,
      'one explicit retry only',
    )
    // Recovery from the operation list.
    await b.settle(() => !!b.buttonNamed('Review returning these files'), 'recovery offer')
    await press(b, 'Review returning these files')
    await b.settle(() => !!dialog(b), 'recovery review')
    assert.equal(focused(b), 'Keep files private')
    await acknowledge(b)
    await press(b, 'Return these files')
    await b.settle(() => /Recovery confirmed/.test(text(b)), 'recovery receipt')
    assert.match(text(b), /returned unchanged/)
    assert.equal((await lstat(f.published(f.orphans.one), { bigint: true })).ino, inode)
    assert.deepEqual(await readFile(f.published(f.orphans.one)), f.orphanBytes.one)
  } finally {
    await c.done()
  }
})

test('an unreadable recovery reply stays unknown after reload until its exact retry; refusals are shown, never retried', async () => {
  const c = context()
  try {
    const f = await setup(c)
    const { resetRecordingOrphanMemory } = await import('../src/components/recording-orphans.tsx')
    resetRecordingOrphanMemory()
    const { operation } = await f.stage(f.orphans.one)
    let garble = false
    const hooks: Hooks = {
      queryClient: client(),
      after(path, method, response) {
        if (
          garble &&
          method === 'POST' &&
          /\/recovery-previews\/[a-f0-9]{32}\/confirm$/.test(path)
        ) {
          garble = false
          return new Response('{"operation":{"id":"x"}}', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return response
      },
    }
    const b = await page(f, hooks)
    c.t.after(b.cleanup)
    await ready(b)
    await b.settle(() => !!b.buttonNamed('Review returning these files'), 'recovery offer')
    await press(b, 'Review returning these files')
    await b.settle(() => !!dialog(b), 'recovery review')
    await acknowledge(b)
    garble = true
    await press(b, 'Return these files')
    await b.settle(() => /did not confirm/.test(dialog(b)?.textContent ?? ''), 'unknown')
    await recordingOrphanIdle(f.store)
    const before = writes(b).length
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(writes(b).length, before, 'no automatic resend')
    // A current-state list cannot settle the exact earlier confirmation.
    const reload = Array.from(dialog(b)!.querySelectorAll('button')).find(
      (x) => x.textContent?.trim() === 'Reload status',
    ) as unknown as HTMLButtonElement
    await act(async () => reload.focus())
    await b.fire(reload, 'click')
    await b.settle(() => /Current status reloaded/.test(text(b)), 'checked')
    assert.ok(dialog(b))
    assert.equal(writes(b).length, before, 'reload sends no confirmation')
    await press(b, 'Confirm this same review again')
    await b.settle(() => /already applied/.test(text(b)), 'exact receipt')
    assert.equal(dialog(b), null)
    assert.match(text(b), /returned unchanged/)
    assert.equal((await f.orphan(`operations/${operation.id}`)).body.canRecover, false)
    // A definite refusal (staging is off now) is shown as-is; nothing is offered or retried.
    await f.policy('disable')
    await press(b, 'Reload status')
    await b.settle(() => /Orphan staging is off/.test(text(b)), 'off')
    assert.equal(section(b)!.querySelector('textarea'), null, 'no staging form while off')
  } finally {
    await c.done()
  }
})

test('no section and no orphan requests for limited, viewer or other-household manager profiles', async () => {
  const c = context()
  try {
    const f = await setup(c)
    for (const [profile, raw] of [
      [f.otherManager, f.devices.get(f.otherManager)],
      [f.viewer, f.devices.get(f.owner.id)],
    ] as const) {
      if (profile === f.viewer) {
        only(f, f.viewer)
        await selectProfile(f.store, digest(raw!), f.viewer)
      }
      const b = await page(f, { queryClient: client() }, raw)
      c.t.after(b.cleanup)
      await new Promise((r) => setTimeout(r, 300))
      assert.equal(section(b), undefined, profile)
      assert.equal(
        b.sent.some((s) => s.path.startsWith(PATH)),
        false,
        profile,
      )
      await b.cleanup()
    }
  } finally {
    await c.done()
  }
})

test('a late confirmation answer after unmount never replaces the next visit', async () => {
  const c = context()
  try {
    const f = await setup(c)
    const { resetRecordingOrphanMemory } = await import('../src/components/recording-orphans.tsx')
    resetRecordingOrphanMemory()
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let hold = false
    // The held request's actual reply, observed before the first visit's
    // closure reads it (no fixed sleep decides when the late answer arrived).
    let replied!: (reply: { status: number; text: string }) => void
    const reply = new Promise<{ status: number; text: string }>((r) => (replied = r))
    let held = false
    const hooks: Hooks = {
      queryClient: client(),
      async before(path, method) {
        if (hold && method === 'POST' && /\/stage-previews\/[a-f0-9]{32}\/confirm$/.test(path)) {
          hold = false
          held = true
          await gate
        }
        return undefined
      },
      async after(path, method, response) {
        if (held && method === 'POST' && /\/stage-previews\/[a-f0-9]{32}\/confirm$/.test(path)) {
          held = false
          replied({ status: response.status, text: await response.clone().text() })
        }
        return response
      },
    }
    let b = await page(f, hooks)
    c.t.after(b.cleanup)
    await ready(b)
    await enter(b, f.orphans.two)
    await press(b, 'Review staging')
    await b.settle(() => !!dialog(b), 'stage review')
    await acknowledge(b)
    hold = true
    await press(b, 'Stage these files')
    await b.unmount()
    const next = await page(f, { queryClient: client() })
    c.t.after(next.cleanup)
    await ready(next)
    // Until its reply arrives, the remembered in-flight confirmation is the
    // next visit's only offer; it is never dropped to make the page look idle.
    assert.ok(dialog(next), 'the pending confirmation survives the visit change')
    assert.match(text(next), /still in progress/)
    release()
    const late = await reply
    // Only a definite, readable success may settle it. A lost or unreadable
    // late reply stays unknown (covered by the tests above), never cleared.
    assert.equal(late.status, 200, late.text)
    assert.ok(JSON.parse(late.text).operation, late.text)
    await next.settle(() => dialog(next) === null, 'the late success settled the remembered review')
    await recordingOrphanIdle(f.store)
    assert.equal(dialog(next), null, 'the late answer opened nothing in the next visit')
    assert.doesNotMatch(text(next), /Staging confirmed|did not confirm/)
    await press(next, 'Reload status')
    await next.settle(() => /1 file moved to private storage/.test(text(next)), 'current state')
    void b
  } finally {
    await c.done()
  }
})
