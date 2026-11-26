/**
 * Web catch-up (docs/provider-catchup.md). JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/provider-catchup-web.test.tsx
 * Real AppProvider, LivePage and TvSettingsPage against the production handler,
 * file-backed SQLite and the loopback provider. hls.js is a recording fake (no
 * decoder): every URL it receives is fetched from the real server and decoded.
 */
import { test, type TestContext } from 'node:test'
// @ts-expect-error -- Bun's runtime module; this file only runs under `bun test`.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { act, useState } from 'react'
import { Window } from 'happy-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router'
import { handleRequest } from '../src/server/http.ts'
import { refreshTv } from '../src/server/tv.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { CATCHUP_INVALID_LEASE, CATCHUP_LOST } from '../src/lib/tv-catchup.ts'
import { catchupFixture, videoIds, range } from './helpers/provider-catchup.ts'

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
  config: Record<string, unknown>
  url = ''
  handlers = new Map<string, Handler>()
  levels = [{ height: 240, bitrate: 900000 }]
  audioTracks: { name: string; lang?: string }[] = []
  audioTrack = 0
  subtitleTracks: { name: string; lang?: string }[] = []
  subtitleTrack = -1
  subtitleDisplay = false
  autoLevelCapping = -1
  latency = 6
  destroyed = false
  constructor(config: Record<string, unknown>) {
    this.config = config
    FakeHls.instances.push(this)
  }
  on(event: string, handler: Handler) {
    this.handlers.set(event, handler)
  }
  loadSource(url: string) {
    this.url = url
  }
  attachMedia() {
    setTimeout(() => !this.destroyed && this.handlers.get('manifest')?.(), 0)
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

test(
  'web: browse, play, end, retry, revoke, Back, late start, echo, old server and administrator review',
  { timeout: 150000 },
  async () => {
    const cleanups: (() => unknown)[] = []
    const context = { after: (fn: () => unknown) => cleanups.push(fn) } as unknown as TestContext
    const previous = new Map<string, PropertyDescriptor | undefined>()
    const savedFetch = globalThis.fetch
    mock.module('hls.js', () => ({ default: FakeHls }))
    try {
      const f = await catchupFixture(context)
      f.archive('Family past', [2, 3, 4, 5])
      await f.enable(1)
      f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.child.id)
      const before = f.protectedRows()
      const win = new Window({ url: 'http://lantern.local/live' })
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
      const calls: string[] = []
      const control = {
        oldServer: false,
        delay: null as Promise<void> | null,
        mutate: null as ((body: any) => any) | null,
        dropConfirm: false,
      }
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), 'http://lantern.local')
        if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
        const method = init?.method ?? 'GET'
        calls.push(`${method} ${url.pathname}`)
        if (control.oldServer && url.pathname.startsWith('/api/tv/catchup/'))
          return Response.json({ error: 'Unknown endpoint.' }, { status: 404 })
        if (url.pathname === '/api/tv/catchup/playback' && control.delay) await control.delay
        const profile = f.store.one(
          'SELECT active_profile_id p FROM devices WHERE token=?',
          f.device,
        )!.p
        const response = await handleRequest(
          f.store,
          f.request(
            url.pathname.slice('/api/'.length) + url.search,
            method,
            typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
            profile,
          ),
        )
        if (url.pathname === '/api/tv/catchup/playback' && control.mutate && response.ok)
          return Response.json(control.mutate(await response.json()))
        if (control.dropConfirm && url.pathname.endsWith('/confirm')) {
          // The write reached the server; the reply was lost on the way back.
          control.dropConfirm = false
          throw new TypeError('Failed to fetch')
        }
        return response
      }) as typeof fetch
      const { createRoot } = await import('react-dom/client')
      const { AppProvider, useApp } = await import('../src/lib/client.tsx')
      const { LivePage } = await import('../src/components/tv.tsx')
      const { TvSettingsPage } = await import('../src/components/tv-settings.tsx')
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
      })
      let show!: (page: string) => void
      let app!: ReturnType<typeof useApp>
      function Pages() {
        const [page, setPage] = useState('live')
        show = setPage
        app = useApp()
        if (!app.profile) return <p>Choosing profile</p>
        return page === 'live' ? (
          <LivePage id={f.channel} />
        ) : page === 'settings' ? (
          <TvSettingsPage />
        ) : (
          <p>Gone</p>
        )
      }
      const router = createRouter({
        routeTree: createRootRoute({
          component: () => (
            <AppProvider>
              <Pages />
            </AppProvider>
          ),
        }),
        history: createMemoryHistory({ initialEntries: ['/'] }),
      })
      const container = win.document.createElement('div')
      win.document.body.appendChild(container)
      const root = createRoot(container as unknown as HTMLElement)
      cleanups.unshift(async () => {
        await act(async () => root.unmount())
        client.clear()
        await win.happyDOM.abort()
      })
      await act(async () =>
        root.render(
          <QueryClientProvider client={client}>
            <RouterProvider router={router as never} />
          </QueryClientProvider>,
        ),
      )
      const text = () => container.textContent ?? ''
      const settle = async (
        check: () => boolean | Promise<boolean>,
        what: string,
        timeout = 30000,
      ) => {
        const end = Date.now() + timeout
        while (!(await check())) {
          if (Date.now() > end) assert.fail(`Did not reach ${what}: ${text().slice(0, 700)}`)
          await act(async () => {
            await new Promise((r) => setTimeout(r, 25))
          })
        }
      }
      const buttons = () =>
        Array.from(container.querySelectorAll('button')) as unknown as HTMLButtonElement[]
      const byLabel = (label: string) =>
        buttons().find(
          (b) => b.getAttribute('aria-label') === label || b.textContent?.trim() === label,
        )
      const click = async (label: string) => {
        const node = byLabel(label)
        assert.ok(node, `Missing ${label}: ${text().slice(0, 400)}`)
        assert.equal(node.disabled, false, label)
        await act(async () => node.click())
      }
      const latest = () => FakeHls.instances.at(-1)!
      const catchupPlayers = () =>
        FakeHls.instances.filter((h) => h.url.startsWith('/api/tv/catchup/stream/'))
      const video = () => container.querySelector('video') as unknown as HTMLVideoElement
      const count = (call: string) => calls.filter((c) => c === call).length
      const leaseOf = (h: FakeHls) => /stream\/([a-f0-9]{32})/.exec(h.url)![1]

      // Live plays first; past programmes are listed below it.
      await settle(
        () => text().includes('Earlier on Family fixture') && text().includes('Family past'),
        'catch-up list',
      )
      await settle(
        () => FakeHls.instances.length === 1 && latest().url.includes('/api/tv/stream/'),
        'live attach',
      )
      const liveHls = latest()
      assert.ok(!text().includes('Old past'), 'outside the window')
      assert.doesNotMatch(container.innerHTML, /127\.0\.0\.1|secret|\/archive\//)
      // Play archive: live is released, one verified lease, the exact URL decodes past pictures.
      await click('Play archive of Family past')
      await settle(() => catchupPlayers().length === 1, 'catch-up attach')
      assert.equal(liveHls.destroyed, true)
      await settle(
        () => calls.some((c) => c.startsWith('DELETE /api/tv/session/')),
        'live lease released',
      )
      const first = latest()
      assert.equal(first.config.startPosition, 0)
      assert.deepEqual(videoIds((await f.play(first.url)).bytes), range(50, 100))
      await settle(() => text().includes('0:00 / 0:04'), 'finite duration')
      assert.ok(byLabel('Return to live') && byLabel('Back to channel'))
      // Natural end: its own lease closes exactly once; no live, no next programme.
      const livePosts = count(`POST /api/tv/playback/${f.channel}`)
      await act(async () => video().dispatchEvent(new win.Event('ended') as unknown as Event))
      await settle(() => text().includes('This programme finished.'), 'ended')
      await settle(
        () => count(`DELETE /api/tv/catchup/session/${leaseOf(first)}`) === 1,
        'lease closed once',
      )
      assert.equal(first.destroyed, true)
      assert.equal(video().getAttribute('src'), null)
      await act(async () => new Promise((r) => setTimeout(r, 200)))
      assert.equal(count(`DELETE /api/tv/catchup/session/${leaseOf(first)}`), 1)
      assert.equal(count(`POST /api/tv/playback/${f.channel}`), livePosts, 'no automatic live')
      // Replay is explicit.
      await click('Play again')
      await settle(() => catchupPlayers().length === 2 && !latest().destroyed, 'replay')
      const replay = latest()
      // Rights lost (the guide entry's rating changed): the next renewal clears the picture.
      f.state.guide = f.state.guide.replace(
        '<title>Family past</title><desc>Programme description</desc><category>Fixture</category><rating system="age"><value>6+</value></rating>',
        '<title>Family past</title><desc>Programme description</desc><category>Fixture</category><rating system="age"><value>16+</value></rating>',
      )
      await refreshTv(f.store, true)
      await settle(() => text().includes(CATCHUP_LOST), 'lost on renewal', 25000)
      assert.equal(replay.destroyed, true)
      assert.equal(video().getAttribute('src'), null)
      assert.ok(byLabel('Retry'))
      assert.equal(
        count(`POST /api/tv/playback/${f.channel}`),
        livePosts,
        'loss never falls back to live',
      )
      // Back keeps live off until Watch live.
      await click('Back to channel')
      await settle(() => !!byLabel('Watch live'), 'held live')
      await act(async () => new Promise((r) => setTimeout(r, 200)))
      assert.equal(count(`POST /api/tv/playback/${f.channel}`), livePosts)
      await click('Watch live')
      await settle(
        () => count(`POST /api/tv/playback/${f.channel}`) === livePosts + 1,
        'explicit live',
      )
      // A start answered after Back is closed and never attached.
      let release!: () => void
      control.delay = new Promise<void>((r) => (release = r))
      const instances = FakeHls.instances.length
      await settle(
        () => text().includes('Family past') && !!byLabel('Play archive of Family past'),
        'list again',
      )
      await click('Play archive of Family past')
      await click('Back to channel')
      release()
      control.delay = null
      await settle(
        () => calls.filter((c) => c.startsWith('DELETE /api/tv/catchup/session/')).length >= 3,
        'late lease closed',
      )
      assert.equal(catchupPlayers().length, 2, 'the late lease was never attached')
      void instances
      // A changed echo is refused before media attach.
      await click('Watch live')
      control.mutate = (body) => ({ ...body, programmeId: 'another-programme' })
      await click('Play archive of Family past')
      await settle(() => text().includes(CATCHUP_INVALID_LEASE), 'echo refused')
      control.mutate = null
      assert.equal(catchupPlayers().length, 2)
      await settle(() => liveManager(f.store).sessions.size === 0, 'refused lease closed')
      // An older server without catch-up: no archive controls at all.
      await act(async () => show('gone'))
      control.oldServer = true
      await act(async () => show('live'))
      await settle(
        () =>
          text().includes('Family fixture') &&
          FakeHls.instances.at(-1)!.url.includes('/api/tv/stream/'),
        'old server live',
      )
      await act(async () => new Promise((r) => setTimeout(r, 200)))
      assert.ok(!text().includes('Earlier on'))
      assert.ok(!byLabel('Play archive of Family past'))
      control.oldServer = false
      await act(async () => show('gone'))
      await settle(() => liveManager(f.store).sessions.size === 0, 'all leases released')

      // Administrator: Turn off, then review with Cancel first and an unknown confirm reply.
      await act(async () => show('settings'))
      await settle(
        () => text().includes('Catch-up') && text().includes('On · 1 h window'),
        'settings status',
      )
      await click('Turn off')
      await settle(
        () => text().includes('Family fixture · channel 1') && !!byLabel('Review catch-up'),
        'off',
      )
      await click('Review catch-up')
      await settle(() => !!container.ownerDocument.querySelector('dialog'), 'dialog')
      assert.equal(
        (win.document.activeElement as unknown as HTMLElement)?.textContent,
        'Cancel',
        'Cancel is focused first',
      )
      const dialogButton = (label: string) =>
        Array.from(win.document.querySelectorAll('dialog button')).find(
          (b) => b.textContent === label,
        ) as unknown as HTMLButtonElement
      await act(async () => dialogButton('Review').click())
      await settle(
        () =>
          win.document.querySelector('dialog')!.textContent!.includes('Reviewed window: 24 hours'),
        'facts',
      )
      control.dropConfirm = true
      await act(async () => dialogButton('Turn on catch-up').click())
      await settle(
        () =>
          win.document
            .querySelector('dialog')!
            .textContent!.includes('could not confirm whether catch-up was turned on'),
        'unknown write',
      )
      assert.ok(dialogButton('Retry confirmation'))
      await act(async () => dialogButton('Check status').click())
      await settle(
        () => !win.document.querySelector('dialog') && text().includes('On · 24 h window'),
        'confirmed after status check',
      )
      assert.equal(
        f.store.one("SELECT COUNT(*) n FROM tv_catchup_decisions WHERE state='active'")!.n,
        1,
      )

      // The child: masked past airings, only the explicitly rated one playable.
      f.state.guide = f.state.guide.replace(
        '<value>16+</value></rating></programme>',
        '<value>6+</value></rating></programme>',
      )
      await refreshTv(f.store, true)
      f.store.run('UPDATE profiles SET disabled=0 WHERE id=?', f.child.id)
      await act(async () => show('gone'))
      await act(async () => app.select(f.child.id))
      await act(async () => show('live'))
      await settle(
        () =>
          text().includes('Earlier on Family fixture') && text().includes('Restricted programme'),
        'child list',
      )
      assert.ok(!text().includes('Adult past') && !text().includes('Unrated past'))
      const restricted = buttons().filter(
        (b) => b.getAttribute('aria-label') === 'Restricted programme is unavailable',
      )
      assert.ok(restricted.length >= 4 && restricted.every((b) => b.disabled))
      assert.equal(byLabel('Play archive of Family past')?.disabled, false)
      await act(async () => show('gone'))
      await settle(() => liveManager(f.store).sessions.size === 0, 'child leases released')
      assert.equal(f.protectedRows(), before, 'no viewing writes')
    } finally {
      try {
        for (const fn of cleanups) await fn()
      } finally {
        mock.module('hls.js', () => originalHls)
        globalThis.fetch = savedFetch
        for (const [name, descriptor] of previous) {
          if (descriptor) Object.defineProperty(globalThis, name, descriptor)
          else Reflect.deleteProperty(globalThis, name)
        }
      }
    }
  },
)
