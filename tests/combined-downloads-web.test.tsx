/**
 * Web review of a completed download's episode boundaries
 * (docs/combined-download-review.md). JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/combined-downloads-web.test.tsx
 * Real AppProvider and acquisition panel; every request goes through the
 * production handler against on-disk SQLite, generated media and the loopback
 * Prowlarr/qBittorrent fixture. happy-dom only; not a real-browser claim.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { act, useSyncExternalStore } from 'react'
import type { Title } from '../src/lib/types.ts'
import { useApp } from '../src/lib/client.tsx'
import { AcquisitionPanel } from '../src/components/acquisition.tsx'
import {
  forgetCombinedDownloadTabMemory,
  resetCombinedDownloadMemory,
} from '../src/components/combined-downloads.tsx'
import { browser, context, type Hooks } from './helpers/combined-download-web.tsx'
import { downloadFixture, PATH, TITLE, type DownloadFixture } from './helpers/combined-downloads.ts'
import { sha256 } from './helpers/combined-episodes.ts'

function Harness({ title }: { title: Title }) {
  const app = useApp()
  if (app.loading || !app.data) return <p>Loading</p>
  if (app.needsPicker)
    return (
      <div aria-label="Profiles">
        {app.data.profiles.map((p) => (
          <button key={p.id} type="button" onClick={() => void app.select(p.id)}>
            Use {p.name}
          </button>
        ))}
      </div>
    )
  return (
    <>
      <p data-profile={app.profile?.id}>Active {app.profile?.name}</p>
      <button type="button" onClick={() => void app.switchProfile()}>
        Switch profile
      </button>
      <button type="button" onClick={() => void app.refresh()}>
        Reload lists
      </button>
      <AcquisitionPanel title={title} />
    </>
  )
}

/** Whether the title page is shown (false: the administrator navigated elsewhere). */
const page = { shown: true, listeners: new Set<() => void>() }
const showPage = async (shown: boolean) =>
  act(async () => {
    page.shown = shown
    page.listeners.forEach((listener) => listener())
  })
function Page({ title }: { title: Title }) {
  const shown = useSyncExternalStore(
    (listener) => {
      page.listeners.add(listener)
      return () => page.listeners.delete(listener)
    },
    () => page.shown,
  )
  return shown ? <Harness title={title} /> : <p>Elsewhere</p>
}

type Browser = Awaited<ReturnType<typeof browser>>
async function mount(f: DownloadFixture, hooks: Hooks = {}) {
  const title = await f.json<Title>('GET', `titles/${TITLE}`)
  page.shown = true
  const b = await browser(f, () => <Page title={title} />, hooks)
  return { b, title }
}
const confirms = (b: Browser) =>
  b.sent.filter((s) => s.method === 'POST' && s.path.endsWith('/confirm')).length
const fileRow = (b: Browser, name: RegExp) =>
  Array.from(b.win.document.querySelectorAll('.download-file')).find((el) =>
    name.test(el.textContent ?? ''),
  ) as unknown as HTMLElement | undefined
async function openFiles(b: Browser) {
  await b.settle(() => !!b.buttonNamed('Review downloaded files'), 'tracked download')
  await b.click('Review downloaded files')
  await b.settle(() => !!fileRow(b, /S01E01-E04/), 'payload files')
}
async function startReview(b: Browser) {
  const row = fileRow(b, /S01E01-E04/)!
  const start = Array.from(row.querySelectorAll('button')).find((x) =>
    /Review episode boundaries/.test(x.textContent ?? ''),
  ) as unknown as HTMLButtonElement
  assert.ok(start && !start.disabled)
  await act(async () => start.click())
  await b.settle(() => !!b.query('form[aria-label="Episode ranges of this file"]'), 'facts')
}
const form = (b: Browser) =>
  b.query<HTMLFormElement>('form[aria-label="Episode ranges of this file"]')!
async function fill(b: Browser) {
  const selects = Array.from(form(b).querySelectorAll('select')) as unknown as HTMLSelectElement[]
  assert.deepEqual(
    selects.map((s) => s.value),
    ['', ''],
    'nothing is preselected',
  )
  const inputs = Array.from(
    form(b).querySelectorAll('input[type="text"]'),
  ) as unknown as HTMLInputElement[]
  await b.type(selects[0], 'pack-e1')
  await b.type(inputs[0], '2')
  await b.type(inputs[1], '15.25')
  await b.type(selects[1], 'pack-e2')
  await b.type(inputs[2], '17.75')
  await b.type(inputs[3], '27.833333')
  const evidence = form(b).querySelector('textarea') as unknown as HTMLTextAreaElement
  const setter = Object.getOwnPropertyDescriptor(b.win.HTMLTextAreaElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(evidence, 'Watched each cut in an external player; English audio.')
    evidence.dispatchEvent(new b.win.Event('input', { bubbles: true }) as unknown as Event)
  })
}
async function review(b: Browser) {
  await b.click('Review boundaries')
  await b.settle(() => !!b.query('dialog[open]'), 'review dialog')
}
const dialogText = (b: Browser) => b.query<HTMLDialogElement>('dialog[open]')?.textContent ?? ''
const acknowledge = (b: Browser) => b.fire(b.query('dialog[open] input[type="checkbox"]'), 'click')

test('standalone opens completed series downloads without mounting acquisition controls', async () => {
  const { t, done } = context()
  resetCombinedDownloadMemory()
  const f = await downloadFixture(t)
  const { b } = await mount(f, {
    before(path) {
      if (path === `/api/${PATH}/titles/${TITLE}/jobs`)
        return Response.json([
          {
            id: f.job.id,
            name: 'Pack Show',
            files: [{ index: f.index, name: 'Pack.Show.S01/Pack.Show.S01E01-E04.mov', size: 100 }],
          },
        ])
      if (path.startsWith('/api/acquisition/') || path.startsWith('/api/downloads/'))
        return Response.json({ error: 'Requires Node' }, { status: 501 })
    },
    async after(path, _method, response) {
      if (path !== '/api/bootstrap') return response
      const value = await response.json()
      return Response.json({
        ...value,
        capabilities: { ...value.capabilities, acquisition: false, completedDownloadReview: true },
      })
    },
  })
  try {
    await b.settle(() => !!fileRow(b, /S01E01-E04/), 'completed download')
    await startReview(b)
    assert.equal(b.buttonNamed('Search releases'), undefined)
    assert.equal(b.buttonNamed('Inspect and import file'), undefined)
    assert.ok(
      b.sent.every(
        ({ path }) => !path.startsWith('/api/acquisition/') && !path.startsWith('/api/downloads/'),
      ),
    )
  } finally {
    await b.cleanup()
    await done()
  }
})

test('safe review: nothing preselected, exact body, Keep first and focused, acknowledgement, one confirmation', async () => {
  const { t, done } = context()
  resetCombinedDownloadMemory()
  const f = await downloadFixture(t)
  const { b } = await mount(f)
  try {
    await openFiles(b)
    await startReview(b)
    await fill(b)
    await review(b)
    const body = b.sent.find((s) => s.method === 'POST' && s.path === `/api/${PATH}/reviews`)!.body!
    assert.deepEqual(Object.keys(body).sort(), ['candidateId', 'evidence', 'ranges'])
    assert.ok(!JSON.stringify(body).includes(f.downloads), 'no path is ever sent')
    assert.equal(
      (b.win.document.activeElement as unknown as HTMLElement)?.textContent,
      'Keep current files',
      'the safe choice is focused',
    )
    const actions = Array.from(
      b.query<HTMLElement>('dialog[open] .inbox-actions')!.querySelectorAll('button'),
    )
    assert.equal(actions[0].textContent, 'Keep current files')
    assert.equal(
      (actions[1] as unknown as HTMLButtonElement).disabled,
      true,
      'acknowledgement first',
    )
    assert.match(dialogText(b), /exact frames 21–179/)
    assert.match(dialogText(b), /Between ranges 1 and 2: frames 180–209/)
    assert.match(dialogText(b), /Auto only/)
    // Keep current: the review is cancelled and the draft stays.
    await b.click('Keep current files')
    await b.settle(() => !b.query('dialog[open]'), 'kept')
    assert.ok(b.sent.some((s) => s.path.endsWith('/cancel')))
    assert.deepEqual(
      (Array.from(form(b).querySelectorAll('select')) as unknown as HTMLSelectElement[]).map(
        (s) => s.value,
      ),
      ['pack-e1', 'pack-e2'],
    )
    await review(b)
    await acknowledge(b)
    await b.click('Import as 2 episode ranges')
    await b.settle(
      () =>
        /Imported Pack\.Show\.S01\/Pack\.Show\.S01E01-E04\.mov as 2 reviewed/.test(
          b.container.textContent ?? '',
        ),
      'receipt',
    )
    assert.equal(confirms(b), 1)
    assert.equal(f.count('combined_download_imports'), 1)
    assert.equal(await sha256(f.combined), f.hashes.combined)
  } finally {
    await b.cleanup()
    await done()
  }
})

test('a lost reply stays unknown across leaving, returning and a page reload; it is never resent automatically and settles only from its exact receipt', async () => {
  const { t, done } = context()
  resetCombinedDownloadMemory()
  const f = await downloadFixture(t)
  let lose = true
  const { b } = await mount(f, {
    after: (path, method, response) => {
      if (lose && method === 'POST' && path.endsWith('/confirm')) {
        lose = false
        throw new TypeError('network connection lost')
      }
      return response
    },
  })
  try {
    await openFiles(b)
    // An ordinary import of this file is possible before the confirmation is sent.
    const ordinary = () =>
      Array.from(fileRow(b, /S01E01-E04/)!.querySelectorAll('button')).find((x) =>
        /Inspect and import/.test(x.textContent ?? ''),
      ) as unknown as HTMLButtonElement
    await b.type(
      fileRow(b, /S01E01-E04/)!.querySelector('select') as unknown as HTMLSelectElement,
      'pack-e5',
    )
    assert.equal(ordinary().disabled, false)
    await startReview(b)
    await fill(b)
    await review(b)
    await acknowledge(b)
    await b.click('Import as 2 episode ranges')
    await b.settle(
      () => /did not confirm whether this file was imported/.test(dialogText(b)),
      'unknown',
    )
    assert.equal(f.count('combined_download_imports'), 1, 'the write did apply')
    // Escape and the backdrop cannot discard it; no other review or import can start.
    const dialog = b.query<HTMLDialogElement>('dialog[open]')!
    await b.fire(dialog, 'cancel')
    await b.fire(dialog, 'click', { clientX: -10, clientY: -10 })
    assert.ok(b.query('dialog[open]'))
    const locked = (
      Array.from(
        fileRow(b, /S01E01-E04/)!.querySelectorAll('button'),
      ) as unknown as HTMLButtonElement[]
    ).filter((x) => /Inspect and import|Review episode boundaries/.test(x.textContent ?? ''))
    assert.equal(locked.length, 2)
    for (const button of locked) assert.equal(button.disabled, true, button.textContent ?? '')
    // A reload of the lists does not resolve it.
    await b.click('Reload lists')
    await new Promise((r) => setTimeout(r, 100))
    assert.match(dialogText(b), /did not confirm/)
    assert.equal(confirms(b), 1, 'never resent automatically')
    // Leaving and coming back (same tab): still unknown, offered again, never resent.
    await showPage(false)
    assert.ok(!b.query('dialog[open]'))
    // Page reload: this tab's memory is gone, its session storage is not.
    forgetCombinedDownloadTabMemory()
    const checksBefore = b.sent.filter(
      (s) => s.method === 'GET' && s.path.startsWith(`/api/${PATH}/reviews/`),
    ).length
    await showPage(true)
    await b.settle(
      () => /Imported .* as 2 reviewed episode ranges/.test(b.container.textContent ?? ''),
      'settled from the exact receipt',
    )
    assert.equal(
      b.sent.filter((s) => s.method === 'GET' && s.path.startsWith(`/api/${PATH}/reviews/`)).length,
      checksBefore + 1,
      'one read-only status check of that exact review',
    )
    assert.equal(confirms(b), 1, 'nothing was sent again')
    assert.ok(!b.query('dialog[open]'))
    assert.equal(b.win.sessionStorage.length, 0, 'the settled confirmation is forgotten')
  } finally {
    await b.cleanup()
    await done()
  }
})

test('in flight: leaving and switching profiles keep it observable to its own profile only; a definite refusal keeps the draft', async () => {
  const { t, done } = context()
  resetCombinedDownloadMemory()
  const f = await downloadFixture(t)
  const other = f.viewer('Second admin')
  f.store.run('UPDATE profiles SET is_manager=1 WHERE id=?', other.id)
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  let hold = true
  const { b } = await mount(f, {
    after: async (path, method, response) => {
      if (hold && method === 'POST' && path.endsWith('/confirm')) {
        hold = false
        await gate
      }
      return response
    },
  })
  try {
    await b.settle(() => !!b.buttonNamed(/Use Owner/), 'profile picker')
    await b.click(/Use Owner/)
    await openFiles(b)
    await startReview(b)
    await fill(b)
    // A definite refusal keeps every choice and says what to do next.
    f.store.run(
      "INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed) VALUES (?,'pack-e2','pack',0,0,0)",
      other.id,
    )
    await b.click('Review boundaries')
    await b.settle(() => /viewing history/.test(b.container.textContent ?? ''), 'refusal')
    assert.ok(!b.query('dialog[open]'))
    assert.deepEqual(
      (Array.from(form(b).querySelectorAll('select')) as unknown as HTMLSelectElement[]).map(
        (s) => s.value,
      ),
      ['pack-e1', 'pack-e2'],
    )
    f.store.run("DELETE FROM progress WHERE item_id='pack-e2'")
    await review(b)
    await acknowledge(b)
    await b.click('Import as 2 episode ranges')
    await b.settle(() => /Waiting for Lantern’s answer/.test(dialogText(b)), 'in flight')
    // The server has committed; only its answer is still on the way.
    await b.settle(() => f.count('combined_download_imports') === 1, 'server commit')
    assert.match(dialogText(b), /Waiting for Lantern’s answer/)
    // Switch to another administrator while the answer is outstanding.
    await b.click('Switch profile')
    await b.settle(() => !!b.buttonNamed(/Use Second admin/), 'picker')
    await b.click(/Use Second admin/)
    await b.settle(
      () => /Active Second admin/.test(b.container.textContent ?? ''),
      'second profile',
    )
    await b.settle(() => !!b.buttonNamed('Review downloaded files'), 'second profile panel')
    assert.ok(!b.query('dialog[open]'), "another profile never sees this profile's confirmation")
    release()
    await new Promise((r) => setTimeout(r, 300))
    assert.ok(
      !/Imported /.test(b.container.textContent ?? ''),
      'the late answer stays with its profile',
    )
    assert.equal(f.count('combined_download_imports'), 1)
    // Back to the first profile: its own outcome is shown.
    await b.click('Switch profile')
    await b.settle(() => !!b.buttonNamed(/Use Owner/), 'picker again')
    await b.click(/Use Owner/)
    await b.settle(
      () => /Imported .* as 2 reviewed episode ranges/.test(b.container.textContent ?? ''),
      'own outcome',
    )
    assert.equal(confirms(b), 1)
  } finally {
    release?.()
    await b.cleanup()
    await done()
  }
})

test('the open review survives a list refresh in which the job disappears', async () => {
  const { t, done } = context()
  resetCombinedDownloadMemory()
  const f = await downloadFixture(t)
  let hideJobs = false
  const { b } = await mount(f, {
    after: async (path, method, response) => {
      if (hideJobs && method === 'GET' && path === `/api/acquisition/${TITLE}`) {
        const body = await response.json()
        return new Response(JSON.stringify({ ...body, jobs: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return response
    },
  })
  try {
    await openFiles(b)
    await startReview(b)
    await fill(b)
    await review(b)
    hideJobs = true
    await b.click('Reload lists')
    await b.settle(() => !fileRow(b, /S01E01-E04/), 'job gone from the list')
    assert.ok(b.query('dialog[open]'), 'the review is still open')
    await acknowledge(b)
    await b.click('Import as 2 episode ranges')
    await b.settle(
      () => /Imported .* as 2 reviewed episode ranges/.test(b.container.textContent ?? ''),
      'receipt',
    )
    assert.equal(f.count('combined_download_imports'), 1)
  } finally {
    await b.cleanup()
    await done()
  }
})
