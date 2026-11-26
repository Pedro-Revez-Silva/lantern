/**
 * Web VOD source ownership (docs/playback-ownership.md), end to end. JSX needs Bun:
 *   bun test --timeout 60000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/vod-ownership-web.test.tsx
 * Real PlayerPage/VodVideo, AppProvider, production handleRequest and SQLite,
 * generated H.264/AAC media. Fakes: happy-dom media (native-HLS path), held or
 * tampered replies and the 15 s renewal timer. The exact media URL the element
 * received is fetched and decoded with FFmpeg; this is not browser acceptance.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { rmSync } from 'node:fs'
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
import { attachAccount, createAccount, selectProfile, active } from '../src/server/domain.ts'
import { saveVersionProgress } from '../src/server/media-versions.ts'
import { vodOwnershipState } from '../src/server/vod-ownership.ts'
import { versionedHandler } from './helpers/media-versions.ts'
import { frames, pgsVideo } from './helpers/pgs-fixture.ts'
import {
  VOD_OWNERSHIP_INVALID,
  VOD_OWNERSHIP_LOST,
  VOD_OWNERSHIP_UNSUPPORTED,
} from '../src/lib/vod-ownership.ts'

type Sent = {
  path: string
  search: string
  method: string
  profile: string | null
  body: string | null
}
type Tamper = (path: string, body: Record<string, unknown>) => Record<string, unknown> | number
type Hold = (path: string) => Promise<void> | undefined

let source: Promise<string> | undefined
async function setup(options: { onDisk?: boolean; episode?: string } = {}) {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await mkdtemp(resolve('.data/test-tmp/vod-ownership-web-'))
  const store = new Store(options.onDisk ? join(root, 'lantern.sqlite') : ':memory:', {
    mediaRoot: join(root, 'media'),
    playbackCacheRoot: join(root, 'cache'),
  })
  // The administrator is another account; the household profile is a normal Viewer.
  await createAccount(store, 'vod-admin', 'public-vod-admin-fixture', 'Administrator')
  const account = await createAccount(store, 'vod-web', 'public-vod-web-fixture', 'Household')
  // Its only profile is a normal Viewer: no manager rights, an age limit, no requests.
  store.run(
    'UPDATE profiles SET is_manager=0,age_limit=16,can_request=0 WHERE account_id=?',
    account,
  )
  const viewer = store.one('SELECT id FROM profiles WHERE account_id=?', account)!.id as string
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  await selectProfile(store, device, viewer)
  store.run("INSERT INTO titles (id,name,age_rating,year) VALUES ('film','Owned film',12,2026)")
  // One generated source per process, copied per fixture; its bytes never change.
  source ??= (async () => {
    const dir = await mkdtemp(resolve('.data/test-tmp/vod-ownership-web-source-'))
    process.once('exit', () => {
      rmSync(dir, { recursive: true, force: true })
    })
    return pgsVideo(join(dir, 'film.mkv'), { seconds: 16, offset: 0 })
  })()
  const path = join(root, 'media', 'film', 'film.mkv')
  await mkdir(join(root, 'media', 'film'), { recursive: true })
  await copyFile(await source, path)
  store.run(
    "INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES ('film-file','film',?,'video/x-matroska',16,'360p')",
    path,
  )
  saveVersionProgress(store, active(store, device), 'film', {
    itemId: 'film',
    fileId: 'film-file',
    position: 9,
    duration: 16,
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
  media.load = function (this: HTMLMediaElement) {
    if (this.currentTime !== 0) {
      this.currentTime = 0
      win.setTimeout(() => {
        this.dispatchEvent(new win.Event('timeupdate', { bubbles: true }) as unknown as Event)
      }, 0)
    }
  }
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

  // Only the shared ownership helper's 15 s renewal is driven by the test.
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

  const handle = versionedHandler(store)
  const state = {
    sent: [] as Sent[],
    tamper: null as Tamper | null,
    hold: null as Hold | null,
    answered: [] as string[],
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://lantern.local')
    const headers = new Headers(init?.headers)
    state.sent.push({
      path: url.pathname,
      search: url.search,
      method: init?.method ?? 'GET',
      profile: headers.get('X-Lantern-Profile'),
      body: typeof init?.body === 'string' ? init.body : null,
    })
    headers.set('Cookie', `lantern_device=${raw}`)
    headers.set('Origin', 'http://lantern.local')
    const { signal: _signal, keepalive: _keepalive, ...rest } = init ?? {}
    const response = await handle(new Request(url.href, { ...rest, headers }))
    await state.hold?.(url.pathname)
    state.answered.push(url.pathname)
    const tamper = state.tamper
    if (tamper && response.headers.get('content-type')?.includes('json')) {
      const result = tamper(url.pathname, await response.json())
      if (typeof result === 'number')
        return Response.json({ error: 'Tampered refusal.' }, { status: result })
      return Response.json(result, { status: response.status })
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
        <PlayerPage id="film" episode={options.episode} />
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
  const fire = async (target: unknown, type: string) => {
    await act(async () => {
      ;(target as EventTarget).dispatchEvent(
        new win.Event(type, { bubbles: true }) as unknown as Event,
      )
    })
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
  const video = () => win.document.querySelector('video') as unknown as HTMLVideoElement
  const of = (suffix: string) =>
    state.sent.filter((s) => s.method === 'POST' && s.path.endsWith(suffix))
  const starts = () => of('/playback').filter((s) => s.path.startsWith('/api/media-versions/'))
  const ownership = () => of('/ownership')
  const heartbeats = () => of('/heartbeat')
  const stops = () => of('/stop')
  /** Runs one 15 s renewal tick of every live lease. */
  const tick = async () => {
    for (const fn of [...beats.values()]) fn()
    await pause(30)
  }
  const progress = () =>
    store.one(
      "SELECT position FROM media_version_progress WHERE profile_id=? AND file_id='film-file'",
      viewer,
    )?.position as number | undefined
  /** Decodes the chunk the attached URL serves at `seconds` (the exact URL the element got). */
  const decodeAttached = async (seconds: number) => {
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
    const decoded = await frames(
      Buffer.from(await response.arrayBuffer()),
      geometry[0],
      geometry[1],
      [Math.round((seconds - index * 8) * 24)],
    )
    return decoded.length
  }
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
    globalThis.fetch = saved.fetch
    globalThis.setInterval = saved.setInterval
    globalThis.clearInterval = saved.clearInterval
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    await rm(root, { recursive: true, force: true })
  }
  return {
    viewer,
    store,
    state,
    beats,
    render,
    settle,
    pause,
    fire,
    click,
    buttonNamed,
    video,
    starts,
    ownership,
    heartbeats,
    stops,
    tick,
    progress,
    decodeAttached,
    unmount,
    cleanup,
    container,
  }
}
type Fixture = Awaited<ReturnType<typeof setup>>
const attachedSession = (t: Fixture) =>
  /\/api\/playback\/([a-f0-9]{32})\//.exec(t.video()?.src ?? '')?.[1]
/** The element received this media only after the attempt's ownership was answered. */
const confirmedBeforeOpen = (t: Fixture) => {
  const session = attachedSession(t)
  return !!session && t.state.answered.includes(`/api/playback/${session}/ownership`)
}

test(
  'web: ownership is confirmed before any media URL, renews while paused, and closes after teardown',
  { timeout: 60000 },
  async () => {
    const t = await setup()
    try {
      await t.render()
      await t.settle(() => !!attachedSession(t), 'tracked media attached')
      assert.equal(confirmedBeforeOpen(t), true, 'no media URL before the ownership answer')
      const [own] = t.ownership()
      assert.equal(own.search, '', 'no query')
      assert.equal(own.body, '{}', 'strict {}')
      assert.equal(own.profile, t.viewer, 'the captured profile')
      assert.equal(vodOwnershipState(t.store).tracked, 1)
      // Exact URL decode: real frames from the server, not from a fake.
      assert.ok((await t.decodeAttached(9)) > 0)
      // Paused: renewal continues, writes no progress.
      await t.fire(t.video(), 'pause')
      await t.pause(50)
      const before = t.progress()
      await t.tick()
      await t.tick()
      assert.equal(t.heartbeats().length, 2)
      assert.ok(
        t.heartbeats().every((h) => h.profile === t.viewer && h.search === '' && h.body === '{}'),
      )
      assert.equal(t.progress(), before, 'a heartbeat is not a progress save')
      assert.equal(t.stops().length, 0)
      await t.unmount()
      await t.pause(50)
      assert.equal(t.stops().length, 1, 'one stop after teardown')
      assert.equal(t.stops()[0].profile, t.viewer)
      assert.equal(t.beats.size, 0, 'renewal stopped')
      assert.equal(vodOwnershipState(t.store).owners, 0, 'the server released after the stop')
    } finally {
      await t.cleanup()
    }
  },
)

test(
  'web: a refused renewal stops and clears the picture once; Retry opens a fresh tracked attempt at the verified position',
  { timeout: 60000 },
  async () => {
    const t = await setup()
    try {
      await t.render()
      await t.settle(() => !!attachedSession(t), 'tracked media attached')
      const first = attachedSession(t)!
      await t.fire(t.video(), 'loadedmetadata')
      ;(t.video() as unknown as { currentTime: number }).currentTime = 11
      await t.fire(t.video(), 'timeupdate')
      t.state.tamper = (path, body) => (path.endsWith('/heartbeat') ? 410 : body)
      await t.tick()
      await t.settle(() => t.container.textContent!.includes(VOD_OWNERSHIP_LOST), 'loss notice')
      assert.equal(t.video().getAttribute('src'), null, 'the picture is cleared')
      assert.equal(t.stops().length, 1, 'one stop after local teardown')
      assert.equal(t.beats.size, 0, 'no further renewal')
      const startsBefore = t.starts().length
      await t.tick()
      await t.pause(100)
      assert.equal(t.heartbeats().length, 1, 'no automatic write retry')
      assert.equal(t.starts().length, startsBefore, 'nothing reopens on its own')
      assert.ok(Math.abs((t.progress() ?? 0) - 11) < 0.5, 'the verified position was kept')
      t.state.tamper = null
      await t.click('Retry Auto')
      await t.settle(
        () => !!attachedSession(t) && attachedSession(t) !== first && confirmedBeforeOpen(t),
        'a fresh tracked attempt',
      )
      const retried = JSON.parse(t.starts().at(-1)!.body!)
      assert.ok(Math.abs(retried.startTime - 11) < 0.5, 'Retry keeps the verified position')
      assert.equal(t.ownership().length, 2)
    } finally {
      await t.cleanup()
    }
  },
)

test(
  'web: ownership recovery preserves an explicitly selected Original or Remux mode and position',
  { timeout: 60000 },
  async () => {
    for (const [mode, label] of [
      ['direct', 'Original'],
      ['remux', 'Remux'],
    ] as const) {
      const t = await setup()
      try {
        await t.render()
        await t.settle(() => !!attachedSession(t), 'initial tracked media')
        const first = attachedSession(t)!
        await t.fire(t.video(), 'loadedmetadata')
        const select = t.container.querySelector(
          'select[aria-label="Playback mode"]',
        ) as unknown as HTMLSelectElement
        select.value = mode
        await t.fire(select, 'change')
        await t.settle(
          () => !!attachedSession(t) && attachedSession(t) !== first && confirmedBeforeOpen(t),
          `${label} tracked media`,
        )
        const selected = attachedSession(t)!
        const opened = JSON.parse(t.starts().at(-1)!.body!)
        assert.equal(opened.mode, mode)
        await t.fire(t.video(), 'loadedmetadata')
        t.video().currentTime = 11 - (mode === 'remux' ? opened.startTime : 0)
        await t.fire(t.video(), 'timeupdate')
        t.state.tamper = (path, body) => (path.endsWith('/heartbeat') ? 410 : body)
        await t.tick()
        await t.settle(() => t.container.textContent!.includes(VOD_OWNERSHIP_LOST), 'loss notice')
        assert.equal(t.video().getAttribute('src'), null)
        const count = t.starts().length
        await t.pause(60)
        assert.equal(t.starts().length, count, 'recovery requires an explicit retry')
        t.state.tamper = null
        await t.click(`Retry ${label}`)
        await t.settle(
          () => !!attachedSession(t) && attachedSession(t) !== selected && confirmedBeforeOpen(t),
          `retried ${label}`,
        )
        const retried = JSON.parse(t.starts().at(-1)!.body!)
        assert.equal(retried.mode, mode, 'a lost lease never changes the selected playback mode')
        assert.ok(Math.abs(retried.startTime - 11) < 0.5, 'the verified position is preserved')
      } finally {
        await t.cleanup()
      }
    }
  },
)

test(
  'web: losing ownership before metadata keeps the confirmed starting position for Retry',
  { timeout: 60000 },
  async () => {
    const t = await setup()
    try {
      await t.render()
      await t.settle(() => !!attachedSession(t), 'tracked media before metadata')
      const first = attachedSession(t)!
      assert.equal(JSON.parse(t.starts().at(-1)!.body!).startTime, 9)
      assert.equal(t.video().currentTime, 0, 'metadata has not applied the start yet')
      t.state.tamper = (path, body) => (path.endsWith('/heartbeat') ? 410 : body)
      await t.tick()
      await t.settle(() => t.container.textContent!.includes(VOD_OWNERSHIP_LOST), 'loss notice')
      t.state.tamper = null
      await t.click('Retry Auto')
      await t.settle(
        () => !!attachedSession(t) && attachedSession(t) !== first && confirmedBeforeOpen(t),
        'a fresh tracked attempt',
      )
      assert.equal(JSON.parse(t.starts().at(-1)!.body!).startTime, 9)
      assert.equal(t.progress(), 9)
    } finally {
      await t.cleanup()
    }
  },
)

test(
  'web: changing the native-HLS cap after a lost lease cannot reattach the retired URL',
  { timeout: 60000 },
  async () => {
    const t = await setup()
    try {
      await t.render()
      await t.settle(() => !!attachedSession(t), 'initial tracked media')
      await t.fire(t.video(), 'loadedmetadata')
      t.video().currentTime = 11
      await t.fire(t.video(), 'timeupdate')
      const select = t.container.querySelector(
        'select[aria-label="Quality cap"]',
      ) as unknown as HTMLSelectElement
      select.value = '144'
      await t.fire(select, 'change')
      assert.ok(t.video().src.includes('cap=144'))
      t.state.tamper = (path, body) => (path.endsWith('/heartbeat') ? 410 : body)
      await t.tick()
      await t.settle(() => t.container.textContent!.includes(VOD_OWNERSHIP_LOST), 'loss notice')
      assert.equal(t.video().getAttribute('src'), null)
      const count = t.starts().length
      select.value = '0'
      await t.fire(select, 'change')
      await t.pause(50)
      assert.equal(t.video().getAttribute('src'), null, 'only explicit Retry may open media')
      assert.equal(t.starts().length, count)
      assert.equal(t.beats.size, 0)
    } finally {
      await t.cleanup()
    }
  },
)

test(
  'web: forged, malformed, null or unknown ownership is refused before media and never falls back',
  { timeout: 60000 },
  async () => {
    for (const [label, tamper, message] of [
      [
        'substituted media URL',
        (path: string, body: Record<string, unknown>) =>
          path.endsWith('/ownership')
            ? {
                ...body,
                url: String(body.url).replace(
                  /\/api\/playback\/[a-f0-9]{32}\//,
                  `/api/playback/${'0'.repeat(32)}/`,
                ),
              }
            : body,
        VOD_OWNERSHIP_INVALID,
      ],
      [
        'still offered',
        (path: string, body: Record<string, unknown>) =>
          path.endsWith('/ownership')
            ? { ...body, mediaOwnership: { protocol: 1, state: 'offered', heartbeatSeconds: 15 } }
            : body,
        VOD_OWNERSHIP_INVALID,
      ],
      [
        'changed audio',
        (path: string, body: Record<string, unknown>) =>
          path.endsWith('/ownership') ? { ...body, selectedAudio: 99 } : body,
        VOD_OWNERSHIP_INVALID,
      ],
      [
        'refused',
        (path: string, body: Record<string, unknown>) => (path.endsWith('/ownership') ? 409 : body),
        'Tampered refusal.',
      ],
      [
        'null offer',
        (path: string, body: Record<string, unknown>) =>
          path.endsWith('/playback') ? { ...body, mediaOwnership: null } : body,
        VOD_OWNERSHIP_UNSUPPORTED,
      ],
      [
        'unknown protocol',
        (path: string, body: Record<string, unknown>) =>
          path.endsWith('/playback')
            ? { ...body, mediaOwnership: { protocol: 2, state: 'offered', heartbeatSeconds: 15 } }
            : body,
        VOD_OWNERSHIP_UNSUPPORTED,
      ],
    ] as const) {
      const t = await setup()
      try {
        t.state.tamper = tamper as Tamper
        await t.render()
        await t.settle(() => t.container.textContent!.includes(message), `${label}: refusal`)
        assert.equal(t.video().getAttribute('src'), null, `${label}: nothing opened`)
        await t.pause(50)
        assert.equal(t.stops().length, 1, `${label}: the started session is stopped`)
        assert.equal(t.beats.size, 0)
        assert.equal(t.progress(), 9, `${label}: no zero or old-attempt progress`)
        if (label.endsWith('offer') || label === 'unknown protocol')
          assert.equal(t.ownership().length, 0, `${label}: never confirmed or played untracked`)
      } finally {
        await t.cleanup()
      }
    }
  },
)

test(
  'web: an older server without the offer keeps the legacy path; a late confirmation after unmount is never opened',
  { timeout: 60000 },
  async () => {
    const older = await setup()
    try {
      older.state.tamper = (path, body) => {
        if (path.endsWith('/playback') || path.endsWith('/capabilities')) {
          const { mediaOwnership: _omitted, ...rest } = body
          return rest
        }
        return body
      }
      await older.render()
      await older.settle(() => !!attachedSession(older), 'legacy media attached')
      assert.equal(older.ownership().length, 0)
      assert.equal(older.beats.size, 0)
    } finally {
      await older.cleanup()
    }
    const t = await setup()
    try {
      let release!: () => void
      const held = new Promise<void>((done) => {
        release = done
      })
      t.state.hold = (path) => (path.endsWith('/ownership') ? held : undefined)
      await t.render()
      await t.settle(() => t.ownership().length === 1, 'ownership in flight')
      await t.unmount()
      release()
      await t.pause(100)
      assert.equal(t.video()?.getAttribute('src') ?? null, null, 'the late answer was not opened')
      assert.equal(t.stops().length, 1, 'the abandoned attempt is stopped')
      assert.equal(t.beats.size, 0)
      assert.equal(t.progress(), 9, 'no zero progress for a failed start')
    } finally {
      await t.cleanup()
    }
  },
)

for (const outcome of ['acknowledged', 'failed', 'unknown'] as const)
  test(`web terminal save retry: ${outcome}`, { timeout: 60000 }, async () => {
    const t = await setup({ onDisk: true })
    const transport = globalThis.fetch
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let released = false
    let settledHeld = false
    let first = true
    const sent: { body: string; profile: string | null; status?: number }[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://lantern.local').pathname
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
      const progress = path.endsWith('/progress') && body?.fileId === 'film-file' && body.completed
      const entry = progress
        ? {
            body: String(init!.body),
            profile: new Headers(init?.headers).get('X-Lantern-Profile'),
            status: undefined as number | undefined,
          }
        : null
      if (entry) sent.push(entry)
      const isFirst = progress && first
      if (progress) first = false
      if (isFirst && outcome === 'unknown') await gate
      const response =
        isFirst && outcome === 'failed'
          ? Response.json({ error: 'Fixture refused this completion.' }, { status: 500 })
          : await transport(input, init)
      if (entry) entry.status = response.status
      if (isFirst && outcome === 'unknown') settledHeld = true
      return response
    }) as typeof fetch
    try {
      await t.render()
      await t.settle(() => !!attachedSession(t), 'verified media attached')
      assert.equal(confirmedBeforeOpen(t), true)
      await t.fire(t.video(), 'loadedmetadata')
      t.video().currentTime = 16
      await t.fire(t.video(), 'ended')
      await t.settle(() => !!t.buttonNamed('Watch again'), 'completion outcome')
      const row = () =>
        t.store.one(
          "SELECT position,duration,completed FROM media_version_progress WHERE profile_id=? AND file_id='film-file'",
          t.viewer,
        )!
      const savedClaim = () =>
        t.container.textContent?.includes('Your progress is saved to your profile.') === true
      assert.equal(savedClaim(), outcome === 'acknowledged')
      const initial = {
        position: Number(row().position),
        completed: Number(row().completed),
        savedClaim: savedClaim(),
        retryButton: !!t.buttonNamed('Retry saving position'),
      }
      if (outcome !== 'acknowledged') {
        assert.equal(initial.completed, 0)
        assert.equal(initial.retryButton, true)
        assert.equal(sent.length, 1, 'nothing retries automatically')
        await t.click('Retry saving position')
        await t.settle(
          () => row().completed === 1 && savedClaim(),
          'explicit exact retry acknowledged',
        )
        assert.equal(sent.length, 2)
        assert.equal(sent[1].body, sent[0].body)
        assert.equal(sent[1].profile, sent[0].profile)
        assert.equal(sent[1].profile, t.viewer)
        assert.equal(!!t.buttonNamed('Retry saving position'), false)
      }
      if (outcome === 'unknown') {
        release()
        released = true
        await t.settle(() => settledHeld, 'late original request settled')
        await t.pause(30)
        assert.equal(savedClaim(), true, 'late original outcome never replaces the retry result')
      }
      assert.equal(row().position, 16)
      assert.equal(row().completed, 1)
      await t.unmount()
      await t.settle(
        () =>
          t.stops().length === 1 &&
          t.state.answered.includes(t.stops()[0].path) &&
          vodOwnershipState(t.store).owners === 0,
        'answered stop and no owner',
      )
    } finally {
      if (!released) release()
      await t.pause(30)
      globalThis.fetch = transport
      await t.cleanup()
    }
  })

for (const held of [false, true])
  test(
    `web disposal deadline: ${held ? 'queued handoff cannot start after close' : 'ordered handoff control'}`,
    { timeout: 60000 },
    async () => {
      const t = await setup({ onDisk: true })
      const originalPath = t.store.one("SELECT path FROM files WHERE id='film-file'")!
        .path as string
      const otherPath = join(originalPath, '..', 'other.mkv')
      await copyFile(originalPath, otherPath)
      t.store.run(
        "INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES ('film-b','film',?,'video/x-matroska',16,'360p')",
        otherPath,
      )
      const transport = globalThis.fetch
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let released = false
      let heldCount = 0
      let settledHeld = 0
      const started = Date.now()
      const events: {
        phase: string
        atMs: number
        file?: string
        session?: string
        position?: number
        status?: number
      }[] = []
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input), 'http://lantern.local').pathname
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
        const progress = path.endsWith('/progress') && body?.fileId
        const stop = /^\/api\/playback\/([a-f0-9]{32})\/stop$/.exec(path)
        if (progress)
          events.push({
            phase: 'progress-sent',
            atMs: Date.now() - started,
            file: body.fileId,
            position: body.position,
          })
        const wait = held && progress && body.fileId === 'film-file'
        if (wait) {
          heldCount++
          await gate
        }
        const response = await transport(input, init)
        if (progress)
          events.push({
            phase: 'progress-answered',
            atMs: Date.now() - started,
            file: body.fileId,
            position: body.position,
            status: response.status,
          })
        if (stop)
          events.push({
            phase: 'stop-answered',
            atMs: Date.now() - started,
            session: stop[1],
            status: response.status,
          })
        if (wait) settledHeld++
        return response
      }) as typeof fetch
      try {
        await t.render()
        await t.settle(() => !!attachedSession(t), 'first tracked session')
        const a = attachedSession(t)!
        await t.fire(t.video(), 'loadedmetadata')
        t.video().currentTime = 6
        await t.fire(t.video(), 'timeupdate')
        await t.settle(
          () => events.some((e) => e.phase === 'progress-sent' && e.file === 'film-file'),
          'first partial issued',
        )
        const choice = t.container.querySelector(
          'select[aria-label="Version"]',
        ) as unknown as HTMLSelectElement
        assert.equal(!!choice, true)
        choice.value = 'film-b'
        await t.fire(choice, 'change')
        await t.settle(() => !!t.container.querySelector('dialog[open]'), 'explicit version review')
        const restart = Array.from(t.container.querySelectorAll('button')).find((b) =>
          /^Start .* from the beginning$/.test(b.textContent?.trim() ?? ''),
        )
        assert.equal(!!restart, true)
        await t.click(restart!.textContent!.trim())
        await t.settle(
          () => !!attachedSession(t) && attachedSession(t) !== a,
          'second tracked session',
        )
        const b = attachedSession(t)!
        await t.fire(t.video(), 'loadedmetadata')
        t.video().currentTime = 4
        await t.fire(t.video(), 'timeupdate')
        await t.unmount()
        await t.settle(
          () => events.some((e) => e.phase === 'stop-answered' && e.session === b),
          'second stop answered within its caller bound',
        )
        // Let the two real 10-second send watchdogs elapse. An unsent final
        // must have been abandoned at B's own disposal deadline, not sent now.
        if (held) {
          const until = started + 23500
          while (Date.now() < until) await t.pause(Math.min(100, until - Date.now()))
        }
        const stopB = events.find((e) => e.phase === 'stop-answered' && e.session === b)!
        const bWrites = events.filter((e) => e.phase === 'progress-sent' && e.file === 'film-b')
        const lateStarts = bWrites.filter((e) => e.atMs > stopB.atMs)
        release()
        released = true
        await t.settle(
          () => settledHeld === heldCount && vodOwnershipState(t.store).owners === 0,
          'held requests settled and both owners closed',
        )
        assert.equal(stopB.status, 200)
        assert.equal(
          lateStarts.length,
          0,
          'no queued save may start after its attempt stop has answered',
        )
      } finally {
        if (!released) release()
        await t.pause(50)
        globalThis.fetch = transport
        await t.cleanup()
      }
    },
  )

test('web Watch again opens a writable new attempt', { timeout: 60000 }, async () => {
  const t = await setup({ onDisk: true })
  try {
    await t.render()
    await t.settle(() => !!attachedSession(t), 'first tracked session')
    const first = attachedSession(t)
    await t.fire(t.video(), 'loadedmetadata')
    t.video().currentTime = 16
    await t.fire(t.video(), 'ended')
    await t.settle(() => !!t.buttonNamed('Watch again'), 'acknowledged ending')
    assert.equal(
      t.store.one(
        "SELECT completed FROM media_version_progress WHERE profile_id=? AND file_id='film-file'",
        t.viewer,
      )!.completed,
      1,
    )
    const before = t.state.sent.filter((s) => s.path.endsWith('/progress')).length
    await t.click('Watch again')
    await t.pause(300)
    const second = attachedSession(t)
    if (second !== first) await t.fire(t.video(), 'loadedmetadata')
    t.video().currentTime = 3
    await t.fire(t.video(), 'pause')
    await t.pause(100)
    const writes = t.state.sent.filter((s) => s.path.endsWith('/progress')).slice(before)
    const row = t.store.one(
      "SELECT position,duration,completed FROM media_version_progress WHERE profile_id=? AND file_id='film-file'",
      t.viewer,
    )!
    const facts = {
      actualClientAndHandler: true,
      onDiskSqlite: true,
      sameSession: second === first,
      newWriteCount: writes.length,
      row: { position: Number(row.position), completed: Number(row.completed) },
      scope: 'happy-dom public Watch again and pause events; no browser or decode acceptance',
    }
    await t.unmount()
    await t.settle(
      () =>
        t.stops().length > 0 &&
        t.stops().every((s) => t.state.answered.includes(s.path)) &&
        vodOwnershipState(t.store).owners === 0,
      'all stops answered',
    )
    assert.equal(
      facts.row.completed,
      0,
      'a deliberate second viewing may save its own unfinished position',
    )
    assert.equal(facts.row.position, 3)
    assert.equal(facts.newWriteCount > 0, true)
    assert.equal(facts.sameSession, false)
  } finally {
    await t.cleanup()
  }
})

for (const handoff of [false, true])
  test(
    `web late finish: ${handoff ? 'old completion cannot end the replacement' : 'same-attempt control'}`,
    { timeout: 60000 },
    async () => {
      const t = await setup({ onDisk: true })
      const originalPath = t.store.one("SELECT path FROM files WHERE id='film-file'")!
        .path as string
      const otherPath = join(originalPath, '..', 'other.mkv')
      await copyFile(originalPath, otherPath)
      t.store.run(
        "INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES ('film-b','film',?,'video/x-matroska',16,'360p')",
        otherPath,
      )
      const transport = globalThis.fetch
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let released = false
      let held = false
      let answered = false
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input), 'http://lantern.local').pathname
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
        const wait =
          path.endsWith('/progress') && body?.fileId === 'film-file' && body.completed && !held
        if (wait) {
          held = true
          await gate
        }
        const response = await transport(input, init)
        if (wait) answered = true
        return response
      }) as typeof fetch
      try {
        await t.render()
        await t.settle(() => !!attachedSession(t), 'first session')
        const first = attachedSession(t)!
        await t.fire(t.video(), 'loadedmetadata')
        t.video().currentTime = 16
        await t.fire(t.video(), 'ended')
        await t.settle(() => held, 'completion held before handler')
        if (handoff) {
          const choice = t.container.querySelector(
            'select[aria-label="Version"]',
          ) as unknown as HTMLSelectElement
          choice.value = 'film-b'
          await t.fire(choice, 'change')
          await t.settle(() => !!t.container.querySelector('dialog[open]'), 'version confirmation')
          const restart = Array.from(t.container.querySelectorAll('button')).find((b) =>
            /^Start .* from the beginning$/.test(b.textContent?.trim() ?? ''),
          )!
          await t.click(restart.textContent!.trim())
          await t.settle(
            () => !!attachedSession(t) && attachedSession(t) !== first,
            'replacement session',
          )
          await t.fire(t.video(), 'loadedmetadata')
          t.video().currentTime = 3
        }
        release()
        released = true
        await t.settle(() => answered, 'old completion answered')
        await t.pause(100)
        const endedOverlay = !!t.buttonNamed('Watch again')
        await t.unmount()
        await t.settle(
          () =>
            t.stops().length > 0 &&
            t.stops().every((s) => t.state.answered.includes(s.path)) &&
            vodOwnershipState(t.store).owners === 0,
          'all stops answered',
        )
        assert.equal(endedOverlay, !handoff, 'only the attempt that completed may show its ending')
      } finally {
        if (!released) release()
        await t.pause(30)
        globalThis.fetch = transport
        await t.cleanup()
      }
    },
  )

for (const refused of [false, true])
  test(
    `web next episode: ${refused ? 'failed completion needs explicit action' : 'acknowledged countdown control'}`,
    { timeout: 60000 },
    async () => {
      const t = await setup({ onDisk: true, episode: 'episode-one' })
      t.store.run("UPDATE titles SET kind='series' WHERE id='film'")
      t.store.run(
        "INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES ('film',1,'Season one',2,1)",
      )
      t.store.run(
        "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('episode-one','film',1,1,'First'),('episode-two','film',1,2,'Next')",
      )
      t.store.run("UPDATE files SET episode_id='episode-one' WHERE id='film-file'")
      const original = t.store.one("SELECT path FROM files WHERE id='film-file'")!.path as string
      const other = join(original, '..', 'episode-two.mkv')
      await copyFile(original, other)
      t.store.run(
        "INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution) VALUES ('file-two','film','episode-two',?,'video/x-matroska',16,'360p')",
        other,
      )
      const transport = globalThis.fetch
      let first = true
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input), 'http://lantern.local').pathname
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
        if (refused && first && path.endsWith('/progress') && body?.completed) {
          first = false
          return Response.json({ error: 'Fixture completion refusal.' }, { status: 500 })
        }
        return transport(input, init)
      }) as typeof fetch
      try {
        await t.render()
        await t.settle(() => !!attachedSession(t), 'first episode session')
        await t.fire(t.video(), 'loadedmetadata')
        t.video().currentTime = 16
        await t.fire(t.video(), 'ended')
        await t.settle(() => !!t.buttonNamed('Watch again'), 'episode ending')
        const hasCountdown = () => /Next episode in \d/.test(t.container.textContent ?? '')
        assert.equal(hasCountdown(), !refused)
        if (refused) {
          assert.equal((t.container.textContent ?? '').includes('Play next episode'), true)
          assert.equal(!!t.buttonNamed('Retry saving position'), true)
          await t.click('Retry saving position')
          await t.settle(
            () => !t.buttonNamed('Retry saving position'),
            'completion retry acknowledged',
          )
          assert.equal(hasCountdown(), false, 'retry does not unexpectedly start a countdown')
          assert.equal((t.container.textContent ?? '').includes('Play next episode'), true)
        }
        await t.unmount()
        await t.settle(
          () =>
            t.stops().length === 1 &&
            t.state.answered.includes(t.stops()[0].path) &&
            vodOwnershipState(t.store).owners === 0,
          'episode stop answered',
        )
      } finally {
        globalThis.fetch = transport
        await t.cleanup()
      }
    },
  )

for (const retry of [false, true])
  test(
    `web terminal acknowledgement survives pause during ${retry ? 'explicit retry' : 'completion'}`,
    { timeout: 60000 },
    async () => {
      const t = await setup({ onDisk: true })
      const transport = globalThis.fetch
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let calls = 0,
        held = false
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input), 'http://lantern.local').pathname
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
        if (path.endsWith('/progress') && body?.completed) {
          calls++
          if (retry && calls === 1)
            return Response.json({ error: 'Fixture refusal.' }, { status: 500 })
          if (calls === (retry ? 2 : 1)) {
            held = true
            await gate
          }
        }
        return transport(input, init)
      }) as typeof fetch
      try {
        await t.render()
        await t.settle(() => !!attachedSession(t), 'tracked session')
        await t.fire(t.video(), 'loadedmetadata')
        t.video().currentTime = 16
        await t.fire(t.video(), 'ended')
        if (retry) {
          await t.settle(() => !!t.buttonNamed('Retry saving position'), 'explicit retry offered')
          await t.click('Retry saving position')
        }
        await t.settle(() => held, 'terminal request held')
        await t.fire(t.video(), 'pause')
        release()
        await t.settle(
          () =>
            t.store.one(
              "SELECT completed FROM media_version_progress WHERE profile_id=? AND file_id='film-file'",
              t.viewer,
            )?.completed === 1,
          'terminal body acknowledged',
        )
        await t.pause(50)
        assert.equal(
          t.container.textContent?.includes('Your progress is saved to your profile.'),
          true,
          'a fenced pause cannot hide the terminal acknowledgement',
        )
        assert.equal(!!t.buttonNamed('Saving position…'), false)
        assert.equal(!!t.buttonNamed('Retry saving position'), false)
        await t.unmount()
        await t.settle(
          () =>
            t.stops().length === 1 &&
            t.state.answered.includes(t.stops()[0].path) &&
            vodOwnershipState(t.store).owners === 0,
          'stop answered',
        )
      } finally {
        release()
        await t.unmount()
        await t.settle(() => vodOwnershipState(t.store).owners === 0, 'final owner released')
        globalThis.fetch = transport
        await t.cleanup()
      }
    },
  )
