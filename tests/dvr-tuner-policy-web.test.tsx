/**
 * Web tuner policy panel and live interruption. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/dvr-tuner-policy-web.test.tsx
 * Real AppProvider and production handleRequest with real SQLite and the
 * loopback IPTV fixture. hls.js is a recording fake (no decoder); the live
 * stop is the same server-side release a due capture performs.
 */
import { test, type TestContext } from 'node:test'
// @ts-expect-error -- Bun's runtime module; this file only runs under `bun test`.
import { mock } from 'bun:test'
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
import { tvChannel } from '../src/server/tv.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { TUNER_PREEMPTED_MESSAGE } from '../src/lib/dvr-tuner-policy.ts'
import { tvFixture } from './helpers/tv.ts'

const originalHls = { ...(await import('hls.js')) }
type Handler = (...args: unknown[]) => void
class FakeHls {
  static instances: FakeHls[] = []
  static isSupported = () => true
  static Events = {
    AUDIO_TRACKS_UPDATED: 'audioTracks',
    SUBTITLE_TRACKS_UPDATED: 'subtitleTracks',
    MANIFEST_PARSED: 'manifest',
    AUDIO_TRACK_SWITCHED: 'audioSwitched',
    ERROR: 'error',
  }
  url = ''
  handlers = new Map<string, Handler>()
  levels = [{ height: 360, bitrate: 800000 }]
  audioTracks: { name: string; lang?: string }[] = []
  audioTrack = -1
  subtitleTracks: { name: string; lang?: string }[] = []
  subtitleTrack = -1
  subtitleDisplay = false
  autoLevelCapping = -1
  currentLevel = -1
  latency = 6
  destroyed = false
  constructor() {
    FakeHls.instances.push(this)
  }
  on(event: string, handler: Handler) {
    this.handlers.set(event, handler)
  }
  loadSource(url: string) {
    this.url = url
  }
  attachMedia() {
    setTimeout(() => {
      if (!this.destroyed) this.handlers.get('manifest')?.()
    }, 0)
  }
  stopLoad() {}
  destroy() {
    this.destroyed = true
  }
}
const GLOBALS = [
  'window',
  'document',
  'navigator',
  'location',
  'history',
  'HTMLElement',
  'HTMLDialogElement',
  'HTMLInputElement',
  'HTMLMediaElement',
  'HTMLVideoElement',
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

async function mount(view: 'policy' | 'video') {
  const cleanups: (() => unknown)[] = []
  const context = { after: (fn: () => unknown) => cleanups.push(fn) } as unknown as TestContext
  const f = await tvFixture(context)
  // One profile: the app selects it without the picker.
  f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.child.id)
  const channel = await tvChannel(f.store, f.owner, f.channel.id)
  const win = new Window({ url: 'http://lantern.local/tv' })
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
  const sent: { method: string; path: string; body: string }[] = []
  const control = { loseNext: null as RegExp | null, hold: null as null | Promise<void> }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://lantern.local')
    if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? init.body : ''
    sent.push({ method, path: url.pathname, body })
    if (control.hold && method === 'POST') await control.hold
    const response = await handleRequest(
      f.store,
      f.request(
        url.pathname.slice('/api/'.length) + url.search,
        method,
        body ? JSON.parse(body) : undefined,
      ),
    )
    if (control.loseNext?.test(url.pathname)) {
      // The server applied it, but the reply never arrived.
      control.loseNext = null
      throw new TypeError('Failed to fetch')
    }
    return response
  }) as typeof fetch
  const { createRoot } = await import('react-dom/client')
  const { AppProvider, useApp } = await import('../src/lib/client.tsx')
  const { TvVideo } = await import('../src/components/tv-video.tsx')
  const { TunerPolicySection } = await import('../src/components/dvr-tuner-policy.tsx')
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  })
  function Harness() {
    const app = useApp()
    if (!app.profile) return <p>Choosing profile</p>
    return view === 'video' ? <TvVideo channel={channel} /> : <TunerPolicySection />
  }
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <AppProvider>
          <Harness />
        </AppProvider>
      ),
    }),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  const container = win.document.createElement('div')
  win.document.body.appendChild(container)
  const reactRoot = createRoot(container as unknown as HTMLElement)
  await act(async () => {
    reactRoot.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>,
    )
  })
  const doc = win.document
  const text = () => doc.body.textContent ?? ''
  const settle = async (check: () => boolean, what: string, timeout = 25000) => {
    const end = Date.now() + timeout
    while (!check()) {
      if (Date.now() > end) assert.fail(`Did not reach ${what}: ${text().slice(0, 600)}`)
      await act(async () => {
        await new Promise((r) => setTimeout(r, 25))
      })
    }
  }
  const button = (label: string) =>
    Array.from(doc.querySelectorAll('button')).find((b) => b.textContent?.trim() === label) as
      HTMLButtonElement | undefined
  const click = async (label: string) => {
    const target = button(label)
    assert.ok(target, `Missing button ${label}: ${text().slice(0, 400)}`)
    await act(async () => target!.click())
  }
  const cleanup = async () => {
    await act(async () => reactRoot.unmount())
    client.clear()
    await win.happyDOM.abort()
    globalThis.fetch = savedFetch
    for (const fn of cleanups) await fn()
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
  return { f, win, doc, text, settle, button, click, sent, control, cleanup }
}

test(
  'web policy panel: truthful status, Keep-first acknowledged review, unknown-outcome retries and draft kept on refusal',
  { timeout: 60000 },
  async () => {
    const ui = await mount('policy')
    try {
      const policy = () => ({
        ...ui.f.store.one('SELECT state,mode,lead_seconds,revision FROM dvr_tuner_policy'),
      })
      await ui.settle(
        () => /Share tuners without reservations \(the original/.test(ui.text()),
        'off status',
      )
      assert.match(ui.text(), /Budgets count\s+distinct channels, not network connections/)
      // Choose the recording-first mode with a bounded lead time.
      const radio = ui.doc.querySelector('input[value="preempt"]') as unknown as HTMLInputElement
      await act(async () => radio.click())
      const lead = ui.doc.querySelector('input[name="leadSeconds"]') as unknown as HTMLInputElement
      assert.equal(lead.max, '300')
      const setter = Object.getOwnPropertyDescriptor(
        ui.win.HTMLInputElement.prototype,
        'value',
      )!.set!
      await act(async () => {
        setter.call(lead, '45')
        lead.dispatchEvent(new ui.win.Event('input', { bubbles: true }) as unknown as Event)
      })
      await ui.click('Review tuner policy')
      await ui.settle(() => !!ui.button('Turn on tuner policy'), 'review dialog')
      // Keep-first: the safe choice comes first and takes focus.
      const actions = Array.from(ui.doc.querySelectorAll('dialog .inbox-actions button')).map(
        (b) => b.textContent,
      )
      assert.deepEqual(actions, ['Keep current policy', 'Turn on tuner policy'])
      assert.equal(ui.doc.activeElement?.textContent, 'Keep current policy')
      assert.match(ui.text(), /every household on this server/)
      assert.match(ui.text(), /loses its pause and rewind buffer/)
      assert.match(ui.text(), /never stopped for another\s+one/)
      assert.match(ui.text(), /not a guarantee/)
      assert.equal(ui.button('Turn on tuner policy')!.disabled, true, 'needs acknowledgement')
      assert.equal(
        ui.f.store.one('SELECT 1 FROM dvr_tuner_policy'),
        undefined,
        'reviewing changes nothing',
      )
      const box = ui.doc.querySelector(
        'dialog input[type="checkbox"]',
      ) as unknown as HTMLInputElement
      await act(async () => box.click())
      ui.control.loseNext = /\/confirm$/
      await ui.click('Turn on tuner policy')
      await ui.settle(
        () => /did not confirm whether this was saved/.test(ui.text()),
        'unknown outcome',
      )
      assert.equal(policy()!.state, 'on', 'applied on the server')
      assert.equal(ui.button('Keep current policy'), undefined, 'no dismiss while unknown')
      await ui.click('Confirm this review again')
      await ui.settle(
        () => /This review was already confirmed\. Current policy: On/.test(ui.text()),
        'replay notice',
      )
      await ui.settle(
        () => /On: Recordings may stop live TV, 45 seconds ahead, confirmed by you/.test(ui.text()),
        'on status',
      )
      assert.equal(ui.sent.filter((r) => r.path.endsWith('/confirm')).length, 2)
      assert.deepEqual(policy(), { state: 'on', mode: 'preempt', lead_seconds: 45, revision: 1 })

      // A busy press is ignored: one request while the first is in flight.
      let release!: () => void
      ui.control.hold = new Promise<void>((r) => (release = r))
      const share = ui.doc.querySelector('input[value="share"]') as unknown as HTMLInputElement
      await act(async () => share.click())
      const form = ui.doc.querySelector(
        'form[aria-label="Tuner policy"]',
      ) as unknown as HTMLFormElement
      await act(async () => {
        form.requestSubmit()
        form.requestSubmit()
      })
      ui.control.loseNext = /\/disable$/
      ui.control.hold = null
      release()
      await ui.settle(
        () => /did not confirm whether the tuner policy was turned off/.test(ui.text()),
        'unknown disable',
      )
      assert.equal(ui.sent.filter((r) => r.path.endsWith('/disable')).length, 1)
      assert.equal(policy()!.state, 'off')
      // A competing administrator turns it back on before the exact retry.
      ui.f.store.run(
        "UPDATE dvr_tuner_policy SET state='on',mode='reserve',revision=revision+1,actor_id=?,actor_account_id=? WHERE id=1",
        ui.f.owner.id,
        ui.f.owner.accountId,
      )
      await ui.click('Turn off again')
      await ui.settle(
        () => /already turned off, and a later decision has since changed it/.test(ui.text()),
        'superseded disable',
      )
      const disables = ui.sent.filter((r) => r.path.endsWith('/disable'))
      assert.equal(disables[1].body, disables[0].body, 'the exact same request is retried')
      assert.equal(policy()!.state, 'on', 'the newer activation is not overwritten')

      // A refused review keeps the draft and reloads the truth.
      await ui.settle(
        () => /On: Keep tuners for upcoming recordings/.test(ui.text()),
        'reloaded status',
      )
      const reserve = ui.doc.querySelector('input[value="preempt"]') as unknown as HTMLInputElement
      await act(async () => reserve.click())
      ui.f.store.run('UPDATE dvr_tuner_policy SET revision=revision+1 WHERE id=1')
      await ui.click('Review change')
      await ui.settle(() => /The tuner policy changed/.test(ui.text()), 'stale refusal')
      assert.equal(
        (ui.doc.querySelector('input[value="preempt"]') as unknown as HTMLInputElement).checked,
        true,
      )
      assert.equal(
        (ui.doc.querySelector('input[name="leadSeconds"]') as unknown as HTMLInputElement).value,
        '45',
      )
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'web live TV: a recording stopping the lease stops playback privately and waits for an explicit Retry',
  { timeout: 90000 },
  async () => {
    mock.module('hls.js', () => ({ default: FakeHls }))
    FakeHls.instances = []
    const ui = await mount('video')
    try {
      const manager = liveManager(ui.f.store)
      const playbacks = () =>
        ui.sent.filter((r) => r.method === 'POST' && r.path.startsWith('/api/tv/playback/')).length
      await ui.settle(
        () => FakeHls.instances.length === 1 && !!FakeHls.instances[0].url,
        'live attach',
      )
      const first = [...manager.sessions.keys()][0]
      // The capture's eviction: the same server release, with its private reason.
      manager.release(first, 'recording')
      // The heartbeat (every 15 s) learns why and stops everything.
      await ui.settle(() => ui.text().includes(TUNER_PREEMPTED_MESSAGE), 'interruption', 25000)
      assert.equal(FakeHls.instances[0].destroyed, true, 'playback stopped')
      assert.equal(ui.doc.querySelector('video')?.getAttribute('src'), null)
      assert.equal(playbacks(), 1)
      await act(async () => {
        await new Promise((r) => setTimeout(r, 1500))
      })
      assert.equal(playbacks(), 1, 'no automatic reclaim')
      assert.equal(manager.sessions.size, 0)
      await ui.click('Retry')
      await ui.settle(
        () => FakeHls.instances.length === 2 && !!FakeHls.instances[1].url,
        'retried attach',
      )
      assert.equal(playbacks(), 2)
      assert.equal(ui.text().includes(TUNER_PREEMPTED_MESSAGE), false)
      // A media request failing for the same reason stops at once (no heartbeat wait).
      const second = [...manager.sessions.keys()][0]
      manager.release(second, 'recording')
      const response = await handleRequest(
        ui.f.store,
        ui.f.request(FakeHls.instances[1].url.slice('/api/'.length)),
      )
      assert.equal(response.status, 410)
      const responseText = await response.text()
      await act(async () =>
        FakeHls.instances[1].handlers.get('error')?.('error', {
          fatal: false,
          networkDetails: { status: 410, responseType: 'text', responseText },
        }),
      )
      await ui.settle(
        () => ui.text().includes(TUNER_PREEMPTED_MESSAGE),
        'resource interruption',
        3000,
      )
      assert.equal(FakeHls.instances[1].destroyed, true)
      assert.equal(playbacks(), 2)
    } finally {
      await ui.cleanup()
      mock.module('hls.js', () => originalHls)
    }
  },
)
