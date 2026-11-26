/**
 * Web pause/rewind over a provider-HLS buffer (docs/provider-hls-timeshift.md).
 * JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/provider-hls-timeshift-web.test.tsx
 * Real AppProvider, production handleRequest, a loopback synthetic rolling
 * provider and real FFmpeg media. hls.js is a recording fake (no decoder):
 * every URL it receives is fetched from the real server and decoded here.
 */
import { test, type TestContext } from 'node:test'
// @ts-expect-error -- Bun's runtime module; this file only runs under `bun test`.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { Window } from 'happy-dom'
import { act, useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router'
import { handleRequest } from '../src/server/http.ts'
import { refreshTv, tvChannel, classifyChannel } from '../src/server/tv.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { tvFixture } from './helpers/tv.ts'
import { encodeRamp, rollingProvider, decode, second } from './helpers/provider-hls-timeshift.ts'
// Copy values: Bun mutates the module namespace itself when installing a mock.
const originalHls = { ...(await import('hls.js')) }
type Handler = (...args: unknown[]) => void
class FakeHls {
  static instances: FakeHls[] = []
  static isSupported = () => true
  /** Tracks a new player will report; overridable per test step. */
  static nextAudio = (_hls: FakeHls): { name: string; lang?: string }[] => []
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
  // The provider's sole declared variant and its single muxed audio track.
  levels = [{ height: 240, bitrate: 900000 }]
  get audioTracks(): { name: string; lang?: string }[] {
    return FakeHls.nextAudio(this)
  }
  audioTrack = 0
  subtitleTracks: { name: string; lang?: string }[] = []
  subtitleTrack = -1
  subtitleDisplay = false
  autoLevelCapping = -1
  currentLevel = -1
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
  attachMedia(media: HTMLMediaElement) {
    setTimeout(() => {
      if (!this.destroyed) {
        // Model HLS's initial seek; the fake has no demuxer/metadata decoder.
        if (typeof this.config.startPosition === 'number')
          media.currentTime = this.config.startPosition
        this.handlers.get('manifest')?.()
      }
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

test(
  'web provider pause/rewind: real decoded snapshots, back/forward/live, honest expiry, audio guard, revocation and unmount',
  { timeout: 150000 },
  async () => {
    const cleanups: (() => unknown)[] = []
    const context = { after: (fn: () => unknown) => cleanups.push(fn) } as unknown as TestContext
    const previous = new Map<string, PropertyDescriptor | undefined>()
    const savedFetch = globalThis.fetch
    mock.module('hls.js', () => ({ default: FakeHls }))
    try {
      const media = await encodeRamp({ seconds: 600 })
      const f = await tvFixture(context)
      const provider = await rollingProvider(context, { media, speed: 3, master: true })
      f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
      f.store.options.iptvCacheBytes = 1024 * 1048576
      f.store.options.iptvTimeshiftMinutes = '1'
      f.store.options.iptvAllowedOrigins = [provider.origin]
      f.state.playlist = `#EXTM3U\n#EXTINF:-1 tvg-id="guide-family" group-title="Family",Family fixture\n${provider.root()}`
      await refreshTv(f.store, true)
      f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.child.id)
      const id = String(f.store.one('SELECT id FROM tv_channels WHERE present=1 AND sample=0')!.id)
      // Classified, so a household limit restricts the buffer but not live itself.
      classifyChannel(f.store, f.owner, id, 6)
      const channel = await tvChannel(f.store, f.owner, id)
      assert.equal(channel.format, 'hls')

      const win = new Window({ url: 'http://lantern.local/tv' })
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
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), 'http://lantern.local')
        if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
        const method = init?.method ?? 'GET'
        if (url.pathname.startsWith('/api/tv/timeshift/'))
          calls.push(`${method} ${typeof init?.body === 'string' ? init.body : ''}`.trim())
        return handleRequest(
          f.store,
          f.request(
            url.pathname.slice('/api/'.length) + url.search,
            method,
            typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
          ),
        )
      }) as typeof fetch
      const { createRoot } = await import('react-dom/client')
      const { AppProvider, useApp } = await import('../src/lib/client.tsx')
      const { TvVideo } = await import('../src/components/tv-video.tsx')
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
      })
      let setShow: (value: boolean) => void = () => {}
      function Harness() {
        const [show, set] = useState(true)
        const app = useApp()
        setShow = set
        if (!app.profile) return <p>Choosing profile</p>
        return show ? <TvVideo channel={channel} /> : <p>Gone</p>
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
      cleanups.unshift(async () => {
        await act(async () => reactRoot.unmount())
        client.clear()
        await win.happyDOM.abort()
      })
      await act(async () => {
        reactRoot.render(
          <QueryClientProvider client={client}>
            <RouterProvider router={router as never} />
          </QueryClientProvider>,
        )
      })
      const text = () => container.textContent ?? ''
      const settle = async (
        check: () => boolean | Promise<boolean>,
        what: string,
        timeout = 40000,
      ) => {
        const end = Date.now() + timeout
        while (!(await check())) {
          if (Date.now() > end) assert.fail(`Did not reach ${what}: ${text().slice(0, 500)}`)
          await act(async () => {
            await new Promise((r) => setTimeout(r, 25))
          })
        }
      }
      const button = (label: string) =>
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent === label) as
          HTMLButtonElement | undefined
      const click = async (label: string) => {
        const node = button(label)
        assert.ok(node, `Missing ${label}: ${text().slice(0, 300)}`)
        assert.equal(node.disabled, false, label)
        await act(async () => node.click())
      }
      const video = () => container.querySelector('video') as unknown as HTMLVideoElement
      const latest = () => FakeHls.instances.at(-1)!
      const fetchUrl = (url: string) => handleRequest(f.store, f.request(url.slice('/api/'.length)))
      const lines = (t: string) => t.split('\n').filter((l) => l.startsWith('/api/'))
      const archive = () => liveManager(f.store).slots.values().next().value?.archive
      /** Decode the snapshot segment the player would show at player time `offset`. */
      const shown = async (url: string, offset: number) => {
        const master = await (await fetchUrl(url)).text()
        assert.equal(lines(master).length, 1, 'the provider’s single variant')
        assert.match(master, /RESOLUTION=320x240/)
        const playlist = await (await fetchUrl(lines(master)[0])).text()
        assert.match(playlist, /#EXT-X-PLAYLIST-TYPE:VOD[\s\S]*#EXT-X-ENDLIST/)
        const segments = lines(playlist)
        const first = await fetchUrl(segments[0])
        const at = await fetchUrl(segments[Math.floor(offset)])
        assert.equal(at.headers.get('Content-Type'), 'video/mp2t')
        const decoded = await decode(Buffer.from(await at.arrayBuffer()))
        assert.equal(decoded.audio.length, 1)
        assert.deepEqual(decoded.audio[0].tags, { language: 'eng' })
        return {
          zero: second((await decode(Buffer.from(await first.arrayBuffer()))).luma),
          second: second(decoded.luma),
        }
      }

      await settle(() => FakeHls.instances.length === 1 && !!latest().url, 'live attach')
      const liveUrl = latest().url
      assert.ok(liveUrl.includes('session=') && !liveUrl.includes('view='))
      // The browser would load this now: its explicit GET starts the sampler.
      assert.equal((await fetchUrl(liveUrl)).status, 200)
      await settle(() => !!archive(), 'sampler')
      await settle(() => {
        const bounds = archive()?.bounds()
        return !!bounds && bounds.live - bounds.oldest >= 14
      }, '14 s of buffer')
      await settle(() => !!button('Pause'), 'pause control (late capability refresh)')
      assert.match(text(), /Live · 0:\d\d available to rewind/)

      // Pause from live holds a retained point 6 s behind (hls.js latency estimate).
      await click('Pause')
      await settle(() => FakeHls.instances.length === 2 && !!button('Resume'), 'held snapshot')
      assert.ok(calls.includes('POST {"behind":6}'))
      const held = latest()
      assert.match(held.url, /view=[a-f0-9]{32}/)
      assert.equal(video().paused, true)
      assert.equal(video().autoplay, false)
      const start = held.config.startPosition as number
      const view = await shown(held.url, start)
      assert.equal(
        view.second,
        (view.zero + start) % 100,
        'the held point decodes to its own second',
      )
      await click('Resume')
      await settle(() => !video().paused, 'resumed')
      assert.equal(FakeHls.instances.length, 2)
      // Back 30 s from early in the window: the oldest point, said plainly.
      video().currentTime = start
      await click('Back 30s')
      await settle(() => FakeHls.instances.length === 3, 'oldest snapshot')
      assert.ok(calls.includes('POST {"oldest":true}'))
      assert.match(text(), /oldest point still in the pause buffer/)
      assert.equal(latest().config.startPosition, 0)
      // A retained segment can disappear between review and the decoder's GET.
      // HLS reports the first HTTP 410 as nonfatal while it retries; that must
      // still remove the unusable picture and offer an explicit fresh choice.
      const pruned = latest()
      await act(async () => {
        pruned.handlers.get('error')?.(undefined, { fatal: false, response: { code: 410 } })
      })
      assert.equal(pruned.destroyed, true, 'a pruned snapshot cannot silently stall in HLS retries')
      assert.ok(button('Oldest available'))
      await click('Oldest available')
      await settle(() => latest() !== pruned && !latest().destroyed, 'fresh choice after pruning')
      await settle(
        () => !!button('Return to live') && !button('Return to live')!.disabled,
        'live button',
      )
      await click('Return to live')
      await settle(() => latest().url === liveUrl, 'back to live')
      assert.ok(calls.includes('DELETE'))
      assert.equal(liveManager(f.store).sessions.size, 1, 'one lease throughout')

      // A rewound range offering different audio is never shown with default audio.
      FakeHls.nextAudio = (hls) =>
        hls.url.includes('view=') ? [{ name: 'other', lang: 'fr' }] : []
      await settle(() => !!button('Pause') && !button('Pause')!.disabled, 'pause again')
      await click('Pause')
      await settle(() => /does not offer the same audio as live/.test(text()), 'audio guard')
      assert.equal(latest().destroyed, true)
      assert.equal(video().getAttribute('src'), null)
      FakeHls.nextAudio = () => []
      await click('Return to live')
      await settle(() => latest().url === liveUrl && !latest().destroyed, 'live after audio guard')

      // Held while the provider moves on: honest expiry, explicit choices.
      await settle(() => !!button('Pause') && !button('Pause')!.disabled, 'pause for expiry')
      await click('Pause')
      await settle(() => !!button('Resume') && latest().url.includes('view='), 'paused for expiry')
      const heldAt = latest().config.startPosition as number
      await settle(
        () => (archive()?.bounds()?.oldest ?? 0) > heldAt + 2,
        'held point to expire',
        60000,
      )
      video().currentTime = heldAt
      await settle(() => /no longer in the pause buffer/.test(text()), 'expiry choices')
      assert.equal(latest().destroyed, true, 'expired pictures detach without another press')
      assert.equal(video().getAttribute('src'), null)
      assert.equal(button('Resume')!.disabled, true, 'an expired point cannot be resumed')
      assert.ok(button('Oldest available'))
      await click('Oldest available')
      await settle(
        () => latest().config.startPosition === 0 && !/no longer in the pause/.test(text()),
        'oldest reopened',
      )
      const recovered = await shown(latest().url, 0)
      assert.equal(recovered.second, recovered.zero)

      // A household limit while paused clears the buffered picture.
      await click('Pause')
      f.store.run('UPDATE accounts SET age_limit=12 WHERE id=?', f.owner.accountId)
      await click('Resume')
      await settle(() => /without content limits/.test(text()), 'revoked')
      assert.equal(latest().destroyed, true)
      assert.equal(video().getAttribute('src'), null)
      assert.ok(!button('Pause'))
      f.store.run('UPDATE accounts SET age_limit=NULL WHERE id=?', f.owner.accountId)
      await click('Return to live')
      await settle(() => latest().url === liveUrl && !latest().destroyed, 'live after revocation')

      // Unmount releases the lease; the last eligible viewer leaving closes the sampler.
      const owned = archive()!
      await act(async () => setShow(false))
      await settle(() => text().includes('Gone'), 'unmounted')
      await settle(() => liveManager(f.store).sessions.size === 0, 'lease released')
      await settle(() => liveManager(f.store).slots.size === 0, 'slot closed')
      assert.equal(owned.diagnostics.reserved, 0)
      assert.equal(liveManager(f.store).cache!.reservedBytes, 0)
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
