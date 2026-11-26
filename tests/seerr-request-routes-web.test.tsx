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
import { seerrFixture } from './helpers/seerr-migration.ts'
import {
  RECORDED,
  allowedAt,
  duneTitle,
  importAll,
  interestOf,
  route,
  type Fixture,
} from './helpers/seerr-request-routes.ts'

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

type ButtonRoot = {
  querySelectorAll(selectors: 'button'): ArrayLike<{ textContent: string | null }>
}

const ROUTE_LABEL = 'Look for it with Lantern’s own settings, not the Seerr details above'
const CHANGED = 'Seerr’s route details for this request changed. Review them again.'

async function mount(before: (f: Fixture) => Promise<void>) {
  const cleanups: (() => unknown)[] = []
  const f = await seerrFixture({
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
  const { SeerrMigrationSection } = await import('../src/components/seerr-migration.tsx')
  const { AppProvider } = await import('../src/lib/client.tsx')
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  })
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <AppProvider>
          <SeerrMigrationSection />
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
  const line = (sourceRequestId: string) =>
    Array.from(doc.querySelectorAll('li')).find((li) =>
      li.textContent?.includes(`Seerr request #${sourceRequestId} `),
    ) as unknown as HTMLElement | undefined
  const control = (sourceRequestId: string, label: string) =>
    Array.from(line(sourceRequestId)?.querySelectorAll('label') ?? [])
      .find((l) => l.textContent?.trim() === label)
      ?.querySelector('input') as unknown as HTMLInputElement | undefined
  const button = (root: ButtonRoot | undefined, label: string) =>
    Array.from(root?.querySelectorAll('button') ?? []).find(
      (b) => b.textContent?.trim() === label,
    ) as unknown as HTMLButtonElement | undefined
  const click = async (target: HTMLButtonElement | HTMLInputElement | undefined, label: string) => {
    assert.ok(target, `Missing button ${label}`)
    assert.equal(target!.disabled, false, `Disabled button ${label}`)
    await act(async () => target!.click())
  }
  const holdReads = () => sent.filter((r) => r.method === 'GET' && r.path.endsWith('/holds')).length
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
  return { f, doc, text, settle, line, control, button, click, holdReads, cleanup }
}

test(
  'the route acknowledgement unticks when the hold’s Seerr details change, and a refused allow refreshes the list',
  { timeout: 120000 },
  async () => {
    const ui = await mount(async (f) => {
      f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.member)
      route(f, 15, RECORDED)
      await importAll(f)
    })
    try {
      await ui.settle(() => !!ui.button(ui.doc.body, 'Show'), 'the held requests')
      await ui.click(ui.button(ui.doc.body, 'Show'), 'Show')
      await ui.settle(() => !!ui.control('15', ROUTE_LABEL), 'the route acknowledgement')
      const allowButton = () => ui.button(ui.line('15'), 'Allow Lantern to look for it')
      assert.equal(allowButton()!.disabled, true)
      await act(async () => ui.control('15', ROUTE_LABEL)!.click())
      assert.equal(ui.control('15', ROUTE_LABEL)!.checked, true)
      ui.f.store.run(
        "UPDATE seerr_request_imports SET source_updated_at='2025-03-03T10:00:00.000Z' WHERE source_request_id='15'",
      )
      const readsBefore = ui.holdReads()
      await ui.click(allowButton(), 'Allow Lantern to look for it')
      await ui.settle(() => ui.text().includes(CHANGED), 'the changed refusal')
      await ui.settle(() => ui.holdReads() > readsBefore, 'the refreshed held list')
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50))
      })
      assert.equal(
        ui.control('15', ROUTE_LABEL)!.checked,
        false,
        'the route acknowledgement must untick when the hold’s digest changes',
      )
      const dune = interestOf(ui.f, ui.f.sofia, duneTitle(ui.f))
      assert.equal(allowedAt(ui.f, dune.id), null)
      await act(async () => ui.control('15', ROUTE_LABEL)!.click())
      await ui.click(allowButton(), 'Allow Lantern to look for it')
      await ui.settle(() => !ui.line('15'), 'the released hold')
      assert.notEqual(allowedAt(ui.f, dune.id), null)
    } finally {
      await ui.cleanup()
    }
  },
)
