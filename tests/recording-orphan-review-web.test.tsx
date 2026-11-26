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
import type { RecordingOrphanOperations } from '../src/lib/recording-orphans'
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

test('an in-flight confirmation survives unmount before its answer', async () => {
  const c = context()
  let release: () => void = () => {}
  try {
    const f = await setup(c)
    const { resetRecordingOrphanMemory } = await import('../src/components/recording-orphans.tsx')
    resetRecordingOrphanMemory()
    let entered = false
    const gate = new Promise<void>((r) => (release = r))
    const b = await page(f, {
      queryClient: client(),
      async after(path, method, response) {
        if (method === 'POST' && /stage-previews\/[a-f0-9]{32}\/confirm$/.test(path)) {
          entered = true
          await gate
          throw new TypeError('late lost response')
        }
        return response
      },
    })
    c.t.after(b.cleanup)
    await ready(b)
    await enter(b, f.orphans.one)
    await press(b, 'Review staging')
    await b.settle(() => !!dialog(b), 'review')
    await acknowledge(b)
    await press(b, 'Stage these files')
    await b.settle(() => entered, 'blocked reply')
    await b.unmount()
    await b.cleanup()
    const next = await page(f, { queryClient: client() })
    c.t.after(next.cleanup)
    await ready(next)

    assert.ok(
      /unconfirmed/.test(text(next)) || !!dialog(next),
      'pending confirmation must be visible before its reply resolves',
    )
    assert.match(dialog(next)!.textContent!, /Confirming/)
    const before = writes(next).length
    release()
    await next.settle(() => /did not confirm/.test(dialog(next)?.textContent ?? ''), 'late loss')
    assert.equal(writes(next).length, before, 'the returning visit never sends automatically')
    await press(next, 'Confirm this same review again')
    await next.settle(() => /already applied/.test(text(next)), 'exact retry')
    assert.equal(dialog(next), null)
    assert.equal(writes(next).filter((s) => /confirm$/.test(s.path)).length, 1)
  } finally {
    release()
    await new Promise((r) => setTimeout(r, 50))
    await c.done()
  }
})
test('reloading only page one retains an earlier unknown outcome', async () => {
  const c = context()
  try {
    const f = await setup(c)
    const { resetRecordingOrphanMemory } = await import('../src/components/recording-orphans.tsx')
    resetRecordingOrphanMemory()
    let lose = false
    const b = await page(f, {
      queryClient: client(),
      after(path, method, response) {
        if (lose && method === 'POST' && /stage-previews\/[a-f0-9]{32}\/confirm$/.test(path)) {
          lose = false
          throw new TypeError('lost reply')
        }
        return response
      },
    })
    c.t.after(b.cleanup)
    await ready(b)
    await enter(b, f.orphans.one)
    await press(b, 'Review staging')
    await b.settle(() => !!dialog(b), 'review')
    await acknowledge(b)
    lose = true
    await press(b, 'Stage these files')
    await b.settle(() => /did not confirm/.test(dialog(b)?.textContent ?? ''), 'unknown')
    await recordingOrphanIdle(f.store)
    for (let n = 0; n < 10; n++) {
      const staged = await f.stage(f.orphans.two)
      await f.recover(staged.operation.id)
    }
    const recent = await f.orphan('operations')
    assert.equal(recent.body.more, true)
    assert.equal(recent.body.operations.length, 20)
    assert.equal(
      (recent.body as RecordingOrphanOperations).operations.some((o) =>
        o.items.some((i) => i.hash === f.orphans.one),
      ),
      false,
    )
    await press(b, 'Reload status')
    await b.settle(() => /Current status reloaded/.test(text(b)), 'reload')
    assert.ok(dialog(b), 'an incomplete list cannot resolve the exact earlier confirmation')
    await press(b, 'Confirm this same review again')
    await b.settle(() => /already applied/.test(text(b)), 'older exact receipt')
    assert.equal(dialog(b), null)
  } finally {
    await c.done()
  }
})

test('a limited administrator mounts no controls or requests', async () => {
  const c = context()
  try {
    const f = await setup(c)
    f.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', f.owner.id)
    const b = await page(f, { queryClient: client() })
    c.t.after(b.cleanup)
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(
      b.sent.some((x) => x.path.startsWith(PATH)),
      false,
      'limited admins must make no orphan requests',
    )
    assert.equal(section(b), undefined)
  } finally {
    await c.done()
  }
})
