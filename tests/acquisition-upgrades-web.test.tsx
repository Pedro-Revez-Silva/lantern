/**
 * Web upgrade panel. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/acquisition-upgrades-web.test.tsx
 * Real AppProvider and component; every request goes through the production
 * `handleRequest` against on-disk SQLite, generated media and the loopback
 * Prowlarr/qBittorrent fixture. happy-dom only; not a real-browser claim.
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
import { upgradeFixture, work } from './helpers/acquisition-upgrades.ts'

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

async function mount() {
  const cleanups: (() => unknown)[] = []
  const f = await upgradeFixture({
    after: (fn: () => unknown) => cleanups.push(fn),
  } as unknown as TestContext)
  const old = await f.film('film', 'Panel Fixture', 2026)
  f.offer('Panel Fixture 2026 English 1080p')
  const win = new Window({ url: 'http://lantern.local/title/film' })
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
  const control = {
    loseNext: null as RegExp | null,
    hold: null as { pattern: RegExp; gate: Promise<void> } | null,
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://lantern.local')
    if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
    const method = init?.method ?? 'GET'
    sent.push({ method, path: url.pathname })
    const headers = new Headers(init?.headers)
    headers.set('Cookie', `lantern_device=${f.raw}`)
    headers.set('Origin', 'http://lantern.local')
    const { signal: _signal, ...rest } = init ?? {}
    const response = await handleRequest(f.store, new Request(url.href, { ...rest, headers }))
    if (control.hold?.pattern.test(url.pathname)) {
      const { gate } = control.hold
      control.hold = null
      await gate
    }
    if (control.loseNext?.test(url.pathname) && method === 'POST') {
      // Applied on the server; the reply never arrived.
      control.loseNext = null
      throw new TypeError('Failed to fetch')
    }
    return response
  }) as typeof fetch
  const { createRoot } = await import('react-dom/client')
  const { AcquisitionUpgrades } = await import('../src/components/acquisition-upgrades.tsx')
  const { AppProvider } = await import('../src/lib/client.tsx')
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  })
  const title = { id: 'film', kind: 'movie' } as never
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <AppProvider>
          <AcquisitionUpgrades title={title} />
        </AppProvider>
      ),
    }),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  const container = win.document.createElement('div')
  win.document.body.appendChild(container)
  let reactRoot = createRoot(container as unknown as HTMLElement)
  const doc = win.document
  const text = () => doc.body.textContent ?? ''
  const settle = async (check: () => boolean, what: string) => {
    const end = Date.now() + 20000
    while (!check()) {
      if (Date.now() > end) assert.fail(`Did not reach ${what}: ${text().slice(0, 600)}`)
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })
    }
  }
  const button = (label: string | RegExp) =>
    Array.from(doc.querySelectorAll('button')).find((b) =>
      typeof label === 'string' ? b.textContent?.trim() === label : label.test(b.textContent ?? ''),
    ) as unknown as HTMLButtonElement | undefined
  const inDialog = (label: string) =>
    Array.from(doc.querySelectorAll('dialog button')).find(
      (b) => b.textContent?.trim() === label,
    ) as unknown as HTMLButtonElement | undefined
  const click = async (label: string | RegExp, scope: 'page' | 'dialog' = 'page') => {
    const target = scope === 'dialog' ? inDialog(String(label)) : button(label)
    assert.ok(target, `Missing button ${label}`)
    assert.equal(target!.disabled, false, `Disabled button ${label}`)
    await act(async () => target!.click())
  }
  const choose = async (label: string, value: string) => {
    const select = Array.from(doc.querySelectorAll('label'))
      .find((l) => l.textContent?.startsWith(label))
      ?.querySelector('select') as unknown as HTMLSelectElement
    assert.ok(select, `Missing select ${label}`)
    await act(async () => {
      select.value = value
      select.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event)
    })
  }
  let unmounted = false
  const render = async () =>
    act(async () => {
      // Returning to the page: a brand-new React tree, as after navigation.
      if (unmounted) {
        reactRoot = createRoot(container as unknown as HTMLElement)
        unmounted = false
      }
      reactRoot.render(
        <QueryClientProvider client={client}>
          <RouterProvider router={router as never} />
        </QueryClientProvider>,
      )
    })
  await render()
  const unmount = async () => {
    if (unmounted) return
    unmounted = true
    await act(async () => reactRoot.unmount())
  }
  const escape = async () =>
    act(async () => {
      const dialog = doc.querySelector('dialog') as unknown as HTMLDialogElement
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
      ;(doc.querySelector('[aria-label="Close dialog"]') as unknown as HTMLButtonElement)?.click()
    })
  const acknowledge = async () => {
    const box = doc.querySelector('dialog input[type="checkbox"]') as unknown as HTMLInputElement
    assert.ok(box)
    await act(async () => box.click())
  }
  const cleanup = async () => {
    win.HTMLDialogElement.prototype.showModal = nativeShowModal
    await unmount()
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
    old,
    doc,
    text,
    settle,
    button,
    inDialog,
    click,
    choose,
    control,
    sent,
    unmount,
    escape,
    acknowledge,
    cleanup,
    client,
    render,
  }
}

test(
  'review shows probed before/after facts, Keep current first, and an unknown confirmation retries the exact review',
  { timeout: 120000 },
  async () => {
    const ui = await mount()
    try {
      await ui.settle(() => !!ui.button('Plan upgrade'), 'status')
      assert.match(ui.text(), /Now: Version 1 · 720p/)
      assert.match(ui.text(), /Acquisition automation is off/)
      await ui.click('Plan upgrade')
      const actions = Array.from(ui.doc.querySelectorAll('form .inbox-actions button')).map((b) =>
        b.textContent?.trim(),
      )
      assert.deepEqual(actions, ['Keep current', 'Review upgrade'])
      await ui.choose('Minimum resolution', '2160')
      // A lost review reply keeps the draft; nothing was confirmed.
      ui.control.loseNext = /\/reviews$/
      await ui.click('Review upgrade')
      await ui.settle(() => /could not prepare the review/.test(ui.text()), 'lost review reply')
      const min = Array.from(ui.doc.querySelectorAll('label'))
        .find((l) => l.textContent?.startsWith('Minimum resolution'))!
        .querySelector('select') as unknown as HTMLSelectElement
      assert.equal(min.value, '2160', 'the draft survives')
      await ui.choose('Minimum resolution', '1080')
      await ui.click('Review upgrade')
      await ui.settle(() => /Review automatic upgrade/.test(ui.text()), 'review dialog')
      assert.equal(ui.doc.activeElement?.textContent?.trim(), 'Keep current')
      const dialogActions = Array.from(ui.doc.querySelectorAll('dialog .inbox-actions button')).map(
        (b) => b.textContent?.trim(),
      )
      assert.deepEqual(dialogActions, ['Keep current', 'Confirm upgrade policy'])
      assert.match(ui.text(), /720p \(1280×720\)/)
      assert.match(ui.text(), /1080p or higher, above 720p/)
      assert.match(ui.text(), /Not reviewed \(unknown\)/)
      assert.match(ui.text(), /current cut is unknown and stays unknown/)
      assert.match(ui.text(), /Nothing is deleted, moved, renamed or removed from the downloader/)
      assert.equal(ui.text().includes(ui.old.path), false)
      assert.equal(ui.button('Confirm upgrade policy')!.disabled, true, 'needs acknowledgement')
      assert.equal(ui.f.store.one('SELECT COUNT(*) n FROM acquisition_upgrade_policies')!.n, 0)
      await ui.acknowledge()
      ui.control.loseNext = /\/confirm$/
      await ui.click('Confirm upgrade policy')
      await ui.settle(
        () => /did not confirm whether this upgrade policy was saved/.test(ui.text()),
        'unknown',
      )
      assert.equal(ui.f.store.one('SELECT COUNT(*) n FROM acquisition_upgrade_policies')!.n, 1)
      await ui.escape()
      assert.ok(ui.button('Confirm this same review again'), 'Escape/X keep the unknown outcome')
      assert.equal(ui.inDialog('Keep current')!.disabled, true)
      await ui.click('Confirm this same review again')
      await ui.settle(() => /already been confirmed/.test(ui.text()), 'replayed')
      const confirms = ui.sent.filter((r) => r.path.endsWith('/confirm'))
      assert.equal(confirms.length, 2)
      assert.equal(new Set(confirms.map((r) => r.path)).size, 1)
      assert.equal(ui.f.store.one('SELECT COUNT(*) n FROM acquisition_upgrade_events')!.n, 1)
      await ui.settle(() => /Upgrade policy: Active/.test(ui.text()), 'active policy')
      // The real worker completes the upgrade; the panel reports it truthfully.
      ui.f.enableAutomation()
      await work(ui.f.store, 2)
      await ui.f.finish(ui.f.state.torrents[0], {
        size: '1920x1080',
        color: 'blue',
        frequency: 880,
      })
      await work(ui.f.store, 3)
      await act(async () => {
        await ui.client.invalidateQueries({ queryKey: ['acquisition-upgrades'] })
      })
      await ui.settle(() => /is the default for new\s+starts/.test(ui.text()), 'promotion receipt')
      assert.match(ui.text(), /Upgrade policy: Completed/)
      assert.match(ui.text(), /Checked bytes: 1080p \(1920×1080\) · SDR/)
      assert.equal(ui.button('Pause'), undefined)
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'Keep current sends no confirmation, and a late answer after leaving is discarded without replay on return',
  { timeout: 120000 },
  async () => {
    const ui = await mount()
    try {
      await ui.settle(() => !!ui.button('Plan upgrade'), 'status')
      await ui.click('Plan upgrade')
      await ui.click('Review upgrade')
      await ui.settle(() => /Review automatic upgrade/.test(ui.text()), 'review dialog')
      assert.equal(
        ui.button('Keep current')!.disabled,
        true,
        'the draft form waits behind the review',
      )
      await ui.click('Keep current', 'dialog')
      await ui.settle(() => !/Review automatic upgrade/.test(ui.text()), 'closed')
      await ui.settle(() => ui.sent.some((r) => r.path.endsWith('/cancel')), 'cancel sent')
      assert.equal(ui.sent.filter((r) => r.path.endsWith('/confirm')).length, 0)
      await ui.click('Review upgrade')
      await ui.settle(() => /Review automatic upgrade/.test(ui.text()), 'second review')
      await ui.acknowledge()
      let release!: () => void
      ui.control.hold = { pattern: /\/confirm$/, gate: new Promise<void>((r) => (release = r)) }
      await ui.click('Confirm upgrade policy')
      await ui.settle(() => /Confirming…/.test(ui.text()), 'pending')
      // A pending confirmation cannot be dismissed.
      await ui.escape()
      assert.match(ui.text(), /Review automatic upgrade/)
      await ui.unmount()
      release()
      await act(async () => {
        await new Promise((r) => setTimeout(r, 100))
      })
      assert.equal(ui.f.store.one('SELECT COUNT(*) n FROM acquisition_upgrade_policies')!.n, 1)
      const confirms = ui.sent.filter((r) => r.path.endsWith('/confirm')).length
      // Returning to the page renders the stored state and replays nothing.
      await ui.render()
      await ui.settle(() => /Upgrade policy: Active/.test(ui.text()), 'stored state')
      assert.equal(ui.sent.filter((r) => r.path.endsWith('/confirm')).length, confirms)
      assert.equal(ui.text().includes('Upgrade policy confirmed'), false)
    } finally {
      await ui.cleanup()
    }
  },
)
