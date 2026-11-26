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
import { ORIGINAL, SENTINEL, setupFixture } from './helpers/arr-setup-fixture.ts'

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

type F = Awaited<ReturnType<typeof setupFixture>>

async function mount(before: (f: F) => Promise<void> = async () => {}) {
  const cleanups: (() => unknown)[] = []
  const f = await setupFixture({
    after: (fn: () => unknown) => cleanups.push(fn),
  } as unknown as TestContext)
  await before(f)
  const win = new Window({ url: 'http://lantern.local/settings' })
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
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://lantern.local')
    if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
    sent.push({ method: init?.method ?? 'GET', path: url.pathname })
    const headers = new Headers(init?.headers)
    headers.set('Cookie', `lantern_device=${f.ownerRaw}`)
    headers.set('Origin', 'http://lantern.local')
    const { signal: _signal, ...rest } = init ?? {}
    return handleRequest(f.store, new Request(url.href, { ...rest, headers }))
  }) as typeof fetch
  const { createRoot } = await import('react-dom/client')
  const { ArrSetupSection } = await import('../src/components/arr-setup.tsx')
  const { AppProvider } = await import('../src/lib/client.tsx')
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  })
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <AppProvider>
          <ArrSetupSection />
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
    const end = Date.now() + 20000
    while (!check()) {
      if (Date.now() > end) assert.fail(`Did not reach ${what}: ${text().slice(0, 800)}`)
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })
    }
  }
  const button = (label: string) =>
    Array.from(doc.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === label,
    ) as unknown as HTMLButtonElement | undefined
  const click = async (label: string) => {
    const target = button(label)
    assert.ok(target, `Missing button ${label}`)
    assert.equal(target!.disabled, false, `Disabled button ${label}`)
    await act(async () => target!.click())
  }
  const choose = async (label: string, value: string) => {
    const select = Array.from(doc.querySelectorAll('label'))
      .find((l) => l.textContent?.trim().startsWith(label))
      ?.querySelector('select') as unknown as HTMLSelectElement
    assert.ok(select, `Missing select ${label}`)
    await act(async () => {
      select.value = value
      select.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event)
    })
  }
  await act(async () =>
    reactRoot.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>,
    ),
  )
  const cleanup = async () => {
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
  const checkbox = () =>
    doc.querySelector('.arr-setup-review input[type="checkbox"]') as unknown as
      HTMLInputElement | undefined
  return { f, doc, text, settle, button, click, choose, checkbox, sent, cleanup }
}

const routeProfile = (f: F) =>
  JSON.parse(f.store.one("SELECT translation FROM arr_routes WHERE kind='movie'")!.translation)
    .qualityProfileId

test(
  'the Radarr and Sonarr section reads Seerr, links, shows why Seerr’s default is refused and enables only a reviewed choice after acknowledgement',
  { timeout: 120000 },
  async () => {
    const ui = await mount()
    try {
      await ui.settle(() => !!ui.button('Read Seerr’s setup'), 'the setup section')
      assert.match(ui.text(), /Films through Radarr.*Off\. Lantern acquires these itself\./)
      assert.equal(
        ui.doc.querySelectorAll('input[type="text"],input[type="url"],input[type="password"]')
          .length,
        0,
      )
      await ui.click('Read Seerr’s setup')
      await ui.settle(
        () => /Radarr · Household Radarr \(default\)/.test(ui.text()),
        'the Seerr server',
      )
      await ui.choose('Same Radarr as target', 'radarr')
      await ui.click('Link')
      await ui.settle(() => /Linked to “radarr”/.test(ui.text()), 'the link')
      await ui.click('Check Seerr’s defaults')
      await ui.settle(() => /cannot be reused as they are/.test(ui.text()), 'the refused defaults')
      assert.match(ui.text(), /allows upgrades/)
      assert.match(ui.text(), /Quality profile “Any upgrades”: not proven/)
      assert.match(
        ui.text(),
        /Quality profile “Original required”: eligible with the rest of this proposal/,
      )
      assert.equal(ui.button('Enable this route'), undefined)
      await ui.choose('Quality profile', '3')
      await ui.click('Check this choice')
      await ui.settle(() => !!ui.button('Enable this route'), 'a reviewable choice')
      assert.equal(ui.button('Enable this route')!.disabled, true)
      await act(async () => ui.checkbox()!.click())
      await ui.click('Enable this route')
      await ui.settle(() => /Enabled to “radarr”/.test(ui.text()), 'the enabled route')
      assert.equal(ui.text().includes(SENTINEL), false)
      await ui.click('Turn off')
      await ui.settle(() => !/Enabled to “radarr”/.test(ui.text()), 'the route turned off')
      assert.deepEqual(
        ui.f.radarr.calls.filter((c) => !c.startsWith('GET ')),
        [],
      )
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'checking a different choice replaces the review, clears the acknowledgement and shows the new values until it is acknowledged again',
  { timeout: 120000 },
  async () => {
    const ui = await mount()
    try {
      await ui.settle(() => !!ui.button('Read Seerr’s setup'), 'the setup section')
      await ui.click('Read Seerr’s setup')
      await ui.settle(() => !!ui.button('Link'), 'the Seerr server')
      await ui.choose('Same Radarr as target', 'radarr')
      await ui.click('Link')
      await ui.settle(() => !!ui.button('Check Seerr’s defaults'), 'the link')
      await ui.click('Check Seerr’s defaults')
      await ui.settle(() => !!ui.button('Check this choice'), 'the refused defaults')
      await ui.choose('Quality profile', '3')
      await ui.click('Check this choice')
      await ui.settle(() => !!ui.button('Enable this route'), 'the first reviewable choice')
      assert.match(ui.text(), /with quality profile “Original required” and folder/)
      await act(async () => ui.checkbox()!.click())
      assert.equal(ui.checkbox()!.checked, true)
      assert.equal(ui.button('Enable this route')!.disabled, false)
      await ui.choose('Quality profile', '1')
      await ui.click('Check this choice')
      await ui.settle(
        () => /with quality profile “HD-1080p” and folder/.test(ui.text()),
        'the second reviewable choice',
      )
      assert.equal(ui.checkbox()!.checked, false, 'acknowledgement cleared by the new review')
      assert.equal(ui.button('Enable this route')!.disabled, true)
      assert.equal(
        (ui.doc.querySelector('.arr-setup-review select') as unknown as HTMLSelectElement).value,
        '1',
      )
      assert.deepEqual(
        ui.f.store
          .all('SELECT state FROM arr_setup_reviews ORDER BY created_at,rowid')
          .map((r) => r.state),
        ['refused', 'stale', 'pending'],
      )
      await act(async () => ui.checkbox()!.click())
      await ui.click('Enable this route')
      await ui.settle(() => /Enabled to “radarr”/.test(ui.text()), 'the enabled route')
      assert.equal(routeProfile(ui.f), 1)
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'with the Seerr import removed the section shows the stored setup as stored, disables every source action and still turns off the route',
  { timeout: 120000 },
  async () => {
    const ui = await mount(async (f) => {
      await f.refresh()
      await f.link()
      const review = (
        await f.review({ qualityProfileId: 3, rootFolderPath: f.films, tags: [1], audio: ORIGINAL })
      ).body.review
      await f.confirm(review)
      f.store.close()
      f.reopen(undefined, { seerrMigration: undefined })
    })
    try {
      await ui.settle(
        () => /Stored setup from Seerr \(not connected\)/.test(ui.text()),
        'the stored setup',
      )
      assert.match(ui.text(), /Seerr is not connected/)
      assert.match(ui.text(), /Radarr · Household Radarr \(default\)/)
      assert.match(ui.text(), /Linked to “radarr”/)
      assert.match(ui.text(), /This route was enabled from this review\./)
      assert.match(ui.text(), /Enabled to “radarr”/)
      assert.equal(ui.button('Read Seerr’s setup'), undefined)
      assert.equal(ui.button('Read again'), undefined)
      for (const label of ['Check Seerr’s defaults', 'Unlink', 'Check this choice'])
        assert.equal(ui.button(label)!.disabled, true, label)
      for (const select of Array.from(ui.doc.querySelectorAll('.arr-setup-review select')))
        assert.equal((select as unknown as HTMLSelectElement).disabled, true)
      const seerrReads = ui.f.seerrLog.length
      await ui.click('Turn off')
      await ui.settle(() => !/Enabled to “radarr”/.test(ui.text()), 'the route turned off')
      assert.equal(ui.f.seerrLog.length, seerrReads)
      assert.deepEqual(
        ui.sent.filter((r) => r.method !== 'GET').map((r) => r.path),
        ['/api/manage/arr/routes/movie/standard/disable'],
      )
      assert.equal(ui.text().includes(SENTINEL), false)
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'checking Seerr’s defaults again after enabling a route says nothing was enabled and leaves the route enabled',
  { timeout: 120000 },
  async () => {
    const ui = await mount(async (f) => {
      await f.refresh()
      await f.link()
      const review = (
        await f.review({ qualityProfileId: 3, rootFolderPath: f.films, tags: [1], audio: ORIGINAL })
      ).body.review
      await f.confirm(review)
    })
    try {
      await ui.settle(() => /Enabled to “radarr”/.test(ui.text()), 'the enabled route')
      await ui.click('Check Seerr’s defaults')
      await ui.settle(() => /cannot be reused as they are/.test(ui.text()), 'the refused defaults')
      assert.equal(
        /The route stays off/.test(ui.text()),
        false,
        'refused recheck must not say an enabled route is off',
      )
      assert.match(
        ui.text(),
        /Nothing was enabled from this check, and the route status above is unchanged\./,
      )
      assert.match(ui.text(), /Enabled to “radarr”/)
      assert.equal(ui.f.store.one("SELECT COUNT(*) n FROM arr_routes WHERE kind='movie'")!.n, 1)
    } finally {
      await ui.cleanup()
    }
  },
)
