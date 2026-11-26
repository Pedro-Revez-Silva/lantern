/**
 * Web registration panel and player for reviewed two-episode ranges, against
 * the production handler. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/combined-episodes-web.test.tsx
 * happy-dom does not decode media; the server-side tests decode the chunks.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { Window } from 'happy-dom'
import { act, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router'
import { handleRequest } from '../src/server/http.ts'
import type { Title } from '../src/lib/types.ts'
import { SEGMENT_MODE_REASON, SEGMENT_UNSUPPORTED_CLIENT } from '../src/lib/combined-episodes.ts'
import { RANGE_A, RANGE_B, combinedFixture, register, seg } from './helpers/combined-episodes.ts'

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
function install(win: Window) {
  for (const name of GLOBALS) {
    const value = (win as unknown as Record<string, unknown>)[name]
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: typeof value === 'function' && /^[a-z]/.test(name) ? value.bind(win) : value,
    })
  }
}

type Hooks = {
  queryClient?: QueryClient
  /** Called before the handler; return a Response to answer instead. */
  before?: (path: string, method: string) => Promise<Response | void> | Response | void
  /** Called with the handler's answer; may throw to simulate a lost reply. */
  after?: (path: string, method: string, response: Response) => Promise<Response> | Response
}
async function browser(
  f: Awaited<ReturnType<typeof combinedFixture>>,
  element: () => ReactNode,
  hooks: Hooks = {},
) {
  const win = new Window({ url: 'http://lantern.local/' })
  const media = win.HTMLMediaElement.prototype as unknown as Record<string, unknown>
  // happy-dom shares these prototypes across windows and test files.
  // Restore every stub so later live-player tests retain real paused state.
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
  const dialog = win.HTMLDialogElement.prototype as unknown as Record<string, unknown>
  const dialogDescriptors = new Map(
    ['showModal', 'close'].map((name) => [name, Object.getOwnPropertyDescriptor(dialog, name)]),
  )
  dialog.showModal = function (this: { open: boolean }) {
    this.open = true
  }
  dialog.close = function (this: { open: boolean }) {
    this.open = false
  }
  const previous = new Map(
    GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  )
  install(win)
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
  const savedFetch = globalThis.fetch
  const sent: { path: string; method: string; body: Record<string, unknown> | null }[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://lantern.local')
    const headers = new Headers(init?.headers)
    headers.set('Cookie', `lantern_device=${f.raw}`)
    headers.set('Origin', 'http://lantern.local')
    const method = init?.method ?? 'GET'
    sent.push({
      path: url.pathname + url.search,
      method,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    })
    const early = await hooks.before?.(url.pathname, method)
    if (early) return early
    const { signal: _signal, keepalive: _keepalive, ...rest } = init ?? {}
    const response = await handleRequest(f.store, new Request(url.href, { ...rest, headers }))
    return hooks.after ? hooks.after(url.pathname, method, response) : response
  }) as typeof fetch
  // Loaded after the DOM exists, like the other web tests (React DOM detects
  // `input` event support when it first loads).
  const { createRoot } = await import('react-dom/client')
  const { AppProvider } = await import('../src/lib/client.tsx')
  const client =
    hooks.queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    })
  const router = createRouter({
    routeTree: createRootRoute({ component: () => <AppProvider>{element()}</AppProvider> }),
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
  const settle = async (check: () => boolean, what: string) => {
    const end = Date.now() + 20000
    while (!check()) {
      if (Date.now() > end) assert.fail(`Did not reach ${what}: ${container.textContent}`)
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })
    }
  }
  const query = <T,>(selector: string) =>
    win.document.querySelector(selector) as unknown as T | null
  const fire = async (target: unknown, type: string, init: Record<string, unknown> = {}) => {
    await act(async () => {
      ;(target as EventTarget).dispatchEvent(
        new win.MouseEvent(type, { bubbles: true, ...init }) as unknown as Event,
      )
    })
  }
  const buttonNamed = (text: string | RegExp) =>
    Array.from(win.document.querySelectorAll('button')).find((b) =>
      typeof text === 'string' ? b.textContent?.trim() === text : text.test(b.textContent ?? ''),
    ) as unknown as HTMLButtonElement | undefined
  const click = async (text: string | RegExp) => {
    const button = buttonNamed(text)
    assert.ok(
      button,
      `Missing button ${text}: ${Array.from(win.document.querySelectorAll('button'))
        .map((b) => b.textContent)
        .join(' | ')}`,
    )
    await act(async () => button.click())
  }
  const type = async (input: HTMLInputElement | HTMLSelectElement, value: string) => {
    const select = input.tagName === 'SELECT'
    const setter = Object.getOwnPropertyDescriptor(
      select ? win.HTMLSelectElement.prototype : win.HTMLInputElement.prototype,
      'value',
    )!.set!
    await act(async () => {
      setter.call(input, value)
      input.dispatchEvent(
        new win.Event(select ? 'change' : 'input', { bubbles: true }) as unknown as Event,
      )
    })
  }
  const cleanup = async () => {
    await act(async () => root.unmount())
    if (!hooks.queryClient) client.clear()
    await win.happyDOM.abort()
    for (const [prototype, descriptors] of [
      [media, mediaDescriptors],
      [dialog, dialogDescriptors],
    ] as const) {
      for (const [name, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(prototype, name, descriptor)
        else Reflect.deleteProperty(prototype, name)
      }
    }
    globalThis.fetch = savedFetch
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
  return { win, container, sent, settle, query, fire, click, type, buttonNamed, cleanup }
}
/** The web app asks to pick a profile when a device sees several; keep exactly one. */
function singleProfile(f: Awaited<ReturnType<typeof combinedFixture>>) {
  f.store.run("UPDATE profiles SET disabled=1 WHERE id='child'")
  f.store.run(
    'DELETE FROM device_accounts WHERE device_token=? AND account_id=(SELECT account_id FROM profiles WHERE id=?)',
    f.device,
    f.guestId,
  )
}
/** Bun's node:test shim: collect cleanups ourselves. */
function context() {
  const cleanups: (() => unknown)[] = []
  return {
    t: { after: (fn: () => unknown) => cleanups.push(fn) } as unknown as TestContext,
    done: async () => {
      for (const fn of cleanups.reverse()) await fn()
    },
  }
}

test(
  'web registration: explicit choices, Cancel first, no typing writes, undismissable pending/unknown, lost-reply replay',
  { timeout: 120000 },
  async () => {
    const c = context()
    const f = await combinedFixture(c.t)
    singleProfile(f)
    const title = await f.json<Title>('GET', 'titles/show')
    let gate: Promise<void> | null = null,
      release: (() => void) | null = null,
      lose = false
    const { CombinedEpisodes } = await import('../src/components/combined-episodes.tsx')
    const b = await browser(f, () => <CombinedEpisodes title={title} />, {
      before: async (path) => {
        if (gate && path.endsWith('/confirm')) await gate
      },
      after: (path, _method, response) => {
        if (lose && path.endsWith('/confirm')) {
          lose = false
          throw new TypeError('network connection lost')
        }
        return response
      },
    })
    try {
      await b.settle(() => !!b.buttonNamed(/Register a multi-episode file/), 'panel')
      assert.match(b.container.textContent ?? '', /No combined files are registered/)
      await b.click(/Register a multi-episode file/)
      await b.settle(() => !!b.buttonNamed(/Shows/), 'library')
      await b.click(/Shows/)
      await b.settle(() => !!b.buttonNamed(/^\s*Show$/), 'root folder')
      await b.click(/^\s*Show$/)
      await b.settle(() => !!b.buttonNamed(/Show\.S01E01-E02\.mov/), 'candidate')
      // Catalogued files are listed but not selectable.
      assert.match(b.container.textContent ?? '', /Show\.S01E03\.mp4 · Already catalogued/)
      await b.click(/Show\.S01E01-E02\.mov/)
      await b.settle(() => !!b.query('form[aria-label="Reviewed episode ranges"]'), 'range form')
      const selects = Array.from(
        b.win.document.querySelectorAll('form select'),
      ) as unknown as HTMLSelectElement[]
      // Nothing is preselected or inferred from the name.
      assert.deepEqual(
        selects.map((s) => s.value),
        ['', ''],
      )
      assert.equal(b.buttonNamed('Review ranges')!.disabled, true)
      const writes = () => b.sent.filter((r) => r.method !== 'GET').length
      const before = writes()
      const inputs = Array.from(
        b.win.document.querySelectorAll('form input[type="text"]'),
      ) as unknown as HTMLInputElement[]
      await b.type(selects[0], 'show-e1')
      await b.type(inputs[0], String(RANGE_A.start))
      await b.type(inputs[1], '0:15.250')
      await b.type(selects[1], 'show-e2')
      await b.type(inputs[2], '17.75')
      await b.type(inputs[3], String(RANGE_B.end))
      assert.equal(writes(), before, 'typing never writes')
      assert.equal(b.buttonNamed('Review ranges')!.disabled, false)
      const submit = async () => {
        await b.fire(b.query('form[aria-label="Reviewed episode ranges"]'), 'submit')
      }
      await submit()
      await b.settle(() => !!b.query('dialog[open]'), 'review dialog')
      const dialog = b.query<HTMLDialogElement>('dialog[open]')!
      assert.match(dialog.textContent ?? '', /exact frames 21–179/)
      assert.match(dialog.textContent ?? '', /exact frames 210–330/)
      assert.match(dialog.textContent ?? '', new RegExp(SEGMENT_MODE_REASON.slice(0, 40)))
      assert.equal(
        (b.win.document.activeElement as unknown as HTMLElement)?.textContent,
        'Keep unregistered',
      )
      // Cancel keeps it unregistered and discards the review.
      await b.click('Keep unregistered')
      await b.settle(() => !b.query('dialog[open]'), 'cancelled')
      assert.equal(f.count('combined_episode_sets'), 0)
      await submit()
      await b.settle(() => !!b.query('dialog[open]'), 'second review')
      const box = b.query<HTMLInputElement>('dialog[open] input[type="checkbox"]')!
      await b.fire(box, 'click')
      // Pending: X, Escape and the backdrop cannot close the review.
      gate = new Promise<void>((r) => {
        release = r
      })
      lose = true
      await b.click('Register both ranges')
      await b.settle(() => !!b.buttonNamed('Confirming…'), 'pending')
      const close = b.query<HTMLButtonElement>('dialog[open] [aria-label="Close dialog"]')!
      assert.equal(close.disabled, true)
      await b.fire(b.query('dialog[open]'), 'cancel')
      await b.fire(b.query('dialog[open]'), 'click', { clientX: -5, clientY: -5 })
      assert.ok(b.query('dialog[open]'), 'still open while pending')
      release!()
      gate = null
      // Lost reply: the server committed, the client cannot know. Still not dismissable.
      await b.settle(() => !!b.buttonNamed('Confirm this review again'), 'unknown outcome')
      assert.equal(f.count('combined_episode_sets'), 1)
      assert.equal(b.buttonNamed('Keep unregistered'), undefined)
      await b.fire(b.query('dialog[open]'), 'cancel')
      assert.ok(b.query('dialog[open]'), 'still open while unknown')
      await b.click('Confirm this review again')
      await b.settle(() => !b.query('dialog[open]'), 'replayed')
      assert.match(b.container.textContent ?? '', /Registered 2 reviewed ranges \(already saved\)/)
      await b.settle(
        () => /Pilot: 0:02\.000–0:15\.250/.test(b.container.textContent ?? ''),
        'listed',
      )
      assert.equal(f.count('combined_episode_sets'), 1)
      assert.equal(f.count('episode_file_segments'), 2)
    } finally {
      await b.cleanup()
      await c.done()
    }
  },
)

test(
  'web player opens each range by its identity, with clipped captions, Auto only and its own resume',
  { timeout: 120000 },
  async () => {
    const c = context()
    const f = await combinedFixture(c.t)
    const { receipt } = await register(f)
    singleProfile(f)
    const a = seg(receipt, 'show-e1'),
      bId = seg(receipt, 'show-e2')
    const { PlayerPage } = await import('../src/components/player.tsx')
    let episode = 'show-e1'
    const b = await browser(f, () => <PlayerPage id="show" episode={episode} />)
    const playbacks = () => b.sent.filter((r) => r.method === 'POST' && /playback$/.test(r.path))
    const progress = () => b.sent.filter((r) => r.method === 'POST' && /progress$/.test(r.path))
    try {
      await b.settle(() => playbacks().length === 1, 'first playback')
      let opened = playbacks().at(-1)!
      assert.equal(opened.path, '/api/media-versions/show/playback')
      assert.deepEqual(
        [opened.body!.episodeId, opened.body!.fileId, opened.body!.segmentId],
        ['show-e1', receipt.fileId, a],
      )
      await b.settle(
        () => b.win.document.querySelectorAll('video track').length >= 3,
        'session tracks',
      )
      const sources = Array.from(b.win.document.querySelectorAll('video track')).map(
        (t) => t.getAttribute('src') ?? '',
      )
      assert.ok(
        sources.every((src) => src.startsWith('/api/playback/')),
        sources.join(' '),
      )
      assert.ok(sources.some((src) => src.includes('/sidecar/')))
      const mode = b.query<HTMLSelectElement>('select[aria-label="Playback mode"]')!
      const options = Array.from(mode.querySelectorAll('option'))
      assert.equal(
        options.find((o) => o.getAttribute('value') === 'direct')!.hasAttribute('disabled'),
        true,
      )
      assert.equal(
        options.some((o) => o.getAttribute('value') === 'remux'),
        false,
      )
      assert.match(b.container.textContent ?? '', new RegExp(SEGMENT_MODE_REASON.slice(0, 40)))
      // Saves carry the range, its grant and its relative duration.
      const video = b.query<HTMLVideoElement>('video')!
      await b.fire(video, 'loadedmetadata')
      ;(video as unknown as { currentTime: number }).currentTime = 5.5 + 1024 / 48000
      await b.fire(video, 'pause')
      await b.settle(() => progress().length > 0, 'range save')
      const save = progress().at(-1)!.body!
      assert.deepEqual(
        [save.segmentId, save.itemId, save.duration, save.position],
        [a, 'show-e1', 13.25, 5.5],
      )
      assert.match(String(save.grant), /^[a-f0-9]{48}$/)
      await b.settle(
        () =>
          f.store.one('SELECT position FROM episode_segment_progress WHERE segment_id=?', a)
            ?.position === 5.5,
        'saved',
      )
      // An audio reopen stays on this range at its relative place.
      const audio = b.query<HTMLSelectElement>('#audio-track')!
      await b.type(audio, '2')
      await b.settle(() => playbacks().length === 2, 'audio reopen')
      opened = playbacks().at(-1)!
      assert.deepEqual(
        [opened.body!.segmentId, opened.body!.audioTrack, opened.body!.startTime],
        [a, 2, 5.5],
      )
    } finally {
      await b.cleanup()
    }
    // Episode two: its own range, its own (empty) place.
    episode = 'show-e2'
    const second = await browser(f, () => <PlayerPage id="show" episode={episode} />)
    try {
      const opened2 = () =>
        second.sent.filter((r) => r.method === 'POST' && /playback$/.test(r.path))
      await second.settle(() => opened2().length === 1, 'second episode')
      assert.deepEqual([opened2()[0].body!.segmentId, opened2()[0].body!.startTime], [bId, 0])
    } finally {
      await second.cleanup()
    }
    // A server without version routes never falls back to the whole file.
    const legacy = await browser(f, () => <PlayerPage id="show" episode="show-e1" />, {
      before: (path) =>
        path.startsWith('/api/media-versions/')
          ? Response.json({ error: 'Unknown endpoint.' }, { status: 404 })
          : undefined,
    })
    try {
      await legacy.settle(
        () => (legacy.container.textContent ?? '').includes(SEGMENT_UNSUPPORTED_CLIENT),
        'refusal',
      )
      assert.equal(
        legacy.sent.some((r) => r.method === 'POST' && /playback$/.test(r.path)),
        false,
      )
    } finally {
      await legacy.cleanup()
      await c.done()
    }
  },
)

test(
  'reopening an episode waits for fresh version state instead of starting from a cached zero',
  { timeout: 120000 },
  async () => {
    const c = context(),
      f = await combinedFixture(c.t)
    await register(f)
    singleProfile(f)
    const { PlayerPage } = await import('../src/components/player.tsx')
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    })
    const first = await browser(f, () => <PlayerPage id="show" episode="show-e2" />, {
      queryClient: client,
    })
    const cacheKey = ['media-versions', f.ownerId, 'show', 'show-e2']
    let cachedAtOpen: unknown
    let firstSucceeded = false
    try {
      await first.settle(() => !!first.query('video'), 'first video')
      await first.settle(
        () => first.sent.some((r) => r.method === 'POST' && /playback$/.test(r.path)),
        'first open',
      )
      await first.settle(
        () => first.win.document.querySelectorAll('video track').length >= 3,
        'session ready',
      )
      cachedAtOpen = client.getQueryData(cacheKey)
      assert.ok(cachedAtOpen)
      const video = first.query<HTMLVideoElement>('video')!
      await first.fire(video, 'loadedmetadata')
      video.currentTime = 5.619338 + 1024 / 48000
      await first.fire(video, 'pause')
      await first.settle(
        () =>
          f.store.one("SELECT position FROM episode_segment_progress WHERE item_id='show-e2'")
            ?.position === 5.619338,
        'persisted position',
      )
      firstSucceeded = true
    } finally {
      await first.cleanup()
      if (!firstSucceeded) await c.done()
    }
    // Model returning with a cached pre-save list while the server has the
    // confirmed newer position, as the production browser reproduced.
    client.setQueryData(cacheKey, cachedAtOpen)
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const second = await browser(f, () => <PlayerPage id="show" episode="show-e2" />, {
      queryClient: client,
      before: async (path, method) => {
        if (method === 'GET' && path === '/api/media-versions/show') await gate
      },
    })
    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 100))
      })
      assert.equal(
        second.sent.filter((r) => r.method === 'POST' && /playback$/.test(r.path)).length,
        0,
        'cached zero must not initialize a player while the current server state is loading',
      )
      release()
      await second.settle(
        () => second.sent.some((r) => r.method === 'POST' && /playback$/.test(r.path)),
        'fresh resume',
      )
      const opened = second.sent.find((r) => r.method === 'POST' && /playback$/.test(r.path))!
      assert.equal(opened.body!.startTime, 5.619338)
      await second.fire(second.query('video'), 'loadedmetadata')
      assert.equal(second.query<HTMLVideoElement>('video')!.currentTime, 5.619338 + 1024 / 48000)
    } finally {
      release()
      await second.cleanup()
      client.clear()
      await c.done()
    }
  },
)

test(
  'detaching a video keeps the last connected position when the browser resets its DOM clock',
  { timeout: 120000 },
  async () => {
    const c = context(),
      f = await combinedFixture(c.t)
    await register(f)
    singleProfile(f)
    const { PlayerPage } = await import('../src/components/player.tsx')
    const b = await browser(f, () => <PlayerPage id="show" episode="show-e2" />)
    let cleaned = false
    try {
      await b.settle(
        () => b.win.document.querySelectorAll('video track').length >= 3,
        'ready session',
      )
      const v = b.query<HTMLVideoElement>('video')!
      await b.fire(v, 'loadedmetadata')
      v.currentTime = 5.619338 + 1024 / 48000
      await b.fire(v, 'seeked')
      await b.fire(v, 'pause')
      await b.settle(
        () =>
          Math.abs(
            (f.store.one("SELECT position FROM episode_segment_progress WHERE item_id='show-e2'")
              ?.position ?? 0) - 5.619338,
          ) < 0.001,
        'confirmed saved position',
      )
      // Model the native reset that happens during DOM removal, before passive cleanup.
      Object.defineProperty(v, 'isConnected', { configurable: true, value: false })
      v.currentTime = 0
      await b.cleanup()
      cleaned = true
      await new Promise((r) => setTimeout(r, 150))
      assert.ok(
        Math.abs(
          f.store.one("SELECT position FROM episode_segment_progress WHERE item_id='show-e2'")!
            .position - 5.619338,
        ) < 0.001,
        'teardown must not overwrite the confirmed position with detached zero',
      )
    } finally {
      if (!cleaned) await b.cleanup()
      await c.done()
    }
  },
)
