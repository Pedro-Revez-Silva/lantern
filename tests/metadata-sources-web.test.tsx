/**
 * Web metadata sources flow through the production `handleRequest`:
 * review → acknowledged confirmation → the normal title card shows the
 * imported poster, whose bytes Lantern serves. Lost and crossed replies stay
 * unknown across profile switches and a reload. JSX needs Bun:
 *   bun test --timeout 60000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/metadata-sources-web.test.tsx
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { act } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router'
import { handleRequest } from '../src/server/http.ts'
import type { Title } from '../src/lib/types.ts'
import { JF, sourcesFixture } from './helpers/metadata-sources.ts'

test(
  'web metadata sources review, confirm and show imported artwork',
  { timeout: 60000 },
  async () => {
    const cleanups: (() => unknown)[] = []
    const fx = await sourcesFixture({ after: (fn: () => unknown) => cleanups.push(fn) } as never)

    const win = new Window({ url: 'http://lantern.local/library' })
    const previous = new Map<string, PropertyDescriptor | undefined>()
    for (const name of [
      'window',
      'document',
      'navigator',
      'location',
      'history',
      'HTMLElement',
      'HTMLDialogElement',
      'HTMLInputElement',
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
    ]) {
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
    /** `lost`: applied, reply dropped. `crossed`: applied, a receipt for another review returned. */
    let confirmMode: 'normal' | 'lost' | 'crossed' | 'refused' = 'normal'
    let reviewAnswer: 'normal' | 'missing-receipt' | 'not-found' = 'normal'
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://lantern.local')
      // The server's own requests to the loopback fake Jellyfin go out unchanged.
      if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
      const headers = new Headers(init?.headers)
      headers.set('Cookie', `lantern_device=${fx.raw}`)
      headers.set('Origin', 'http://lantern.local')
      const { signal: _signal, ...rest } = init ?? {}
      if (url.pathname.endsWith('/confirm') && confirmMode === 'refused')
        return Response.json({ error: 'The current caller was refused.' }, { status: 403 })
      const response = await handleRequest(fx.store, new Request(url.href, { ...rest, headers }))
      if (/\/reviews\/[a-f0-9]{32}$/.test(url.pathname) && (init?.method ?? 'GET') === 'GET') {
        if (reviewAnswer === 'not-found')
          return Response.json({ error: 'This review is not available.' }, { status: 404 })
        if (reviewAnswer === 'missing-receipt')
          return Response.json({ ...(await response.json()), receipt: null })
      }
      if (url.pathname.endsWith('/confirm') && confirmMode === 'lost')
        throw new TypeError('Failed to fetch')
      if (url.pathname.endsWith('/confirm') && confirmMode === 'crossed') {
        const receipt = (await response.json()) as Record<string, unknown>
        return Response.json({ ...receipt, reviewId: 'e'.repeat(32) })
      }
      return response
    }) as typeof fetch

    const { createRoot } = await import('react-dom/client')
    const {
      MetadataSourcesSection,
      PENDING_IMPORT_KEY,
      reloadPendingImports,
      resetPendingImports,
    } = await import('../src/components/metadata-sources.tsx')
    const { TitleCard } = await import('../src/components/media.tsx')
    const { AppProvider, useApp, useData } = await import('../src/lib/client.tsx')
    resetPendingImports()

    function Picker() {
      const app = useApp()
      return (
        <div>
          {app.data?.profiles.map((p) => (
            <button key={p.id} onClick={() => void app.select(p.id)}>
              {`Pick ${p.name}`}
            </button>
          ))}
        </div>
      )
    }
    function Cards() {
      const titles = useData<Title[]>('catalogue')
      return (
        <div className="media-grid">
          {titles.data?.map((t) => (
            <TitleCard key={t.id} title={t} />
          ))}
        </div>
      )
    }
    const doc = win.document
    const container = doc.createElement('div')
    doc.body.appendChild(container)
    let reactRoot = createRoot(container as unknown as HTMLElement)
    const mount = async () => {
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
      })
      const router = createRouter({
        routeTree: createRootRoute({
          component: () => (
            <AppProvider>
              <Picker />
              <MetadataSourcesSection />
              <Cards />
            </AppProvider>
          ),
        }),
        history: createMemoryHistory({ initialEntries: ['/'] }),
      })
      await act(async () => {
        reactRoot.render(
          <QueryClientProvider client={client}>
            <RouterProvider router={router as never} />
          </QueryClientProvider>,
        )
      })
    }
    const text = () => doc.body.textContent ?? ''
    const settle = async (check: () => boolean, what: string) => {
      const end = Date.now() + 20000
      while (!check()) {
        if (Date.now() > end) assert.fail(`Did not reach ${what}: ${text()}`)
        await act(async () => {
          await new Promise((r) => setTimeout(r, 20))
        })
      }
    }
    const button = (label: string | RegExp) =>
      Array.from(doc.querySelectorAll('button')).find((b) =>
        typeof label === 'string'
          ? b.textContent?.trim() === label
          : label.test(b.textContent ?? ''),
      ) as unknown as HTMLButtonElement | undefined
    const click = async (label: string | RegExp) => {
      const target = button(label)
      assert.ok(target, `Missing button ${label}: ${text()}`)
      await act(async () => target!.click())
    }
    const acknowledge = async () => {
      const box = Array.from(doc.querySelectorAll('dialog input[type=checkbox]')).find((c) =>
        /I reviewed these/.test(c.parentElement?.textContent ?? ''),
      ) as unknown as HTMLInputElement
      assert.ok(box, `Missing acknowledgement: ${text()}`)
      await act(async () => box.click())
    }
    const blade = fx.titleOf('Blade Runner')
    try {
      await mount()
      await settle(() => !!button('Pick Owner'), 'the profile picker')
      await click('Pick Owner')
      await settle(() => /Jellyfin artwork and details import/.test(text()), 'the sources section')
      assert.match(text(), /TMDB.*Not configured/)
      assert.match(text(), /LANTERN_TMDB_TOKEN/)
      assert.match(text(), /Films/)
      await settle(() => /Blade Runner/.test(text()), 'the catalogue cards')
      assert.equal(doc.querySelector('img[src^="/api/artwork/"]'), null, 'no poster yet')

      // Review the first films batch.
      const reviewButtons = Array.from(doc.querySelectorAll('button')).filter(
        (b) => b.textContent?.trim() === 'Review batch',
      )
      await act(async () => (reviewButtons[0] as unknown as HTMLButtonElement).click())
      await settle(() => /Review Jellyfin import/.test(text()), 'the review')
      assert.match(text(), /3 ready/)
      assert.match(text(), /Blade Runner 2049 \(2017\)\s*→ Blade Runner \(2049\)/)
      assert.equal(text().includes('/mnt/'), false)
      const actions = Array.from(doc.querySelectorAll('dialog .inbox-actions button')).map((b) =>
        b.textContent?.trim(),
      )
      assert.equal(actions[0], 'Keep current metadata', 'the safe choice comes first')
      assert.equal(doc.activeElement?.textContent?.trim(), 'Keep current metadata')
      assert.ok(button(/^Apply 3 reviewed changes$/)?.disabled, 'acknowledgement is required')
      const previewImg = doc.querySelector('dialog img[alt="New poster"]')
      assert.match(
        previewImg?.getAttribute('src') ?? '',
        /^\/api\/manage\/metadata-sources\/reviews\//,
      )

      // The reply is lost after the server applied it.
      await acknowledge()
      confirmMode = 'lost'
      await click(/^Apply 3 reviewed changes$/)
      await settle(
        () => /did not confirm whether these changes were applied/.test(text()),
        'unknown',
      )
      confirmMode = 'normal'
      const stored = JSON.parse(win.sessionStorage.getItem(PENDING_IMPORT_KEY) ?? '{}')
      assert.equal(stored.version, 1)
      assert.equal(stored.entries.length, 1)
      assert.equal(fx.titleOf('Blade Runner 2049').id, blade.id, 'the server did apply it')
      await click('Keep current metadata')
      // A status refresh never settles it.
      await click(/Check connection/)
      await settle(() => /Jellyfin accepted the import key/.test(text()), 'the check')
      assert.match(text(), /Outcome unknown/)

      // Another profile never sees it; the owner still does after switching back.
      await click('Pick Kid')
      await settle(() => !/Metadata sources/.test(text()), 'the restricted profile view')
      assert.equal(/Outcome unknown/.test(text()), false)
      await click('Pick Owner')
      await settle(() => /Outcome unknown/.test(text()), 'the owner again')

      // A reload keeps it unknown until this exact review is checked.
      await act(async () => reactRoot.unmount())
      reactRoot = createRoot(container as unknown as HTMLElement)
      reloadPendingImports()
      await mount()
      await settle(() => !!button('Pick Owner'), 'the picker after reload')
      await click('Pick Owner')
      await settle(() => /Outcome unknown/.test(text()), 'unknown after reload')
      // A malformed confirmed reply or an anonymous 404 cannot settle an unknown write.
      for (const answer of ['missing-receipt', 'not-found'] as const) {
        reviewAnswer = answer
        await click('Check this review')
        await settle(() => !button('Checking…'), `the ${answer} check finishing`)
        assert.equal(
          JSON.parse(win.sessionStorage.getItem(PENDING_IMPORT_KEY)!).entries.length,
          1,
          `${answer} must preserve the unresolved confirmation`,
        )
        assert.match(text(), /Outcome unknown/)
      }
      reviewAnswer = 'normal'
      await click('Check this review')
      await settle(() => /Applied\. 3 titles updated/.test(text()), 'the stored receipt')
      await click('Done')
      await settle(() => !/Outcome unknown/.test(text()), 'settled')
      assert.equal(JSON.parse(win.sessionStorage.getItem(PENDING_IMPORT_KEY)!).entries.length, 0)

      // The normal card now shows the imported name and poster, served by Lantern.
      await settle(
        () => !!doc.querySelector('img[src^="/api/artwork/"]') && /Blade Runner 2049/.test(text()),
        'the imported card',
      )
      const card = doc.querySelector(`a[aria-label^="Blade Runner 2049"]`)
      const src = card?.querySelector('img')?.getAttribute('src') ?? ''
      assert.equal(src, fx.titleOf('Blade Runner 2049').poster)
      const served = await handleRequest(fx.store, fx.request(src.slice(5)))
      assert.equal(served.status, 200)
      assert.deepEqual(
        new Uint8Array(await served.arrayBuffer()),
        fx.jellyfin.images.get('p1')!.bytes,
      )

      // A crossed answer (a receipt for another review) is unknown, never success.
      fx.jellyfin.items.find((i) => i.Id === JF.blade)!.Overview = 'A later overview.'
      const again = Array.from(doc.querySelectorAll('button')).filter(
        (b) => b.textContent?.trim() === 'Review batch',
      )
      await act(async () => (again[0] as unknown as HTMLButtonElement).click())
      await settle(() => /1 ready/.test(text()), 'the second review')
      await acknowledge()
      confirmMode = 'crossed'
      await click(/^Apply 1 reviewed change$/)
      await settle(() => /did not confirm whether/.test(text()), 'unknown after a crossed answer')
      assert.equal(/Applied\./.test(text()), false)
      // A definite refusal of a later retry says nothing about the earlier crossed reply.
      confirmMode = 'refused'
      await click('Confirm this same review again')
      await settle(() => !button('Applying…'), 'the refused retry finishing')
      assert.equal(
        JSON.parse(win.sessionStorage.getItem(PENDING_IMPORT_KEY)!).entries.length,
        1,
        'a refused retry must preserve the earlier unknown outcome',
      )
      assert.match(text(), /did not confirm whether/)
      confirmMode = 'normal'
      // Confirming the same review again is safe and reports the earlier application.
      await click('Confirm this same review again')
      await settle(() => /Already applied\./.test(text()), 'the replayed receipt')
    } finally {
      await act(async () => reactRoot.unmount())
      globalThis.fetch = savedFetch
      for (const [name, descriptor] of previous)
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else delete (globalThis as Record<string, unknown>)[name]
      for (const cleanup of cleanups.reverse()) await cleanup()
      await win.happyDOM.close()
    }
  },
)
