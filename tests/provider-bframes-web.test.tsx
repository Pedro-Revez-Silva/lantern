/**
 * Web pause/rewind over a reordered (B-frame) provider-HLS buffer
 * (docs/provider-bframes.md). JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/provider-bframes-web.test.tsx
 * Real AppProvider, TvVideo, production handleRequest, a loopback synthetic
 * rolling provider and real FFmpeg media. hls.js is a recording fake (no
 * decoder). Its clock is the one hls.js 1.7.3 uses (mp4-remuxer generateIS:
 * initPTS = min(first audio PTS, first video DTS) of the first loaded
 * fragment, minus that fragment's playlist start), computed here from the
 * very bytes the server serves; every URL is fetched and decoded separately.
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
import { writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import {
  encodeRamp,
  rollingProvider,
  frameIds,
  aacPackets,
} from './helpers/provider-hls-timeshift.ts'
import { inspectTs } from '../src/server/provider-hls-timeshift.ts'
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
  'web reordered pause/rewind: the hls.js decode anchor, exact seeks and continuations, and every decoded picture and AAC frame',
  { timeout: 150000 },
  async () => {
    const cleanups: (() => unknown)[] = []
    const context = { after: (fn: () => unknown) => cleanups.push(fn) } as unknown as TestContext
    const previous = new Map<string, PropertyDescriptor | undefined>()
    const savedFetch = globalThis.fetch
    mock.module('hls.js', () => ({ default: FakeHls }))
    try {
      await mkdir(resolve('.data/test-tmp'), { recursive: true })
      const dir = await mkdtemp(join(resolve('.data/test-tmp'), 'provider-bframes-web-'))
      cleanups.push(() => rm(dir, { recursive: true, force: true }))
      const media = await encodeRamp({ seconds: 300, bframes: 2, frameIds: true })
      const f = await tvFixture(context)
      // A direct media root: the snapshot playlist is the top-level resource.
      const provider = await rollingProvider(context, { media, speed: 3 })
      f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
      f.store.options.iptvCacheBytes = 1024 * 1048576
      f.store.options.iptvTimeshiftMinutes = '1'
      f.store.options.iptvAllowedOrigins = [provider.origin]
      f.state.playlist = `#EXTM3U\n#EXTINF:-1 tvg-id="guide-family" group-title="Family",Family fixture\n${provider.root()}`
      await refreshTv(f.store, true)
      // One enabled profile: the app selects it without a chooser.
      f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.child.id)
      const id = String(f.store.one('SELECT id FROM tv_channels WHERE present=1 AND sample=0')!.id)
      classifyChannel(f.store, f.owner, id, 6)
      const channel = await tvChannel(f.store, f.owner, id)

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
      const calls: string[] = [],
        playbacks: string[] = [],
        views: Record<string, number>[] = []
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), 'http://lantern.local')
        if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
        const method = init?.method ?? 'GET'
        if (url.pathname.startsWith('/api/tv/playback/')) playbacks.push(`${method} ${url.search}`)
        const response = await handleRequest(
          f.store,
          f.request(
            url.pathname.slice('/api/'.length) + url.search,
            method,
            typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
          ),
        )
        if (url.pathname.startsWith('/api/tv/timeshift/')) {
          calls.push(`${method} ${typeof init?.body === 'string' ? init.body : ''}`.trim())
          if (method === 'POST' && response.ok) views.push(await response.clone().json())
        }
        return response
      }) as typeof fetch
      const { createRoot } = await import('react-dom/client')
      const { AppProvider, useApp } = await import('../src/lib/client.tsx')
      const { TvVideo } = await import('../src/components/tv-video.tsx')
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
      })
      function Harness() {
        const app = useApp()
        if (!app.profile) return <p>Choosing profile</p>
        return <TvVideo channel={channel} />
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
      const archive = () => liveManager(f.store).slots.values().next().value?.archive
      const first = () => provider.state.segmentRequests[0]
      let files = 0
      /**
       * What hls.js does with this snapshot when started at `startPosition`:
       * the fragment containing it is loaded first and fixes the clock.
       * Returns a mapping from player time to the presented source picture.
       */
      const anchored = async (hls: FakeHls) => {
        const playlist = await (await fetchUrl(hls.url)).text()
        assert.match(playlist, /#EXT-X-PLAYLIST-TYPE:VOD[\s\S]*#EXT-X-ENDLIST/)
        const entries: { url: string; start: number; duration: number; seq: number }[] = []
        let at = 0,
          duration = 0
        for (const line of playlist.split('\n')) {
          if (line.startsWith('#EXTINF:')) duration = Number.parseFloat(line.slice(8))
          else if (line.startsWith('/api/')) {
            const seq = Number(/seg0-(\d+)\.ts/.exec(line)![1])
            entries.push({ url: line, start: at, duration, seq })
            at += duration
          }
        }
        const start = hls.config.startPosition as number
        const fragment = entries.find((e) => e.start <= start && start < e.start + e.duration)!
        assert.ok(fragment, 'the start position lies in the snapshot')
        const bytes = Buffer.from(await (await fetchUrl(fragment.url)).arrayBuffer())
        const facts = inspectTs(bytes)
        const initPts = Math.min(facts.audio.first, facts.video.firstDts) - fragment.start * 90000
        const file = join(dir, `fragment-${files++}.ts`)
        await writeFile(file, bytes)
        return {
          fragment,
          facts,
          file,
          /** Source presentation timestamp hls.js shows at player time `m`. */
          pts: (m: number) => initPts + m * 90000,
          /** The pipeline-clock point a correct client must report at player time `m`. */
          local: (m: number) => fragment.start + (initPts + m * 90000 - facts.video.first) / 90000,
        }
      }

      await settle(() => FakeHls.instances.length === 1 && !!latest().url, 'live attach')
      assert.deepEqual(playbacks, ['POST ?clock=1'], 'the lease advertises the snapshot clock')
      const liveUrl = latest().url
      assert.equal((await fetchUrl(liveUrl)).status, 200)
      await settle(() => !!archive(), 'sampler')
      await settle(
        () => {
          const bounds = archive()?.bounds()
          return !!bounds && bounds.live - bounds.oldest >= 50
        },
        '50 s of buffer',
        60000,
      )
      await settle(() => !!button('Pause'), 'pause control')
      assert.equal(archive()!.presentationDelay, 0.08)

      // Pause from live: the held picture is exactly the snapshot position.
      await click('Pause')
      await settle(() => FakeHls.instances.length === 2 && !!button('Resume'), 'held snapshot')
      const held = await anchored(latest())
      const heldView = views.at(-1)!
      assert.equal(heldView.presentationDelay, 0.08)
      const startAt = latest().config.startPosition as number
      assert.ok(
        Math.abs(held.pts(startAt) - held.facts.video.first) < 1,
        'the first picture, not 80 ms of audio before it',
      )
      assert.ok(Math.abs(held.local(startAt) + heldView.start - heldView.position) < 1e-6)
      assert.equal((await frameIds(held.file))[0], 25 * (first() + held.fragment.seq))
      await click('Resume')
      await settle(() => !video().paused, 'resumed')

      // Back 30 s seeks inside the snapshot to the picture exactly 30 s
      // earlier on the presented (hls.js) clock.
      const instances = FakeHls.instances.length
      const view = heldView,
        rewound = held
      await act(async () => {
        video().currentTime = startAt + 2
        video().dispatchEvent(new Event('timeupdate'))
      })
      const before = rewound.local(video().currentTime)
      await click('Back 30s')
      await settle(() => video().currentTime < startAt, 'seek inside the snapshot')
      assert.equal(FakeHls.instances.length, instances, 'a seek, not a new snapshot')
      assert.ok(
        Math.abs(rewound.local(video().currentTime) - (before - 30)) < 1e-6,
        `seek lands 30 s earlier on the presented clock (${rewound.local(video().currentTime) - before})`,
      )
      const seekFrame = await frameIds(
        await (async () => {
          const pts = rewound.pts(video().currentTime)
          const playlist = await (await fetchUrl(latest().url)).text()
          const url = playlist
            .split('\n')
            .filter((l) => l.startsWith('/api/'))
            .find((l) => Number(/seg0-(\d+)\.ts/.exec(l)![1]) === rewound.fragment.seq - 28)!
          const bytes = Buffer.from(await (await fetchUrl(url)).arrayBuffer())
          assert.equal(
            inspectTs(bytes).video.first,
            Math.round(pts),
            'the seek shows a keyframe picture',
          )
          const file = join(dir, `seek-${files++}.ts`)
          await writeFile(file, bytes)
          return file
        })(),
      )
      assert.equal(seekFrame[0], 25 * (first() + rewound.fragment.seq - 28))

      // The snapshot's end continues from exactly its end: the next picture
      // and AAC frame follow without a gap or repeat.
      const lastUrl = (await (await fetchUrl(latest().url)).text())
        .split('\n')
        .filter((l) => l.startsWith('/api/'))
        .at(-1)!
      const lastFile = join(dir, `last-${files++}.ts`)
      const instancesBefore = FakeHls.instances.length
      await writeFile(lastFile, Buffer.from(await (await fetchUrl(lastUrl)).arrayBuffer()))
      await settle(
        () => (archive()?.bounds()?.live ?? 0) > view.end + 10,
        'media after the snapshot end',
        30000,
      )
      await act(async () => {
        video().currentTime = video().duration || view.end - view.start + 0.08
        video().dispatchEvent(new Event('ended'))
      })
      await settle(() => FakeHls.instances.length === instancesBefore + 1, 'continuation')
      assert.equal(calls.filter((c) => c.startsWith('POST')).at(-1), `POST {"at":${view.end}}`)
      const next = await anchored(latest())
      const nextView = views.at(-1)!
      assert.equal(nextView.position, view.end)
      const nextStart = latest().config.startPosition as number
      assert.ok(Math.abs(next.local(nextStart) + nextView.start - nextView.position) < 1e-6)
      const [endIds, nextIds] = await Promise.all([frameIds(lastFile), frameIds(next.file)])
      assert.equal(nextIds[0], endIds.at(-1)! + 1, 'the next picture after the snapshot end')
      const [endAudio, nextAudio] = await Promise.all([aacPackets(lastFile), aacPackets(next.file)])
      assert.equal(
        nextAudio[0].pts - endAudio.at(-1)!.pts,
        1920,
        'the next AAC frame, none skipped',
      )
      // The ended snapshot's audio ran up to its last picture's end.
      assert.ok(endAudio.at(-1)!.pts + 1920 >= next.facts.video.first)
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
