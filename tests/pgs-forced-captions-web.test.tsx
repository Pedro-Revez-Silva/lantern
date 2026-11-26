/**
 * Web player Forced-captions-only tests against the real app, provider and HTTP
 * handler. The exact media URL attached to the video element is fetched and its
 * frames decoded with FFmpeg; this does not establish browser decoding.
 * JSX needs Bun: bun test --timeout 60000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/pgs-forced-captions-web.test.tsx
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
import { versionedHandler } from './helpers/media-versions.ts'
import { PGS_TRACK_A, colour, frames, pgsForcedTrack, pgsVideo } from './helpers/pgs-fixture.ts'

type Sent = { path: string; method: string; body: Record<string, unknown> | null }

async function setup(options: { older?: boolean } = {}) {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await mkdtemp(resolve('.data/test-tmp/pgs-forced-web-'))
  const store = new Store(':memory:', {
    mediaRoot: join(root, 'media'),
    playbackCacheRoot: join(root, 'cache'),
  })
  const account = await createAccount(store, 'pgs-forced-web', 'public-pgs-forced-web', 'Owner')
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
  store.run("INSERT INTO titles (id,name,age_rating,year) VALUES ('film','Forced film',12,2026)")
  // Streams: 3 mixed marks, 4 unmarked, 5 SubRip.
  const a = await pgsVideo(join(root, 'media', 'film', 'forced.mkv'), {
    seconds: 24,
    text: true,
    tracks: [pgsForcedTrack('mixed'), pgsForcedTrack('none')],
  })
  const b = await pgsVideo(join(root, 'media', 'film', 'other.mkv'), {
    seconds: 8,
    tracks: [PGS_TRACK_A.slice(0, 2)],
  })
  store.run(
    "INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES ('film-forced','film',?,'video/x-matroska',24,'360p'),('film-other','film',?,'video/x-matroska',8,'360p')",
    a,
    b,
  )
  saveVersionProgress(store, active(store, device), 'film', {
    itemId: 'film',
    fileId: 'film-forced',
    position: 9,
    duration: 25.5,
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
  const control = { gate: null as Promise<void> | null, older: !!options.older }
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
  /** Decodes the chunk the attached URL serves for `seconds` (exact URL the element got). */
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
    const geometry = { 144: [256, 144], 240: [426, 240], 360: [640, 360] }[height]!
    const [pixel] = await frames(
      Buffer.from(await response.arrayBuffer()),
      geometry[0],
      geometry[1],
      [Math.round((seconds - index * 8) * 24)],
    )
    return (x: number, y: number) => colour(pixel((x * geometry[0]) / 640, (y * geometry[1]) / 360))
  }
  const progress = () =>
    store.one(
      "SELECT position FROM media_version_progress WHERE profile_id=? AND file_id='film-forced'",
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

test(
  'web Forced captions only is explicit, server-acknowledged, decoded from the exact URL and carried/reset correctly',
  { timeout: 60000 },
  async () => {
    const t = await setup()
    try {
      await t.settle(() => !!t.query('#subtitle-track option[value="embedded-3"]'), 'tracks')
      assert.equal(t.query(DISPLAY), null, 'no display choice without a burned-in track')
      assert.equal('burnInSubtitleMode' in t.playbacks()[0].body!, false)
      await t.playTo(9)
      // All captions on the mixed track: older request shape, every caption drawn.
      await t.change('#subtitle-track', 'embedded-3')
      await t.settle(() => t.playbacks().length === 2 && t.attached(), 'All attached')
      let opened = t.playbacks().at(-1)!
      assert.deepEqual([opened.body!.burnInSubtitleTrack, opened.body!.startTime], [3, 9])
      assert.equal('burnInSubtitleMode' in opened.body!, false, 'All keeps the older request')
      assert.equal(t.sessions.at(-1)!.mode, 'all')
      const display = t.query<HTMLSelectElement>(DISPLAY)!
      assert.equal(display.value, 'all')
      assert.deepEqual(
        Array.from(display.options).map((o) => [o.value, o.textContent]),
        [
          ['all', 'All captions'],
          ['forced-only', 'Forced captions only'],
        ],
      )
      const all = await t.attachedAt(13)
      assert.deepEqual([all(140, 320), all(130, 115)], ['red', 'green'])

      // Forced only: same file, track, audio and verified position.
      await t.playTo(10)
      await t.change(DISPLAY, 'forced-only')
      await t.settle(() => t.playbacks().length === 3 && t.attached(), 'Forced attached')
      opened = t.playbacks().at(-1)!
      assert.deepEqual(
        [
          opened.body!.fileId,
          opened.body!.burnInSubtitleTrack,
          opened.body!.burnInSubtitleMode,
          opened.body!.startTime,
          opened.body!.mode,
        ],
        ['film-forced', 3, 'forced-only', 10, 'auto'],
      )
      assert.equal(t.sessions.at(-1)!.mode, 'forced-only')
      assert.equal(t.query<HTMLSelectElement>('#subtitle-track')!.value, 'embedded-3')
      assert.match(t.container.textContent!, /Only captions this track marks as forced are drawn/)
      assert.equal(
        t.query<HTMLSelectElement>(DISPLAY)!.getAttribute('aria-describedby'),
        'burn-in-forced-note',
      )
      const mode = t.query<HTMLSelectElement>('select[aria-label="Playback mode"]')!
      assert.equal(mode.querySelector<HTMLOptionElement>('option[value="direct"]')!.disabled, true)
      assert.equal(mode.querySelector<HTMLOptionElement>('option[value="remux"]')!.disabled, true)
      const forced = await t.attachedAt(13)
      assert.deepEqual([forced(140, 320), forced(130, 115)], ['none', 'green'])
      const swapped = await t.attachedAt(7)
      assert.deepEqual([swapped(140, 320), swapped(460, 55)], ['red', 'none'])
      assert.equal(t.container.textContent!.includes('pgs-burn'), false, 'no internals shown')

      // Audio and retry reopens carry Forced.
      await t.playTo(11)
      await t.change('#audio-track', '2')
      await t.settle(() => t.playbacks().length === 4 && t.attached(), 'audio reopen')
      opened = t.playbacks().at(-1)!
      assert.deepEqual(
        [
          opened.body!.audioTrack,
          opened.body!.burnInSubtitleTrack,
          opened.body!.burnInSubtitleMode,
          opened.body!.startTime,
        ],
        [2, 3, 'forced-only', 11],
      )
      await t.playTo(11.5)
      await t.fire(t.video(), 'error')
      await t.settle(() => !!t.query('[role="alert"]'), 'decode error')
      assert.ok(t.buttonNamed('Show all captions'), 'Forced failures offer All')
      await t.click('Retry Auto')
      await t.settle(() => t.playbacks().length === 5 && t.attached(), 'retry reopen')
      opened = t.playbacks().at(-1)!
      assert.deepEqual(
        [opened.body!.burnInSubtitleMode, opened.body!.audioTrack, opened.body!.startTime],
        ['forced-only', 2, 11.5],
      )

      // Busy: a display change while the next attempt is pending is ignored.
      let release!: () => void
      t.control.gate = new Promise<void>((r) => {
        release = r
      })
      await t.playTo(12)
      await t.change(DISPLAY, 'all')
      await t.settle(() => t.playbacks().length === 6, 'pending All reopen')
      await t.settle(() => t.sessions.length === 6, 'pending session created')
      assert.equal(t.query<HTMLSelectElement>(DISPLAY)!.getAttribute('aria-disabled'), 'true')
      await t.change(DISPLAY, 'forced-only')
      assert.equal(t.playbacks().length, 6, 'no second attempt while busy')
      assert.equal(t.query<HTMLSelectElement>(DISPLAY)!.value, 'all')
      t.control.gate = null
      release()
      await t.settle(() => t.attached(), 'All attached after the gate')
      assert.equal(t.sessions.at(-1)!.mode, 'all')
      assert.equal(t.playbacks().at(-1)!.body!.startTime, 12)

      // Rapid All → Forced → All: the stale attempts are stopped; the last wins.
      await t.playTo(12.5)
      await t.change(DISPLAY, 'forced-only')
      await t.settle(() => t.playbacks().length === 7, 'forced again')
      await t.settle(() => t.attached(), 'forced again attached')
      await t.change(DISPLAY, 'all')
      await t.change('#subtitle-track', 'embedded-4')
      await t.settle(
        () => t.sessions.length === 9 && t.current()?.burnIn === 4 && t.playbacks().length === 9,
        'track change',
      )
      opened = t.playbacks().at(-1)!
      assert.deepEqual(
        [opened.body!.burnInSubtitleTrack, 'burnInSubtitleMode' in opened.body!],
        [4, false],
        'a new track starts at All',
      )
      const stale = t.sessions.slice(7).find((s) => s.burnIn === 3)!
      assert.equal(stale.mode, 'all')
      await t.settle(
        () =>
          t.sent.some((r) => r.method === 'POST' && r.path === `/api/playback/${stale.id}/stop`),
        'stale session stopped',
      )
      assert.equal(t.query<HTMLSelectElement>(DISPLAY)!.value, 'all')

      // Unmarked track: Forced is refused before any output, with All/Off recovery.
      await t.settle(() => t.attached(), 'track 4 attached')
      await t.playTo(13)
      const before = t.sessions.length
      await t.change(DISPLAY, 'forced-only')
      await t.settle(() => !!t.query('[role="alert"]'), 'refusal')
      assert.match(
        t.query<HTMLElement>('[role="alert"]')!.textContent!,
        /marks none of its captions as forced/,
      )
      assert.equal(t.sessions.length, before, 'no session for the refusal')
      assert.equal(t.buttonNamed('Try Original'), undefined)
      await t.click('Show all captions')
      await t.settle(() => t.attached() && t.sessions.length === before + 1, 'All recovered')
      opened = t.playbacks().at(-1)!
      assert.deepEqual(
        [
          opened.body!.burnInSubtitleTrack,
          'burnInSubtitleMode' in opened.body!,
          opened.body!.startTime,
        ],
        [4, false, 13],
      )
      assert.equal(t.query<HTMLSelectElement>(DISPLAY)!.value, 'all')
      assert.equal(document.activeElement?.id, 'burn-in-display')

      // Off resets: no burn-in fields, no display choice; the next bitmap starts at All.
      await t.change('#subtitle-track', 'embedded-3')
      await t.settle(() => t.attached() && t.sessions.at(-1)!.burnIn === 3, 'track 3')
      await t.change(DISPLAY, 'forced-only')
      await t.settle(() => t.attached() && t.sessions.at(-1)!.mode === 'forced-only', 'forced 3')
      await t.playTo(14)
      await t.change('#subtitle-track', 'off')
      await t.settle(() => t.attached() && t.sessions.at(-1)!.burnIn === null, 'off')
      opened = t.playbacks().at(-1)!
      assert.equal('burnInSubtitleTrack' in opened.body!, false)
      assert.equal('burnInSubtitleMode' in opened.body!, false)
      assert.equal(opened.body!.startTime, 14)
      assert.equal(t.query(DISPLAY), null)
      await t.change('#subtitle-track', 'embedded-3')
      await t.settle(() => t.attached() && t.sessions.at(-1)!.burnIn === 3, 'track 3 again')
      assert.equal(t.sessions.at(-1)!.mode, 'all')
      await t.change(DISPLAY, 'forced-only')
      await t.settle(() => t.attached() && t.sessions.at(-1)!.mode === 'forced-only', 'forced')

      // Progress keeps the verified Forced position; a version switch resets.
      await t.playTo(15)
      await t.fire(t.video(), 'pause')
      await t.settle(() => t.progress() === 15, 'progress saved')
      await t.change('select[aria-label="Version"]', 'film-other')
      await t.settle(() => !!t.query('dialog[open]'), 'switch dialog')
      await t.click('Start Version 2 from the beginning')
      await t.settle(
        () => t.playbacks().at(-1)!.body!.fileId === 'film-other' && t.attached(),
        'second version',
      )
      opened = t.playbacks().at(-1)!
      assert.equal('burnInSubtitleTrack' in opened.body!, false)
      assert.equal('burnInSubtitleMode' in opened.body!, false)
      assert.equal(t.query(DISPLAY), null)
      assert.ok((t.progress() ?? 0) >= 15, 'the first version keeps its own position')
    } finally {
      await t.cleanup()
    }
  },
)

test(
  'an older server that omits the mode is never played for Forced; All still plays and unmount discards a late session',
  { timeout: 60000 },
  async () => {
    const t = await setup({ older: true })
    try {
      await t.settle(() => !!t.query('#subtitle-track option[value="embedded-3"]'), 'tracks')
      await t.playTo(9)
      await t.change('#subtitle-track', 'embedded-3')
      await t.settle(() => t.playbacks().length === 2 && t.attached(), 'older All attached')
      assert.equal(t.sessions.at(-1)!.mode, undefined, 'the older server omits the mode')
      const all = await t.attachedAt(13)
      assert.equal(all(140, 320), 'red', 'All from an older server draws every caption')
      await t.playTo(10)
      await t.change(DISPLAY, 'forced-only')
      await t.settle(() => !!t.query('[role="alert"]'), 'refusal')
      assert.match(
        t.query<HTMLElement>('[role="alert"]')!.textContent!,
        /did not confirm Forced captions only.*Show all captions or turn captions off/,
      )
      const unconfirmed = t.sessions.at(-1)!
      assert.equal(t.playbacks().at(-1)!.body!.burnInSubtitleMode, 'forced-only')
      await t.settle(
        () => t.sent.some((r) => r.path === `/api/playback/${unconfirmed.id}/stop`),
        'unconfirmed session stopped',
      )
      assert.equal(t.attached(), false, 'the unconfirmed session never attached')
      assert.equal(
        t.sent.some((r) => r.path.startsWith(`/api/playback/${unconfirmed.id}/master`)),
        false,
      )
      await t.click('Turn off captions')
      await t.settle(() => t.attached() && t.sessions.at(-1)!.burnIn === null, 'off')
      assert.equal(t.playbacks().at(-1)!.body!.startTime, 10, 'same verified position')
      assert.equal(t.query<HTMLSelectElement>('#subtitle-track')!.value, 'off')
      assert.equal(document.activeElement?.id, 'subtitle-track')

      // Unmount while a Forced attempt is pending: the late session is stopped.
      await t.change('#subtitle-track', 'embedded-3')
      await t.settle(() => t.attached() && t.sessions.at(-1)!.burnIn === 3, 'All again')
      t.control.older = false
      let release!: () => void
      t.control.gate = new Promise<void>((r) => {
        release = r
      })
      await t.change(DISPLAY, 'forced-only')
      await t.settle(() => t.sessions.at(-1)!.mode === 'forced-only', 'pending forced session')
      const late = t.sessions.at(-1)!
      await t.unmount()
      t.control.gate = null
      release()
      await new Promise((r) => setTimeout(r, 100))
      await t.settle(
        () => t.sent.some((r) => r.path === `/api/playback/${late.id}/stop`),
        'late session stopped after unmount',
      )
      assert.equal(
        t.sent.some((r) => r.path.startsWith(`/api/playback/${late.id}/master`)),
        false,
      )
    } finally {
      await t.cleanup()
    }
  },
)
