/**
 * Video encoding panel inside Server status. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/vod-encoder-web.test.tsx
 * Requests go through the production `handleRequest` with a real AppProvider;
 * only explicit failure/hold controls sit in the fetch shim. The configured
 * render node never exists, so no GPU is needed and no hardware is claimed.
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
import { Store, id, digest, type StoreOptions } from '../src/server/store.ts'
import { attachAccount, createAccount, profiles } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import type { useApp } from '../src/lib/client.tsx'

const DAY = 86400000
const MISSING = '/dev/dri/renderD9999'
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
const STATUS = '/api/manage/encoder'
const CHECK = '/api/manage/encoder/check'

async function mount(options: StoreOptions = {}) {
  const store = new Store(':memory:', { demo: false, ...options })
  const account = await createAccount(store, `web-${id().slice(0, 6)}`, 'fixture-pw', 'Owner')
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('web-child',?,'Child','blue',6)",
    account,
  )
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + DAY)
  attachAccount(store, device, account)
  const admin = profiles(store, device).find((p) => p.isManager)!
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
    hold: null as { path: string; gate: Promise<void>; hit: boolean } | null,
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
    if (control.hold && url.pathname === control.hold.path) {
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
  const panel = () =>
    doc.querySelector('[aria-labelledby="vod-encoder-heading"]')?.textContent ?? ''
  const settle = async (check: () => boolean, what: string, ms = 15000) => {
    const end = Date.now() + ms
    while (!check()) {
      if (Date.now() > end) assert.fail(`Did not reach ${what}: ${text().slice(0, 400)}`)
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
  const holdNext = (path: string) => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const entry = { path, gate, hit: false }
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
  const calls = (path: string) => sent.filter((p) => p === path).length
  return {
    store,
    admin,
    doc,
    text,
    panel,
    settle,
    idle,
    button,
    click,
    control,
    holdNext,
    selectProfile,
    calls,
    unmount,
    cleanup,
  }
}

test('the software default is stated plainly, with the software-only media and no check control', async () => {
  const ui = await mount()
  try {
    await ui.selectProfile(ui.admin.id)
    await ui.settle(() => /Software encoding \(default\)/.test(ui.panel()), 'software status')
    await ui.settle(() => /Database healthy/.test(ui.text()), 'health beside it')
    const p = ui.panel()
    assert.match(p, /opt in with LANTERN_VOD_ENCODER=vaapi/)
    assert.match(p, /HDR sources: HDR tone mapping runs in the software filter chain/)
    assert.match(p, /Burned-in captions:/)
    assert.match(p, /Reviewed episode ranges:/)
    assert.match(p, /Original and Remux copy the video picture without re-encoding/)
    assert.match(p, /does not check which formats a TV or browser can decode/)
    assert.equal(ui.button('Check hardware encoder'), undefined)
    assert.equal(/Available|VAAPI\)/.test(p), false, 'no hardware claim')
  } finally {
    await ui.cleanup()
  }
})

test('an explicit check reports an unavailable device truthfully and invalid settings alert', async () => {
  const ui = await mount({ vodEncoder: 'vaapi', vaapiDevice: MISSING })
  try {
    await ui.selectProfile(ui.admin.id)
    await ui.settle(() => /Not checked yet in this server process/.test(ui.panel()), 'unchecked')
    assert.match(ui.panel(), /Hardware encoding \(VAAPI\)/)
    assert.match(ui.panel(), /0 hardware segment encodes completed and 0 failed/)
    const held = ui.holdNext(CHECK)
    await ui.click('Check hardware encoder')
    await ui.settle(() => held.entry.hit, 'held check')
    assert.ok(ui.button('Checking…')?.disabled, 'busy while checking')
    held.release()
    await ui.settle(
      () => /Check finished: the hardware encoder is unavailable/.test(ui.panel()),
      'check outcome',
    )
    const p = ui.panel()
    assert.match(p, /Unavailable: The configured render device does not exist/)
    assert.match(p, /refused instead of switching to software/)
    assert.equal(/Available:/.test(p), false)
    const alerts = Array.from(
      ui.doc.querySelectorAll('[aria-labelledby="vod-encoder-heading"] [role="alert"]'),
    )
    assert.ok(alerts.some((a) => /unavailable/i.test(a.textContent ?? '')))
    assert.equal(ui.button('Check hardware encoder')?.disabled, false)
  } finally {
    await ui.cleanup()
  }
  const invalid = await mount({ vodEncoder: 'qsv' })
  try {
    await invalid.selectProfile(invalid.admin.id)
    await invalid.settle(() => /Encoder setting needs attention/.test(invalid.panel()), 'invalid')
    assert.match(invalid.panel(), /LANTERN_VOD_ENCODER has an unsupported value/)
    assert.match(invalid.panel(), /Original and Remux are unaffected/)
    assert.equal(invalid.button('Check hardware encoder'), undefined)
  } finally {
    await invalid.cleanup()
  }
})

test('a status failure stays visible with Retry, never hides health, and does not poll', async () => {
  const ui = await mount({ vodEncoder: 'vaapi', vaapiDevice: MISSING })
  try {
    ui.control.fail = /^\/api\/manage\/encoder$/
    await ui.selectProfile(ui.admin.id)
    await ui.settle(() => /Encoder status unavailable/.test(ui.panel()), 'status error')
    await ui.settle(() => /Database healthy/.test(ui.text()), 'health beside the error')
    const calls = ui.calls(STATUS)
    await ui.idle()
    assert.equal(ui.calls(STATUS), calls, 'no automatic retry loop')
    ui.control.fail = null
    await ui.click('Retry encoder status')
    await ui.settle(() => /Not checked yet/.test(ui.panel()), 'recovered')
  } finally {
    await ui.cleanup()
  }
})

test('a check reply held across a profile switch or unmount is discarded', async () => {
  const ui = await mount({ vodEncoder: 'vaapi', vaapiDevice: MISSING })
  try {
    await ui.selectProfile(ui.admin.id)
    await ui.settle(() => /Not checked yet/.test(ui.panel()), 'admin status')
    const held = ui.holdNext(CHECK)
    await ui.click('Check hardware encoder')
    await ui.settle(() => held.entry.hit, 'held admin check')
    await ui.selectProfile('web-child')
    held.release()
    await ui.settle(() => /Encoder status unavailable/.test(ui.panel()), 'child refusal')
    await ui.idle()
    const child = ui.panel()
    assert.match(child, /requires the household owner/)
    for (const leak of ['Check finished', MISSING, 'Unavailable:', 'Hardware encoding'])
      assert.equal(child.includes(leak), false, `child sees no ${leak}`)
    // Unmount while a check reply is held: nothing renders or refetches afterwards.
    await ui.selectProfile(ui.admin.id)
    await ui.settle(() => /Unavailable:/.test(ui.panel()), 'admin again')
    const late = ui.holdNext(CHECK)
    await ui.click('Check hardware encoder')
    await ui.settle(() => late.entry.hit, 'held reply before unmount')
    await ui.unmount()
    const calls = ui.calls(STATUS)
    late.release()
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(ui.calls(STATUS), calls)
    assert.equal(ui.panel(), '')
  } finally {
    await ui.cleanup()
  }
})
