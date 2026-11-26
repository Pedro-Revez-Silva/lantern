/**
 * Web absolute/air-date mapping review. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/source-coordinates-web.test.tsx
 * Real AppProvider and the existing numbering panel; every request goes
 * through the production `handleRequest` against real SQLite. Assertions
 * compare small strings and numbers only.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { act } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router'
import { handleRequest } from '../src/server/http.ts'
import { fixture } from './helpers/acquisition.ts'
import { saveEpisodeAlias, saveSeriesSource } from '../src/server/series-matching.ts'
import { selectProfile, titleRow } from '../src/server/domain.ts'
import type { Title } from '../src/lib/types.ts'

const GLOBALS = [
  'window',
  'document',
  'navigator',
  'location',
  'history',
  'HTMLElement',
  'HTMLDialogElement',
  'HTMLInputElement',
  'HTMLSelectElement',
  'HTMLTextAreaElement',
  'Element',
  'Node',
  'Text',
  'DocumentFragment',
  'Event',
  'KeyboardEvent',
  'MouseEvent',
  'CustomEvent',
  'MutationObserver',
  'getComputedStyle',
  'scrollTo',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'localStorage',
  'sessionStorage',
]
const EVIDENCE = 'Checked against the broadcaster episode guide.'

async function mount() {
  const cleanups: (() => unknown)[] = []
  const f = await fixture({
    after: (fn: () => unknown) => cleanups.push(fn),
  } as unknown as TestContext)
  const store = f.store
  store.run(
    "INSERT INTO episodes VALUES ('fc-s2e1','film-club',2,1,'Second season opener'),('fc-s2e2','film-club',2,2,'Second season finale')",
  )
  // The web app opens straight into the only available profile.
  store.run("UPDATE profiles SET disabled=1 WHERE id<>'pedro'")
  const context = saveSeriesSource(store, titleRow(store, f.pedro, 'film-club'), f.pedro.id, {
    kind: 'prowlarr',
    indexerId: 7,
    group: '',
    name: 'Fansub tracker',
    mode: 'native',
    evidence: 'Reviewed source numbering against native metadata.',
  })
  const sourceId = context.sources[0].id
  const raw = /lantern_device=([^;]+)/.exec(f.req('bootstrap').headers.get('Cookie')!)![1]
  const win = new Window({ url: 'http://lantern.local/title/film-club' })
  const nativeShowModal = win.HTMLDialogElement.prototype.showModal
  win.HTMLDialogElement.prototype.showModal = function () {
    nativeShowModal.call(this)
    this.querySelector('button')?.focus()
  }
  const previous = new Map<string, PropertyDescriptor | undefined>()
  for (const name of GLOBALS) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    const value = (win as unknown as Record<string, unknown>)[name]
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: typeof value === 'function' && /^[a-z]/.test(name) ? value.bind(win) : value,
    })
  }
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
  const savedFetch = globalThis.fetch
  const sent: { method: string; path: string }[] = []
  const control = { loseNext: null as RegExp | null, failNext: null as RegExp | null }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://lantern.local')
    if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
    const method = init?.method ?? 'GET'
    sent.push({ method, path: url.pathname })
    if (control.failNext?.test(url.pathname)) {
      control.failNext = null
      throw new TypeError('Failed to fetch')
    }
    const headers = new Headers(init?.headers)
    headers.set('Cookie', `lantern_device=${raw}`)
    headers.set('Origin', 'http://lantern.local')
    const { signal: _signal, ...rest } = init ?? {}
    const response = await handleRequest(store, new Request(url.href, { ...rest, headers }))
    if (control.loseNext?.test(url.pathname)) {
      // The server applied the request but the reply never arrived.
      control.loseNext = null
      throw new TypeError('Failed to fetch')
    }
    return response
  }) as typeof fetch
  const { createRoot } = await import('react-dom/client')
  const { SeriesMatchingPanel } = await import('../src/components/series-matching.tsx')
  const { AppProvider, useData } = await import('../src/lib/client.tsx')
  function Page() {
    const title = useData<Title>('title', 'titles/film-club')
    return title.data ? <SeriesMatchingPanel title={title.data} /> : null
  }
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  })
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <AppProvider>
          <Page />
        </AppProvider>
      ),
    }),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  const container = win.document.createElement('div')
  win.document.body.appendChild(container)
  const reactRoot = createRoot(container as unknown as HTMLElement)
  const doc = win.document
  const text = () => doc.body.textContent ?? ''
  const settle = async (check: () => boolean, what: string) => {
    const end = Date.now() + 15000
    while (!check()) {
      if (Date.now() > end) assert.fail(`Did not reach ${what}`)
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })
    }
  }
  const button = (label: string) =>
    Array.from(doc.querySelectorAll('button')).find((b) => b.textContent?.trim() === label) as
      HTMLButtonElement | undefined
  const click = async (label: string) => {
    const target = button(label)
    assert.ok(target, `Missing button ${label}`)
    await act(async () => target!.click())
  }
  const setField = async (
    selector: string,
    value: string,
    proto: 'input' | 'select' | 'textarea',
  ) => {
    const element = doc.querySelector(selector) as unknown as HTMLElement
    assert.ok(element, `Missing ${selector}`)
    const Proto =
      proto === 'input'
        ? win.HTMLInputElement
        : proto === 'select'
          ? win.HTMLSelectElement
          : win.HTMLTextAreaElement
    const setter = Object.getOwnPropertyDescriptor(Proto.prototype, 'value')!.set!
    await act(async () => {
      setter.call(element, value)
      element.dispatchEvent(
        new win.Event(proto === 'select' ? 'change' : 'input', {
          bubbles: true,
        }) as unknown as Event,
      )
    })
  }
  /** Fill the form: kind, value, exact episode (or 'block') and evidence. */
  const fill = async (kind: string, value: string, episode: string, evidence = EVIDENCE) => {
    await setField('select[name="coordinate-kind"]', kind, 'select')
    await setField('input[name="coordinate-value"]', value, 'input')
    await setField('select[name="coordinate-episode"]', episode, 'select')
    await setField('textarea[name="coordinate-evidence"]', evidence, 'textarea')
  }
  const acknowledge = async () => {
    const box = doc.querySelector('dialog input[type="checkbox"]') as unknown as HTMLInputElement
    assert.ok(box, 'Missing acknowledgement')
    await act(async () => box.click())
  }
  await act(async () => {
    reactRoot.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>,
    )
  })
  await settle(() => !!doc.querySelector('details.series-matching'), 'numbering panel')
  await act(async () => {
    const details = doc.querySelector('details.series-matching') as unknown as HTMLDetailsElement
    details.open = true
    details.dispatchEvent(new win.Event('toggle') as unknown as Event)
  })
  await settle(() => /Absolute numbers and air dates/.test(text()), 'coordinate section')
  const aliases = () => Number(store.one('SELECT COUNT(*) n FROM episode_coordinate_aliases')!.n)
  const changes = () => Number(store.one('SELECT COUNT(*) n FROM episode_coordinate_changes')!.n)
  const revision = () =>
    store.one('SELECT revision FROM series_sources WHERE id=?', sourceId)!.revision as string
  const cleanup = async () => {
    win.HTMLDialogElement.prototype.showModal = nativeShowModal
    await act(async () => reactRoot.unmount())
    client.clear()
    await win.happyDOM.abort()
    globalThis.fetch = savedFetch
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    for (const fn of cleanups.reverse()) await fn()
  }
  return {
    f,
    store,
    sourceId,
    doc,
    text,
    settle,
    button,
    click,
    fill,
    acknowledge,
    control,
    sent,
    aliases,
    changes,
    revision,
    cleanup,
  }
}

test(
  'typing and cancelling write nothing; confirming the exact review saves one future-only mapping',
  { timeout: 90000 },
  async () => {
    const ui = await mount()
    try {
      assert.match(ui.text(), /No absolute or air-date mappings for this source yet/)
      assert.equal(
        ui.button('Review mapping')!.disabled,
        true,
        'needs a value, episode and evidence',
      )
      const startRevision = ui.revision()
      const posts = () => ui.sent.filter((r) => r.method === 'POST').length
      const before = posts()
      await ui.fill('date', '2024-02-30', 'fc-s2e1')
      assert.match(ui.text(), /Enter a real calendar date/)
      assert.equal(ui.button('Review mapping')!.disabled, true)
      await ui.fill('absolute', '013', '')
      assert.equal(ui.button('Review mapping')!.disabled, true, 'no episode is pre-selected')
      await ui.fill('absolute', '013', 'fc-s2e1')
      assert.equal(posts(), before, 'typing sends nothing')
      await ui.click('Review mapping')
      await ui.settle(() => /Review source mapping/.test(ui.text()), 'review dialog')
      assert.equal(ui.doc.activeElement?.textContent?.trim(), 'Keep current mapping')
      const actions = Array.from(ui.doc.querySelectorAll('dialog .inbox-actions button')).map((b) =>
        b.textContent?.trim(),
      )
      assert.deepEqual(actions, ['Keep current mapping', 'Confirm mapping'])
      assert.equal(ui.button('Confirm mapping')!.disabled, true, 'needs acknowledgement')
      assert.match(ui.text(), /Fansub tracker · Absolute episode 13/)
      assert.match(ui.text(), /Now: Not mapped/)
      assert.match(ui.text(), /After: S2 E1 · Second season opener/)
      assert.match(ui.text(), /No existing file is moved/)
      assert.match(ui.text(), /Kept unchanged: every file and its episode/)
      assert.equal(ui.aliases(), 0, 'reviewing writes nothing')
      assert.equal(ui.revision(), startRevision)
      await ui.click('Keep current mapping')
      assert.equal(/Review source mapping/.test(ui.text()), false)
      assert.equal(ui.aliases(), 0)
      assert.equal(ui.revision(), startRevision)
      await ui.click('Review mapping')
      await ui.settle(() => /Review source mapping/.test(ui.text()), 'second review')
      await ui.acknowledge()
      await ui.click('Confirm mapping')
      await ui.settle(() => /Saved: Absolute episode 13 → S2 E1/.test(ui.text()), 'saved')
      assert.match(ui.text(), /existing files keep their episode/)
      await ui.settle(
        () => /Absolute episode 13Second season|Absolute episode 13S2 E1/.test(ui.text()),
        'mapping list',
      )
      assert.equal(ui.aliases(), 1)
      assert.equal(ui.changes(), 1)
      assert.notEqual(ui.revision(), startRevision)
      assert.equal(ui.text().includes(ui.f.root), false)
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'a lost reply is retried exactly once; stale, refused and profile-switched reviews save nothing',
  { timeout: 90000 },
  async () => {
    const ui = await mount()
    try {
      // Lost confirmation reply: honest unknown state, then an idempotent retry.
      await ui.fill('date', '2024-01-05', 'fc-s2e2')
      await ui.click('Review mapping')
      await ui.settle(() => /Review source mapping/.test(ui.text()), 'review')
      await ui.acknowledge()
      ui.control.loseNext = /\/confirm$/
      await ui.click('Confirm mapping')
      await ui.settle(
        () => /did not confirm whether the mapping was saved/.test(ui.text()),
        'unknown',
      )
      assert.equal(ui.changes(), 1, 'applied on the server')
      assert.equal(ui.button('Keep current mapping'), undefined, 'no fake rollback')
      assert.equal(ui.text().includes('Saved:'), false)
      await ui.click('Confirm this review again')
      await ui.settle(() => /This review was already confirmed/.test(ui.text()), 'replayed')
      assert.equal(ui.changes(), 1)
      const confirms = ui.sent.filter((r) => r.path.endsWith('/confirm'))
      assert.equal(new Set(confirms.map((r) => r.path)).size, 1, 'the same review both times')

      // A stale source revision: another change lands between review and confirm.
      await ui.fill('absolute', '20', 'fc-s2e1')
      await ui.click('Review mapping')
      await ui.settle(() => /Review source mapping/.test(ui.text()), 'stale review')
      // Another numbering edit of this source (legacy season/episode alias) after review.
      saveEpisodeAlias(ui.store, 'film-club', ui.f.pedro.id, {
        sourceId: ui.sourceId,
        season: 9,
        number: 9,
        episodeId: null,
        evidence: 'Unrelated reviewed legacy coordinate.',
      })
      await ui.acknowledge()
      await ui.click('Confirm mapping')
      await ui.settle(() => /numbering changed since this review/.test(ui.text()), 'stale refusal')
      assert.equal(/Review source mapping/.test(ui.text()), false)
      assert.equal(
        ui.store.one("SELECT COUNT(*) n FROM episode_coordinate_aliases WHERE coordinate='20'")!.n,
        0,
      )

      // A failed preview request changes nothing and says so.
      ui.control.failNext = /\/coordinates\/previews$/
      await ui.click('Review mapping')
      await ui.settle(
        () => /could not prepare the review. Nothing was changed/.test(ui.text()),
        'failed',
      )
      assert.equal(/Review source mapping/.test(ui.text()), false)

      // A profile switch on this device before confirmation refuses.
      await ui.settle(() => !ui.button('Review mapping')!.disabled, 'form ready')
      await ui.click('Review mapping')
      await ui.settle(() => /Review source mapping/.test(ui.text()), 'profile review')
      ui.store.run("UPDATE profiles SET disabled=0 WHERE id='sofia'")
      await selectProfile(ui.store, ui.f.device, 'sofia')
      const changes = ui.changes()
      await ui.acknowledge()
      await ui.click('Confirm mapping')
      await ui.settle(() => !/Review source mapping/.test(ui.text()), 'profile refusal')
      assert.equal(ui.changes(), changes)
      assert.equal(ui.text().includes('Saved:'), false)
    } finally {
      await ui.cleanup()
    }
  },
)
