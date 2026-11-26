/**
 * Web capability-aware Auto playback. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/playback-capabilities-web.test.tsx
 * Real PlayerPage/VodVideo, AppProvider, production handleRequest and SQLite.
 * `navigator.mediaCapabilities` and hls.js are recording fakes: they establish
 * the client contract and flows, not that any real browser decoder accepts or
 * refuses these streams.
 */
import { test } from 'node:test'
// @ts-expect-error -- Bun's runtime module; this file only runs under `bun test`.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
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

const originalHls = { ...(await import('hls.js')) }
type Handler = (...args: unknown[]) => void
class FakeHls {
  static instances: FakeHls[] = []
  static isSupported = () => true
  static Events = {
    MANIFEST_PARSED: 'manifest',
    LEVEL_SWITCHED: 'levelSwitched',
    FRAG_BUFFERED: 'fragBuffered',
    ERROR: 'error',
  }
  static ErrorTypes = { MEDIA_ERROR: 'mediaError' }
  url = ''
  handlers = new Map<string, Handler>()
  levels: { width: number; height: number }[] = []
  autoLevelCapping = -1
  currentLevel = -1
  nextAutoLevel = -1
  nextLevel = -1
  bandwidthEstimate = 0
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
    // The fake reads the real master playlist it was given; nothing is decoded.
    void fetch(this.url)
      .then((r) => r.text())
      .then((text) => {
        this.levels = [...text.matchAll(/RESOLUTION=(\d+)x(\d+)/g)].map((m) => ({
          width: Number(m[1]),
          height: Number(m[2]),
        }))
        if (!this.destroyed) this.handlers.get('manifest')?.()
      })
  }
  startLoad() {}
  stopLoad() {}
  recoverMediaError() {}
  destroy() {
    this.destroyed = true
  }
}

type Decode = 'supported' | 'unsupported' | 'throw'
type Options = {
  decode: (height: number) => Decode
  /** Rewrite a response body (simulate older or misbehaving servers). */
  tamper?: (path: string, body: Record<string, unknown>) => Record<string, unknown>
}

async function setup(options: Options) {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await mkdtemp(resolve('.data/test-tmp/playback-capabilities-web-'))
  const store = new Store(':memory:', { mediaRoot: root, playbackCacheRoot: join(root, 'cache') })
  const account = await createAccount(store, 'web-caps', 'public-web-capability-fixture', 'Owner')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const owner = profiles(store, device)[0]
  await selectProfile(store, device, owner.id)
  store.run("INSERT INTO titles (id,name,age_rating,year) VALUES ('film','Fixture film',12,2026)")
  const a = await versionVideo(join(root, 'film', 'a.mp4'), {
    seconds: 24,
    size: '640x360',
    audio: ['eng', 'por'],
  })
  const b = await versionVideo(join(root, 'film', 'b.mp4'), { seconds: 20, size: '320x180' })
  store.run(
    "INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES ('film-a','film',?,'video/mp4',24,'360p'),('film-b','film',?,'video/mp4',20,'180p')",
    a,
    b,
  )

  const win = new Window({ url: 'http://lantern.local/watch/film' })
  const media = win.HTMLMediaElement.prototype as unknown as Record<string, unknown>
  const mediaDescriptors = new Map(
    ['canPlayType', 'play', 'pause', 'load'].map((name) => [
      name,
      Object.getOwnPropertyDescriptor(media, name),
    ]),
  )
  media.canPlayType = () => 'maybe'
  media.play = () => Promise.resolve()
  media.pause = () => {}
  media.load = () => {}
  const queries: { width: number; height: number; contentType: string; framerate: number }[] = []
  let gate: Promise<void> | null = null
  Object.defineProperty(win.navigator, 'mediaCapabilities', {
    configurable: true,
    value: {
      decodingInfo: async (config: {
        type: string
        video: { contentType: string; width: number; height: number; framerate: number }
      }) => {
        assert.equal(config.type, 'media-source')
        queries.push({ ...config.video })
        if (gate) await gate
        const result = options.decode(config.video.height)
        if (result === 'throw') throw new TypeError('unsupported configuration shape')
        return {
          supported: result === 'supported',
          smooth: result === 'supported',
          powerEfficient: false,
        }
      },
    },
  })
  const previous = new Map<string, PropertyDescriptor | undefined>()
  const globals = [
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
  for (const name of globals) {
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
  mock.module('hls.js', () => ({ default: FakeHls }))
  const savedFetch = globalThis.fetch
  const sent: { path: string; method: string; body: Record<string, unknown> | null }[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://lantern.local')
    const headers = new Headers(init?.headers)
    headers.set('Cookie', `lantern_device=${raw}`)
    headers.set('Origin', 'http://lantern.local')
    sent.push({
      path: url.pathname + url.search,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    })
    const { signal: _signal, keepalive: _keepalive, ...rest } = init ?? {}
    const response = await handleRequest(store, new Request(url.href, { ...rest, headers }))
    if (!options.tamper || !response.ok || !response.headers.get('content-type')?.includes('json'))
      return response
    const body = options.tamper(url.pathname, await response.json())
    return Response.json(body, { status: response.status })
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
  const render = async () =>
    act(async () => {
      reactRoot.render(
        <QueryClientProvider client={client}>
          <RouterProvider router={router as never} />
        </QueryClientProvider>,
      )
    })
  await render()
  const settle = async (check: () => boolean, what: string) => {
    const end = Date.now() + 15000
    while (!check()) {
      if (Date.now() > end) assert.fail(`Player did not reach ${what}: ${container.textContent}`)
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })
    }
  }
  const text = () => container.textContent ?? ''
  const query = <T,>(selector: string) =>
    win.document.querySelector(selector) as unknown as T | null
  const change = async (selector: string, value: string) => {
    const el = query<HTMLSelectElement>(selector)!
    el.value = value
    await act(async () => {
      el.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event)
    })
  }
  const fire = async (target: HTMLVideoElement, type: string) =>
    act(async () => {
      target.dispatchEvent(new win.Event(type, { bubbles: true }) as unknown as Event)
    })
  const click = async (label: string) => {
    const button = Array.from(win.document.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === label,
    )
    assert.ok(button, `Missing button ${label}: ${text()}`)
    await act(async () => {
      ;(button as unknown as HTMLButtonElement).click()
    })
  }
  const starts = () => sent.filter((r) => r.method === 'POST' && /\/playback$/.test(r.path))
  const checks = () => sent.filter((r) => r.method === 'POST' && /\/capabilities$/.test(r.path))
  const stops = () => sent.filter((r) => r.method === 'POST' && /\/stop$/.test(r.path))
  const progress = () => sent.filter((r) => r.method === 'POST' && /progress/.test(r.path))
  const progressRows = () =>
    store.all('SELECT * FROM progress').length +
    (store.one("SELECT name FROM sqlite_master WHERE name='media_version_progress'")
      ? store.all('SELECT * FROM media_version_progress').length
      : 0)
  let open = true
  const unmount = async () => {
    if (!open) return
    open = false
    await act(async () => reactRoot.unmount())
  }
  const cleanup = async () => {
    await unmount()
    client.clear()
    store.close()
    await win.happyDOM.abort()
    for (const [name, descriptor] of mediaDescriptors) {
      if (descriptor) Object.defineProperty(media, name, descriptor)
      else Reflect.deleteProperty(media, name)
    }
    globalThis.fetch = savedFetch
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
    sent,
    queries,
    setGate: (value: Promise<void> | null) => {
      gate = value
    },
    settle,
    text,
    query,
    change,
    fire,
    click,
    starts,
    checks,
    stops,
    progress,
    progressRows,
    unmount,
    cleanup,
  }
}
const sessionOf = (path: string) => /playback\/([a-f0-9]{32})\//.exec(path)?.[1]

test(
  'web decoder negotiation: an abandoned audio check cannot save reset media clocks or open over a newer mode',
  { timeout: 60000 },
  async () => {
    const t = await setup({ decode: () => 'supported' })
    let release: (() => void) | undefined
    try {
      await t.settle(() => !!FakeHls.instances[0]?.url, 'initial media')
      const media = t.query<HTMLVideoElement>('video')!
      await t.fire(media, 'loadedmetadata')
      media.currentTime = 9
      await t.fire(media, 'timeupdate')
      const storedPosition = () =>
        t.store.one("SELECT position FROM media_version_progress WHERE file_id='film-a'")?.position
      await t.settle(() => storedPosition() === 9, 'original reported position')
      t.setGate(
        new Promise<void>((resolve) => {
          release = resolve
        }),
      )
      await t.change('#audio-track', '2')
      await t.settle(() => t.starts().length === 2 && t.queries.length === 6, 'audio check pending')
      assert.equal(t.starts()[1].body!.audioTrack, 2)
      assert.equal(FakeHls.instances.length, 1, 'no media opened for the unchecked audio session')
      // Model queued media events after the old source was removed/reset. This
      // reproduces the source-reset timing, not decoding or a real browser run.
      const before = t.progress().length
      media.currentTime = 0
      await t.fire(media, 'pause')
      await t.fire(media, 'timeupdate')
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100))
      })
      assert.equal(
        storedPosition(),
        9,
        'an old queued pause cannot overwrite the resume point with zero',
      )
      assert.equal(
        t.progress().length,
        before,
        'pending playback does not report the previous session',
      )
      await t.change('select[aria-label="Playback mode"]', 'direct')
      await t.settle(
        () =>
          t.starts().length === 3 && /Original is not checked against this browser/.test(t.text()),
        'explicit Original mode',
      )
      const direct = t.query<HTMLVideoElement>('video')!.src
      assert.match(direct, /\/original\?/)
      const original = await fetch(direct)
      assert.equal(original.status, 200, 'the current original resource is authorized')
      await original.body?.cancel()
      assert.ok(release)
      release()
      t.setGate(null)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100))
      })
      assert.equal(t.checks().length, 1, 'the abandoned audio answer is never posted')
      assert.equal(FakeHls.instances.length, 1, 'late answer cannot replace explicit Original')
      assert.ok(
        FakeHls.instances.every((h) => h.destroyed),
        'old adaptive player was disposed',
      )
      assert.equal(t.query<HTMLVideoElement>('video')!.src, direct)
      assert.equal(storedPosition(), 9)
      const stopped = t.stops().map((entry) => sessionOf(entry.path))
      const originalAdaptive = sessionOf(FakeHls.instances[0].url)
      const abandoned = stopped.find((entry) => entry && entry !== originalAdaptive)
      assert.ok(abandoned, 'the pending audio session was stopped')
      assert.equal(
        t.sent.some((entry) => entry.path.includes(`/playback/${abandoned}/metrics`)),
        false,
        'pending media never reports the previous player’s measurements',
      )
      assert.equal((await fetch(`/api/playback/${abandoned}/master.m3u8`)).status, 404)
    } finally {
      release?.()
      await t.cleanup()
    }
  },
)

test(
  'web Auto: observed undecodable rung is removed by the server before media opens; a late check after a version switch is discarded',
  { timeout: 60000 },
  async () => {
    const t = await setup({ decode: (h) => (h >= 360 ? 'unsupported' : 'supported') })
    try {
      await t.settle(() => !!FakeHls.instances[0]?.url, 'negotiated Auto media')
      assert.equal(t.starts().length, 1)
      assert.equal(t.starts()[0].body!.fileId, 'film-a')
      // Exact offered facts were queried: encoded size, frame rate and the master's codec.
      assert.deepEqual(
        t.queries.map((q) => `${q.contentType} ${q.width}x${q.height}@${q.framerate}`).sort(),
        [
          'video/mp4; codecs="avc1.64001f" 256x144@12',
          'video/mp4; codecs="avc1.64001f" 426x240@12',
          'video/mp4; codecs="avc1.64001f" 640x360@12',
        ].sort(),
      )
      const check = t.checks()[0]
      assert.equal(check.body!.source, 'media-capabilities')
      assert.deepEqual(
        (check.body!.levels as { id: string; decode: string }[]).map((l) => `${l.id}:${l.decode}`),
        ['144:supported', '240:supported', '360:unsupported'],
      )
      // The check happened strictly before the media URL was handed to the player.
      const hls = FakeHls.instances[0]
      const masterAt = t.sent.findIndex((r) => r.path === hls.url)
      assert.ok(t.sent.indexOf(check) < masterAt)
      await t.settle(() => hls.levels.length === 2, 'filtered master')
      assert.deepEqual(
        hls.levels.map((l) => l.height),
        [144, 240],
      )
      await t.settle(() => /Auto stays at or below 240p/.test(t.text()), 'bound notice')
      assert.match(
        t.text(),
        /this browser reported it cannot decode 360p \(H\.264 avc1\.64001f, 640×360, 12 fps\)/,
      )
      const caps = Array.from(
        t.query<HTMLSelectElement>('select[aria-label="Quality cap"]')!.querySelectorAll('option'),
      ).map((o) => o.textContent)
      assert.deepEqual(caps, ['Auto · highest stable', 'Up to 144p', 'Up to 240p'])
      // Mode and backend stay the viewer's choice: still Auto, nothing switched.
      assert.equal(t.query<HTMLSelectElement>('select[aria-label="Playback mode"]')!.value, 'auto')

      // Switch version while the next check is still pending, then go back: the
      // late observation for B is discarded, never posted, and B is stopped.
      let release!: () => void
      t.setGate(new Promise<void>((r) => (release = r)))
      await t.change('select[aria-label="Version"]', 'film-b')
      await t.click('Start Version 2 from the beginning')
      await t.settle(() => t.starts().length === 2, 'B start')
      assert.equal(t.starts()[1].body!.fileId, 'film-b')
      const before = t.checks().length
      await t.settle(() => t.queries.length >= 5, 'B queries pending')
      await t.change('select[aria-label="Version"]', 'film-a')
      await t.click('Start Version 1 from the beginning')
      await t.settle(() => t.starts().length === 3, 'A again')
      release()
      t.setGate(null)
      await t.settle(() => t.checks().length === before + 1, 'A negotiated again')
      await t.settle(() => FakeHls.instances.length === 2, 'A media again')
      const bId = t.sent
        .filter((r) => r.method === 'POST' && /\/stop$/.test(r.path))
        .map((r) => sessionOf(r.path))
      const checked = t.checks().map((r) => sessionOf(r.path))
      // Every negotiated session is an A session; B was stopped without a check.
      const bSessions = new Set(bId.filter((s) => !checked.includes(s)))
      assert.ok(bSessions.size >= 1, 'B was stopped')
      assert.equal(FakeHls.instances.filter((h) => !h.destroyed).length, 1)
      assert.ok(FakeHls.instances.every((h) => !bSessions.has(sessionOf(h.url)!)))
    } finally {
      await t.cleanup()
    }
  },
)

test(
  'web Auto: a fully undecodable ladder is refused before media opens and recovery is manual',
  { timeout: 60000 },
  async () => {
    const t = await setup({ decode: () => 'unsupported' })
    try {
      await t.settle(() => /This browser can’t play Auto for this title/.test(t.text()), 'refusal')
      assert.match(t.text(), /Nothing was opened and your viewing history is unchanged/)
      assert.equal(FakeHls.instances.length, 0, 'no media was opened')
      assert.equal(t.progress().length, 0)
      assert.equal(t.progressRows(), 0)
      // Not switched silently: the mode is still Auto until the viewer chooses.
      assert.equal(t.query<HTMLSelectElement>('select[aria-label="Playback mode"]')!.value, 'auto')
      assert.equal(t.starts().length, 1)
      await t.click('Try Original (not checked)')
      await t.settle(() => t.starts().length === 2, 'explicit Original')
      assert.equal(t.starts()[1].body!.mode, 'direct')
      assert.equal(t.checks().length, 1, 'Original sends no capability check')
      await t.settle(
        () => /Original is not checked against this browser/.test(t.text()),
        'Original note',
      )
    } finally {
      await t.cleanup()
    }
  },
)

test(
  'web Auto: an older server is never described as negotiated; a mismatched answer never opens media',
  { timeout: 60000 },
  async () => {
    const legacy = await setup({
      decode: () => 'unsupported',
      tamper: (path, body) => {
        if (path.endsWith('/playback')) delete body.capabilities
        // A server without capabilities also predates source ownership.
        if (path.endsWith('/playback')) delete body.mediaOwnership
        return body
      },
    })
    try {
      await legacy.settle(() => !!FakeHls.instances[0]?.url, 'legacy Auto media')
      assert.equal(legacy.checks().length, 0)
      assert.equal(legacy.queries.length, 0, 'no observation without exact server facts')
      await legacy.settle(
        () => /This Lantern server did not check device decoding/.test(legacy.text()),
        'legacy notice',
      )
    } finally {
      await legacy.cleanup()
    }
    const tampered = await setup({
      decode: (h) => (h >= 360 ? 'unsupported' : 'supported'),
      tamper: (path, body) => {
        // A server that "negotiates" but keeps serving the removed rung.
        if (path.endsWith('/capabilities')) {
          const caps = body.capabilities as { levels: unknown[] }
          body.levels = caps.levels.map((l) => {
            const {
              frameRate: _f,
              bandwidth: _b,
              videoCodec: _c,
              ...level
            } = l as Record<string, unknown>
            return level
          })
        }
        return body
      },
    })
    try {
      await tampered.settle(
        () => /device check did not match this playback/.test(tampered.text()),
        'mismatch refusal',
      )
      assert.equal(FakeHls.instances.length, 0)
      const id = sessionOf(tampered.checks()[0].path)
      await tampered.settle(
        () => tampered.stops().some((r) => sessionOf(r.path) === id),
        'mismatched session stopped',
      )
      assert.equal(tampered.progressRows(), 0)
    } finally {
      await tampered.cleanup()
    }
  },
)

test(
  'web Auto: leaving while the decoder check is pending discards it; rejected queries stay unknown',
  { timeout: 60000 },
  async () => {
    const t = await setup({ decode: (h) => (h === 240 ? 'throw' : 'supported') })
    try {
      let release!: () => void
      t.setGate(new Promise<void>((r) => (release = r)))
      await t.settle(() => t.queries.length === 3, 'pending queries')
      await t.unmount()
      release()
      await new Promise((r) => setTimeout(r, 100))
      assert.equal(t.checks().length, 0, 'late observation never posted')
      assert.equal(FakeHls.instances.length, 0)
      assert.equal(t.stops().length, 1, 'session stopped on leave')
      assert.equal(t.progressRows(), 0)
    } finally {
      await t.cleanup()
    }
    const unknown = await setup({ decode: (h) => (h === 144 ? 'supported' : 'throw') })
    try {
      await unknown.settle(() => unknown.checks().length === 1, 'check with a rejected query')
      assert.deepEqual(
        (unknown.checks()[0].body!.levels as { id: string; decode: string }[]).map(
          (l) => `${l.id}:${l.decode}`,
        ),
        ['144:supported', '240:unknown', '360:unknown'],
      )
      await unknown.settle(() => !!FakeHls.instances[0]?.url, 'full ladder kept')
      await unknown.settle(() => FakeHls.instances[0].levels.length === 3, 'three variants')
      assert.match(unknown.text(), /support for some Auto qualities; others were not checked/)
      assert.doesNotMatch(unknown.text(), /can decode every Auto quality/)
    } finally {
      await unknown.cleanup()
    }
  },
)
