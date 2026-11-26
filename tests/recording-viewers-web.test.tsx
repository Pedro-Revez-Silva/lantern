/**
 * Web recording viewer lifetimes, end to end. JSX needs Bun:
 *   bun test --timeout 120000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/recording-viewers-web.test.tsx
 * Real RecordingPage/RecordingPlayer, AppProvider, production handleRequest,
 * SQLite and a recording captured by the real DVR worker. Fakes: hls.js (it
 * fetches the real master it is given and reports its renditions; it decodes
 * nothing), happy-dom media, held/tampered replies and the 15 s renewal timer.
 * A captured fragment fetched through the exact viewer URL is decoded by FFmpeg.
 */
import { test, type TestContext } from 'node:test'
// @ts-expect-error -- Bun's runtime module; this file only runs under `bun test`.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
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
import { digest } from '../src/server/store.ts'
import { capturedFixture, frameNumbers } from './helpers/dvr-edits.ts'
import {
  RECORDING_VIEWER_INVALID,
  RECORDING_VIEWER_LOST,
  RECORDING_VIEWER_UNSUPPORTED,
  trustedRecordingMaster,
} from '../src/lib/recording-viewers.ts'

const originalHls = { ...(await import('hls.js')) }
type Handler = (...args: unknown[]) => void
type Track = { name: string; lang?: string }
class FakeHls {
  static instances: FakeHls[] = []
  static isSupported = () => true
  static Events = {
    MANIFEST_PARSED: 'manifest',
    AUDIO_TRACKS_UPDATED: 'audioTracks',
    SUBTITLE_TRACKS_UPDATED: 'subtitleTracks',
    AUDIO_TRACK_SWITCHED: 'audioSwitched',
    ERROR: 'error',
  }
  config: Record<string, unknown>
  url = ''
  attached = false
  handlers = new Map<string, Handler>()
  levels: { height: number; bitrate: number }[] = []
  audioTracks: Track[] = []
  subtitleTracks: Track[] = []
  audioTrack = 0
  subtitleTrack = -1
  subtitleDisplay = false
  autoLevelCapping = -1
  currentLevel = -1
  destroyed = false
  constructor(config: Record<string, unknown>) {
    this.config = config
    FakeHls.instances.push(this)
  }
  on(event: string, handler: Handler) {
    this.handlers.set(event, handler)
  }
  emit(event: string, data?: unknown) {
    if (!this.destroyed) this.handlers.get(event)?.(event, data)
  }
  loadSource(url: string) {
    this.url = url
  }
  attachMedia() {
    this.attached = true
    // Reads the real master it was given; renditions come from the captured playlist.
    void fetch(this.url)
      .then((r) => r.text())
      .then((text) => {
        if (this.destroyed) return
        this.levels = [...text.matchAll(/BANDWIDTH=(\d+)(?:.*?RESOLUTION=\d+x(\d+))?/g)].map(
          (m) => ({ bitrate: Number(m[1]), height: Number(m[2] ?? 0) }),
        )
        const media = (type: string) =>
          [...text.matchAll(new RegExp(`#EXT-X-MEDIA:TYPE=${type},([^\\n]+)`, 'g'))].map((m) => ({
            name: /NAME="([^"]*)"/.exec(m[1])?.[1] ?? '',
            lang: /LANGUAGE="([^"]*)"/.exec(m[1])?.[1],
          }))
        this.audioTracks = media('AUDIO')
        this.subtitleTracks = media('SUBTITLES')
        this.emit('manifest')
        this.emit('audioTracks')
        this.emit('subtitleTracks')
      })
  }
  startLoad() {}
  stopLoad() {}
  destroy() {
    this.destroyed = true
  }
}

type Sent = {
  path: string
  search: string
  method: string
  profile: string | null
  status?: number
}
type Hold = (path: string, method: string) => Promise<void> | undefined
type Tamper = (path: string, method: string, body: unknown, status: number) => unknown

const HISTORY = [
  'dvr_recordings',
  'dvr_tracks',
  'dvr_fragments',
  'dvr_events',
  'titles',
  'episodes',
  'files',
  'progress',
  'viewing_sessions',
  'interests',
]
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
function context() {
  const cleanups: (() => unknown)[] = []
  return {
    t: { after: (fn: () => unknown) => cleanups.push(fn) } as unknown as TestContext,
    done: async () => {
      for (const fn of cleanups.reverse()) await fn()
    },
  }
}
type App = ReturnType<typeof import('../src/lib/client.tsx').useApp>

async function setup(t: TestContext) {
  const f = await capturedFixture(t, { seconds: 8 })
  f.store.run('UPDATE profiles SET can_record=0 WHERE id=?', f.child.id)
  f.store.run(
    'UPDATE profiles SET preferences=? WHERE id=?',
    JSON.stringify({ audioLanguage: 'pt', subtitleLanguage: 'off' }),
    f.child.id,
  )
  // An earlier saved position to resume from.
  f.store.run(
    'INSERT INTO dvr_progress VALUES (?,?,?,?,?,?)',
    f.recording,
    f.child.id,
    3,
    8,
    0,
    Date.now(),
  )
  const raw = (f.request('bootstrap').headers.get('Cookie') ?? '').replace('lantern_device=', '')
  const win = new Window({ url: 'http://lantern.local/recordings/x' })
  const mediaProto = win.HTMLMediaElement.prototype as unknown as Record<string, unknown>
  const mediaDescriptors = new Map(
    ['canPlayType', 'play', 'pause', 'load'].map((name) => [
      name,
      Object.getOwnPropertyDescriptor(mediaProto, name),
    ]),
  )
  mediaProto.canPlayType = () => 'maybe'
  mediaProto.play = () => Promise.resolve()
  mediaProto.pause = () => {}
  mediaProto.load = () => {}
  const previous = new Map(
    GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  )
  for (const name of GLOBALS) {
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

  // Only the shared viewer helper's 15 s renewal is driven by the test.
  const saved = {
    fetch: globalThis.fetch,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  }
  const beats = new Map<object, () => void>()
  globalThis.setInterval = ((fn: () => void, ms?: number, ...args: unknown[]) => {
    if (ms === 15000 && /src\/lib\/recording-viewers\.ts/.test(new Error().stack ?? '')) {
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

  const state = { sent: [] as Sent[], hold: null as Hold | null, tamper: null as Tamper | null }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://lantern.local')
    const headers = new Headers(init?.headers)
    const method = init?.method ?? 'GET'
    const sent: Sent = {
      path: url.pathname,
      search: url.search,
      method,
      profile: headers.get('X-Lantern-Profile'),
    }
    state.sent.push(sent)
    headers.set('Cookie', `lantern_device=${raw}`)
    headers.set('Origin', 'http://lantern.local')
    await state.hold?.(url.pathname, method)
    const { signal: _signal, keepalive: _keepalive, ...rest } = init ?? {}
    const response = await handleRequest(f.store, new Request(url.href, { ...rest, headers }))
    sent.status = response.status
    if (!state.tamper || !response.headers.get('content-type')?.includes('json')) return response
    const body = await response.json()
    const next = state.tamper(url.pathname, method, body, response.status)
    if (next instanceof Response) {
      sent.status = next.status
      return next
    }
    return Response.json(next === undefined ? body : next, { status: response.status })
  }) as typeof fetch

  const { createRoot } = await import('react-dom/client')
  const { AppProvider, useApp } = await import('../src/lib/client.tsx')
  const { RecordingPage } = await import('../src/components/recordings.tsx')
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  })
  const handle = { app: null as App | null, show: (_: boolean) => {} }
  function Probe() {
    handle.app = useApp()
    const [show, setShow] = useState(true)
    handle.show = setShow
    return show ? <RecordingPage id={f.recording} /> : <p>Elsewhere</p>
  }
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <AppProvider>
          <Probe />
        </AppProvider>
      ),
    }),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  const container = win.document.createElement('div')
  win.document.body.appendChild(container)
  const root = createRoot(container as unknown as HTMLElement)
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>,
    )
  })
  const text = () => container.textContent ?? ''
  const settle = async (check: () => boolean, what: string, timeout = 20000) => {
    const end = Date.now() + timeout
    while (!check()) {
      if (Date.now() > end) assert.fail(`Did not reach ${what}: ${text()}`)
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })
    }
  }
  const pause = (ms: number) =>
    act(async () => {
      await new Promise((r) => setTimeout(r, ms))
    })
  const buttonNamed = (name: string) =>
    Array.from(win.document.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === name,
    ) as unknown as HTMLButtonElement | undefined
  const click = async (name: string) => {
    const button = buttonNamed(name)
    assert.ok(button, `Missing button ${name}: ${text()}`)
    await act(async () => button.click())
  }
  const video = () =>
    win.document.querySelector(
      'video[aria-label$="recording player"]',
    ) as unknown as HTMLVideoElement | null
  const fire = async (type: string) =>
    act(async () => {
      video()!.dispatchEvent(new win.Event(type) as unknown as Event)
    })
  const change = async (label: string, value: string) => {
    const el = win.document.querySelector(
      `select[aria-label="${label}"]`,
    ) as unknown as HTMLSelectElement
    assert.ok(el, `Missing ${label}`)
    el.value = value
    await act(async () => {
      el.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event)
    })
  }
  /** happy-dom has no decoder: report a loaded element at a given clock. */
  const at = (seconds: number) => {
    const el = video()!
    Object.defineProperty(el, 'readyState', { configurable: true, value: 4 })
    Object.defineProperty(el, 'currentTime', { configurable: true, writable: true, value: seconds })
  }
  const viewerCalls = () => state.sent.filter((s) => /\/viewer(\/|$)/.test(s.path))
  const opens = () => viewerCalls().filter((s) => s.method === 'POST' && s.path.endsWith('/viewer'))
  const heartbeats = () => viewerCalls().filter((s) => s.path.endsWith('/heartbeat'))
  const closes = () => viewerCalls().filter((s) => s.method === 'DELETE')
  const mediaGets = () => state.sent.filter((s) => /\/(master\.m3u8|track|asset)/.test(s.path))
  const loaded = () => FakeHls.instances.filter((h) => h.url)
  const engine = () => FakeHls.instances.at(-1)!
  const viewerOf = (url: string) => new URL(url, 'http://lantern.local').searchParams.get('viewer')
  const history = () =>
    digest(
      JSON.stringify(HISTORY.map((name) => f.store.all(`SELECT * FROM ${name} ORDER BY rowid`))),
    )
  const progress = (profile = f.child.id) =>
    f.store.one(
      'SELECT position,completed FROM dvr_progress WHERE recording_id=? AND profile_id=?',
      f.recording,
      profile,
    ) as { position: number; completed: number } | undefined
  const select = async (profile: string) => {
    await settle(() => !!handle.app?.data, 'bootstrap')
    await act(async () => handle.app!.select(profile))
  }
  const cleanup = async () => {
    await act(async () => root.unmount())
    client.clear()
    await win.happyDOM.abort()
    for (const [name, descriptor] of mediaDescriptors) {
      if (descriptor) Object.defineProperty(mediaProto, name, descriptor)
      else Reflect.deleteProperty(mediaProto, name)
    }
    globalThis.fetch = saved.fetch
    globalThis.setInterval = saved.setInterval
    globalThis.clearInterval = saved.clearInterval
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    mock.module('hls.js', () => originalHls)
  }
  t.after(cleanup)
  return {
    ...f,
    raw,
    win,
    state,
    beats,
    beat: async () => {
      await act(async () => [...beats.values()].forEach((fn) => fn()))
    },
    handle,
    /**
     * The page's routine 5 s detail refresh, driven explicitly: query-core
     * decided it was server-side when imported before the DOM existed, so its
     * interval timers do not run under this harness.
     */
    poll: () =>
      act(async () => {
        await client.refetchQueries({ queryKey: ['recording'], type: 'active' }).catch(() => {})
      }),
    text,
    settle,
    pause,
    buttonNamed,
    click,
    video,
    fire,
    change,
    at,
    viewerCalls,
    opens,
    heartbeats,
    closes,
    mediaGets,
    loaded,
    engine,
    viewerOf,
    history,
    progress,
    select,
  }
}
function gate() {
  let open!: () => void
  const promise = new Promise<void>((done) => {
    open = done
  })
  return { promise, open }
}
const answered = (calls: () => Sent[], n: number) => () =>
  calls().filter((s) => s.status !== undefined).length === n

test(
  'web Viewer: a checked viewer precedes media, renews playing and paused, survives polls, and closes on leave, ended and profile switch',
  { timeout: 120000 },
  async () => {
    const c = context()
    try {
      const f = await setup(c.t)
      const historyBefore = f.history()
      await f.select(f.child.id)
      await f.settle(() => f.loaded().length === 1 && f.engine().levels.length > 0, 'loaded')
      const [open] = f.opens()
      assert.equal(open.profile, f.child.id)
      assert.equal(open.search, '')
      const viewer = f.viewerOf(f.engine().url)!
      assert.match(viewer, /^[a-f0-9]{32}$/)
      // The trusted same-origin URL; nothing was fetched from the archive before the receipt.
      assert.equal(f.engine().url, trustedRecordingMaster(f.recording, f.child.id, viewer))
      const firstMedia = f.state.sent.findIndex((s) => /master\.m3u8/.test(s.path))
      assert.ok(firstMedia > f.state.sent.indexOf(open))
      // Resume and preferred audio/subtitle choices are preserved.
      assert.equal(f.engine().config.startPosition, 3)
      assert.ok(f.engine().audioTracks.length >= 2, 'captured audio renditions')
      const pt = f.engine().audioTracks.findIndex((a) => /^(pt|por)/.test(a.lang ?? ''))
      assert.equal(f.engine().audioTrack, pt)
      assert.equal(f.engine().subtitleTrack, -1)

      // The URLs the player uses work through the real server and serve decodable media.
      const master = await (await fetch(f.engine().url)).text()
      const track = master.split('\n').find((line) => line.startsWith('/api/'))!
      assert.equal(f.viewerOf(track), viewer)
      const list = await (await fetch(track)).text()
      const fragment = list.split('\n').find((line) => line.startsWith('/api/'))!
      assert.equal(f.viewerOf(fragment), viewer)
      const file = join(f.root, 'web-viewer-fragment.ts')
      await writeFile(file, Buffer.from(await (await fetch(fragment)).arrayBuffer()))
      const frames = await frameNumbers(file)
      assert.ok(frames.length >= 24)
      assert.deepEqual(
        frames,
        Array.from({ length: frames.length }, (_, i) => i),
      )

      // Renewal while playing and while paused writes no history.
      f.at(5)
      assert.equal(f.beats.size, 1)
      const mid = f.history(),
        progressMid = f.progress()
      await f.beat()
      await f.settle(answered(f.heartbeats, 1), 'renewal')
      await f.fire('pause')
      await f.beat()
      await f.settle(answered(f.heartbeats, 2), 'paused renewal')
      assert.equal(f.history(), mid)
      assert.ok(f.heartbeats().every((s) => s.profile === f.child.id && s.search === ''))
      assert.equal(f.progress()!.completed, progressMid!.completed)
      // No overlapping renewals.
      const slow = gate()
      f.state.hold = (path) => (path.endsWith('/heartbeat') ? slow.promise : undefined)
      await f.beat()
      await f.beat()
      assert.equal(f.heartbeats().length, 3)
      slow.open()
      f.state.hold = null
      await f.settle(answered(f.heartbeats, 3), 'held renewal')

      // Routine detail polls (and a transient 503 poll) neither reopen nor remount.
      let failPoll = true
      f.state.tamper = (path, method) => {
        if (failPoll && method === 'GET' && path === `/api/recordings/${f.recording}`) {
          failPoll = false
          return Response.json({ error: 'Temporarily unavailable.' }, { status: 503 })
        }
        return undefined
      }
      const polls = () =>
        f.state.sent.filter(
          (s) => s.method === 'GET' && s.path === `/api/recordings/${f.recording}`,
        )
      const pollsBefore = polls().length
      await f.poll()
      await f.pause(30)
      assert.ok(f.video(), 'player kept across a transient poll failure')
      await f.poll()
      await f.pause(30)
      assert.equal(polls().length, pollsBefore + 2)
      f.state.tamper = null
      assert.equal(failPoll, false)
      assert.equal(f.opens().length, 1)
      assert.equal(FakeHls.instances.length, 1)
      assert.equal(f.engine().destroyed, false)
      assert.ok(f.video(), 'player kept across a transient poll failure')

      // Leaving: teardown then one close with the original profile; the viewer is gone.
      await act(async () => f.handle.show(false))
      await f.settle(() => f.closes().length === 1, 'close on leave')
      assert.equal(f.engine().destroyed, true)
      assert.equal(f.closes()[0].profile, f.child.id)
      assert.equal(f.closes()[0].path, `/api/recordings/${f.recording}/viewer/${viewer}`)
      assert.equal(f.beats.size, 0)
      await f.settle(answered(f.closes, 1), 'close answered')
      assert.equal(f.closes()[0].status, 200)
      assert.equal(
        (await fetch(trustedRecordingMaster(f.recording, f.child.id, viewer))).status,
        410,
      )

      // Reopen: a fresh viewer resumes where it left.
      await act(async () => f.handle.show(true))
      await f.settle(() => f.loaded().length === 2, 'reopened')
      const second = f.viewerOf(f.engine().url)!
      assert.notEqual(second, viewer)
      assert.equal(f.engine().config.startPosition, 5)

      // Ended: completion saved, picture cleared, viewer closed, explicit Play again.
      await f.settle(() => f.engine().levels.length > 0, 'second manifest')
      f.at(8)
      await f.fire('ended')
      await f.settle(() => f.closes().length === 2 && /Finished/.test(f.text()), 'ended')
      assert.ok(f.closes()[1].path.endsWith(second))
      assert.equal(f.engine().destroyed, true)
      assert.equal(f.beats.size, 0)
      await f.settle(() => f.progress()?.completed === 1, 'completed progress')
      await f.click('Play again')
      await f.settle(() => f.loaded().length === 3, 'play again')
      const third = f.viewerOf(f.engine().url)!
      assert.notEqual(third, second)
      assert.equal(f.engine().config.startPosition, 0)

      // Actual profile switch while a renewal is slow.
      await f.settle(() => f.engine().levels.length > 0, 'third manifest')
      const late = gate()
      f.state.hold = (path) => (path.endsWith('/heartbeat') ? late.promise : undefined)
      await f.beat()
      await act(async () => f.handle.app!.switchProfile())
      await f.settle(() => f.closes().length === 3, 'close on profile switch')
      await f.select(f.owner.id)
      await f.settle(() => f.loaded().length === 4, 'owner player')
      late.open()
      f.state.hold = null
      await f.settle(answered(f.heartbeats, 4), 'late renewal answered')
      await f.pause(50)
      assert.doesNotMatch(f.text(), /Playback stopped/)
      assert.equal(f.engine().destroyed, false, 'the newer attempt is untouched')
      const ownerViewer = f.viewerOf(f.engine().url)!
      const childCalls = f.viewerCalls().filter((s) => !s.path.includes(ownerViewer))
      assert.ok(
        childCalls
          .filter((s) => s.method !== 'POST' || !s.path.endsWith('/viewer'))
          .every((s) => s.profile === f.child.id),
        'child viewer cleanup never uses the new profile',
      )
      // Web clears the profile before unmount, so this close is refused and expiry covers it.
      assert.equal(f.closes()[2].profile, f.child.id)
      assert.ok(f.closes()[2].path.endsWith(third))
      assert.equal(f.history(), historyBefore)
    } finally {
      await c.done()
    }
  },
)

test(
  'web refusals, malformed receipts, older servers and late replies stop with explicit Retry and never open untracked media',
  { timeout: 120000 },
  async () => {
    const c = context()
    try {
      const f = await setup(c.t)
      // A refused start: no engine source, no archive request, explicit Retry only.
      f.state.tamper = (path, method) =>
        method === 'POST' && path.endsWith('/viewer')
          ? Response.json(
              { error: 'Close another recording player before opening this one.' },
              { status: 429 },
            )
          : undefined
      await f.select(f.child.id)
      await f.settle(() => /Close another recording player/.test(f.text()), 'refused')
      assert.ok(f.buttonNamed('Retry playback'))
      assert.equal(f.loaded().length, 0)
      assert.equal(f.mediaGets().length, 0)
      // A routine detail refresh does not discard the stopped state or restart it.
      const polls = () =>
        f.state.sent.filter(
          (s) => s.method === 'GET' && s.path === `/api/recordings/${f.recording}`,
        )
      const before = polls().length
      await f.poll()
      await f.pause(50)
      assert.equal(polls().length, before + 1)
      assert.equal(f.opens().length, 1, 'no automatic retry')
      assert.match(f.text(), /Close another recording player/)

      // Malformed or substituted receipts are refused; each issued grant is closed.
      const substitutions: [string, (r: Record<string, unknown>) => Record<string, unknown>][] = [
        ['recording', (r) => ({ ...r, recordingId: 'f'.repeat(32) })],
        ['profile', (r) => ({ ...r, profileId: f.owner.id })],
        ['foreign URL', (r) => ({ ...r, masterUrl: `https://elsewhere.test${r.masterUrl}` })],
        [
          'dropped viewer',
          (r) => ({ ...r, masterUrl: String(r.masterUrl).replace(/&viewer=[a-f0-9]+/, '') }),
        ],
        ['token', (r) => ({ ...r, id: 'not-a-token' })],
      ]
      for (const [name, changed] of substitutions) {
        const issued: string[] = []
        f.state.tamper = (path, method, body) => {
          if (method !== 'POST' || !path.endsWith('/viewer')) return undefined
          issued.push((body as { id: string }).id)
          return changed(body as Record<string, unknown>)
        }
        const closes = f.closes().length
        await f.click('Retry playback')
        await f.settle(() => f.text().includes(RECORDING_VIEWER_INVALID), name)
        assert.equal(f.loaded().length, 0, name)
        assert.equal(f.mediaGets().length, 0, name)
        if (name === 'token') {
          // An unreadable token cannot be closed; the server expires it.
          await f.pause(30)
          assert.equal(f.closes().length, closes)
        } else {
          await f.settle(() => f.closes().length === closes + 1, `close ${name}`)
          assert.ok(f.closes().at(-1)!.path.endsWith(issued[0]), name)
          assert.equal(f.closes().at(-1)!.profile, f.child.id)
        }
      }
      f.state.tamper = null

      // Playing, then a refused renewal stops and clears media and keeps the position and choices.
      await f.click('Retry playback')
      await f.settle(() => f.loaded().length === 1 && f.engine().levels.length > 0, 'playing')
      const first = f.engine()
      await f.change(
        'Recording audio',
        String(first.audioTracks.findIndex((a) => !/^(pt|por)/.test(a.lang ?? ''))),
      )
      const chosen = first.audioTrack
      f.at(4)
      f.state.tamper = (path) =>
        path.endsWith('/heartbeat')
          ? Response.json({ error: 'This recording viewer expired.' }, { status: 410 })
          : undefined
      await f.beat()
      await f.settle(() => f.text().includes(RECORDING_VIEWER_LOST), 'lost')
      assert.equal(first.destroyed, true, 'media stopped and cleared')
      assert.equal(f.video()!.getAttribute('src'), null)
      await f.settle(
        () => f.closes().some((s) => s.path.endsWith(f.viewerOf(first.url)!)),
        'closed',
      )
      f.state.tamper = null
      assert.equal(f.beats.size, 0)
      const opensNow = f.opens().length
      const pollsNow = polls().length
      await f.poll()
      await f.pause(50)
      assert.equal(polls().length, pollsNow + 1)
      assert.equal(f.opens().length, opensNow, 'no automatic restart after a poll')
      assert.match(f.text(), new RegExp(RECORDING_VIEWER_LOST.slice(0, 40)))
      // Choosing a cap on a stopped player keeps its Retry.
      if (f.win.document.querySelector('select[aria-label="Recording quality cap"]')) {
        await f.change('Recording quality cap', '-1')
        assert.ok(f.buttonNamed('Retry playback'))
      }
      await f.click('Retry playback')
      await f.settle(() => f.loaded().length === 2 && f.engine().levels.length > 0, 'retried')
      assert.notEqual(f.viewerOf(f.engine().url), f.viewerOf(first.url))
      assert.equal(f.engine().config.startPosition, 4, 'resumes where it stopped')
      assert.equal(f.engine().audioTrack, chosen, 'explicit audio choice kept')

      // A fatal media error also stops and clears, closing the viewer.
      const current = f.engine()
      await act(async () => current.emit('error', { fatal: true }))
      await f.settle(() => /could not continue/.test(f.text()), 'media failure')
      assert.equal(current.destroyed, true)
      await f.settle(
        () => f.closes().some((s) => s.path.endsWith(f.viewerOf(current.url)!)),
        'closed after media failure',
      )

      // A slow start overtaken by leaving: the late grant is closed, never loaded.
      const slow = gate()
      f.state.hold = (path, method) =>
        method === 'POST' && path.endsWith('/viewer') ? slow.promise : undefined
      const loadedBefore = f.loaded().length,
        closesBefore = f.closes().length
      await f.click('Retry playback')
      await f.settle(() => f.opens().length === opensNow + 2, 'slow start sent')
      await act(async () => f.handle.show(false))
      slow.open()
      f.state.hold = null
      await f.settle(() => f.closes().length === closesBefore + 1, 'late grant closed')
      await f.pause(50)
      assert.equal(f.loaded().length, loadedBefore)
      assert.equal(f.beats.size, 0)

      // An older server keeps the previous untracked path, with no viewer details shown.
      const viewersBefore = f.viewerCalls().length
      f.state.tamper = (path, method, body) => {
        if (method === 'GET' && path === `/api/recordings/${f.recording}`) {
          const { viewerProtocol: _, ...older } = body as Record<string, unknown>
          return older
        }
        return undefined
      }
      await act(async () => f.handle.show(true))
      await f.settle(() => f.loaded().length === loadedBefore + 1, 'legacy')
      assert.equal(
        f.engine().url,
        `/api/recordings/${f.recording}/master.m3u8?profile=${f.child.id}`,
      )
      assert.equal(f.viewerCalls().length, viewersBefore)
      assert.equal(f.beats.size, 0)
      assert.doesNotMatch(f.text(), /viewer/i)
      await act(async () => f.handle.show(false))
      assert.equal(f.viewerCalls().length, viewersBefore, 'nothing to close')

      // Only an omitted advertisement is legacy; explicit null is unreadable.
      for (const advertised of [2, null]) {
        f.state.tamper = (path, method, body) =>
          method === 'GET' && path === `/api/recordings/${f.recording}`
            ? { ...(body as object), viewerProtocol: advertised }
            : undefined
        await act(async () => f.handle.show(true))
        await f.settle(
          () =>
            f.text().includes(RECORDING_VIEWER_UNSUPPORTED) || f.loaded().length > loadedBefore + 1,
          'unsupported',
        )
        assert.ok(f.text().includes(RECORDING_VIEWER_UNSUPPORTED))
        assert.equal(f.loaded().length, loadedBefore + 1)
        assert.equal(f.viewerCalls().length, viewersBefore)
        if (advertised === 2) await act(async () => f.handle.show(false))
      }

      // A refused (4xx) detail poll never keeps showing cached private details or the player.
      f.state.tamper = (path, method) =>
        method === 'GET' && path === `/api/recordings/${f.recording}`
          ? Response.json({ error: 'Recording unavailable.' }, { status: 404 })
          : undefined
      await f.poll()
      await f.settle(() => !f.video(), 'player removed after refusal')
      assert.match(f.text(), /Recording unavailable/)
    } finally {
      await c.done()
    }
  },
)

test(
  'recording end never claims a completion save succeeded when its request failed',
  { timeout: 120000 },
  async () => {
    for (const fail of [true, false]) {
      const c = context()
      try {
        const f = await setup(c.t)
        await f.select(f.child.id)
        await f.settle(() => f.loaded().length === 1 && f.engine().levels.length > 0, 'loaded')
        if (fail)
          f.state.hold = (path, method) =>
            method === 'POST' && path === `/api/recordings/${f.recording}/progress`
              ? Promise.reject(new TypeError('Failed to fetch'))
              : undefined
        f.at(8)
        await f.fire('ended')
        await f.settle(() => /Finished/.test(f.text()), 'finished')
        await f.pause(100)
        assert.doesNotMatch(f.text(), /Your progress is saved/)
        if (fail) assert.notEqual(f.progress()?.completed, 1)
        else assert.equal(f.progress()?.completed, 1)
        assert.equal(f.beats.size, 0)
        assert.equal(f.closes().length, 1)
      } finally {
        await c.done()
      }
    }
  },
)
