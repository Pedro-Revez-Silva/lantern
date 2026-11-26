/**
 * Web file-binding correction panel. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/file-bindings-web.test.tsx
 * Real AppProvider and component; every request goes through the production
 * `handleRequest` against real SQLite and synthetic media in the fixture's own
 * library roots. Assertions compare small strings and numbers only.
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
import { bindingFixture, corrections } from './helpers/file-bindings.ts'

const GLOBALS = [
  'window',
  'document',
  'navigator',
  'location',
  'history',
  'HTMLElement',
  'HTMLDialogElement',
  'HTMLInputElement',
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

async function mount(pick: 'alpha' | 'gamma1') {
  const cleanups: (() => unknown)[] = []
  const f = await bindingFixture({
    after: (fn: () => unknown) => cleanups.push(fn),
  } as unknown as TestContext)
  const titleId = f.files[pick].title_id
  // The web app opens straight into the only available profile (no picker).
  f.store.run("UPDATE profiles SET disabled=1 WHERE id IN ('deputy','limited')")
  f.store.run('DELETE FROM account_sessions WHERE account_id<>?', f.account)
  f.store.run('DELETE FROM device_accounts WHERE account_id<>?', f.account)
  const win = new Window({ url: `http://lantern.local/title/${titleId}` })
  const nativeShowModal = win.HTMLDialogElement.prototype.showModal
  // Model Chromium's opening focus, which happens after React's autoFocus mount handling.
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
    failNext: null as RegExp | null,
    hold: null as { pattern: RegExp; gate: Promise<void> } | null,
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://lantern.local')
    if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
    const method = init?.method ?? 'GET'
    sent.push({ method, path: url.pathname })
    if (control.failNext?.test(url.pathname) && method === 'GET') {
      control.failNext = null
      throw new TypeError('Failed to fetch')
    }
    const headers = new Headers(init?.headers)
    headers.set('Cookie', `lantern_device=${f.raw}`)
    headers.set('Origin', 'http://lantern.local')
    const { signal: _signal, ...rest } = init ?? {}
    const response = await handleRequest(f.state.store, new Request(url.href, { ...rest, headers }))
    if (control.hold?.pattern.test(url.pathname)) {
      const { gate } = control.hold
      control.hold = null
      await gate
    }
    if (control.loseNext?.test(url.pathname)) {
      // The server applied the request but the reply never arrived.
      control.loseNext = null
      throw new TypeError('Failed to fetch')
    }
    return response
  }) as typeof fetch
  const { createRoot } = await import('react-dom/client')
  const { FileBindingCorrection } = await import('../src/components/file-bindings.tsx')
  const { AppProvider } = await import('../src/lib/client.tsx')
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  })
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <AppProvider>
          <FileBindingCorrection titleId={titleId} />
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
  const button = (label: string | RegExp) =>
    Array.from(doc.querySelectorAll('button')).find((b) =>
      typeof label === 'string' ? b.textContent?.trim() === label : label.test(b.textContent ?? ''),
    ) as unknown as HTMLButtonElement | undefined
  const inDialog = (label: string) =>
    Array.from(doc.querySelectorAll('dialog button')).find(
      (b) => b.textContent?.trim() === label,
    ) as unknown as HTMLButtonElement | undefined
  const click = async (label: string | RegExp) => {
    const target = button(label)
    assert.ok(target, `Missing button ${label}`)
    await act(async () => target!.click())
  }
  const type = async (name: string, value: string) => {
    const input = doc.querySelector(`input[name="${name}"]`) as unknown as HTMLInputElement
    const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(input, value)
      input.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event)
    })
  }
  const radio = (value: string) =>
    doc.querySelector(
      `input[name="file-binding-episode"][value="${value}"]`,
    ) as unknown as HTMLInputElement | null
  await act(async () => {
    reactRoot.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>,
    )
  })
  let unmounted = false
  const unmount = async () => {
    if (unmounted) return
    unmounted = true
    await act(async () => reactRoot.unmount())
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
  /** Source file → existing title search → exact known episode → review dialog. */
  const reviewTo = async (episodeId: string) => {
    await settle(() => !!button('Correct item'), 'file list')
    await click('Correct item')
    await type('file-binding-search', 'Del')
    await click('Search catalogue')
    await settle(() => !!button(/^Choose Delta/), 'search results')
    await click(/^Choose Delta/)
    await settle(() => !!radio(episodeId), 'known episodes')
    assert.equal(
      doc.querySelectorAll('input[name="file-binding-episode"]:checked').length,
      0,
      'no episode is pre-selected',
    )
    assert.equal(button('Review correction')!.disabled, true, 'an exact episode is required')
    await act(async () => radio(episodeId)!.click())
    await click('Review correction')
    await settle(() => /Review file correction/.test(text()), 'review dialog')
  }
  const acknowledge = async () => {
    const box = doc.querySelector('dialog input[type="checkbox"]') as unknown as HTMLInputElement
    assert.ok(box, 'Missing acknowledgement')
    await act(async () => box.click())
  }
  const escape = async () =>
    act(async () => {
      const dialog = doc.querySelector('dialog') as unknown as HTMLDialogElement
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
      ;(doc.querySelector('[aria-label="Close dialog"]') as unknown as HTMLButtonElement)?.click()
    })
  return {
    f,
    doc,
    text,
    settle,
    button,
    inDialog,
    click,
    control,
    sent,
    reviewTo,
    acknowledge,
    escape,
    unmount,
    cleanup,
  }
}

test(
  'film → episode correction survives a lost reply, retries the exact review and shows the corrected item honestly',
  { timeout: 90000 },
  async () => {
    const ui = await mount('alpha')
    try {
      ui.f.store.run(
        'INSERT INTO interests(id,profile_id,title_id) VALUES (?,?,?)',
        'ui-source-request',
        ui.f.ownerId,
        ui.f.files.alpha.title_id,
      )
      await ui.settle(() => /Correct a file’s catalogue item/.test(ui.text()), 'panel')
      await ui.reviewTo('delta-2')
      assert.equal(ui.doc.activeElement?.textContent?.trim(), 'Keep current binding')
      const actions = Array.from(ui.doc.querySelectorAll('dialog .inbox-actions button')).map((b) =>
        b.textContent?.trim(),
      )
      assert.deepEqual(actions, ['Keep current binding', 'Confirm correction'])
      assert.equal(ui.button('Confirm correction')!.disabled, true, 'needs acknowledgement')
      assert.match(ui.text(), /After: Delta · S1 · E2 — Departure/)
      assert.match(ui.text(), /it becomes unavailable/)
      assert.match(ui.text(), /this file becomes its default version/)
      assert.match(ui.text(), /never copied to the\s+corrected one/)
      assert.match(ui.text(), /If acquisition automation is enabled/)
      assert.match(ui.text(), /replacement media/)
      assert.equal(corrections(ui.f.state.store), 0, 'reviewing writes nothing')
      assert.equal(ui.text().includes(ui.f.root), false)
      assert.equal(/\.mp4/i.test(ui.text()), false)
      await ui.acknowledge()
      ui.control.loseNext = /\/confirm$/
      await ui.click('Confirm correction')
      await ui.settle(() => /did not confirm whether the correction/.test(ui.text()), 'unknown')
      // Applied on the server, but the UI claims nothing and offers no fake rollback.
      assert.equal(corrections(ui.f.state.store), 1)
      assert.equal(ui.inDialog('Keep current binding'), undefined)
      assert.equal(ui.text().includes('Correction saved'), false)
      await ui.escape()
      assert.ok(ui.button('Confirm this review again'), 'Escape keeps the unknown outcome')
      await ui.click('Confirm this review again')
      await ui.settle(() => /had already been confirmed/.test(ui.text()), 'replayed receipt')
      assert.match(ui.text(), /now shown as Delta · S1 · E2 — Departure/)
      assert.match(ui.text(), /no longer appears on this title/)
      assert.ok(
        Array.from(ui.doc.querySelectorAll('a')).some((a) => a.textContent === 'Open Delta'),
        'link to the corrected title',
      )
      await ui.settle(() => /No files are bound to this title/.test(ui.text()), 'refreshed list')
      assert.equal(corrections(ui.f.state.store), 1)
      const confirms = ui.sent.filter((r) => r.path.endsWith('/confirm'))
      assert.equal(confirms.length, 2)
      assert.equal(new Set(confirms.map((r) => r.path)).size, 1, 'the same review id both times')
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'a failed reload keeps the unknown outcome; a refused retry closes the review without claiming success',
  { timeout: 90000 },
  async () => {
    const ui = await mount('gamma1')
    try {
      await ui.reviewTo('delta-1')
      // "Keep current binding" before confirming sends nothing.
      await act(async () => ui.inDialog('Keep current binding')!.click())
      assert.equal(/Review file correction/.test(ui.text()), false)
      await ui.click('Review correction')
      await ui.settle(() => /Review file correction/.test(ui.text()), 'second review')
      await ui.acknowledge()
      ui.control.loseNext = /\/confirm$/
      await ui.click('Confirm correction')
      await ui.settle(() => /did not confirm whether the correction/.test(ui.text()), 'unknown')
      ui.control.failNext = /\/manage\/file-bindings\/titles\//
      await ui.click('Reload file bindings')
      await ui.settle(() => /could not reload the files/.test(ui.text()), 'failed reload')
      assert.ok(ui.button('Confirm this review again'), 'still unknown after a failed reload')
      ui.f.state.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', ui.f.account)
      await ui.click('Confirm this review again')
      await ui.settle(() => !/Review file correction/.test(ui.text()), 'refused retry')
      assert.equal(ui.text().includes('Correction saved'), false)
      assert.equal(ui.text().includes('already been confirmed'), false)
      assert.equal(corrections(ui.f.state.store), 1)
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'a late confirmation answer after leaving the page is discarded',
  { timeout: 90000 },
  async () => {
    const ui = await mount('alpha')
    try {
      await ui.reviewTo('delta-1')
      await ui.acknowledge()
      let release!: () => void
      ui.control.hold = { pattern: /\/confirm$/, gate: new Promise<void>((r) => (release = r)) }
      await ui.click('Confirm correction')
      assert.equal(ui.button('Confirming…')!.disabled, true, 'busy guard')
      await ui.unmount()
      release()
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(ui.doc.body.textContent?.includes('Correction saved'), false)
      assert.equal(corrections(ui.f.state.store), 1)
    } finally {
      await ui.cleanup()
    }
  },
)
