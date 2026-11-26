/**
 * Web player DVB (dvb_subtitle) burn-in tests against the real app, provider and
 * HTTP handler. The exact media URL attached to the video element is fetched
 * and its frames decoded with FFmpeg; this does not establish browser decoding.
 * JSX needs Bun: bun test --timeout 90000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/dvb-captions-web.test.tsx
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router'
import { Store, id, digest } from '../src/server/store.ts'
import {
  attachAccount,
  createAccount,
  profiles,
  selectProfile,
  active,
} from '../src/server/domain.ts'
import { saveVersionProgress } from '../src/server/media-versions.ts'
import { DVB_FORCED_UNAVAILABLE } from '../src/server/dvb-captions.ts'
import { versionedHandler } from './helpers/media-versions.ts'
import { frames } from './helpers/pgs-fixture.ts'
import { DVB_GEOMETRY, dvbClientMedia, dvbPixel } from './helpers/dvb-clients.ts'

type Sent = { path: string; method: string; body: Record<string, unknown> | null }

async function setup(options: { older?: boolean } = {}) {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await mkdtemp(resolve('.data/test-tmp/dvb-captions-web-'))
  const store = new Store(':memory:', {
    mediaRoot: join(root, 'media'),
    playbackCacheRoot: join(root, 'cache'),
  })
  const account = await createAccount(store, 'dvb-web', 'public-dvb-web', 'Owner')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const owner = profiles(store, device)[0]
  await selectProfile(store, device, owner.id)
  store.run(
    'UPDATE profiles SET preferences=? WHERE id=?',
    JSON.stringify({ subtitleLanguage: 'en', audioLanguage: 'en' }),
    owner.id,
  )
  store.run("INSERT INTO titles (id,name,age_rating,year) VALUES ('film','DVB film',12,2026)")
  // 16:9 PAL: streams 3 DVB (English), 4 DVB (por), 5 SubRip.
  const { a, b } = await dvbClientMedia(join(root, 'media', 'film'))
  store.run(
    "INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES ('film-dvb','film',?,'video/x-matroska',16,'576p'),('film-other','film',?,'video/x-matroska',8,'480p')",
    a,
    b,
  )
  saveVersionProgress(store, active(store, device), 'film', {
    itemId: 'film',
    fileId: 'film-dvb',
    position: 5,
    duration: 17.5,
    completed: false,
  })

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
  const savedFetch = globalThis.fetch
  const handle = versionedHandler(store)
  const sent: Sent[] = []
  const sessions: { id: string; burnIn: number | null; mode: unknown }[] = []
  const control = {
    gate: null as Promise<void> | null,
    older: !!options.older,
    /** Alters a playback reply (a server echoing another track). */
    rewrite: null as ((data: Record<string, unknown>) => void) | null,
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://lantern.local')
    const headers = new Headers(init?.headers)
    headers.set('Cookie', `lantern_device=${raw}`)
    headers.set('Origin', 'http://lantern.local')
    let body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
    sent.push({ path: url.pathname + url.search, method: init?.method ?? 'GET', body })
    const { signal: _signal, keepalive: _keepalive, ...rest } = init ?? {}
    const playback = url.pathname.endsWith('/playback') && init?.method === 'POST'
    if (playback && control.older && body) {
      // An older lenient server: the mode is dropped and never echoed (it draws All).
      const { burnInSubtitleMode: _ignored, ...older } = body
      body = older
      rest.body = JSON.stringify(older)
    }
    const response = await handle(new Request(url.href, { ...rest, headers }))
    if (control.older && response.ok && /\/capabilities$/.test(url.pathname)) {
      // The older server's negotiated answer has no mode either.
      const answer = await response.json()
      delete answer.burnInSubtitleMode
      // It also predates source ownership (docs/playback-ownership.md).
      delete answer.mediaOwnership
      return Response.json(answer)
    }
    if (playback && response.ok) {
      const data = await response.clone().json()
      if (control.older) delete data.burnInSubtitleMode
      if (control.older) delete data.mediaOwnership
      control.rewrite?.(data)
      sessions.push({
        id: data.id,
        burnIn: data.burnInSubtitleTrack ?? null,
        mode: data.burnInSubtitleMode,
      })
      if (control.gate) await control.gate
      return Response.json(data)
    }
    return response
  }) as typeof fetch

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
  const query = <T,>(selector: string) =>
    win.document.querySelector(selector) as unknown as T | null
  const fire = async (target: unknown, type: string) => {
    await act(async () => {
      ;(target as EventTarget).dispatchEvent(
        new win.Event(type, { bubbles: true }) as unknown as Event,
      )
    })
  }
  const change = async (selector: string, value: string) => {
    const el = query<HTMLSelectElement>(selector)!
    el.value = value
    await fire(el, 'change')
  }
  const buttonNamed = (text: string) =>
    (Array.from(win.document.querySelectorAll('button')) as unknown as HTMLButtonElement[]).find(
      (b) => b.textContent?.trim() === text,
    )
  const click = async (text: string) => {
    const button = buttonNamed(text)
    assert.ok(button, `Missing button ${text}`)
    await act(async () => {
      button.click()
    })
  }
  const playbacks = () => sent.filter((r) => r.method === 'POST' && /\/playback$/.test(r.path))
  const video = () => query<HTMLVideoElement>('video')!
  /** The session whose media the element has, if any. */
  const current = () => sessions.find((s) => video().src.includes(`/api/playback/${s.id}/`))
  const attached = () => {
    const last = sessions.at(-1)
    return !!last && current() === last
  }
  /** Plays to `seconds` after the verified session's media is attached. */
  const playTo = async (seconds: number) => {
    await settle(attached, 'verified media attached')
    await fire(video(), 'loadedmetadata')
    ;(video() as unknown as { currentTime: number }).currentTime = seconds
    await fire(video(), 'timeupdate')
  }
  /** Decodes the frame the attached URL serves at `seconds` (exact URL the element got). */
  const attachedAt = async (seconds: number) => {
    const src = new URL(video().src)
    const auth = { headers: { Cookie: `lantern_device=${raw}` } }
    const master = await (await handle(new Request(src, auth))).text()
    const level = new URL(
      master.split('\n').find((l) => l.startsWith('level/'))!,
      src,
    )
    const playlist = await (await handle(new Request(level, auth))).text()
    const index = Math.floor(seconds / 8)
    const entry = playlist.split('\n').filter((l) => l.includes('segment/'))[index]
    const response = await handle(new Request(new URL(entry, level), auth))
    assert.equal(response.status, 200)
    const height = Number(/segment\/(\d+)\//.exec(entry)![1])
    const geometry = DVB_GEOMETRY[height]
    const [pixel] = await frames(
      Buffer.from(await response.arrayBuffer()),
      geometry[0],
      geometry[1],
      [Math.round((seconds - index * 8) * 25)],
    )
    // Coded DVB coordinates → the square-pixel output picture.
    return (x: number, y: number) => pixel((x * geometry[0]) / 720, (y * geometry[1]) / 576)
  }
  const progress = () =>
    store.one(
      "SELECT position FROM media_version_progress WHERE profile_id=? AND file_id='film-dvb'",
      owner.id,
    )?.position as number | undefined
  let unmounted = false
  const unmount = async () => {
    if (unmounted) return
    unmounted = true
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
    await rm(root, { recursive: true, force: true })
  }
  return {
    sent,
    sessions,
    control,
    settle,
    query,
    fire,
    change,
    click,
    buttonNamed,
    playbacks,
    video,
    attached,
    current,
    playTo,
    attachedAt,
    progress,
    unmount,
    cleanup,
    container,
  }
}
const DISPLAY = 'select[aria-label="Burned-in captions"]'
const option = (t: Awaited<ReturnType<typeof setup>>, value: string) =>
  t.query<HTMLOptionElement>(`#subtitle-track option[value="${value}"]`)

test(
  'web DVB burn-in is explicit, names its format, decodes from the exact URL, refuses Forced visibly and recovers',
  { timeout: 120000 },
  async () => {
    const t = await setup()
    try {
      await t.settle(() => !!option(t, 'embedded-3'), 'tracks')
      assert.equal('burnInSubtitleTrack' in t.playbacks()[0].body!, false, 'nothing automatic')
      const subtitles = t.query<HTMLSelectElement>('#subtitle-track')!
      assert.equal(subtitles.value, 'embedded-5', 'the English preference picks the text track')
      assert.equal(option(t, 'embedded-3')!.textContent, 'English · DVB · Burn into video (Auto)')
      assert.equal(
        option(t, 'embedded-4')!.textContent,
        'PT · dvb_subtitle · Burn into video (Auto)',
      )
      assert.equal(option(t, 'embedded-3')!.disabled, false)
      assert.equal(t.query('video track#embedded-3'), null, 'no WebVTT for a DVB track')
      await t.playTo(5)

      await t.change('#subtitle-track', 'embedded-3')
      await t.settle(() => t.playbacks().length === 2 && t.attached(), 'DVB attached')
      let opened = t.playbacks().at(-1)!
      assert.deepEqual(
        [
          opened.body!.burnInSubtitleTrack,
          opened.body!.mode,
          opened.body!.startTime,
          'burnInSubtitleMode' in opened.body!,
        ],
        [3, 'auto', 5, false],
      )
      assert.match(t.container.textContent!, /drawn into the video by the server/)
      let at = await t.attachedAt(5)
      assert.ok(dvbPixel(at, 'red'), 'the red cue is drawn from the exact attached URL')
      assert.ok(dvbPixel(at, 'none', 500, 130))
      at = await t.attachedAt(10)
      assert.ok(dvbPixel(at, 'green', 500, 130))
      assert.ok(dvbPixel(at, 'none'))

      // Forced captions only: DVB has no forced marks. Refused before any
      // session, explained, with a way back to All or Off.
      await t.playTo(10)
      const before = t.sessions.length
      await t.change(DISPLAY, 'forced-only')
      await t.settle(() => !!t.query('[role="alert"]'), 'refusal')
      assert.ok(
        t.query<HTMLElement>('[role="alert"]')!.textContent!.includes(DVB_FORCED_UNAVAILABLE),
      )
      assert.equal(t.sessions.length, before, 'no session for the refusal')
      assert.equal(t.buttonNamed('Try Original'), undefined)
      assert.ok(t.buttonNamed('Turn off captions'))
      await t.click('Show all captions')
      await t.settle(() => t.attached() && t.sessions.length === before + 1, 'All recovered')
      opened = t.playbacks().at(-1)!
      assert.deepEqual(
        [
          opened.body!.burnInSubtitleTrack,
          'burnInSubtitleMode' in opened.body!,
          opened.body!.startTime,
        ],
        [3, false, 10],
      )
      assert.equal(t.query<HTMLSelectElement>(DISPLAY)!.value, 'all')

      // Audio keeps the track.
      await t.change('#audio-track', '2')
      await t.settle(
        () => t.attached() && t.playbacks().at(-1)!.body!.audioTrack === 2,
        'audio reopen',
      )
      opened = t.playbacks().at(-1)!
      assert.deepEqual([opened.body!.audioTrack, opened.body!.burnInSubtitleTrack], [2, 3])

      // The other DVB track starts at All.
      await t.playTo(6)
      await t.change('#subtitle-track', 'embedded-4')
      await t.settle(() => t.attached() && t.sessions.at(-1)!.burnIn === 4, 'track 4')
      at = await t.attachedAt(6)
      assert.ok(dvbPixel(at, 'blue', 300, 230))
      assert.ok(dvbPixel(at, 'none'))

      // A server echoing another track is stopped before any media opens.
      t.control.rewrite = (data) => {
        if (data.burnInSubtitleTrack === 3) data.burnInSubtitleTrack = 4
      }
      const wrong = t.sessions.length
      await t.change('#subtitle-track', 'embedded-3')
      await t.settle(
        () => !!t.query('[role="alert"]') && t.sessions.length === wrong + 1,
        'echo refusal',
      )
      const mismatched = t.sessions.at(-1)!
      assert.equal(t.current(), undefined, 'the mismatched session never attached')
      await t.settle(
        () =>
          t.sent.some(
            (r) => r.method === 'POST' && r.path === `/api/playback/${mismatched.id}/stop`,
          ),
        'mismatched session stopped',
      )
      t.control.rewrite = null
      await t.click('Turn off captions')
      await t.settle(() => t.attached() && t.sessions.at(-1)!.burnIn === null, 'off')
      opened = t.playbacks().at(-1)!
      assert.equal('burnInSubtitleTrack' in opened.body!, false)
      assert.equal(opened.body!.startTime, 6)

      // A version change discards the file-local DVB choice.
      await t.change('#subtitle-track', 'embedded-3')
      await t.settle(() => t.attached() && t.sessions.at(-1)!.burnIn === 3, 'DVB again')
      await t.change('select[aria-label="Version"]', 'film-other')
      await t.settle(() => !!t.query('dialog[open]'), 'switch dialog')
      await t.click('Start Version 2 from the beginning')
      await t.settle(
        () => t.playbacks().at(-1)!.body!.fileId === 'film-other' && t.attached(),
        'other version',
      )
      assert.equal('burnInSubtitleTrack' in t.playbacks().at(-1)!.body!, false)
      assert.equal(t.query(DISPLAY), null)

      // Back while a DVB reopen is pending: the late session is stopped, never attached.
      await t.change('#subtitle-track', 'embedded-3')
      await t.settle(() => t.attached() && t.sessions.at(-1)!.burnIn === 3, 'DVB on version 2')
      let release!: () => void
      t.control.gate = new Promise<void>((r) => (release = r))
      const created = t.sessions.length
      await t.change('#audio-track', '2')
      await t.settle(() => t.sessions.length === created + 1, 'pending session created')
      const late = t.sessions.at(-1)!
      await t.unmount()
      release()
      t.control.gate = null
      await new Promise((r) => setTimeout(r, 200))
      assert.ok(
        t.sent.some((r) => r.method === 'POST' && r.path.includes(`${late.id}/stop`)),
        'a late result after Back is stopped',
      )
    } finally {
      await t.cleanup()
    }
  },
)
