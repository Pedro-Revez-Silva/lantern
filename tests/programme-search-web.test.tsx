/**
 * Web Live TV → Find a programme → exact review → reviewed recording, through
 * the real client, production handleRequest, SQLite and the loopback synthetic
 * M3U/XMLTV fixture. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/programme-search-web.test.tsx
 */
import { test, type TestContext } from 'node:test'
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
import { refreshTv, classifyChannel } from '../src/server/tv.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { settleDvr } from '../src/server/dvr.ts'
import { searchFixture, searchGuide } from './helpers/programme-search.ts'

const globals = [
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
  'SubmitEvent',
  'CustomEvent',
  'MutationObserver',
  'getComputedStyle',
  'scrollTo',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'localStorage',
  'sessionStorage',
]

test(
  'web programme search reviews an exact airing and records it once, without playback',
  { timeout: 90000 },
  async () => {
    const cleanups: (() => unknown)[] = []
    const context = { after: (fn: () => unknown) => cleanups.push(fn) } as unknown as TestContext
    const previous = new Map<string, PropertyDescriptor | undefined>()
    const savedFetch = globalThis.fetch
    try {
      const f = await searchFixture(context)
      cleanups.push(() => settleDvr(f.store))
      // One available profile keeps the web bootstrap on the owner without a picker.
      f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.child.id)

      const win = new Window({ url: 'http://lantern.local/tv' })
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
      const sent: { path: string; method: string; body: Record<string, unknown> | null }[] = []
      const control = {
        hold: null as null | ((path: string, method: string) => Promise<void> | undefined),
        /** Delivers the request to the server but loses the reply. */
        lose: null as null | ((path: string, method: string) => boolean),
      }
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), 'http://lantern.local')
        if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
        const method = init?.method ?? 'GET'
        sent.push({
          path: url.pathname + url.search,
          method,
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
        })
        await control.hold?.(url.pathname, method)
        const response = await handleRequest(
          f.store,
          f.request(
            url.pathname.slice('/api/'.length) + url.search,
            method,
            typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
          ),
        )
        if (control.lose?.(url.pathname, method)) throw new TypeError('Failed to fetch')
        return response
      }) as typeof fetch

      const { createRoot } = await import('react-dom/client')
      const { AppProvider } = await import('../src/lib/client.tsx')
      const { TvPage } = await import('../src/components/tv.tsx')
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
      })
      const router = createRouter({
        routeTree: createRootRoute({
          component: () => (
            <AppProvider>
              <TvPage />
            </AppProvider>
          ),
        }),
        history: createMemoryHistory({ initialEntries: ['/tv'] }),
      })
      const container = win.document.createElement('div')
      win.document.body.appendChild(container)
      const reactRoot = createRoot(container as unknown as HTMLElement)
      cleanups.unshift(async () => {
        await act(async () => reactRoot.unmount())
        client.clear()
        await win.happyDOM.abort()
      })
      await act(async () => {
        reactRoot.render(
          <QueryClientProvider client={client}>
            <RouterProvider router={router as never} />
          </QueryClientProvider>,
        )
      })
      const text = () => win.document.body.textContent ?? ''
      const settle = async (check: () => boolean, what: string) => {
        const end = Date.now() + 15000
        while (!check()) {
          if (Date.now() > end) assert.fail(`Web search did not reach ${what}: ${text()}`)
          await act(async () => {
            await new Promise((r) => setTimeout(r, 20))
          })
        }
      }
      const buttons = () =>
        Array.from(win.document.querySelectorAll('button')) as unknown as HTMLButtonElement[]
      const buttonNamed = (name: string) => buttons().find((b) => b.textContent?.trim() === name)
      const click = async (name: string) => {
        const button = buttonNamed(name)
        assert.ok(button, `Missing button ${name}: ${buttons().map((b) => b.textContent)}`)
        await act(async () => button.click())
      }
      const input = (label: string) =>
        win.document.querySelector(`input[aria-label="${label}"]`) as unknown as HTMLInputElement
      const type = async (field: HTMLInputElement, value: string) => {
        const setter = Object.getOwnPropertyDescriptor(
          win.HTMLInputElement.prototype,
          'value',
        )!.set!
        await act(async () => {
          setter.call(field, value)
          field.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event)
        })
      }
      const results = () =>
        Array.from(
          win.document.querySelectorAll('[data-programme-result]'),
        ) as unknown as HTMLButtonElement[]
      const searches = () => sent.filter((r) => r.path.startsWith('/api/tv/programmes?'))
      const schedules = () => sent.filter((r) => r.path.endsWith('/schedule'))
      const recordings = () => f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n

      await settle(() => !!buttonNamed('Find a programme'), 'Live TV page')
      await click('Find a programme')
      await settle(() => !!input('Programme title'), 'search form')
      assert.match(text(), /starting in the next seven days/)
      assert.match(text(), /already on air are not included/)
      // Typing never searches; only an explicit submit does.
      await type(input('Programme title'), 'quiz night')
      await act(async () => new Promise((r) => setTimeout(r, 300)))
      assert.equal(searches().length, 0)
      await type(input('Programme title'), 'q')
      await click('Search programmes')
      await settle(() => /Enter 2 to 100 characters/.test(text()), 'local validation')
      assert.equal(searches().length, 0)
      await type(input('Programme title'), 'quiz night')
      await click('Search programmes')
      await settle(() => results().length === 3, 'quiz results')
      assert.deepEqual(
        results().map((r) => r.querySelector('small')?.textContent),
        ['1 · Alpha · 6+', '2 · Beta · 6+', '3 · Gamma · 18+'],
      )

      // A late reply from a superseded search is ignored.
      let release!: () => void
      control.hold = (path) =>
        path === '/api/tv/programmes'
          ? new Promise<void>((done) => {
              release = done
              control.hold = null
            })
          : undefined
      await type(input('Programme title'), 'wild')
      await click('Search programmes')
      await settle(() => !!release, 'held search')
      await type(input('Programme title'), 'paging show')
      await act(async () => {
        win.document
          .querySelector('form.programme-search-form')!
          .dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }) as never)
      })
      await settle(() => results().length === 40, 'first paging page')
      release()
      await act(async () => new Promise((r) => setTimeout(r, 100)))
      assert.equal(results().length, 40)
      assert.ok(results().every((r) => !/Wild_Life/.test(r.textContent ?? '')))
      // Pagination appends; a guide/access change makes the next cursor stale.
      await click('Show more airings')
      await settle(() => results().length === 80, 'second page')
      classifyChannel(f.store, f.owner, f.ids.Beta, 8)
      await click('Show more airings')
      await settle(() => /changed since these results loaded/.test(text()), 'stale cursor')
      assert.equal(results().length, 80, 'shown results stay until refreshed')
      await click('Refresh results')
      await settle(() => results().length === 40 && !buttonNamed('Refresh results'), 'refreshed')

      // Review: exact facts, Back keeps the query, results and focus.
      await type(input('Programme title'), 'quiz night')
      await click('Search programmes')
      await settle(() => results().length === 3, 'quiz results again')
      const alpha = f.programme(f.ids.Alpha, 'Quiz Night')
      const before = sent.length
      await act(async () => results()[0].click())
      await settle(() => !!buttonNamed('Record this airing'), 'review')
      assert.match(text(), /1 · Alpha · News/)
      assert.match(text(), /Programme description/)
      assert.match(text(), /server checks them again when you confirm/)
      assert.equal(win.document.querySelectorAll('time').length, 2, 'complete start and end')
      assert.ok(
        sent.slice(before).some((r) => r.path === `/api/tv/programmes/${f.ids.Alpha}/${alpha}`),
      )
      await click('Back to results')
      await settle(() => results().length === 3, 'Back to results')
      assert.equal(input('Programme title').value, 'quiz night')
      assert.equal(
        (win.document.activeElement as unknown as HTMLElement)?.dataset?.programmeResult,
        alpha,
      )

      // Cancel before confirming schedules nothing.
      await act(async () => results()[0].click())
      await settle(() => !!buttonNamed('Record this airing'), 'review again')
      await click('Record this airing')
      await settle(() => !!buttonNamed('Schedule recording'), 'confirmation')
      await act(async () =>
        (
          win.document.querySelector('[aria-label="Close dialog"]') as unknown as HTMLButtonElement
        ).click(),
      )
      await settle(() => !buttonNamed('Schedule recording'), 'cancelled')
      assert.equal(schedules().length, 0)
      assert.equal(recordings(), 0)

      // The guide changes after review: the confirmation is refused and offers a new review.
      await click('Record this airing')
      await settle(() => !!buttonNamed('Schedule recording'), 'confirmation again')
      f.state.guide = searchGuide(f.base).replace(
        '<title>Quiz Night</title><desc>Programme description</desc>',
        '<title>Quiz Night</title><desc>Updated after review</desc>',
      )
      await refreshTv(f.store, true)
      await click('Schedule recording')
      await settle(() => !!buttonNamed('Review the programme again'), 'stale review')
      assert.match(text(), /Review the programme again before recording/)
      assert.equal(recordings(), 0)
      await click('Review the programme again')
      await settle(() => /Updated after review/.test(text()), 'reloaded review')

      // A lost reply, then an explicit retry: one recording, truthfully reported.
      await click('Record this airing')
      await settle(() => !!buttonNamed('Schedule recording'), 'fresh confirmation')
      control.lose = (path, method) => {
        if (method !== 'POST' || !path.endsWith('/schedule')) return false
        control.lose = null
        return true
      }
      // Two presses in the same tick send one request.
      await act(async () => {
        buttonNamed('Schedule recording')!.click()
        buttonNamed('Schedule recording')!.click()
      })
      await settle(() => /Failed to fetch/.test(text()), 'lost reply')
      assert.equal(schedules().length, 2, 'one request for the double press')
      assert.equal(recordings(), 1)
      await click('Schedule recording')
      await settle(() => /Already scheduled/.test(text()), 'truthful retry outcome')
      assert.match(text(), /Nothing new was added/)
      assert.equal(recordings(), 1)
      const recording = f.store.one('SELECT * FROM dvr_recordings')!
      assert.equal(recording.programme_id, alpha)
      assert.equal(recording.channel_id, f.ids.Alpha)
      const last = schedules().at(-1)!.body!
      assert.deepEqual(Object.keys(last).sort(), [
        'paddingAfterSeconds',
        'paddingBeforeSeconds',
        'priority',
        'programmeId',
        'review',
      ])
      const open = Array.from(win.document.querySelectorAll('a')).find(
        (a) => a.textContent === 'Open recording',
      )
      assert.ok(open)
      assert.equal(open.getAttribute('href'), `/recording/${recording.id}`)

      // Search and review never started playback or a live session.
      assert.equal(win.document.querySelectorAll('video').length, 0)
      assert.equal(
        sent.some((r) => /\/api\/tv\/(playback|stream|session|timeshift)\//.test(r.path)),
        false,
      )
      assert.equal(liveManager(f.store).stats().viewers, 0)
      assert.equal(f.store.one('SELECT COUNT(*) n FROM viewing_sessions')!.n, 0)
      assert.equal(f.store.one('SELECT COUNT(*) n FROM tv_favorites')!.n, 0)
    } finally {
      for (const cleanup of cleanups) await cleanup()
      globalThis.fetch = savedFetch
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
    }
  },
)
