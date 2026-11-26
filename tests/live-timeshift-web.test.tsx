/**
 * Web live pause/rewind controls. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/live-timeshift-web.test.tsx
 * Real AppProvider, production handleRequest and a real FFmpeg pipeline. hls.js
 * is a recording fake (no decoder): every URL it is given is fetched from the
 * real server to prove it is the playable snapshot or live stream claimed.
 */
import { test, type TestContext } from 'node:test'
// @ts-expect-error -- Bun's runtime module; this file only runs under `bun test`.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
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
import { refreshTv, tvChannel, tvSettings } from '../src/server/tv.ts'
import { programmeMessages } from '../src/lib/tv-program-selection.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { tvFixture } from './helpers/tv.ts'

const run = promisify(execFile)
// Copy values: Bun mutates the module namespace itself when installing a mock.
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
  levels = [
    { height: 240, bitrate: 900000 },
    { height: 180, bitrate: 400000 },
  ]
  audioTracks = [
    { name: 'audio_0', lang: 'en' },
    { name: 'audio_1', lang: 'pt' },
  ]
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

test(
  'web pause/rewind: pause holds a real retained point, resume, back/forward, live; revocation clears playback; unmount discards late results',
  { timeout: 120000 },
  async () => {
    const cleanups: (() => unknown)[] = []
    const context = { after: (fn: () => unknown) => cleanups.push(fn) } as unknown as TestContext
    const previous = new Map<string, PropertyDescriptor | undefined>()
    const savedFetch = globalThis.fetch
    const base = resolve('.data/test-tmp')
    await mkdir(base, { recursive: true })
    const scratch = await mkdtemp(join(base, 'live-timeshift-web-'))
    cleanups.push(() => rm(scratch, { recursive: true, force: true }))
    mock.module('hls.js', () => ({ default: FakeHls }))
    try {
      const path = join(scratch, 'ramp.ts')
      await run('ffmpeg', [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        "color=c=gray:s=320x240:r=25:d=90,format=yuv420p,geq=lum='16+2*floor(T)':cb=128:cr=128",
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000:duration=90',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=880:sample_rate=48000:duration=90',
        '-map',
        '0:v',
        '-map',
        '1:a',
        '-map',
        '2:a',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-threads',
        '1',
        '-g',
        '50',
        '-c:a',
        'aac',
        '-b:a',
        '64k',
        '-metadata:s:a:0',
        'language=eng',
        '-metadata:s:a:1',
        'language=por',
        '-f',
        'mpegts',
        path,
      ])
      const f = await tvFixture(context)
      f.store.options.iptvGuide = undefined
      f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
      f.store.options.iptvCacheBytes = 1024 * 1048576
      f.store.options.iptvTimeshiftMinutes = '1'
      f.state.root = '/raw.ts'
      f.state.raw = await readFile(path)
      await refreshTv(f.store, true)
      // One profile: the app selects it without the picker.
      f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.child.id)
      const channel = await tvChannel(f.store, f.owner, f.channel.id)
      assert.equal(channel.format, 'transport')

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
      let holdPost: null | Promise<void> = null
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), 'http://lantern.local')
        if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
        const method = init?.method ?? 'GET'
        if (url.pathname.startsWith('/api/tv/timeshift/')) {
          calls.push(`${method} ${typeof init?.body === 'string' ? init.body : ''}`.trim())
          if (method === 'POST' && holdPost) await holdPost
        }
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
      const render = () =>
        act(async () => {
          reactRoot.render(
            <QueryClientProvider client={client}>
              <RouterProvider router={router as never} />
            </QueryClientProvider>,
          )
        })
      cleanups.unshift(async () => {
        await act(async () => reactRoot.unmount())
        client.clear()
        await win.happyDOM.abort()
      })
      await render()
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
      const media = () => container.querySelector('video') as unknown as HTMLVideoElement
      const latest = () => FakeHls.instances.at(-1)!
      /** Fetch what the player was given from the real server. */
      const fetchUrl = (url: string) => handleRequest(f.store, f.request(url.slice('/api/'.length)))

      await settle(() => FakeHls.instances.length === 1 && !!latest().url, 'live attach')
      const liveUrl = latest().url
      assert.ok(liveUrl.includes('session=') && !liveUrl.includes('view='))
      // The browser would load this now: it starts the shared native pipeline.
      assert.equal((await fetchUrl(liveUrl)).status, 200)
      // Choose Portuguese audio on live.
      await settle(() => !!container.querySelector('select[aria-label="Live TV audio"]'), 'audio')
      const audio = container.querySelector(
        'select[aria-label="Live TV audio"]',
      ) as unknown as HTMLSelectElement
      await act(async () => {
        audio.value = '1'
        audio.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event)
      })
      assert.equal(latest().audioTrack, 1)
      await settle(async () => {
        const s = liveManager(f.store).sessions.values().next().value
        return (s?.slot.transport?.timeshift?.bounds()?.live ?? 0) >= 16
      }, '16 s of buffer')
      await settle(() => !!button('Pause'), 'pause control (late capability refresh)')
      assert.match(text(), /Live · 0:\d\d available to rewind/)

      // Pause from live holds a retained point 6 s (hls.js latency) behind live.
      await click('Pause')
      await settle(() => FakeHls.instances.length === 2 && !!button('Resume'), 'held snapshot')
      assert.ok(calls.includes('POST {"behind":6}'))
      const held = latest()
      assert.match(held.url, /view=[a-f0-9]{32}/)
      assert.equal(media().paused, true)
      assert.equal(media().autoplay, false, 'the paused snapshot cannot autoplay')
      assert.equal(typeof held.config.startPosition, 'number')
      // The snapshot is a real VOD range of decodable media.
      const master = await (await fetchUrl(held.url)).text()
      assert.match(master, /LANGUAGE="pt"/)
      const variant = master.split('\n').find((l) => l.startsWith('/api/'))!
      const playlist = await (await fetchUrl(variant)).text()
      assert.match(playlist, /#EXT-X-PLAYLIST-TYPE:VOD[\s\S]*#EXT-X-ENDLIST/)
      const segment = await fetchUrl(playlist.split('\n').find((l) => l.startsWith('/api/'))!)
      assert.equal(segment.status, 200)
      assert.equal(segment.headers.get('Content-Type'), 'video/mp2t')
      // The chosen audio is re-applied on the snapshot player.
      assert.equal(held.audioTrack, 1)
      assert.match(text(), /Paused|behind live/)

      // Resume plays the held snapshot without another snapshot.
      await click('Resume')
      await settle(() => !media().paused, 'resumed')
      assert.equal(FakeHls.instances.length, 2)
      // Back 30 s from there is before the window: the oldest point, said plainly.
      media().currentTime = (held.config.startPosition as number) || 0
      await click('Back 30s')
      await settle(() => FakeHls.instances.length === 3, 'oldest snapshot')
      assert.ok(calls.includes('POST {"oldest":true}'))
      assert.match(text(), /oldest point still in the pause buffer/)
      assert.equal(latest().config.startPosition, 0)
      // Forward 30 s from the oldest point: a seek inside the snapshot when the
      // window is long enough, otherwise past the live edge, which is live.
      await settle(() => !!button('Forward 30s') && !button('Forward 30s')!.disabled, 'forward')
      media().currentTime = 0
      const window = (
        await (
          await fetchUrl(`/api/tv/timeshift/${liveUrl.match(/session=([a-f0-9]+)/)![1]}`)
        ).json()
      ).window
      await click('Forward 30s')
      if (30 < window.live - 4) {
        await settle(() => media().currentTime === 30, 'forward seek')
        assert.equal(FakeHls.instances.length, 3)
        await settle(
          () => !!button('Return to live') && !button('Return to live')!.disabled,
          'live button',
        )
        await click('Return to live')
      } else await settle(() => /Back to live\./.test(text()), 'forward to live')
      await settle(() => latest().url === liveUrl, 'back to live')
      assert.ok(calls.includes('DELETE'))
      assert.equal(liveManager(f.store).sessions.size, 1, 'one lease throughout')

      // Revocation while paused in a snapshot clears the buffered picture.
      await click('Pause')
      await settle(() => !!button('Resume') && latest().url.includes('view='), 'paused again')
      f.store.run('UPDATE accounts SET age_limit=12 WHERE id=?', f.owner.accountId)
      await click('Resume')
      await settle(() => /without content limits/.test(text()), 'revoked')
      assert.equal(latest().destroyed, true)
      assert.equal(media().getAttribute('src'), null)
      assert.ok(button('Return to live'), 'live stays one press away')
      assert.ok(!button('Pause'), 'no pause control for a limited profile')
      f.store.run('UPDATE accounts SET age_limit=NULL WHERE id=?', f.owner.accountId)
      await click('Return to live')
      await settle(() => latest().url === liveUrl && !latest().destroyed, 'live after revocation')

      // Unmount (Back/profile switch) during a pending pause discards its result.
      await settle(
        async () => {
          await act(async () => {
            await new Promise((r) => setTimeout(r, 50))
          })
          return !!button('Pause')
        },
        'pause available again',
        25000,
      )
      let release!: () => void
      holdPost = new Promise<void>((r) => (release = r))
      await click('Pause')
      await settle(
        () => calls.filter((c) => c === 'POST {"behind":6}').length === 3,
        'pending pause',
      )
      const count = FakeHls.instances.length
      await act(async () => setShow(false))
      await settle(() => text().includes('Gone'), 'unmounted')
      release()
      holdPost = null
      await new Promise((r) => setTimeout(r, 200))
      assert.equal(FakeHls.instances.length, count, 'no player attached after unmount')
      await settle(() => liveManager(f.store).sessions.size === 0, 'lease released on unmount')

      // A real server refusal carried by the HLS loader keeps its useful wording.
      const sourceRevision = tvSettings(f.store, f.owner).channels[0].programmeSource!.revision
      f.store.options.iptvProgramSelections = JSON.stringify([
        { channelId: f.channel.id, sourceRevision, programmeId: 999 },
      ])
      const previousPlayers = FakeHls.instances.length
      await act(async () => setShow(true))
      await settle(() => FakeHls.instances.length > previousPlayers, 'missing-programme player')
      let refused!: Response,
        responseText = ''
      await act(async () => {
        refused = await handleRequest(f.store, f.request(latest().url.replace(/^\/api\//, '')))
        responseText = await refused.text()
      })
      assert.equal(refused.status, 502)
      assert.equal(JSON.parse(responseText).error, programmeMessages.missing)
      await act(async () => {
        latest().handlers.get('error')?.('error', {
          fatal: true,
          networkDetails: { status: 502, responseType: 'text', responseText },
        })
      })
      await settle(() => text().includes(programmeMessages.missing), 'specific programme refusal')
      assert.ok(!text().includes('check the source and codec support'))
      await settle(() => liveManager(f.store).sessions.size === 0, 'refused lease released')
    } finally {
      try {
        for (const fn of cleanups) await fn()
      } finally {
        // Bun module mocks survive test completion. Later VOD tests need the
        // original module, rather than this live-only player fake.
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
