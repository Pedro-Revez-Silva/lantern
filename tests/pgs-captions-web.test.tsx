/**
 * Web player PGS burn-in tests against the real app, provider and HTTP handler.
 * JSX needs Bun: bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/pgs-captions-web.test.tsx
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
import { pgsVideo, PGS_TRACK_A } from './helpers/pgs-fixture.ts'

type Sent = { path: string; method: string; body: Record<string, unknown> | null }

async function setup(options: { ignoreBurnIn?: boolean } = {}) {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await mkdtemp(resolve('.data/test-tmp/pgs-captions-web-'))
  const store = new Store(':memory:', {
    mediaRoot: join(root, 'media'),
    playbackCacheRoot: join(root, 'cache'),
  })
  const account = await createAccount(store, 'pgs-web-owner', 'public-pgs-web-fixture', 'Owner')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const owner = profiles(store, device)[0]
  await selectProfile(store, device, owner.id)
  // An English caption preference must pick the English text track, never PGS.
  store.run(
    'UPDATE profiles SET preferences=? WHERE id=?',
    JSON.stringify({ subtitleLanguage: 'en', audioLanguage: 'en' }),
    owner.id,
  )
  store.run("INSERT INTO titles (id,name,age_rating,year) VALUES ('film','PGS film',12,2026)")
  const a = await pgsVideo(join(root, 'media', 'film', 'pgs.mkv'), { text: true })
  const b = await pgsVideo(join(root, 'media', 'film', 'sar.mkv'), {
    seconds: 8,
    tracks: [PGS_TRACK_A.slice(0, 2)],
    sar: '4/3',
  })
  store.run(
    "INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES ('film-pgs','film',?,'video/x-matroska',30,'360p'),('film-sar','film',?,'video/x-matroska',8,'360p')",
    a,
    b,
  )
  saveVersionProgress(store, active(store, device), 'film', {
    itemId: 'film',
    fileId: 'film-pgs',
    position: 12,
    duration: 31.5,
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
  const sessions: { id: string; burnIn: number | null }[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://lantern.local')
    const headers = new Headers(init?.headers)
    headers.set('Cookie', `lantern_device=${raw}`)
    headers.set('Origin', 'http://lantern.local')
    let body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
    sent.push({ path: url.pathname + url.search, method: init?.method ?? 'GET', body })
    const { signal: _signal, keepalive: _keepalive, ...rest } = init ?? {}
    const playback = url.pathname.endsWith('/playback') && init?.method === 'POST'
    if (playback && options.ignoreBurnIn && body) {
      // An older server: the field is dropped and a captionless session returned.
      const { burnInSubtitleTrack: _ignored, ...older } = body
      body = older
      rest.body = JSON.stringify(older)
    }
    const response = await handle(new Request(url.href, { ...rest, headers }))
    if (playback && response.ok) {
      const data = await response.clone().json()
      if (options.ignoreBurnIn) delete data.burnInSubtitleTrack
      sessions.push({ id: data.id, burnIn: data.burnInSubtitleTrack ?? null })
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
  const click = async (text: string) => {
    const button = Array.from(win.document.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === text,
    )
    assert.ok(button, `Missing button ${text}`)
    await act(async () => {
      ;(button as unknown as HTMLButtonElement).click()
    })
  }
  const playbacks = () => sent.filter((r) => r.method === 'POST' && /\/playback$/.test(r.path))
  const option = (value: string) =>
    query<HTMLOptionElement>(`#subtitle-track option[value="${value}"]`)
  /** Plays to `seconds` after metadata loads (the element's own clock). */
  const playTo = async (seconds: number) => {
    const el = query<HTMLVideoElement>('video')!
    // POST playback is only an offer: decoder negotiation must finish and
    // attach this session's media before it can emit real metadata/time events.
    await settle(
      () => !!sessions.at(-1)?.id && el.src.includes(`/api/playback/${sessions.at(-1)!.id}/`),
      'negotiated media attached',
    )
    await fire(el, 'loadedmetadata')
    ;(el as unknown as { currentTime: number }).currentTime = seconds
    await fire(el, 'timeupdate')
  }
  const pause = () => fire(query<HTMLVideoElement>('video')!, 'pause')
  const progress = () =>
    store.one(
      "SELECT position FROM media_version_progress WHERE profile_id=? AND file_id='film-pgs'",
      owner.id,
    )?.position as number | undefined
  const cleanup = async () => {
    await act(async () => reactRoot.unmount())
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
    store,
    sent,
    sessions,
    settle,
    query,
    fire,
    change,
    click,
    playbacks,
    option,
    playTo,
    pause,
    progress,
    cleanup,
    container,
  }
}

test(
  'web PGS burn-in is explicit, keeps position across caption/audio/retry reopens and resets per version',
  { timeout: 90000 },
  async () => {
    const t = await setup()
    try {
      await t.settle(() => !!t.option('embedded-3'), 'first session tracks')
      const first = t.playbacks()[0]
      assert.equal(first.body!.startTime, 12)
      assert.equal('burnInSubtitleTrack' in first.body!, false, 'no automatic bitmap selection')
      const subtitles = t.query<HTMLSelectElement>('#subtitle-track')!
      assert.equal(subtitles.value, 'embedded-5', 'the English preference picks the text track')
      for (const index of [3, 4]) {
        const choice = t.option(`embedded-${index}`)!
        assert.match(choice.textContent!, /Burn into video \(Auto\)/)
        assert.equal(choice.disabled, false)
      }
      assert.equal(t.query('video track#embedded-3'), null, 'no WebVTT track for PGS')
      assert.ok(t.query('video track#embedded-5'))
      await t.playTo(20)

      // Choose English PGS: one reopen in Auto at the same place, exact stream.
      await t.change('#subtitle-track', 'embedded-3')
      await t.settle(() => t.playbacks().length === 2, 'burn-in reopen')
      let opened = t.playbacks().at(-1)!
      assert.equal(opened.body!.burnInSubtitleTrack, 3)
      assert.equal(opened.body!.mode, 'auto')
      assert.equal(opened.body!.startTime, 20)
      await t.settle(() => t.sessions.length === 2, 'burned session')
      assert.equal(t.sessions[1].burnIn, 3)
      assert.equal(subtitles.value, 'embedded-3')
      assert.match(t.container.textContent!, /drawn into the video by the server/)
      const mode = t.query<HTMLSelectElement>('select[aria-label="Playback mode"]')!
      assert.equal(mode.querySelector<HTMLOptionElement>('option[value="direct"]')!.disabled, true)
      assert.equal(mode.querySelector<HTMLOptionElement>('option[value="remux"]')!.disabled, true)
      assert.match(t.container.textContent!, /Turn off burned-in captions to use Original or Remux/)
      // No text track is shown on top of the burned captions.
      for (const track of Array.from(
        t.container.querySelectorAll('video track'),
      ) as unknown as HTMLTrackElement[])
        assert.notEqual(track.track?.mode, 'showing')

      // Audio reopen keeps the burned track and position.
      await t.playTo(22)
      const audio = t.query<HTMLSelectElement>('#audio-track')!
      await t.change('#audio-track', '2')
      await t.settle(() => t.playbacks().length === 3, 'audio reopen')
      opened = t.playbacks().at(-1)!
      assert.deepEqual(
        [opened.body!.audioTrack, opened.body!.burnInSubtitleTrack, opened.body!.startTime],
        [2, 3, 22],
      )
      assert.equal(audio.value, '2')

      // A cap change bounds Auto in place: no reopen, burn-in untouched.
      await t.change('select[aria-label="Quality cap"]', '240')
      assert.equal(t.playbacks().length, 3)
      assert.equal(subtitles.value, 'embedded-3')
      // Retry Auto after a decode error reopens the same track at the same place.
      await t.playTo(22.5)
      await t.fire(t.query('video'), 'error')
      await t.settle(() => !!t.query('[role="alert"]'), 'decode error')
      await t.click('Retry Auto')
      await t.settle(() => t.playbacks().length === 4, 'retry reopen')
      opened = t.playbacks().at(-1)!
      assert.deepEqual(
        [opened.body!.burnInSubtitleTrack, opened.body!.audioTrack, opened.body!.startTime],
        [3, 2, 22.5],
      )

      // Track B while A is burned: exactly one reopen, B's index only.
      await t.playTo(23)
      await t.change('#subtitle-track', 'embedded-4')
      await t.settle(() => t.playbacks().length === 5, 'track B')
      opened = t.playbacks().at(-1)!
      assert.deepEqual(
        [opened.body!.burnInSubtitleTrack, opened.body!.audioTrack, opened.body!.startTime],
        [4, 2, 23],
      )

      // Off removes burn-in at the same media-relative position.
      await t.playTo(24)
      await t.change('#subtitle-track', 'off')
      await t.settle(() => t.playbacks().length === 6, 'off reopen')
      opened = t.playbacks().at(-1)!
      assert.equal('burnInSubtitleTrack' in opened.body!, false)
      assert.equal(opened.body!.startTime, 24)
      assert.equal(opened.body!.audioTrack, 2)
      assert.equal(mode.querySelector<HTMLOptionElement>('option[value="direct"]')!.disabled, false)
      assert.equal(/drawn into the video/.test(t.container.textContent!), false)

      // PGS again, then a text caption: burn-in is removed and the text shows.
      await t.change('#subtitle-track', 'embedded-3')
      await t.settle(() => t.playbacks().length === 7, 'burn again')
      await t.settle(() => t.sessions.length === 7, 'burned again')
      await t.playTo(25)
      await t.change('#subtitle-track', 'embedded-5')
      await t.settle(() => t.playbacks().length === 8, 'text reopen')
      opened = t.playbacks().at(-1)!
      assert.equal('burnInSubtitleTrack' in opened.body!, false)
      assert.equal(opened.body!.startTime, 25)
      await t.settle(() => t.sessions.length === 8, 'text session')
      assert.equal(subtitles.value, 'embedded-5')

      // Rapid A → B: the stale A session is stopped; B is what plays.
      await t.change('#subtitle-track', 'embedded-3')
      await t.change('#subtitle-track', 'embedded-4')
      await t.settle(() => t.sessions.length === 10, 'rapid sessions')
      const stale = t.sessions.slice(8).find((s) => s.burnIn === 3)!
      await t.settle(
        () =>
          t.sent.some((r) => r.method === 'POST' && r.path === `/api/playback/${stale.id}/stop`),
        'stale session stopped',
      )
      assert.equal(t.playbacks().at(-1)!.body!.burnInSubtitleTrack, 4)
      assert.equal(subtitles.value, 'embedded-4')

      // Progress never records a zero/old position from a teardown.
      await t.playTo(26)
      await t.pause()
      await t.settle(() => t.progress() === 26, 'progress at the burned position')

      // A new version discards file-local indices; its PGS shows a reason.
      await t.change('select[aria-label="Version"]', 'film-sar')
      await t.settle(() => !!t.query('dialog[open]'), 'switch dialog')
      await t.click('Start Version 2 from the beginning')
      await t.settle(
        () => t.playbacks().at(-1)!.body!.fileId === 'film-sar' && t.sessions.length === 11,
        'second version',
      )
      opened = t.playbacks().at(-1)!
      assert.equal('burnInSubtitleTrack' in opened.body!, false)
      assert.equal(opened.body!.startTime, 0)
      await t.settle(() => !!t.option('embedded-3'), 'second version tracks')
      const refused = t.option('embedded-3')!
      assert.equal(refused.disabled, true)
      assert.match(refused.textContent!, /not available for non-square pixels/)
      assert.notEqual(subtitles.value, 'embedded-4')
      assert.ok(
        (t.progress() ?? 0) >= 26,
        'the first version keeps its own burned-in position after switching',
      )
    } finally {
      await t.cleanup()
    }
  },
)

test(
  'a server that drops the burn-in field is never played captionless; clearing restores playback',
  { timeout: 60000 },
  async () => {
    const t = await setup({ ignoreBurnIn: true })
    try {
      await t.settle(() => !!t.option('embedded-3'), 'tracks')
      await t.playTo(15)
      await t.change('#subtitle-track', 'embedded-3')
      await t.settle(() => !!t.query('[role="alert"]'), 'refusal shown')
      assert.match(
        t.query<HTMLElement>('[role="alert"]')!.textContent!,
        /cannot burn these captions into the video/,
      )
      const unplayed = t.sessions.at(-1)!
      await t.settle(
        () => t.sent.some((r) => r.path === `/api/playback/${unplayed.id}/stop`),
        'captionless session stopped',
      )
      assert.equal(
        Array.from(t.container.querySelectorAll('button')).some(
          (b) => b.textContent?.trim() === 'Try Original',
        ),
        false,
        'Original cannot silently drop the selected captions',
      )
      const before = t.playbacks().length
      await t.click('Turn off captions')
      await t.settle(() => t.playbacks().length === before + 1, 'cleared reopen')
      const opened = t.playbacks().at(-1)!
      assert.equal('burnInSubtitleTrack' in opened.body!, false)
      assert.equal(opened.body!.startTime, 15)
      await t.settle(() => !t.query('[role="alert"]'), 'playing again')
      assert.equal(t.query<HTMLSelectElement>('#subtitle-track')!.value, 'off')
    } finally {
      await t.cleanup()
    }
  },
)
