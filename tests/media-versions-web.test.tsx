/**
 * Web player tests. JSX needs Bun (Node's type stripping cannot compile TSX):
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/media-versions-web.test.tsx
 * The node test script (`tests/*.test.ts`) does not pick this file up.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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
import {
  attachAccount,
  createAccount,
  profiles,
  selectProfile,
  active,
} from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import { saveVersionProgress, setMediaVersionLabel } from '../src/server/media-versions.ts'
import { versionVideo, versionedHandler } from './helpers/media-versions.ts'
import { sha256, writeOwner } from './helpers/subtitle-evidence.ts'

async function setup(versioned: boolean) {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await mkdtemp(resolve('.data/test-tmp/media-versions-web-'))
  const store = new Store(':memory:', { mediaRoot: root, playbackCacheRoot: join(root, 'cache') })
  const account = await createAccount(store, 'web-owner', 'public-web-version-fixture', 'Owner')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const owner = profiles(store, device)[0]
  await selectProfile(store, device, owner.id)
  store.run("INSERT INTO titles (id,name,age_rating,year) VALUES ('film','Fixture film',12,2026)")
  const a = await versionVideo(join(root, 'film', 'a.mp4'), { seconds: 60 })
  const b = await versionVideo(join(root, 'film', 'b.mp4'), {
    seconds: 70,
    size: '320x180',
    audio: ['eng', 'por'],
    subtitle: 'por',
  })
  store.run(
    "INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES ('film-a','film',?,'video/mp4',60,'90p'),('film-b','film',?,'video/mp4',70,'180p')",
    a,
    b,
  )
  for (const [subId, fileId, language, label] of [
    ['sub-a', 'film-a', 'en', 'English · A'],
    ['sub-b', 'film-b', 'pt-PT', 'Português · B'],
  ]) {
    const path = join(root, `${subId}.vtt`)
    await writeFile(path, 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nSidecar\n')
    store.run(
      'INSERT INTO subtitles (id,file_id,path,language,label) VALUES (?,?,?,?,?)',
      subId,
      fileId,
      path,
      language,
      label,
    )
  }
  store.options.subtitleEvidence = { catalogue: join(root, 'ownership.sqlite') }
  writeOwner(store.options.subtitleEvidence.catalogue, [
    {
      path: a,
      language: 'en',
      output: join(root, 'sub-a.vtt'),
      sha: await sha256(join(root, 'sub-a.vtt')),
    },
    {
      path: b,
      language: 'pt-PT',
      output: join(root, 'sub-b.vtt'),
      sha: await sha256(join(root, 'sub-b.vtt')),
      data: {
        content: { status: 'translated_text_unverified' },
        timing: { method: 'ffsubsync_vad' },
      },
    },
  ])
  const current = active(store, device)
  setMediaVersionLabel(store, current, 'film', 'film-a', {
    label: null,
    edition: 'theatrical',
    expectedRevision: 0,
  })
  setMediaVersionLabel(store, current, 'film', 'film-b', {
    label: 'Director’s cut',
    edition: 'directors-cut',
    expectedRevision: 0,
  })
  saveVersionProgress(store, current, 'film', {
    itemId: 'film',
    fileId: 'film-b',
    position: 30,
    duration: 70,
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
  const handle = versioned
    ? versionedHandler(store)
    : (r: Request) =>
        new URL(r.url).pathname.startsWith('/api/media-versions/')
          ? Promise.resolve(Response.json({ error: 'Unknown endpoint.' }, { status: 404 }))
          : handleRequest(store, r)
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
    return handle(new Request(url.href, { ...rest, headers }))
  }) as typeof fetch

  // React DOM detects input-event support on its first load; install the
  // fixture DOM first so this file cannot poison another file's form tests.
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
    const end = Date.now() + 15000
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
    assert.ok(
      button,
      `Missing button ${text}: ${Array.from(win.document.querySelectorAll('button'))
        .map((b) => b.textContent)
        .join(' | ')}`,
    )
    await act(async () => {
      ;(button as unknown as HTMLButtonElement).click()
    })
  }
  const playbacks = () => sent.filter((r) => r.method === 'POST' && /playback$/.test(r.path))
  const tracks = () =>
    Array.from(win.document.querySelectorAll('video track')).map((t) => t.getAttribute('id'))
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
    owner,
    win,
    sent,
    settle,
    query,
    fire,
    change,
    click,
    playbacks,
    tracks,
    cleanup,
    container,
  }
}

test(
  'web player opens the remembered version, isolates tracks and switches only after confirmation',
  { timeout: 60000 },
  async () => {
    const t = await setup(true)
    try {
      await t.settle(() => t.playbacks().length === 1, 'first playback')
      let opened = t.playbacks().at(-1)!
      assert.equal(opened.path, '/api/media-versions/film/playback')
      assert.equal(opened.body!.fileId, 'film-b')
      assert.equal(opened.body!.episodeId, null)
      assert.equal(opened.body!.startTime, 30)
      await t.settle(() => t.tracks().some((id) => id?.startsWith('embedded-')), 'B tracks')
      assert.ok(t.tracks().includes('sub-b'))
      assert.equal(t.tracks().includes('sub-a'), false)
      assert.match(t.container.textContent ?? '', /Director’s cut/)
      const version = t.query<HTMLSelectElement>('select[aria-label="Version"]')!
      assert.equal(version.value, 'film-b')
      assert.equal(version.querySelectorAll('option').length, 2)
      await t.settle(
        () =>
          !!t
            .query<HTMLOptionElement>('#subtitle-track option[value="sub-b"]')
            ?.textContent?.includes('Translation not checked'),
        'B subtitle evidence',
      )
      await t.change('#subtitle-track', 'sub-b')
      await t.settle(
        () =>
          !!t.container
            .querySelector('[role="note"]')
            ?.textContent?.includes('Regional spelling and vocabulary were not checked'),
        'selected PT-PT evidence note',
      )
      assert.equal(t.query<HTMLSelectElement>('#subtitle-track')?.value, 'sub-b')
      await t.change('#subtitle-track', 'off')
      assert.equal(t.container.querySelector('[role="note"]'), null)

      // Pick B's Portuguese audio; it must never be reused for A.
      const audio = t.query<HTMLSelectElement>('#audio-track')!
      const portuguese = Array.from(audio.querySelectorAll('option')).find((o) =>
        /por|pt/i.test(o.textContent ?? ''),
      )!
      await t.change('#audio-track', portuguese.getAttribute('value')!)
      await t.settle(() => t.playbacks().length >= 2, 'B with second audio')
      opened = t.playbacks().at(-1)!
      assert.equal(opened.body!.fileId, 'film-b')
      assert.equal(opened.body!.audioTrack, Number(portuguese.getAttribute('value')))

      // An early re-open (before metadata) must not overwrite B's saved 30s with 0.
      assert.equal(
        t.store.one(
          "SELECT position FROM media_version_progress WHERE profile_id=? AND file_id='film-b'",
          t.owner.id,
        )?.position,
        30,
      )
      await t.settle(
        () => !(t.container.textContent ?? '').includes('Inspecting source'),
        'B session',
      )
      const videoEl = t.query<HTMLVideoElement>('video')!
      await t.fire(videoEl, 'loadedmetadata')
      ;(videoEl as unknown as { currentTime: number }).currentTime = 50
      await t.fire(videoEl, 'timeupdate')
      await t.settle(
        () =>
          t.store.one(
            "SELECT position FROM media_version_progress WHERE profile_id=? AND file_id='film-b'",
            t.owner.id,
          )?.position === 50,
        'B progress saved against B',
      )

      const before = t.playbacks().length
      await t.change('select[aria-label="Version"]', 'film-a')
      await t.settle(() => !!t.query('dialog[open]'), 'switch dialog')
      const dialog = t.query<HTMLDialogElement>('dialog[open]')!
      assert.match(dialog.textContent ?? '', /Switch to Theatrical\?/)
      assert.match(dialog.textContent ?? '', /never carries a position/)
      assert.match(dialog.textContent ?? '', /\(0:50\) stays saved/)
      assert.equal(/Resume Theatrical/.test(dialog.textContent ?? ''), false)
      assert.equal(t.playbacks().length, before, 'no playback before confirmation')
      assert.equal(version.value, 'film-b')
      await t.click('Start Theatrical from the beginning')
      await t.settle(() => t.playbacks().length === before + 1, 'A playback')
      opened = t.playbacks().at(-1)!
      assert.equal(opened.body!.fileId, 'film-a')
      assert.equal(opened.body!.startTime, 0)
      assert.equal('audioTrack' in opened.body!, false)
      await t.settle(() => t.tracks().includes('sub-a'), 'A tracks')
      assert.equal(t.tracks().includes('sub-b'), false)
      assert.equal(
        t.tracks().some((id) => id?.startsWith('embedded-')),
        false,
      )
      assert.equal(t.query<HTMLSelectElement>('select[aria-label="Version"]')!.value, 'film-a')

      // Switching back offers B's own position, never A's.
      await t.change('select[aria-label="Version"]', 'film-b')
      await t.settle(() => !!t.query('dialog[open]'), 'switch back dialog')
      assert.match(
        t.query<HTMLDialogElement>('dialog[open]')!.textContent ?? '',
        /Resume Director’s cut at 0:50/,
      )
      await t.click('Keep watching Theatrical')
      await t.settle(() => !t.query('dialog[open]'), 'dialog closed')
      assert.equal(t.playbacks().length, before + 1)

      // A saves against A (metadata only loads once A's session exists).
      await t.settle(
        () => !(t.container.textContent ?? '').includes('Inspecting source'),
        'A session',
      )
      const videoA = t.query<HTMLVideoElement>('video')!
      await t.fire(videoA, 'loadedmetadata')
      ;(videoA as unknown as { currentTime: number }).currentTime = 8
      await t.fire(videoA, 'pause')
      await t.settle(
        () =>
          t.store.one(
            "SELECT position FROM media_version_progress WHERE profile_id=? AND file_id='film-a'",
            t.owner.id,
          )?.position === 8,
        'A progress',
      )
      const progress = t.sent.filter((r) => r.path === '/api/media-versions/film/progress')
      assert.ok(progress.every((r) => r.body!.fileId === 'film-a' || r.body!.fileId === 'film-b'))
      assert.ok(
        new Set(progress.map((r) => r.body!.sessionKey)).size >= 2,
        'separate viewing sessions per version',
      )
    } finally {
      await t.cleanup()
    }
  },
)

test(
  'web player keeps the legacy single-file flow when the server has no version routes',
  { timeout: 60000 },
  async () => {
    const t = await setup(false)
    try {
      await t.settle(() => t.playbacks().length === 1, 'legacy playback')
      const opened = t.playbacks().at(-1)!
      assert.equal(opened.path, '/api/playback')
      assert.equal(opened.body!.fileId, 'film-a')
      assert.equal('episodeId' in opened.body!, false)
      assert.equal(t.query('select[aria-label="Version"]'), null)
      await t.settle(() => t.tracks().includes('sub-a'), 'default sidecars')
    } finally {
      await t.cleanup()
    }
  },
)
