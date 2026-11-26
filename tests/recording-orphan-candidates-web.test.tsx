/**
 * Web archive browsing for orphan staging (docs/recording-orphan-candidates.md)
 * in the real Automation section against the production handler, on-disk
 * SQLite and the real compiled native helper. Only lost, late, malformed or
 * older-server replies are injected. JSX needs Bun:
 *   bun test --timeout 120000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/recording-orphan-candidates-web.test.tsx
 * happy-dom is not browser acceptance.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { QueryClient } from '@tanstack/react-query'
import { digest } from '../src/server/store.ts'
import { selectProfile } from '../src/server/domain.ts'
import { recordingOrphanIdle } from '../src/server/recording-orphan-workflow.ts'
import { recordingOrphanCandidatesSettled } from '../src/server/recording-orphan-candidates.ts'
import { browser, context, type Hooks } from './helpers/combined-web.tsx'
import { releaseHelper } from './helpers/library-quarantine.ts'
import {
  orphanWorkflowFixture,
  type OrphanWorkflowFixture,
} from './helpers/recording-orphan-workflow.ts'

after(releaseHelper)
type Browser = Awaited<ReturnType<typeof browser>>
const PATH = '/api/manage/recording-orphans'
const CANDIDATES = `${PATH}/candidates`
const CONFIRM = /\/stage-previews\/[a-f0-9]{32}\/confirm$/

async function setup(c: ReturnType<typeof context>, extra = 0) {
  const f = await orphanWorkflowFixture(c.t as never)
  c.t.after(() => recordingOrphanCandidatesSettled(f.store))
  for (let n = 0; n < extra; n++)
    await f.storage.put(Buffer.from(`generated browse orphan ${n} ${Math.random()}`))
  await f.prepare()
  only(f, f.owner.id)
  const { resetRecordingOrphanMemory } = await import('../src/components/recording-orphans.tsx')
  resetRecordingOrphanMemory()
  return f
}
function only(f: OrphanWorkflowFixture, profile: string) {
  f.store.run(
    'UPDATE profiles SET disabled=CASE WHEN id=? THEN 0 ELSE 1 END WHERE account_id=?',
    profile,
    f.owner.accountId,
  )
}
async function page(f: OrphanWorkflowFixture, hooks: Hooks = {}, raw = f.devices.get(f.owner.id)) {
  const { AutomationPanel } = await import('../src/components/automation.tsx')
  return browser({ store: f.store, raw } as never, () => <AutomationPanel />, {
    queryClient: client(),
    ...hooks,
  })
}
const client = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })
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
const browses = (b: Browser) => b.sent.filter((s) => s.path.startsWith(CANDIDATES))
const boxes = (b: Browser) =>
  Array.from(
    section(b)?.querySelectorAll('ul[aria-label="Archive media to consider"] input') ?? [],
  ) as unknown as HTMLInputElement[]
const press = async (b: Browser, label: string) => {
  const button = b.buttonNamed(label)
  assert.ok(button, `Missing ${label}: ${b.container.textContent}`)
  assert.equal(button.disabled, false, `${label} is disabled`)
  await act(async () => button.focus())
  await b.fire(button, 'click')
}
const ready = (b: Browser) =>
  b.settle(() => !!section(b) && !/Checking orphan media status/.test(text(b)), 'status')
const listedPage = (b: Browser, n: number) =>
  b.settle(
    () => new RegExp(`Page ${n}\\b`).test(text(b)) && !/Reading archive names/.test(text(b)),
    `page ${n}`,
  )
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

test('explicit browse: nothing requested or preselected; paging keeps an explicit, capped selection for the unchanged review', async () => {
  const c = context()
  try {
    const f = await setup(c, 30)
    const b = await page(f)
    c.t.after(b.cleanup)
    await ready(b)
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(browses(b).length, 0, 'nothing is listed until asked')
    await press(b, 'Browse archive media')
    await listedPage(b, 1)
    const first = boxes(b)
    assert.ok(first.length > 8, text(b))
    assert.equal(first.filter((x) => x.checked).length, 0, 'nothing preselected')
    for (const box of first.slice(0, 5)) await b.fire(box, 'click')
    assert.match(text(b), /5 of 8 selected/)
    await press(b, 'Next page')
    await listedPage(b, 2)
    for (const box of boxes(b).slice(0, 4)) await b.fire(box, 'click')
    assert.match(text(b), /8 of 8 selected/, 'the ninth choice is refused')
    assert.ok(
      boxes(b)
        .filter((x) => !x.checked)
        .every((x) => x.disabled),
      'cap enforced',
    )
    // Selection is visible across pages and goes to the existing review as-is.
    const chosen = Array.from(
      section(b)!.querySelectorAll('[aria-label="Selected archive media"] li'),
    ).map((li) => (li as unknown as HTMLElement).title)
    assert.equal(chosen.length, 8)
    assert.equal(writes(b).length, 0, 'browsing and selecting never write')
    await press(b, 'Review staging selected files')
    await b.settle(() => !!dialog(b), 'stage review')
    assert.equal(focused(b), 'Leave files in place')
    const sent = writes(b)
    assert.equal(sent.length, 1)
    assert.match(sent[0].path, /\/stage-previews$/)
    assert.deepEqual(sent[0].body, { hashes: chosen })
    await press(b, 'Leave files in place')
    assert.equal(dialog(b), null)
    assert.match(text(b), /8 of 8 selected/, 'closing the review keeps the selection')
  } finally {
    await c.done()
  }
})

test('a lost page reply is retried exactly and replayed; malformed or mismatched pages are unreadable and never write', async () => {
  const c = context()
  try {
    // Enough unreferenced names for three pages (24 listed per page).
    const f = await setup(c, 60)
    let lose = false,
      garble: null | ((body: any) => unknown) = null
    const b = await page(f, {
      async after(path, method, response) {
        if (path === CANDIDATES && lose) {
          lose = false
          await response.text()
          throw new TypeError('Lost page reply')
        }
        if (path === CANDIDATES && garble) {
          const change = garble
          garble = null
          return json(change(await response.json()))
        }
        return response
      },
    })
    c.t.after(b.cleanup)
    await ready(b)
    await press(b, 'Browse archive media')
    await listedPage(b, 1)
    const sentNext = () => browses(b).at(-1)!.path
    lose = true
    await press(b, 'Next page')
    await b.settle(() => !!b.buttonNamed('Retry this page'), 'retry offer')
    const lost = sentNext()
    await press(b, 'Retry this page')
    await listedPage(b, 2)
    assert.equal(sentNext(), lost, 'the exact same continuation')
    assert.match(text(b), /repeated answer; nothing was skipped/)
    // A page answering a different continuation is unreadable.
    garble = (body) => ({ ...body, cursor: 'Q'.repeat(43) })
    await press(b, 'Next page')
    await b.settle(() => /could not read/.test(text(b)), 'unreadable')
    assert.match(text(b), /Page 2\b/, 'the earlier page stays')
    garble = (body) => ({ ...body, browseOnly: undefined })
    await press(b, 'Retry this page')
    await b.settle(() => /could not read/.test(text(b)) && !/Reading/.test(text(b)), 'unreadable')
    assert.equal(writes(b).length, 0, 'no unreadable answer ever writes')
  } finally {
    await c.done()
  }
})

test('late page replies and late errors never replace a newer visit; an older server keeps the manual path', async () => {
  const c = context()
  try {
    const f = await setup(c, 30)
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let hold = true,
      seen = false
    let b = await page(f, {
      async before(path) {
        if (path === CANDIDATES && hold) {
          hold = false
          await gate
          seen = true
          return json({}, 500)
        }
      },
    })
    c.t.after(b.cleanup)
    await ready(b)
    await press(b, 'Browse archive media')
    await b.settle(() => /Reading archive names/.test(text(b)), 'loading')
    await b.unmount()
    const next = await page(f)
    c.t.after(next.cleanup)
    await ready(next)
    release()
    await next.settle(() => seen, 'late error delivered')
    await new Promise((r) => setTimeout(r, 100))
    assert.doesNotMatch(text(next), /did not answer|Reading archive names|Page \d/)
    await next.cleanup()
    void b
    // An older server (no discovery endpoint): truthful explanation, manual ids stay.
    b = await page(f, {
      before: (path) =>
        path === CANDIDATES ? json({ error: 'Unknown orphan media endpoint.' }, 404) : undefined,
    })
    c.t.after(b.cleanup)
    await ready(b)
    await press(b, 'Browse archive media')
    await b.settle(() => /cannot list archive media/.test(text(b)), 'older server')
    assert.ok(section(b)!.querySelector('textarea'), 'manual exact ids remain')
    assert.equal(writes(b).length, 0)
  } finally {
    await c.done()
  }
})

test('an unknown confirmation from a browsed selection survives browsing; only its exact retry settles it', async () => {
  const c = context()
  try {
    const f = await setup(c)
    let lose = false
    const b = await page(f, {
      after(path, method, response) {
        if (lose && method === 'POST' && CONFIRM.test(path)) {
          lose = false
          throw new TypeError('Lost committed reply')
        }
        return response
      },
    })
    c.t.after(b.cleanup)
    await ready(b)
    await press(b, 'Browse archive media')
    await listedPage(b, 1)
    const box = boxes(b).find(
      (x) => (x.closest('label') as unknown as HTMLElement).title === f.orphans.one,
    )!
    await b.fire(box, 'click')
    await press(b, 'Review staging selected files')
    await b.settle(() => !!dialog(b), 'review')
    await b.fire(dialog(b)!.querySelector('input[type="checkbox"]'), 'click')
    lose = true
    await press(b, 'Stage these files')
    await b.settle(() => /did not confirm/.test(dialog(b)?.textContent ?? ''), 'unknown')
    await recordingOrphanIdle(f.store)
    const confirms = () => writes(b).filter((w) => /confirm$/.test(w.path)).length
    // Browsing is a read: it neither settles nor hides the unknown outcome.
    await press(b, 'Start again from the first page')
    await listedPage(b, 1)
    assert.match(dialog(b)?.textContent ?? '', /did not confirm/)
    assert.equal(b.buttonNamed('Review staging selected files')?.disabled, true)
    assert.equal(confirms(), 1, 'nothing resent automatically')
    await press(b, 'Confirm this same review again')
    await b.settle(() => /already applied/.test(text(b)), 'exact receipt')
    assert.equal(confirms(), 2)
    assert.match(text(b), /0 of 8 selected/, 'a settled staging clears the selection')
    assert.doesNotMatch(text(b), /Page 1\b/, 'the earlier page is no longer shown as current')
  } finally {
    await c.done()
  }
})

test('limited, viewer and other-household profiles mount no browser and send no request', async () => {
  const c = context()
  try {
    const f = await setup(c)
    for (const [profile, raw] of [
      [f.otherManager, f.devices.get(f.otherManager)],
      [f.viewer, f.devices.get(f.owner.id)],
      [f.child.id, f.devices.get(f.owner.id)],
    ] as const) {
      if (profile !== f.otherManager) {
        only(f, profile)
        await selectProfile(f.store, digest(raw!), profile)
      }
      const b = await page(f, {}, raw)
      c.t.after(b.cleanup)
      await new Promise((r) => setTimeout(r, 300))
      assert.equal(b.buttonNamed('Browse archive media'), undefined, profile)
      assert.equal(browses(b).length, 0, profile)
      await b.cleanup()
    }
  } finally {
    await c.done()
  }
})
