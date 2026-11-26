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

test('removal: nothing preselected, safe choice first and focused, irreversible acknowledgement, exact receipt', async () => {
  const c = context()
  try {
    const { f, stage, raw } = await setup(c)
    const { resetRecordingOrphanPurgeMemory } =
      await import('../src/components/recording-orphan-purge.tsx')
    resetRecordingOrphanPurgeMemory()
    const b = await page(f, raw, { queryClient: client() })
    c.t.after(b.cleanup)
    await ready(b)
    await b.settle(() => boxes(b).length === 2, 'choices')
    assert.match(text(b), /Permanent removal is on\. Recovery window: 7 days/)
    assert.deepEqual(
      boxes(b).map((x) => x.checked),
      [false, false],
      'no media is preselected',
    )
    assert.equal(b.buttonNamed('Review permanent removal')!.disabled, true)
    await choose(b, f.orphans.one)
    await press(b, 'Review permanent removal')
    await b.settle(() => !!dialog(b), 'review')
    assert.equal(focused(b), 'Keep these files')
    assert.deepEqual(
      Array.from(dialog(b)!.querySelectorAll('button'))
        .map((x) => x.textContent?.trim())
        .filter(Boolean),
      ['Keep these files', 'Remove permanently'],
    )
    assert.equal(b.buttonNamed('Remove permanently')!.disabled, true, 'acknowledgement first')
    const shown = dialog(b)!.textContent!
    assert.match(shown, /cannot be undone/)
    assert.ok(shown.includes(f.orphans.one), 'the exact id is shown')
    for (const secret of [f.recordingsRoot, 'lifecycle/', stage.id])
      assert.equal(shown.includes(secret), false, secret)
    await acknowledge(b)
    await press(b, 'Remove permanently')
    await b.settle(() => /Removal confirmed/.test(text(b)), 'receipt')
    assert.match(text(b), /1 file permanently removed/)
    assert.equal(dialog(b), null)
    assert.equal(confirms(b).length, 1)
    await recordingOrphanPurgeIdle(f.store)
    await assert.rejects(lstat(f.slotOf(stage, f.orphans.one)))
    assert.ok((await lstat(f.slotOf(stage, f.orphans.two))).isFile())
    // A duplicate press after the receipt sends nothing new.
    assert.equal(b.buttonNamed('Remove permanently'), undefined)
  } finally {
    await c.done()
  }
})

test('navigation before the reply: the pending removal is visible and locking; a lost reply needs an explicit exact retry', async () => {
  const c = context()
  let release: () => void = () => {}
  try {
    const { f, stage, raw } = await setup(c)
    const { resetRecordingOrphanPurgeMemory } =
      await import('../src/components/recording-orphan-purge.tsx')
    resetRecordingOrphanPurgeMemory()
    let entered = false
    const gate = new Promise<void>((r) => (release = r))
    const b = await page(f, raw, {
      queryClient: client(),
      async after(path, method, response) {
        if (method === 'POST' && /purge-previews\/[a-f0-9]{32}\/confirm$/.test(path)) {
          entered = true
          await gate
          throw new TypeError('late lost response')
        }
        return response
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
    // Duplicate presses while pending are ignored.
    await b.fire(b.buttonNamed(/Confirming/), 'click')
    await b.settle(() => entered, 'blocked reply')
    await b.unmount()
    await b.cleanup()
    const next = await page(f, raw, { queryClient: client() })
    c.t.after(next.cleanup)
    await next.settle(() => /still in progress/.test(text(next)), 'pending visible')
    assert.match(dialog(next)!.textContent!, /Confirming/)
    assert.equal(
      next.buttonNamed('Review permanent removal'),
      undefined,
      'conflicting actions locked',
    )
    const before = writes(next).length
    release()
    await next.settle(() => /did not confirm/.test(dialog(next)?.textContent ?? ''), 'late loss')
    assert.equal(focused(next), 'Confirm this same review again')
    await recordingOrphanPurgeIdle(f.store)
    // The removal happened; the page only says it is unconfirmed, and never resends.
    await assert.rejects(lstat(f.slotOf(stage, f.orphans.one)))
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(writes(next).length, before, 'no automatic resend')
    // Reloading the status does not settle it.
    await reloadInDialog(next)
    await next.settle(() => /Current status reloaded/.test(text(next)), 'reload')
    assert.ok(dialog(next))
    await press(next, 'Confirm this same review again')
    await next.settle(() => /already applied/.test(text(next)), 'exact retry')
    assert.equal(dialog(next), null)
    assert.equal(confirms(next).length, 1)
    assert.equal(confirms(b).length, 1, 'one original send only')
  } finally {
    release()
    await new Promise((r) => setTimeout(r, 50))
    await c.done()
  }
})

test('an unreadable success survives truncation of the newest removals and other profiles; only the same review settles it', async () => {
  const c = context()
  try {
    const { f, stage, raw } = await setup(c)
    const { resetRecordingOrphanPurgeMemory } =
      await import('../src/components/recording-orphan-purge.tsx')
    resetRecordingOrphanPurgeMemory()
    let garble = true
    const b = await page(f, raw, {
      queryClient: client(),
      after(path, method, response) {
        if (garble && method === 'POST' && /purge-previews\/[a-f0-9]{32}\/confirm$/.test(path)) {
          garble = false
          return new Response('{"operation":{"id":"nope"}}', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return response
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
    await b.settle(() => /did not confirm/.test(dialog(b)?.textContent ?? ''), 'unreadable')
    await recordingOrphanPurgeIdle(f.store)
    await b.unmount()
    await b.cleanup()
    // 20 newer real removals push the original off the first page.
    // New generated orphans (their real clocks are far older than the simulated now).
    const extra: string[] = []
    for (let n = 0; n < 20; n++)
      extra.push(await f.storage.put(Buffer.from(`generated truncation orphan ${n}`)))
    const stagings = []
    for (let n = 0; n < 20; n += 8)
      stagings.push((await f.stage(...extra.slice(n, n + 8))).operation)
    f.advance(8 * DAY)
    for (const s of stagings) for (const item of s.items) await f.purge(s.id, [item.hash])
    const list = (await f.removal('operations')).body
    assert.equal(list.more, true)
    assert.equal(list.operations.length, 20)
    assert.equal(
      list.operations.some((o: any) => o.items.some((i: any) => i.hash === f.orphans.one)),
      false,
    )
    // Another administrator profile sees nothing of this profile's unknown outcome.
    const second = id()
    f.store.run(
      'INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,?,?,1)',
      second,
      f.owner.accountId,
      'Second admin',
      'S',
    )
    only(f, second)
    const other = await page(f, await signIn(f, second), { queryClient: client() })
    c.t.after(other.cleanup)
    await ready(other)
    assert.equal(dialog(other), null)
    assert.equal(confirms(other).length, 0)
    await other.cleanup()
    // Back to the original profile (fresh session): still unknown, still exact.
    only(f, f.owner.id)
    const back = await page(f, await signIn(f, f.owner.id), { queryClient: client() })
    c.t.after(back.cleanup)
    await back.settle(() => /did not confirm/.test(dialog(back)?.textContent ?? ''), 'remembered')
    assert.equal(writes(back).length, 0, 'nothing resent automatically')
    await reloadInDialog(back)
    await back.settle(() => /Current status reloaded/.test(text(back)), 'reload')
    assert.ok(dialog(back), 'a truncated list never resolves the earlier confirmation')
    await press(back, 'Confirm this same review again')
    await back.settle(() => /already applied/.test(text(back)), 'exact receipt')
    assert.equal(dialog(back), null)
    void stage
  } finally {
    await c.done()
  }
})

test('a definite refusal keeps the selection; a refused retry keeps the original uncertainty', async () => {
  const c = context()
  try {
    const { f, stage, raw } = await setup(c)
    const { resetRecordingOrphanPurgeMemory } =
      await import('../src/components/recording-orphan-purge.tsx')
    resetRecordingOrphanPurgeMemory()
    let lose = false
    const b = await page(f, raw, {
      queryClient: client(),
      after(path, method, response) {
        if (lose && method === 'POST' && /confirm$/.test(path)) {
          lose = false
          throw new TypeError('lost')
        }
        return response
      },
    })
    c.t.after(b.cleanup)
    await ready(b)
    await b.settle(() => boxes(b).length === 2, 'choices')
    await choose(b, f.orphans.one)
    await press(b, 'Review permanent removal')
    await b.settle(() => !!dialog(b), 'review')
    await acknowledge(b)
    // A reference appears before confirmation: a definite 409, nothing removed.
    f.store.run(
      'INSERT INTO dvr_fragments VALUES(?,?,?,?,?,4,0,0,NULL,NULL,NULL,0)',
      id(),
      f.tracks.K,
      'run',
      'web-ref',
      f.orphans.one,
    )
    await press(b, 'Remove permanently')
    await b.settle(() => /A recording uses this media/.test(text(b)), 'refusal')
    assert.equal(dialog(b), null)
    assert.equal(boxes(b).find((x) => x.checked) !== undefined, true, 'selection kept')
    assert.ok((await lstat(f.slotOf(stage, f.orphans.one))).isFile())
    f.store.run("DELETE FROM dvr_fragments WHERE source_key='web-ref'")
    // A lost reply, then a retry that is refused (the review expired meanwhile).
    await press(b, 'Review permanent removal')
    await b.settle(() => !!dialog(b), 'second review')
    await acknowledge(b)
    lose = true
    await press(b, 'Remove permanently')
    await b.settle(() => /did not confirm/.test(dialog(b)?.textContent ?? ''), 'unknown')
    await recordingOrphanPurgeIdle(f.store)
    f.store.run('UPDATE recording_orphan_purge_reviews SET digest=?', 'f'.repeat(64))
    await press(b, 'Confirm this same review again')
    await b.settle(() => /retry was refused/.test(dialog(b)?.textContent ?? ''), 'refused retry')
    assert.match(dialog(b)!.textContent!, /did not confirm/)
  } finally {
    await c.done()
  }
})

test('partial outcome: kept files point to their staging recovery; limited administrators send nothing', async () => {
  const c = context()
  try {
    const { f, stage, raw } = await setup(c)
    const { resetRecordingOrphanPurgeMemory } =
      await import('../src/components/recording-orphan-purge.tsx')
    resetRecordingOrphanPurgeMemory()
    setRecordingOrphanPurgeTestHooks(f.store, {
      replyWaitMs: 15000,
      point: (name, detail) => {
        if (name === 'receipt' && detail.hash === f.orphans.one)
          f.store.run(
            'INSERT INTO dvr_fragments VALUES(?,?,?,?,?,4,0,0,NULL,NULL,NULL,0)',
            id(),
            f.tracks.K,
            'run',
            'web-ref-2',
            f.orphans.two,
          )
      },
    })
    const b = await page(f, raw, { queryClient: client() })
    c.t.after(b.cleanup)
    await ready(b)
    await b.settle(() => boxes(b).length === 2, 'choices')
    await choose(b, f.orphans.one)
    await choose(b, f.orphans.two)
    await press(b, 'Review permanent removal')
    await b.settle(() => !!dialog(b), 'review')
    await acknowledge(b)
    await press(b, 'Remove permanently')
    await b.settle(() => /Removal confirmed/.test(text(b)), 'receipt')
    assert.match(text(b), /Partly completed/)
    assert.match(text(b), /1 file kept in private storage/)
    f.store.run("DELETE FROM dvr_fragments WHERE source_key='web-ref-2'")
    await b.cleanup()
    // An age-limited administrator: no section and no removal requests.
    f.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', f.owner.id)
    const limited = await page(f, await signIn(f, f.owner.id), { queryClient: client() })
    c.t.after(limited.cleanup)
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(section(limited), undefined)
    assert.equal(
      limited.sent.some((x) => x.path.startsWith(PATH)),
      false,
    )
    void stage
  } finally {
    await c.done()
  }
})
