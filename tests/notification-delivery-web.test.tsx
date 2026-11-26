/**
 * Web notification-delivery settings flow. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/notification-delivery-web.test.tsx
 * Every request goes through the production `handleRequest` route, so this
 * requires the parent wiring documented in docs/notification-delivery.md.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Window } from 'happy-dom'
import { act } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router'
import { Store, id, digest, type StoreOptions } from '../src/server/store.ts'
import { attachAccount, createAccount } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import { runNotificationDeliveryPass } from '../src/server/notification-delivery.ts'

const SECRET = 'fixture-web-shared-secret-0123456789'

async function mount(options: StoreOptions) {
  const store = new Store(':memory:', options)
  const account = await createAccount(
    store,
    `web-${id().slice(0, 6)}`,
    'public-fixture-pw',
    'Owner',
  )
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const win = new Window({ url: 'http://lantern.local/settings' })
  const previous = new Map<string, PropertyDescriptor | undefined>()
  for (const name of [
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
  ]) {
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
  const sent: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://lantern.local')
    if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
    sent.push(`${init?.method ?? 'GET'} ${url.pathname}`)
    const headers = new Headers(init?.headers)
    headers.set('Cookie', `lantern_device=${raw}`)
    headers.set('Origin', 'http://lantern.local')
    const { signal: _signal, ...rest } = init ?? {}
    return handleRequest(store, new Request(url.href, { ...rest, headers }))
  }) as typeof fetch
  const { createRoot } = await import('react-dom/client')
  const { NotificationDeliverySection } =
    await import('../src/components/notification-delivery.tsx')
  const { AppProvider } = await import('../src/lib/client.tsx')
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  })
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <AppProvider>
          <NotificationDeliverySection />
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
      if (Date.now() > end) assert.fail(`Did not reach ${what}: ${text()}`)
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })
    }
  }
  const button = (label: string | RegExp) =>
    Array.from(doc.querySelectorAll('button')).find((b) =>
      typeof label === 'string' ? b.textContent?.trim() === label : label.test(b.textContent ?? ''),
    ) as unknown as HTMLButtonElement | undefined
  const click = async (label: string | RegExp) => {
    const target = button(label)
    assert.ok(target, `Missing button ${label}: ${text()}`)
    await act(async () => target!.click())
  }
  await act(async () => {
    reactRoot.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>,
    )
  })
  const cleanup = async () => {
    await act(async () => reactRoot.unmount())
    client.clear()
    store.close()
    await win.happyDOM.abort()
    globalThis.fetch = savedFetch
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
  return { store, doc, text, settle, button, click, sent, cleanup }
}

test(
  'web settings opt in, send a test alert, show generic history and opt out',
  { timeout: 60000 },
  async () => {
    const received: string[] = []
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      received.push(Buffer.concat(chunks).toString())
      res.writeHead(204).end()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`
    const ui = await mount({
      demo: false,
      notificationWebhook: {
        enabled: true,
        url,
        secret: SECRET,
        label: 'Family alerts',
        allowLoopbackHttp: true,
        intervalMs: 3600000,
      },
    } as StoreOptions)
    try {
      await ui.settle(() => !!ui.button('Turn on alerts'), 'the opt-in control')
      assert.match(ui.text(), /Family alerts/)
      assert.match(ui.text(), /never include titles, names, messages or your profile/)
      await ui.click('Turn on alerts')
      await ui.settle(() => !!ui.button('Send test'), 'the opted-in state')
      assert.match(ui.text(), /Earlier notifications are not sent/)
      assert.match(ui.text(), /at-least-once/)
      await ui.click('Send test')
      await ui.settle(() => /1 waiting/.test(ui.text()), 'the queued test alert')
      // A second test while one waits is refused with an accessible error.
      await ui.click('Send test')
      await ui.settle(() => !!ui.doc.querySelector('[role=alert]'), 'the error message')
      assert.match(ui.doc.querySelector('[role=alert]')!.textContent ?? '', /already waiting/)
      await runNotificationDeliveryPass(ui.store)
      assert.equal(received.length, 1)
      await ui.click('Turn off')
      await ui.settle(() => !!ui.button('Turn on alerts'), 'the opted-out state')
      assert.match(ui.text(), /Test alert · Delivered/)
      assert.match(ui.text(), /1 delivered/)
      for (const value of [url, '127.0.0.1', SECRET])
        assert.equal(ui.text().includes(value), false, `UI leaked ${value}`)
      assert.ok(ui.sent.includes('POST /api/notification-delivery/opt-in'))
      assert.ok(ui.sent.includes('POST /api/notification-delivery/opt-out'))
    } finally {
      await ui.cleanup()
      server.closeAllConnections()
      await new Promise<void>((r) => server.close(() => r()))
    }
  },
)

test(
  'web settings show an unconfigured server truthfully with no actions',
  { timeout: 60000 },
  async () => {
    const ui = await mount({ demo: false })
    try {
      await ui.settle(() => /Not configured/.test(ui.text()), 'the unconfigured state')
      assert.match(ui.text(), /not set up on this server/)
      assert.equal(ui.button('Turn on alerts'), undefined)
      assert.equal(ui.button('Send test'), undefined)
    } finally {
      await ui.cleanup()
    }
  },
)
