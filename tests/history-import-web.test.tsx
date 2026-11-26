/**
 * Web history-import flow (upload → preview → review mapping → confirm → commit).
 * JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/history-import-web.test.tsx
 * Every request goes through the production `handleRequest` route.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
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
import { attachAccount, createAccount, profiles } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'

const T = 10_000_000

test(
  'web history import previews, maps a reviewed episode and commits after confirmation',
  { timeout: 60000 },
  async () => {
    await mkdir(resolve('.data/test-tmp'), { recursive: true })
    const root = await mkdtemp(resolve('.data/test-tmp/history-import-web-'))
    const store = new Store(':memory:', { demo: false })
    const account = await createAccount(store, 'web-history', 'public-web-history-fixture', 'Owner')
    const raw = id() + id(),
      device = digest(raw)
    store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
    attachAccount(store, device, account)
    const owner = profiles(store, device)[0]
    store.run(
      `INSERT INTO titles (id,name,kind,age_rating,duration,external_ids) VALUES
     ('film','Fixture Film','movie',12,5400,'{"tmdb":100}'),('show','Fixture Show','series',12,0,'{"tmdb":1399}')`,
    )
    store.run(
      "INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES ('film',100,'movie','{}'),('show',1399,'series','{}')",
    )
    store.run(
      "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('e1','show',1,1,'Pilot'),('e2','show',1,2,'Second')",
    )
    const jellyfin = {
      Items: [
        {
          Id: 'series-1',
          Type: 'Series',
          ServerId: 'srv',
          Name: 'Fixture Show',
          DisplayOrder: 'dvd',
          ProviderIds: { Tmdb: '1399' },
          UserData: { Played: false, PlayCount: 0, IsFavorite: true, PlaybackPositionTicks: 0 },
        },
        {
          Id: 'ep-1',
          Type: 'Episode',
          ServerId: 'srv',
          Name: 'Second',
          SeriesId: 'series-1',
          SeriesName: 'Fixture Show',
          ParentIndexNumber: 1,
          IndexNumber: 7,
          RunTimeTicks: 1800 * T,
          ProviderIds: {},
          UserData: {
            Played: true,
            PlayCount: 1,
            IsFavorite: false,
            PlaybackPositionTicks: 0,
            LastPlayedDate: '2026-10-01T20:00:00.0000000Z',
          },
        },
        {
          Id: 'movie-1',
          Type: 'Movie',
          ServerId: 'srv',
          Name: 'Fixture Film',
          Path: '/private/source/Fixture Film.mkv',
          RunTimeTicks: 5400 * T,
          ProviderIds: { Tmdb: '100' },
          UserData: {
            Played: false,
            PlayCount: 0,
            IsFavorite: false,
            PlaybackPositionTicks: 900 * T,
          },
        },
      ],
      TotalRecordCount: 3,
    }

    const win = new Window({ url: 'http://lantern.local/activity' })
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
    const sent: { path: string; method: string; body: string }[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://lantern.local')
      const headers = new Headers(init?.headers)
      headers.set('Cookie', `lantern_device=${raw}`)
      sent.push({
        path: url.pathname,
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? init.body : '',
      })
      headers.set('Origin', 'http://lantern.local')
      const { signal: _signal, ...rest } = init ?? {}
      return handleRequest(store, new Request(url.href, { ...rest, headers }))
    }) as typeof fetch

    // react-dom decides at module load whether `input` events exist, so load it after the DOM globals.
    const { createRoot } = await import('react-dom/client')
    const { HistoryImportSection } = await import('../src/components/history-import.tsx')
    const { AppProvider } = await import('../src/lib/client.tsx')
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    })
    const router = createRouter({
      routeTree: createRootRoute({
        component: () => (
          <AppProvider>
            <HistoryImportSection />
          </AppProvider>
        ),
      }),
      history: createMemoryHistory({ initialEntries: ['/'] }),
    })
    const container = win.document.createElement('div')
    win.document.body.appendChild(container)
    const reactRoot = createRoot(container as unknown as HTMLElement)
    const doc = win.document
    const settle = async (check: () => boolean, what: string) => {
      const end = Date.now() + 15000
      while (!check()) {
        if (Date.now() > end) assert.fail(`Did not reach ${what}: ${doc.body.textContent}`)
        await act(async () => {
          await new Promise((r) => setTimeout(r, 20))
        })
      }
    }
    const text = () => doc.body.textContent ?? ''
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
    const dispatch = async (el: unknown, type: string) =>
      act(async () => {
        ;(el as EventTarget).dispatchEvent(
          new win.Event(type, { bubbles: true, cancelable: true }) as unknown as Event,
        )
      })
    try {
      await act(async () => {
        reactRoot.render(
          <QueryClientProvider client={client}>
            <RouterProvider router={router as never} />
          </QueryClientProvider>,
        )
      })
      await settle(() => /Nothing has been imported/.test(text()), 'the import section')
      await click('Import from Jellyfin…')
      const file = doc.querySelector('input[type=file]')!
      Object.defineProperty(file, 'files', {
        configurable: true,
        value: [
          new win.File([JSON.stringify(jellyfin)], 'items.json', { type: 'application/json' }),
        ],
      })
      await dispatch(file, 'change')
      await settle(() => /3 source items selected/.test(text()), 'the selected file')
      const user = doc.querySelector('input[maxlength="100"]') as unknown as HTMLInputElement
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')!.set!.call(
        user,
        'pedro',
      )
      await dispatch(user, 'input')
      await dispatch(doc.querySelector('dialog form'), 'submit')
      await settle(() => /Review imported viewing history/.test(text()), 'the preview')
      const upload = sent.find((r) => r.path === '/api/history-import/previews')!
      assert.ok(upload.body.length > 16384 || upload.body.includes('"Items"'))
      assert.match(text(), /Ready · 2/)
      assert.match(text(), /Needs review · 1/)
      assert.equal(text().includes('/private/source'), false)
      assert.ok(button(/^Import 2 changes$/)?.disabled, 'binding must be confirmed first')

      await click('Choose episode…')
      await settle(() => !!doc.querySelector('dialog select'), 'the episode chooser')
      const select = doc.querySelector('dialog select') as unknown as HTMLSelectElement
      select.value = 'e2'
      await dispatch(select, 'change')
      await click('Apply review choices')
      await settle(() => /Ready · 3/.test(text()), 'the reviewed plan')
      assert.match(text(), /reviewed mapping/)

      const confirm = Array.from(doc.querySelectorAll('dialog input[type=checkbox]')).find((c) =>
        /Link it to/.test(c.parentElement?.textContent ?? ''),
      ) as unknown as HTMLInputElement
      await act(async () => confirm.click())
      await click('Import 3 changes')
      await settle(() => /Viewing history imported/.test(text()), 'the result')
      assert.match(text(), /2 progress entries and 1 favourites/)

      const progress = store.all(
        'SELECT * FROM progress WHERE profile_id=? ORDER BY item_id',
        owner.id,
      )
      assert.deepEqual(
        progress.map((r) => [r.item_id, r.completed, r.position]),
        [
          ['e2', 1, 1800],
          ['film', 0, 900],
        ],
      )
      assert.ok(
        store.one("SELECT 1 FROM favorites WHERE profile_id=? AND title_id='show'", owner.id),
      )
      assert.equal(store.one('SELECT COUNT(*) n FROM viewing_sessions')!.n, 0)
      await click('Done')
      await settle(() => /Imported as watched/.test(text()), 'the imported records')
      assert.match(text(), /Linked source user“pedro” since/)
      assert.match(text(), /last played Oct 1, 2026/)
    } finally {
      await act(async () => reactRoot.unmount())
      client.clear()
      store.close()
      await win.happyDOM.abort()
      globalThis.fetch = savedFetch
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
      await rm(root, { recursive: true, force: true })
    }
  },
)
