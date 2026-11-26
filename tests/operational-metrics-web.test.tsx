/**
 * Runtime metrics inside Server status. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/operational-metrics-web.test.tsx
 * Requests go through the production `handleRequest` with a real AppProvider;
 * only explicit failure/hold controls sit in the fetch shim. Small strings only.
 */
import { test } from 'node:test'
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
import { Store, id, digest } from '../src/server/store.ts'
import { attachAccount, createAccount, profiles } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import { observeAttempt, startOperationalMetrics } from '../src/server/operational-metrics.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import type { useApp } from '../src/lib/client.tsx'
import { manualClock } from './helpers/operational-metrics.ts'

const DAY = 86400000
const GLOBALS = [
  'window',
  'document',
  'navigator',
  'location',
  'history',
  'HTMLElement',
  'HTMLInputElement',
  'SVGElement',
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
const METRICS = '/api/manage/metrics'

async function mount(options: { observe?: boolean; child?: boolean } = {}) {
  const store = new Store(':memory:', { demo: false, iptvTuners: 2 })
  const account = await createAccount(store, `web-${id().slice(0, 6)}`, 'fixture-pw', 'Owner')
  if (options.child)
    store.run(
      "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('web-child',?,'Child','blue',6)",
      account,
    )
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + DAY)
  attachAccount(store, device, account)
  const admin = profiles(store, device).find((p) => p.isManager)!
  if (options.observe) {
    const clock = manualClock()
    const registry = startOperationalMetrics(store, { clock, timer: false })!
    clock.advance(30000)
    const a = observeAttempt(store, 'library', false)
    clock.advance(1500)
    a.end('waiting')
    const b = observeAttempt(store, 'acquire', false)
    clock.advance(250)
    b.end('retry')
    liveManager(store).claim(
      { channel: 'web-channel', source: 'web-source', profile: admin.id, device },
      () => {},
    )
    registry.sample()
  }
  const win = new Window({ url: 'http://lantern.local/manage' })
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
  const sent: string[] = []
  const control = {
    fail: null as RegExp | null,
    hold: null as { gate: Promise<void>; hit: boolean } | null,
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://lantern.local')
    if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
    sent.push(url.pathname)
    const headers = new Headers(init?.headers)
    headers.set('Cookie', `lantern_device=${raw}`)
    headers.set('Origin', 'http://lantern.local')
    const { signal: _signal, ...rest } = init ?? {}
    if (control.fail?.test(url.pathname))
      return Response.json({ error: 'Lantern could not complete this request.' }, { status: 500 })
    const response = await handleRequest(store, new Request(url.href, { ...rest, headers }))
    if (url.pathname === METRICS && control.hold) {
      const held = control.hold
      held.hit = true
      await held.gate
    }
    return response
  }) as typeof fetch
  const { createRoot } = await import('react-dom/client')
  const { ServerStatus } = await import('../src/components/server-status.tsx')
  const client = await import('../src/lib/client.tsx')
  const handle: { app: ReturnType<typeof useApp> | null } = { app: null }
  function Capture() {
    handle.app = client.useApp()
    return null
  }
  const queries = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  })
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <client.AppProvider>
          <Capture />
          <ServerStatus />
        </client.AppProvider>
      ),
    }),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  const container = win.document.createElement('div')
  win.document.body.appendChild(container)
  const reactRoot = createRoot(container as unknown as HTMLElement)
  const doc = win.document
  const text = () => doc.body.textContent ?? ''
  const metricsText = () =>
    doc.querySelector('[aria-labelledby="operational-metrics-heading"]')?.textContent ?? ''
  const settle = async (check: () => boolean, what: string, ms = 15000) => {
    const end = Date.now() + ms
    while (!check()) {
      if (Date.now() > end) assert.fail(`Did not reach ${what}: ${text().slice(0, 300)}`)
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })
    }
  }
  const idle = async (rounds = 10) => {
    for (let i = 0; i < rounds; i++) await settle(() => true, 'idle')
  }
  const button = (label: string) =>
    Array.from(doc.querySelectorAll('button')).find((b) => b.textContent?.trim() === label) as
      HTMLButtonElement | undefined
  const click = async (label: string) => {
    const target = button(label)
    assert.ok(target, `Missing button ${label}`)
    await act(async () => target!.click())
  }
  const holdNext = () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const entry = { gate, hit: false }
    control.hold = entry
    return {
      entry,
      release: () => {
        control.hold = null
        release()
      },
    }
  }
  const selectProfile = async (profileId: string) => {
    await settle(() => !!handle.app?.data, 'bootstrap')
    await act(async () => {
      if (handle.app!.profile) await handle.app!.switchProfile()
    })
    await settle(() => !!handle.app && !handle.app.profile, 'cleared profile')
    await act(async () => handle.app!.select(profileId))
    await settle(
      () => handle.app?.profile?.id === profileId && !handle.app.needsPicker,
      'selected profile',
    )
  }
  await act(async () => {
    reactRoot.render(
      <QueryClientProvider client={queries}>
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
    await unmount()
    queries.clear()
    store.close()
    await win.happyDOM.abort()
    globalThis.fetch = savedFetch
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
  const metricsCalls = () => sent.filter((p) => p === METRICS).length
  const metricsSchedule = () => {
    const query = queries.getQueryCache().find({
      queryKey: ['operational-metrics', handle.app?.profile?.id, 'manage/metrics'],
      exact: true,
    })!
    const options = query.observers[0].options
    return {
      interval:
        typeof options.refetchInterval === 'function'
          ? options.refetchInterval(query)
          : options.refetchInterval,
      retry: options.retry,
      reconnect: options.refetchOnReconnect,
    }
  }
  return {
    store,
    admin,
    doc,
    text,
    metricsText,
    settle,
    idle,
    button,
    click,
    control,
    holdNext,
    selectProfile,
    metricsCalls,
    metricsSchedule,
    unmount,
    cleanup,
  }
}

test(
  'observed metrics render units, coverage and a text alternative beside health',
  { timeout: 60000 },
  async () => {
    const ui = await mount({ observe: true })
    try {
      await ui.settle(() => /Observing since/.test(ui.metricsText()), 'observed metrics')
      await ui.settle(() => /Database healthy/.test(ui.text()), 'health')
      const m = ui.metricsText()
      assert.match(m, /not personal viewing data/)
      assert.match(m, /reset when the server restarts or is restored/)
      assert.match(m, /Samples every 30 s · rates over the last 30 min · 2 samples/)
      assert.match(m, /2 finished · 50% retry · 1 waiting · 1 retry \(failed\)/)
      assert.match(m, /Library scan11 waiting1\.5 s \/ 1\.5 s0/)
      assert.match(m, /Acquisition11 retry \(failed\)250 ms \/ 250 ms0/)
      assert.match(m, /TV refresh0none observedno observations0/)
      assert.match(m, /1 of 2 tuners in use · 1 viewer leases · 0 live, 0 starting, 1 awaiting/)
      assert.match(m, /cache reserved not open/)
      assert.match(
        m,
        /0 of 2 media processing slots active · 0 queued \(limit 16\) · encoder cache not opened/,
      )
      assert.match(m, /not DVR, trim or notification workers/)
      const chart = ui.doc.querySelector('svg[role="img"]')
      assert.ok(chart, 'pressure chart')
      assert.match(chart!.getAttribute('aria-label') ?? '', /live tuners in use/)
      assert.match(m, /Latest 2 samples \(newest first\)/)
      for (const leak of ['web-channel', 'web-source', ui.admin.id])
        assert.equal(m.includes(leak), false)
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'without observation the panel says so instead of showing zero latency',
  { timeout: 60000 },
  async () => {
    const ui = await mount()
    try {
      await ui.settle(() => /Not observing in this process/.test(ui.metricsText()), 'empty metrics')
      const m = ui.metricsText()
      assert.match(m, /Background services are not running in this process/)
      assert.match(m, /no observations/)
      assert.equal(/\d+ ms \/ /.test(m), false, 'no invented latency')
      assert.match(m, /No live TV session since start · 2 tuners configured/)
      assert.match(m, /Not enough samples yet to show change/)
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'a metrics failure stays visible with Retry and never hides health (and vice versa)',
  { timeout: 60000 },
  async () => {
    const ui = await mount({ observe: true })
    try {
      ui.control.fail = /^\/api\/manage\/metrics$/
      await ui.settle(() => /Runtime metrics unavailable/.test(ui.metricsText()), 'metrics error')
      await ui.settle(() => /Database healthy/.test(ui.text()), 'health beside the error')
      assert.match(ui.metricsText(), /No values are shown rather than guessing zeros/)
      assert.equal(/tuners in use|finished/.test(ui.metricsText()), false, 'no disguised zeros')
      const calls = ui.metricsCalls()
      await ui.idle()
      assert.equal(ui.metricsCalls(), calls, 'no automatic retry loop')
      assert.deepEqual(
        ui.metricsSchedule(),
        { interval: false, retry: false, reconnect: false },
        'the actual query observer disables polling and retries after an error',
      )
      ui.control.fail = null
      await ui.click('Retry metrics')
      await ui.settle(() => /Observing since/.test(ui.metricsText()), 'retried metrics')
      assert.equal(
        ui.metricsSchedule().interval,
        30000,
        'an explicit successful retry resumes polling',
      )
      // Health failing does not hide metrics.
      ui.control.fail = /^\/api\/manage\/status$/
      await ui.click('Refresh status')
      await ui.settle(() => /Something interrupted the evening/.test(ui.text()), 'health error')
      assert.match(ui.metricsText(), /Observing since/)
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'a reply held across a profile switch or unmount is discarded',
  { timeout: 60000 },
  async () => {
    const ui = await mount({ observe: true, child: true })
    try {
      await ui.selectProfile(ui.admin.id)
      await ui.settle(() => /Observing since/.test(ui.metricsText()), 'admin metrics')
      const held = ui.holdNext()
      await ui.click('Refresh metrics')
      await ui.settle(() => held.entry.hit, 'held admin reply')
      await ui.selectProfile('web-child')
      held.release()
      await ui.settle(() => /Runtime metrics unavailable/.test(ui.metricsText()), 'child refusal')
      await ui.idle()
      assert.match(ui.metricsText(), /requires the household owner/)
      assert.equal(
        /Observing since/.test(ui.metricsText()),
        false,
        'admin reply not shown to child',
      )
      // Unmount while a reply is held: nothing renders or refetches afterwards.
      await ui.selectProfile(ui.admin.id)
      await ui.settle(() => /Observing since/.test(ui.metricsText()), 'admin again')
      const late = ui.holdNext()
      await ui.click('Refresh metrics')
      await ui.settle(() => late.entry.hit, 'held reply before unmount')
      await ui.unmount()
      const calls = ui.metricsCalls()
      late.release()
      await new Promise((r) => setTimeout(r, 100))
      assert.equal(ui.metricsCalls(), calls)
      assert.equal(ui.metricsText(), '')
    } finally {
      await ui.cleanup()
    }
  },
)
