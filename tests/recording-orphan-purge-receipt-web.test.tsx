/**
 * Web permanent removal of staged orphan media (docs/recording-orphan-purge.md)
 * in the real Automation section against the production handler, on-disk
 * SQLite and the real compiled native helper. Only lost, delayed or unreadable
 * replies are injected. JSX needs Bun:
 *   bun test --timeout 180000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/recording-orphan-purge-web.test.tsx
 * happy-dom is an in-process DOM, not browser or device acceptance.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { lstat } from 'node:fs/promises'
import { QueryClient } from '@tanstack/react-query'
import { digest, id } from '../src/server/store.ts'
import { attachAccount, selectProfile } from '../src/server/domain.ts'
import {
  recordingOrphanPurgeIdle,
  setRecordingOrphanPurgeTestHooks,
} from '../src/server/recording-orphan-purge.ts'
import { browser, context, type Hooks } from './helpers/combined-web.tsx'
import { releaseHelper } from './helpers/library-quarantine.ts'
import {
  DAY,
  orphanPurgeFixture,
  type OrphanPurgeFixture,
} from './helpers/recording-orphan-purge.ts'

after(releaseHelper)
type Browser = Awaited<ReturnType<typeof browser>>
const PATH = '/api/manage/recording-orphan-purge'

/** Staged orphans with removal on and the recovery window passed; one enabled profile. */
async function setup(c: ReturnType<typeof context>, hashes?: (f: OrphanPurgeFixture) => string[]) {
  const f = await orphanPurgeFixture(c.t as never)
  const stage = await f.ready(...(hashes ? hashes(f) : [f.orphans.one, f.orphans.two]))
  only(f, f.owner.id)
  return { f, stage, raw: await signIn(f, f.owner.id) }
}
function only(f: OrphanPurgeFixture, profile: string) {
  f.store.run(
    'UPDATE profiles SET disabled=CASE WHEN id=? THEN 0 ELSE 1 END WHERE account_id=?',
    profile,
    f.owner.accountId,
  )
}
/** A browser device signed in now (fixture sessions predate the simulated clock jump). */
async function signIn(f: OrphanPurgeFixture, profile: string) {
  const raw = id() + id()
  f.store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', digest(raw), Date.now() + DAY)
  attachAccount(f.store, digest(raw), f.owner.accountId)
  await selectProfile(f.store, digest(raw), profile)
  return raw
}
async function page(f: OrphanPurgeFixture, raw: string, hooks: Hooks = {}) {
  const { AutomationPanel } = await import('../src/components/automation.tsx')
  return browser({ store: f.store, raw } as never, () => <AutomationPanel />, hooks)
}
const section = (b: Browser) =>
  Array.from(b.win.document.querySelectorAll('section')).find((s) =>
    /Permanent removal of staged orphans/.test(s.querySelector('h2')?.textContent ?? ''),
  ) as unknown as HTMLElement | undefined
const text = (b: Browser) => section(b)?.textContent ?? ''
const dialog = (b: Browser) =>
  b.win.document.querySelector('dialog') as unknown as HTMLElement | null
const focused = (b: Browser) =>
  (b.win.document.activeElement as unknown as HTMLElement | null)?.textContent?.trim()
const writes = (b: Browser) => b.sent.filter((s) => s.method === 'POST' && s.path.startsWith(PATH))
const confirms = (b: Browser) => writes(b).filter((s) => /confirm$/.test(s.path))
const press = async (b: Browser, label: string) => {
  const button = b.buttonNamed(label)
  assert.ok(button, `Missing ${label}: ${b.container.textContent}`)
  assert.equal(button.disabled, false, `${label} is disabled`)
  await act(async () => button.focus())
  await b.fire(button, 'click')
}
/** The dialog's own "Reload status" (other sections have one too). */
const reloadInDialog = async (b: Browser) => {
  const button = Array.from(dialog(b)!.querySelectorAll('button')).find(
    (x) => x.textContent?.trim() === 'Reload status',
  ) as unknown as HTMLButtonElement
  assert.ok(button && !button.disabled, 'dialog reload')
  await b.fire(button, 'click')
}
const acknowledge = async (b: Browser) =>
  b.fire(dialog(b)!.querySelector('input[type="checkbox"]'), 'click')
const ready = (b: Browser) =>
  b.settle(
    () =>
      !!section(b) &&
      /Staged private files|Recent removals|Permanent removal/.test(text(b)) &&
      !/Checking removal status/.test(text(b)),
    'status',
  )
const choose = async (b: Browser, hash: string) => {
  const box = Array.from(section(b)!.querySelectorAll('label')).find(
    (l) => (l as unknown as HTMLElement).title === hash,
  ) as unknown as HTMLElement
  assert.ok(box, `no choice for ${hash}`)
  await b.fire(box.querySelector('input'), 'click')
}
const client = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })
const boxes = (b: Browser) =>
  Array.from(
    section(b)!.querySelectorAll('fieldset input[type="checkbox"]'),
  ) as unknown as HTMLInputElement[]

const damaged = {
  'missing operation': (r: any) => {
    r.operation = null
  },
  'reconciliation answer': (r: any) => {
    r.operation = null
    r.reconciled = 0
  },
  'wrong staging': (r: any) => {
    r.operation.stageOperationId = 'f'.repeat(32)
  },
  'empty members': (r: any) => {
    r.operation.items = []
    r.operation.counts.items = 0
  },
  'foreign member': (r: any) => {
    r.operation.items[0].hash = 'f'.repeat(64)
  },
  'duplicate member': (r: any) => {
    r.operation.items.push(r.operation.items[0])
  },
  'wrong bytes': (r: any) => {
    r.operation.items[0].bytes++
  },
  'invalid count': (r: any) => {
    r.operation.counts.removed = -1
  },
}
for (const [name, damage] of Object.entries(damaged))
  test(`removal receipt: ${name} stays unresolved on first reply and exact retry`, async () => {
    const c = context()
    try {
      const { f, raw } = await setup(c)
      const { resetRecordingOrphanPurgeMemory } =
        await import('../src/components/recording-orphan-purge.tsx')
      resetRecordingOrphanPurgeMemory()
      let replies = 0
      const b = await page(f, raw, {
        queryClient: client(),
        async after(path, method, response) {
          if (method !== 'POST' || !/purge-previews\/[a-f0-9]{32}\/confirm$/.test(path))
            return response
          if (++replies > 2) return response
          const value = await response.json()
          damage(value)
          return Response.json(value)
        },
      })
      c.t.after(b.cleanup)
      await ready(b)
      await b.settle(() => boxes(b).length === 2, 'choices')
      await choose(b, f.orphans.one)
      await press(b, 'Review permanent removal')
      await b.settle(() => !!dialog(b), 'review')
      await acknowledge(b)
      await press(b, 'Remove permanently')
      await b.settle(
        () => /did not confirm/.test(dialog(b)?.textContent ?? '') || !dialog(b),
        'damaged answer',
      )
      assert.ok(dialog(b), 'unreadable answer must retain the exact confirmation')
      await reloadInDialog(b)
      await b.settle(() => /Current status reloaded/.test(text(b)), 'reload')
      assert.ok(dialog(b), 'a list/status reload cannot settle it')
      assert.equal(confirms(b).length, 1, 'nothing automatically replays')
      await press(b, 'Confirm this same review again')
      await b.settle(
        () => /still did not confirm/.test(dialog(b)?.textContent ?? '') || !dialog(b),
        'damaged retry',
      )
      assert.ok(dialog(b), 'an unreadable exact retry remains unresolved')
      await press(b, 'Confirm this same review again')
      await b.settle(() => !dialog(b), 'valid exact retry')
      assert.match(text(b), /already applied/)
      assert.equal(confirms(b).length, 3)
      const result = (await f.removal('operations')).body.operations
      assert.equal(result.length, 1)
      assert.equal(result[0].counts.removed, 1)
    } finally {
      await c.done()
    }
  })

for (const defect of ['action', 'appliedRevision', 'windowDays', 'superseded'] as const)
  test(`settings receipt: wrong ${defect} does not settle the review`, async () => {
    const c = context()
    try {
      const { f, raw } = await setup(c)
      const { resetRecordingOrphanPurgeMemory } =
        await import('../src/components/recording-orphan-purge.tsx')
      resetRecordingOrphanPurgeMemory()
      let damaged = false
      const b = await page(f, raw, {
        queryClient: client(),
        async after(path, method, response) {
          if (damaged || method !== 'POST' || !/policy-previews\/[a-f0-9]{32}\/confirm$/.test(path))
            return response
          damaged = true
          const r = await response.json()
          if (defect === 'action') r.action = 'enable'
          if (defect === 'appliedRevision') r.appliedRevision++
          if (defect === 'windowDays') r.policy.windowDays++
          if (defect === 'superseded') r.superseded = true
          return Response.json(r)
        },
      })
      c.t.after(b.cleanup)
      await ready(b)
      await press(b, 'Review turning off permanent removal')
      await b.settle(() => !!dialog(b), 'review')
      await acknowledge(b)
      await press(b, 'Turn off')
      await b.settle(
        () => /did not confirm/.test(dialog(b)?.textContent ?? '') || !dialog(b),
        'damaged answer',
      )
      assert.ok(dialog(b), 'a mismatched policy receipt stays unresolved')
      if (defect === 'superseded') await f.removalPolicy('enable')
      await press(b, 'Confirm this same review again')
      await b.settle(() => !dialog(b), 'exact retry')
      assert.match(text(b), /already applied/)
      assert.equal(
        (await f.removal('status')).body.policy.state,
        defect === 'superseded' ? 'active' : 'off',
      )
    } finally {
      await c.done()
    }
  })

for (const defect of ['null result', 'wrong action'] as const)
  test(`reconciliation receipt: ${defect} remains unresolved`, async () => {
    const c = context()
    try {
      const { f, stage, raw } = await setup(c)
      const previous = await f.purge(stage.id, [f.orphans.one])
      f.store.run(
        "INSERT OR REPLACE INTO settings(key,value) VALUES ('recording_orphan_purge_restored','1')",
      )
      const { resetRecordingOrphanPurgeMemory } =
        await import('../src/components/recording-orphan-purge.tsx')
      resetRecordingOrphanPurgeMemory()
      let damaged = false
      const b = await page(f, raw, {
        queryClient: client(),
        async after(path, method, response) {
          if (
            damaged ||
            method !== 'POST' ||
            !/reconcile-previews\/[a-f0-9]{32}\/confirm$/.test(path)
          )
            return response
          damaged = true
          const r = await response.json()
          if (defect === 'null result') r.reconciled = null
          else r.operation = previous.operation
          return Response.json(r)
        },
      })
      c.t.after(b.cleanup)
      await ready(b)
      await press(b, 'Review removal reconciliation')
      await b.settle(() => !!dialog(b), 'review')
      await acknowledge(b)
      await press(b, 'Record reconciliation')
      await b.settle(
        () => /did not confirm/.test(dialog(b)?.textContent ?? '') || !dialog(b),
        'damaged answer',
      )
      assert.ok(dialog(b), 'another action or absent reconciliation result is unreadable')
      await press(b, 'Confirm this same review again')
      await b.settle(() => !dialog(b), 'exact retry')
      assert.match(text(b), /already recorded/)
    } finally {
      await c.done()
    }
  })
