/**
 * Web fixed quality selection (docs/playback-quality.md). JSX needs Bun:
 *   bun test --timeout 60000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/playback-fixed-quality-web.test.tsx
 * Real PlayerPage/VodVideo, AppProvider, production handleRequest and SQLite
 * over generated H.264/AAC media. hls.js is a recording fake that models the
 * Hls.js level API (manual vs automatic level, index-based selection, filtered
 * or reordered variants, late events) over the real master playlist; happy-dom
 * media decodes nothing. These tests establish the client contract, not that a
 * real browser decodes or sustains any quality on a real network.
 */
import { test } from 'node:test'
// @ts-expect-error -- Bun's runtime module; this file only runs under `bun test`.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { rmSync } from 'node:fs'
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
import { attachAccount, createAccount, profiles, selectProfile } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import { versionVideo } from './helpers/media-versions.ts'
import { fixedQualities, qualityChoices, qualityStatus } from '../src/lib/playback-quality.ts'
import { VOD_OWNERSHIP_LOST } from '../src/lib/vod-ownership.ts'

const originalHls = { ...(await import('hls.js')) }
type Handler = (...args: unknown[]) => void
type FakeLevel = { width: number; height: number; url: string[]; bitrate: number }
class FakeHls {
  static instances: FakeHls[] = []
  static supported = true
  static isSupported = () => FakeHls.supported
  /** How the engine filters/reorders the parsed variants (hls.js may do both). */
  static shape: (levels: FakeLevel[]) => FakeLevel[] = (levels) => levels
  static Events = {
    MANIFEST_PARSED: 'manifest',
    LEVELS_UPDATED: 'levelsUpdated',
    LEVEL_SWITCHED: 'levelSwitched',
    FRAG_BUFFERED: 'fragBuffered',
    ERROR: 'error',
  }
  static ErrorTypes = { MEDIA_ERROR: 'mediaError' }
  url = ''
  handlers = new Map<string, Handler>()
  levels: FakeLevel[] = []
  autoLevelCapping = -1
  nextAutoLevel = -1
  bandwidthEstimate = 4000000
  destroyed = false
  attached = 0
  /** Hls.js semantics: -1 is automatic adaptation, an index is a manual level. */
  manualLevel = -1
  playing = -1
  log: string[] = []
  constructor() {
    FakeHls.instances.push(this)
  }
  get autoLevelEnabled() {
    return this.manualLevel === -1
  }
  get currentLevel() {
    return this.playing
  }
  set currentLevel(value: number) {
    this.log.push(`currentLevel=${value}`)
    this.manualLevel = value
  }
  get nextLevel() {
    return this.manualLevel
  }
  set nextLevel(value: number) {
    this.log.push(`nextLevel=${value}`)
    this.manualLevel = value
  }
  get loadLevel() {
    return this.manualLevel
  }
  set loadLevel(value: number) {
    this.log.push(`loadLevel=${value}`)
    this.manualLevel = value
  }
  on(event: string, handler: Handler) {
    this.handlers.set(event, handler)
  }
  /** Fires even after destroy: models a queued event of a replaced engine. */
  emit(event: string, data?: unknown) {
    this.handlers.get(event)?.(event, data)
  }
  /** One fragment of `index` reaches the screen. */
  show(index: number) {
    this.playing = index
    this.emit('levelSwitched', { level: index })
    this.emit('fragBuffered', {})
  }
  /** Hls.js dropping a variant: indexes shift, LEVELS_UPDATED follows. */
  remove(index: number) {
    this.levels = this.levels.filter((_, i) => i !== index)
    this.emit('levelsUpdated', { levels: this.levels })
  }
  indexOf(level: string) {
    return this.levels.findIndex((l) => l.url[0].includes(`/level/${level}.m3u8`))
  }
  loadSource(url: string) {
    this.url = url
  }
  attachMedia() {
    this.attached++
    // Reads the real master playlist it was given; nothing is decoded.
    void fetch(this.url)
      .then((r) => r.text())
      .then((text) => {
        const base = new URL(this.url, 'http://lantern.local')
        const lines = text.split('\n')
        const parsed: FakeLevel[] = []
        lines.forEach((line, i) => {
          const info = /^#EXT-X-STREAM-INF:.*BANDWIDTH=(\d+).*RESOLUTION=(\d+)x(\d+)/.exec(line)
          if (info)
            parsed.push({
              bitrate: Number(info[1]),
              width: Number(info[2]),
              height: Number(info[3]),
              url: [new URL(lines[i + 1], base).href],
            })
        })
        this.levels = FakeHls.shape(parsed)
        if (!this.destroyed) this.emit('manifest', {})
      })
  }
  startLoad() {}
  stopLoad() {}
  recoverMediaError() {}
  destroy() {
    this.destroyed = true
  }
}

type Options = { decode?: (height: number) => boolean; native?: boolean; probe?: boolean }
const GLOBALS = [
  'window',
  'document',
  'navigator',
  'location',
  'history',
  'HTMLElement',
  'HTMLIFrameElement',
  'HTMLDialogElement',
  'HTMLVideoElement',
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

let sources: Promise<{ a: string; b: string; dir: string }> | undefined
async function setup(fixture: Options = {}) {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  // One generated pair of sources per process; their bytes never change.
  sources ??= (async () => {
    const dir = await mkdtemp(resolve('.data/test-tmp/fixed-quality-source-'))
    process.once('exit', () => {
      rmSync(dir, { recursive: true, force: true })
    })
    const a = await versionVideo(join(dir, 'a.mp4'), {
      seconds: 6,
      size: '1920x1080',
      audio: ['eng', 'por'],
      subtitle: 'eng',
    })
    const b = await versionVideo(join(dir, 'b.mp4'), { seconds: 6, size: '1280x720' })
    return { a, b, dir }
  })()
  const media = await sources
  const root = await mkdtemp(resolve('.data/test-tmp/fixed-quality-web-'))
  const store = new Store(':memory:', { mediaRoot: media.dir, playbackCacheRoot: join(root, 'c') })
  const account = await createAccount(store, 'fixed-web', 'public-fixed-quality-fixture', 'Owner')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const owner = profiles(store, device)[0]
  await selectProfile(store, device, owner.id)
  store.run("INSERT INTO titles (id,name,age_rating,year) VALUES ('film','Fixture film',12,2026)")
  store.run(
    "INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES ('film-a','film',?,'video/mp4',6,'1080p'),('film-b','film',?,'video/mp4',6,'720p')",
    media.a,
    media.b,
  )

  const win = new Window({ url: 'http://lantern.local/watch/film' })
  const proto = win.HTMLMediaElement.prototype as unknown as Record<string, unknown>
  const mediaDescriptors = new Map(
    ['canPlayType', 'play', 'pause', 'load'].map((name) => [
      name,
      Object.getOwnPropertyDescriptor(proto, name),
    ]),
  )
  const calls = { play: 0, pause: 0 }
  proto.canPlayType = () => 'maybe'
  proto.play = () => {
    calls.play++
    return Promise.resolve()
  }
  proto.pause = () => {
    calls.pause++
  }
  proto.load = () => {}
  const decode = fixture.decode ?? (() => true)
  Object.defineProperty(win.navigator, 'mediaCapabilities', {
    configurable: true,
    value: {
      decodingInfo: async (config: { video: { height: number } }) => ({
        supported: decode(config.video.height),
        smooth: decode(config.video.height),
        powerEfficient: false,
      }),
    },
  })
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
  FakeHls.instances = []
  FakeHls.supported = !fixture.native
  FakeHls.shape = (levels) => levels
  mock.module('hls.js', () => ({ default: FakeHls }))

  // Only the ownership helper's 15 s renewal is driven by the test.
  const saved = {
    fetch: globalThis.fetch,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  }
  const beats = new Map<object, () => void>()
  globalThis.setInterval = ((fn: () => void, ms?: number, ...args: unknown[]) => {
    if (ms === 15000 && /src\/lib\/vod-ownership\.ts/.test(new Error().stack ?? '')) {
      const handle = {}
      beats.set(handle, fn)
      return handle
    }
    return saved.setInterval(fn, ms, ...args)
  }) as typeof setInterval
  globalThis.clearInterval = ((handle: unknown) => {
    if (handle && beats.delete(handle as object)) return
    saved.clearInterval(handle as ReturnType<typeof setInterval>)
  }) as typeof clearInterval
  const sent: { path: string; method: string; body: Record<string, unknown> | null }[] = []
  const state = { refuse: null as ((path: string) => number | null) | null }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://lantern.local')
    if (url.pathname === '/art/spring.jpg') {
      return fixture.probe === false
        ? new Response(null, { status: 404 })
        : new Response(new Uint8Array(180000), { headers: { 'Content-Type': 'image/jpeg' } })
    }
    const headers = new Headers(init?.headers)
    headers.set('Cookie', `lantern_device=${raw}`)
    headers.set('Origin', 'http://lantern.local')
    sent.push({
      path: url.pathname + url.search,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    })
    const refused = state.refuse?.(url.pathname)
    if (refused) return Response.json({ error: 'Refused by test.' }, { status: refused })
    const { signal: _signal, keepalive: _keepalive, ...rest } = init ?? {}
    return handleRequest(store, new Request(url.href, { ...rest, headers }))
  }) as typeof fetch

  const { createRoot } = await import('react-dom/client')
  const { PlayerPage } = await import('../src/components/player.tsx')
  const { AppProvider } = await import('../src/lib/client.tsx')
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  })
  const rootRoute = createRootRoute({
    component: () => (
      <AppProvider>
        <PlayerPage id="film" />
      </AppProvider>
    ),
  })
  const router = createRouter({
    routeTree: rootRoute,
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
  const settle = async (check: () => boolean, what: string) => {
    const end = Date.now() + 20000
    while (!check()) {
      if (Date.now() > end) assert.fail(`Player did not reach ${what}: ${container.textContent}`)
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })
    }
  }
  const pause = (ms: number) =>
    act(async () => {
      await new Promise((r) => setTimeout(r, ms))
    })
  const query = <T,>(selector: string) =>
    win.document.querySelector(selector) as unknown as T | null
  const change = async (selector: string, value: string) => {
    const el = query<HTMLSelectElement>(selector)
    assert.ok(el, `Missing ${selector}: ${container.textContent}`)
    el.value = value
    await act(async () => {
      el.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event)
    })
  }
  const fire = async (type: string) =>
    act(async () => {
      video().dispatchEvent(new win.Event(type, { bubbles: true }) as unknown as Event)
    })
  const click = async (label: string) => {
    const button = Array.from(win.document.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === label,
    )
    assert.ok(button, `Missing button ${label}: ${container.textContent}`)
    await act(async () => {
      ;(button as unknown as HTMLButtonElement).click()
    })
  }
  const video = () => query<HTMLVideoElement>('video')!
  /** happy-dom media never plays; the element's paused flag is set by the test. */
  const setPaused = (paused: boolean) =>
    Object.defineProperty(video(), 'paused', { configurable: true, get: () => paused })
  const options = (selector: string) =>
    Array.from(query<HTMLSelectElement>(selector)?.querySelectorAll('option') ?? []).map(
      (o) => o.textContent,
    )
  const posts = (pattern: RegExp) =>
    sent.filter((r) => r.method === 'POST' && pattern.test(r.path.split('?')[0]))
  const starts = () => posts(/\/playback$/)
  const stops = () => posts(/\/stop$/)
  const progress = () => posts(/progress/)
  const preferenceWrites = () => posts(/\/preferences$/)
  const status = () => query<HTMLElement>('#quality-status')?.textContent ?? ''
  const badge = () => query<HTMLElement>('.player-quality > span')?.textContent ?? ''
  const shown = () => query<HTMLElement>('.player-quality')?.firstChild?.textContent ?? ''
  const live = () => FakeHls.instances.filter((h) => !h.destroyed)
  const ready = async (count = 1) => {
    await settle(
      () => FakeHls.instances.length === count && FakeHls.instances[count - 1].levels.length > 0,
      `adaptive media ${count}`,
    )
    await settle(() => !!status() && !/waiting for playback/.test(status()), `qualities ${count}`)
    await settle(() => FakeHls.instances[count - 1].manualLevel >= 0, `selected level ${count}`)
    return FakeHls.instances[count - 1]
  }
  /** Fake engine events, delivered like the real ones: outside React, then flushed. */
  const engine = (fn: () => void) =>
    act(async () => {
      fn()
    })
  /** Runs one 15 s renewal tick of every live lease. */
  const tick = async () => {
    for (const fn of [...beats.values()]) fn()
    await pause(30)
  }
  let open = true
  const cleanup = async () => {
    if (open) await act(async () => reactRoot.unmount())
    open = false
    client.clear()
    store.close()
    await win.happyDOM.abort()
    for (const [name, descriptor] of mediaDescriptors) {
      if (descriptor) Object.defineProperty(proto, name, descriptor)
      else Reflect.deleteProperty(proto, name)
    }
    globalThis.fetch = saved.fetch
    globalThis.setInterval = saved.setInterval
    globalThis.clearInterval = saved.clearInterval
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    // Bun module mocks outlive the test; later VOD tests need the real module.
    mock.module('hls.js', () => originalHls)
    await rm(root, { recursive: true, force: true })
  }
  return {
    store,
    state,
    sent,
    calls,
    settle,
    pause,
    query,
    change,
    fire,
    click,
    video,
    setPaused,
    options,
    starts,
    stops,
    progress,
    preferenceWrites,
    status,
    badge,
    shown,
    live,
    ready,
    engine,
    tick,
    beats,
    cleanup,
  }
}
const sessionOf = (url: string) => /playback\/([a-f0-9]{32})\//.exec(url)?.[1]
const QUALITY = 'select[aria-label="Quality"]'
const CAP = 'select[aria-label="Quality cap"]'

test('quality mapping: by variant URI, never by position; ambiguous or foreign levels are not offered', () => {
  const session = [
    { id: '144', height: 144, width: 256, videoHeight: 144, bitrate: 1 },
    { id: '720', height: 720, width: 1280, videoHeight: 536, bitrate: 2 },
    { id: '1080', height: 1080, width: 1920, videoHeight: 804, bitrate: 3 },
  ]
  const sid = 'a'.repeat(32)
  const at = (level: string, s = sid) => [
    `http://x/api/playback/${s}/level/${level}.m3u8?profile=p`,
  ]
  // Reordered and filtered: indexes follow the engine, ids follow the URI.
  assert.deepEqual(
    fixedQualities(
      session,
      [
        { width: 1920, height: 804, url: at('1080') },
        { width: 256, height: 144, url: at('144') },
      ],
      sid,
    ),
    [
      { id: '144', height: 144, index: 1 },
      { id: '1080', height: 1080, index: 0 },
    ],
  )
  // Another session's variant, disagreeing encoded facts and a duplicate are refused.
  assert.deepEqual(fixedQualities(session, [{ url: at('720', 'b'.repeat(32)) }], sid), [])
  assert.deepEqual(fixedQualities(session, [{ width: 1280, height: 720, url: at('720') }], sid), [])
  assert.deepEqual(fixedQualities(session, [{ url: at('720') }, { url: at('720') }], sid), [])
  // Without a URI only one exact encoded size matches.
  assert.deepEqual(fixedQualities(session, [{ width: 1280, height: 536 }]), [
    { id: '720', height: 720, index: 0 },
  ])
  assert.deepEqual(qualityChoices(session, 720), { offered: session.slice(0, 2), hidden: 1 })
  assert.equal(
    qualityStatus({ fixed: session[2], playing: session[1], buffering: true }),
    'Switching to 1080p · still playing 720p · buffering',
  )
})

test(
  'web fixed quality: Auto → 1080p → 480p → Auto in place; requested and playing stay distinct; nothing reopens, saves or moves',
  { timeout: 60000 },
  async () => {
    const t = await setup({ probe: false })
    try {
      let hls = await t.ready()
      assert.deepEqual(t.options(QUALITY), [
        'Auto',
        '144p',
        '240p',
        '360p',
        '480p',
        '720p',
        '1080p',
      ])
      assert.equal(t.query<HTMLSelectElement>(QUALITY)!.value, 'auto')
      assert.equal(t.status(), 'Auto · starting')
      // Audio and captions chosen first: the audio change is its own reopen.
      await t.change('#audio-track', '2')
      hls = await t.ready(2)
      await t.fire('loadedmetadata')
      const caption = Array.from(
        t.query<HTMLSelectElement>('#subtitle-track')!.querySelectorAll('option'),
      )
        .map((o) => o.value)
        .find((v) => v !== 'off')!
      await t.change('#subtitle-track', caption)
      t.video().currentTime = 3.5
      t.setPaused(true)
      await t.fire('pause')
      await t.fire('timeupdate')
      await t.engine(() => hls.show(hls.indexOf('720')))
      await t.settle(() => t.status() === 'Auto · playing 720p', 'Auto reads its quality')
      assert.equal(t.badge(), 'ADAPTIVE AUTO')
      assert.equal(t.shown(), '720p')
      await t.pause(50)

      const before = {
        starts: t.starts().length,
        stops: t.stops().length,
        progress: t.progress().length,
        preferences: t.preferenceWrites().length,
        instances: 2,
        attached: hls.attached,
        session: sessionOf(hls.url),
        src: t.video().getAttribute('src'),
        calls: { ...t.calls },
      }
      await t.change(QUALITY, '1080')
      const i1080 = hls.indexOf('1080')
      assert.equal(hls.manualLevel, i1080, 'the exact mapped level is selected')
      assert.deepEqual(hls.log.slice(-1), [`nextLevel=${i1080}`])
      assert.equal(t.query<HTMLSelectElement>(QUALITY)!.value, '1080')
      assert.equal(t.status(), 'Switching to 1080p · still playing 720p')
      assert.equal(t.badge(), 'SWITCHING TO 1080P')
      assert.equal(t.shown(), '720p', 'the header shows what is on screen')
      await t.engine(() => hls.show(i1080))
      await t.settle(() => t.status() === '1080p selected · playing 1080p', 'fixed on screen')
      assert.equal(t.badge(), 'FIXED QUALITY')
      assert.equal(t.shown(), '1080p')

      // A real stall while playing: the choice stays manual and is shown truthfully.
      t.setPaused(false)
      await t.fire('playing')
      await t.fire('waiting')
      await t.settle(() => /· buffering$/.test(t.status()), 'buffering shown')
      assert.equal(hls.manualLevel, i1080, 'a stall never returns to Auto')
      assert.ok(!hls.log.includes('nextLevel=-1'))
      await t.fire('playing')
      assert.equal(t.status(), '1080p selected · playing 1080p')
      t.setPaused(true)

      await t.change(QUALITY, '480')
      assert.equal(hls.manualLevel, hls.indexOf('480'))
      assert.equal(t.status(), 'Switching to 480p · still playing 1080p')
      await t.engine(() => hls.show(hls.indexOf('480')))
      await t.change(QUALITY, 'auto')
      assert.equal(hls.manualLevel, hls.indexOf('144'), 'Auto restores its startup quality')
      assert.deepEqual(hls.log.slice(-1), [`nextLevel=${hls.indexOf('144')}`])
      await t.settle(() => t.status() === 'Auto · playing 480p', 'Auto with its current quality')
      assert.equal(t.badge(), 'ADAPTIVE AUTO')

      await t.pause(50)
      assert.deepEqual(
        {
          starts: t.starts().length,
          stops: t.stops().length,
          progress: t.progress().length,
          preferences: t.preferenceWrites().length,
          instances: FakeHls.instances.length,
          attached: hls.attached,
          session: sessionOf(hls.url),
          src: t.video().getAttribute('src'),
          calls: { ...t.calls },
        },
        before,
        'quality changes never reopen, stop, save, persist, reattach, play or pause',
      )
      assert.equal(t.video().currentTime, 3.5)
      assert.equal(t.query<HTMLSelectElement>('#audio-track')!.value, '2')
      assert.equal(t.query<HTMLSelectElement>('#subtitle-track')!.value, caption)
      assert.ok(!hls.destroyed)
    } finally {
      await t.cleanup()
    }
  },
)

test(
  'web fixed quality: a negotiated, engine-filtered and reordered ladder maps by URI; a dropped choice returns to Auto visibly',
  { timeout: 60000 },
  async () => {
    const t = await setup({ decode: (h) => h < 1080 })
    try {
      // The engine reverses the server order and drops 480p (as hls.js may).
      FakeHls.shape = (levels) => levels.filter((l) => !l.url[0].includes('/level/480.')).reverse()
      const hls = await t.ready()
      assert.deepEqual(
        hls.levels.map((l) => l.height),
        [720, 360, 240, 144],
      )
      assert.deepEqual(t.options(QUALITY), ['Auto', '144p', '240p', '360p', '720p'])
      // Position 0 is 720p here; an index-based label would have said 144p.
      await t.engine(() => hls.show(0))
      await t.settle(() => t.status() === 'Auto · playing 720p', 'mapped playing label')
      await t.change(QUALITY, '144')
      assert.equal(hls.manualLevel, 3)
      assert.ok(hls.levels[hls.manualLevel].url[0].includes('/level/144.m3u8'))
      await t.change(QUALITY, '720')
      assert.equal(hls.manualLevel, 0)
      // The engine drops 720p mid-playback: never a neighbour by position.
      await t.engine(() => hls.remove(0))
      await t.settle(() => t.query<HTMLSelectElement>(QUALITY)!.value === 'auto', 'Auto again')
      assert.match(
        t.status(),
        /^720p is not available for this playback, so quality returned to Auto\./,
      )
      assert.equal(hls.manualLevel, hls.indexOf('360'))
      assert.deepEqual(t.options(QUALITY), ['Auto', '144p', '240p', '360p'])
      assert.equal(t.preferenceWrites().length, 0)
    } finally {
      await t.cleanup()
    }
  },
)

test(
  'web Auto cap lowers the held quality and preserves it when the cap rises',
  { timeout: 60000 },
  async () => {
    const t = await setup()
    try {
      const hls = await t.ready()
      assert.equal(hls.manualLevel, hls.indexOf('1080'))
      for (const [cap, held] of [
        ['360', '360'],
        ['144', '144'],
        ['720', '144'],
        ['0', '144'],
      ]) {
        await t.change(CAP, cap)
        assert.equal(hls.manualLevel, hls.indexOf(held))
        assert.equal(t.query<HTMLSelectElement>(QUALITY)!.value, 'auto')
      }
      assert.equal(hls.autoLevelCapping, 5)
    } finally {
      await t.cleanup()
    }
  },
)

// Fails on the previous player, which labelled the engine index as a session index.
test(
  'web Auto: an engine-filtered ladder labels what is on screen and caps Auto by variant, not by position',
  { timeout: 60000 },
  async () => {
    const t = await setup()
    try {
      // Hls.js keeps bitrate order but may drop a variant it cannot use.
      FakeHls.shape = (levels) => levels.filter((l) => !l.url[0].includes('/level/480.'))
      await t.settle(() => FakeHls.instances[0]?.levels.length === 5, 'adaptive media')
      const hls = FakeHls.instances[0]
      await t.settle(() => hls.autoLevelCapping === 4, 'manifest handled')
      await t.engine(() => hls.show(3))
      await t.settle(() => t.shown() !== 'Auto', 'playing label')
      assert.equal(t.shown(), '720p', 'engine index 3 is 720p here, not the session’s 480p')
      // The cap bounds by height through the same mapping.
      await t.change(CAP, '720')
      assert.equal(hls.levels[hls.autoLevelCapping].url[0].includes('/level/720.m3u8'), true)
    } finally {
      await t.cleanup()
    }
  },
)

test(
  'web fixed quality: the saved Auto cap bounds the choices; lowering it below a fixed choice is explicit and visible',
  { timeout: 60000 },
  async () => {
    const t = await setup()
    try {
      const hls = await t.ready()
      await t.engine(() => hls.show(hls.indexOf('1080')))
      await t.change(CAP, '720')
      assert.deepEqual(t.options(QUALITY), ['Auto', '144p', '240p', '360p', '480p', '720p'])
      assert.match(t.status(), /One higher quality is hidden by your quality cap \(up to 720p\)\./)
      await t.change(QUALITY, '720')
      assert.equal(hls.manualLevel, hls.indexOf('720'))
      await t.change(CAP, '480')
      assert.equal(t.query<HTMLSelectElement>(QUALITY)!.value, 'auto')
      assert.equal(hls.manualLevel, hls.indexOf('480'))
      assert.equal(hls.autoLevelCapping, hls.indexOf('480'))
      assert.match(
        t.status(),
        /^720p is above your new quality cap, so quality returned to Auto \(up to 480p\)\./,
      )
      // Only explicit cap changes are saved; fixed choices never are.
      await t.settle(() => t.preferenceWrites().length === 2, 'cap preferences saved')
      assert.deepEqual(
        t.preferenceWrites().map((r) => r.body),
        [{ qualityCap: 720 }, { qualityCap: 480 }],
      )
    } finally {
      await t.cleanup()
    }
  },
)

test(
  'web fixed quality: a reopen keeps the choice; late events of a replaced engine never change the page; mode and version changes reset it',
  { timeout: 60000 },
  async () => {
    const t = await setup()
    try {
      const first = await t.ready()
      await t.change(QUALITY, '1080')
      await t.engine(() => first.show(first.indexOf('1080')))
      await t.settle(() => t.status() === '1080p selected · playing 1080p', 'fixed')
      // The audio change reopens the same file; the choice is applied before loading.
      await t.change('#audio-track', '2')
      const second = await t.ready(2)
      assert.deepEqual(second.log, [`loadLevel=${second.indexOf('1080')}`])
      assert.equal(t.status(), 'Switching to 1080p')
      // Queued events of the old engine: none reach the new page.
      await t.engine(() => first.emit('manifest', {}))
      await t.engine(() => first.show(first.indexOf('144')))
      await t.engine(() => first.remove(first.indexOf('1080')))
      await t.pause(50)
      assert.equal(t.status(), 'Switching to 1080p')
      assert.equal(t.shown(), 'Auto', 'nothing is claimed on screen before the new engine shows it')
      assert.equal(second.manualLevel, second.indexOf('1080'))
      assert.equal(t.query<HTMLSelectElement>(QUALITY)!.value, '1080')

      // A mode change leaves the choice behind; back in Auto it is Auto.
      await t.change('select[aria-label="Playback mode"]', 'direct')
      await t.settle(() => t.starts().length === 3, 'Original')
      assert.equal(t.query<HTMLSelectElement>(QUALITY)!.disabled, true)
      assert.match(t.options(QUALITY).join(), /^Source · \S+$/)
      assert.match(t.query<HTMLElement>('#source-quality-note')!.textContent!, /Original and Remux/)
      await t.change('select[aria-label="Playback mode"]', 'remux')
      await t.settle(() => t.starts().length === 4, 'Remux')
      assert.equal(t.query<HTMLSelectElement>(QUALITY)!.disabled, true)
      await t.change('select[aria-label="Playback mode"]', 'auto')
      const third = await t.ready(3)
      assert.equal(t.query<HTMLSelectElement>(QUALITY)!.value, 'auto')
      assert.equal(third.manualLevel, third.indexOf('1080'))

      // A version switch starts at Auto too.
      await t.change(QUALITY, '720')
      assert.equal(third.manualLevel, third.indexOf('720'))
      await t.change('select[aria-label="Version"]', 'film-b')
      await t.click('Start Version 2 from the beginning')
      const fourth = await t.ready(4)
      assert.equal(t.query<HTMLSelectElement>(QUALITY)!.value, 'auto')
      assert.equal(fourth.manualLevel, fourth.indexOf('720'))
      assert.deepEqual(t.options(QUALITY), ['Auto', '144p', '240p', '360p', '480p', '720p'])
      assert.equal(t.live().length, 1)
    } finally {
      await t.cleanup()
    }
  },
)

test(
  'web fixed quality: ownership loss during a pending switch tears down once; later choices and events reopen nothing',
  { timeout: 60000 },
  async () => {
    const t = await setup()
    try {
      const hls = await t.ready()
      await t.fire('loadedmetadata')
      t.video().currentTime = 4
      await t.fire('timeupdate')
      await t.engine(() => hls.show(hls.indexOf('720')))
      await t.change(QUALITY, '1080')
      assert.equal(t.status(), 'Switching to 1080p · still playing 720p')
      const progressBefore = t.progress().length
      t.state.refuse = (path) => (path.endsWith('/heartbeat') ? 410 : null)
      await t.tick()
      await t.settle(
        () =>
          (t.query<HTMLElement>('[role="alert"]')?.textContent ?? '').includes(VOD_OWNERSHIP_LOST),
        'loss',
      )
      assert.ok(hls.destroyed)
      assert.equal(t.video().getAttribute('src'), null)
      const starts = t.starts().length
      // The lost engine's late switch and later choices change nothing.
      await t.engine(() => hls.show(hls.indexOf('1080')))
      await t.change(QUALITY, '480')
      await t.change(QUALITY, 'auto')
      await t.pause(50)
      assert.notEqual(t.status(), '1080p selected · playing 1080p')
      assert.equal(t.starts().length, starts, 'only explicit Retry may open media')
      assert.equal(FakeHls.instances.length, 1)
      assert.equal(t.video().getAttribute('src'), null)
      assert.equal(t.progress().length, progressBefore, 'a lost attempt writes nothing')
      assert.equal(t.beats.size, 0)
      t.state.refuse = null
      await t.click('Retry Auto')
      const retried = await t.ready(2)
      assert.equal(retried.manualLevel, retried.indexOf('1080'))
      assert.equal(t.starts().at(-1)!.body!.startTime, 4)
    } finally {
      await t.cleanup()
    }
  },
)

test(
  'web fixed quality: native HLS keeps only the Auto cap, with its reason',
  { timeout: 60000 },
  async () => {
    const t = await setup({ native: true })
    try {
      await t.settle(() => !!t.video()?.getAttribute('src'), 'native media')
      await t.settle(() => !!t.query('#native-quality-note'), 'native note')
      assert.equal(t.query(QUALITY), null, 'no fixed qualities are advertised')
      assert.match(
        t.query<HTMLElement>('#native-quality-note')!.textContent!,
        /fixed qualities are not available here/,
      )
      assert.equal(
        t.query<HTMLSelectElement>(CAP)!.getAttribute('aria-describedby'),
        'native-quality-note',
      )
      assert.equal(FakeHls.instances.length, 0)
      await t.change(CAP, '360')
      assert.match(t.video().getAttribute('src')!, /cap=360/)
    } finally {
      await t.cleanup()
    }
  },
)
