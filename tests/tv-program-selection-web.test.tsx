/**
 * Web TV settings: read-only MPEG-TS programme selection status. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/tv-program-selection-web.test.tsx
 * Real AppProvider and production handleRequest; small text assertions only.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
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
import { refreshTv, tvSettings } from '../src/server/tv.ts'
import { tvFixture } from './helpers/tv.ts'

const GLOBALS = [
  'window',
  'document',
  'navigator',
  'location',
  'history',
  'HTMLElement',
  'HTMLDialogElement',
  'HTMLInputElement',
  'SVGElement',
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

test(
  'TV settings explain the selection workflow and show revisions, states and safe errors only',
  { timeout: 60000 },
  async () => {
    const cleanups: (() => unknown)[] = []
    const context = { after: (fn: () => unknown) => cleanups.push(fn) } as unknown as TestContext
    const previous = new Map<string, PropertyDescriptor | undefined>()
    const savedFetch = globalThis.fetch
    try {
      const f = await tvFixture(context)
      f.state.root = '/raw.ts'
      await refreshTv(f.store, true)
      // One enabled profile: the app opens it directly, as in the tuner-group test.
      f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.child.id)
      const revision = tvSettings(f.store, f.owner).channels[0].programmeSource!.revision!
      const writes: { ageRating: number; classificationRevision: string }[] = []
      const win = new Window({ url: 'http://lantern.local/tv/settings' })
      for (const name of GLOBALS) {
        previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
        const value = (win as unknown as Record<string, unknown>)[name]
        Object.defineProperty(globalThis, name, {
          configurable: true,
          writable: true,
          value: typeof value === 'function' && /^[a-z]/.test(name) ? value.bind(win) : value,
        })
      }
      ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), 'http://lantern.local')
        if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
        if (init?.method === 'PATCH') writes.push(JSON.parse(init.body as string))
        const response = await handleRequest(
          f.store,
          f.request(
            url.pathname.slice('/api/'.length) + url.search,
            init?.method ?? 'GET',
            typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
          ),
        )
        // The classification form is under test; do not open a player here.
        if (
          url.pathname === `/api/tv/channel/${f.channel.id}` &&
          (!init?.method || init.method === 'GET') &&
          response.ok
        )
          return Response.json({ ...((await response.json()) as object), available: false })
        return response
      }) as typeof fetch
      const { createRoot } = await import('react-dom/client')
      const { AppProvider } = await import('../src/lib/client.tsx')
      const { TvSettingsPage } = await import('../src/components/tv-settings.tsx')
      const { LivePage } = await import('../src/components/tv.tsx')
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
      })
      let openLive!: () => void
      function TestPage() {
        const [live, setLive] = useState(false)
        openLive = () => setLive(true)
        return (
          <AppProvider>{live ? <LivePage id={f.channel.id} /> : <TvSettingsPage />}</AppProvider>
        )
      }
      const router = createRouter({
        routeTree: createRootRoute({
          component: TestPage,
        }),
        history: createMemoryHistory({ initialEntries: ['/'] }),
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
      const text = () => container.textContent ?? ''
      const settle = async (check: () => boolean, what: string) => {
        const end = Date.now() + 15000
        while (!check()) {
          if (Date.now() > end) assert.fail(`Did not reach ${what}: ${text().slice(0, 600)}`)
          await act(async () => {
            await new Promise((r) => setTimeout(r, 20))
          })
        }
      }
      const reload = () => act(async () => void (await client.invalidateQueries()))
      const card = () =>
        win.document.querySelector('[aria-label="MPEG-TS programme selection"]')?.textContent ?? ''

      await settle(() => /LANTERN_IPTV_PROGRAM_SELECTIONS/.test(card()), 'workflow')
      assert.match(card(), /channelId, sourceRevision\s+and programmeId/)
      assert.match(card(), /review its age\s+classification and guide match/)
      assert.match(text(), new RegExp(`Channel ID ${f.channel.id} · Source revision ${revision}`))
      assert.ok(!/Programme \d+ selected/.test(text()))

      f.store.options.iptvProgramSelections = JSON.stringify([
        { channelId: f.channel.id, sourceRevision: revision, programmeId: 7 },
      ])
      await reload()
      await settle(() => /Programme 7 selected/.test(text()), 'active selection')
      assert.match(card(), /Programme selections: 1 configured\./)
      assert.match(text(), /Guide not matched for the selected programme · Review the match/)
      assert.match(text(), /Unclassified channel · Review classification/)

      f.store.options.iptvProgramSelections = JSON.stringify([
        { channelId: f.channel.id, sourceRevision: 'c'.repeat(32), programmeId: 7 },
      ])
      await reload()
      await settle(() => /selection is stale/.test(text()), 'stale selection')
      assert.match(card(), /1 stale/)

      f.store.options.iptvProgramSelections = `[{"channelId":"${f.origin}/raw.ts?token=hidden-secret"}]`
      await reload()
      await settle(
        () =>
          Array.from(win.document.querySelectorAll('[role="alert"]')).some((n) =>
            /Programme selections are misconfigured.*selection 1/.test(n.textContent ?? ''),
          ),
        'configuration alert',
      )
      assert.match(text(), /Programme selection setting needs attention/)
      for (const secret of [f.origin, 'hidden-secret', 'public-provider-fixture', '/raw.ts'])
        assert.ok(!text().includes(secret), secret)

      const selectProgramme = (programmeId: number) => {
        f.store.options.iptvProgramSelections = JSON.stringify([
          { channelId: f.channel.id, sourceRevision: revision, programmeId },
        ])
      }
      selectProgramme(7)
      await act(async () => openLive())
      await settle(
        () => !!win.document.querySelector('.classification-form select'),
        'classification form',
      )
      const choose = async (value: string) => {
        await act(async () => {
          const select = win.document.querySelector(
            '.classification-form select',
          ) as unknown as HTMLSelectElement
          select.value = value
          select.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event)
        })
      }
      const save = () =>
        act(async () => {
          ;(
            Array.from(win.document.querySelectorAll('button')).find(
              (b) => b.textContent === 'Save classification',
            ) as unknown as HTMLButtonElement
          ).click()
        })
      await choose('6')
      selectProgramme(3)
      await reload()
      await save()
      await settle(
        () => /source changed.*review its classification again/.test(text()),
        'stale draft refusal',
      )
      assert.equal(writes.length, 1)
      assert.equal(writes[0].ageRating, 6)
      assert.equal(
        tvSettings(f.store, f.owner).channels[0].ageRating,
        null,
        'old draft never classifies replacement programme',
      )
      await choose('18')
      await save()
      await settle(() => /Channel classification updated/.test(text()), 'fresh source review')
      assert.equal(writes.length, 2)
      assert.notEqual(writes[0].classificationRevision, writes[1].classificationRevision)
      assert.equal(tvSettings(f.store, f.owner).channels[0].ageRating, 18)
    } finally {
      for (const fn of cleanups) await fn()
      globalThis.fetch = savedFetch
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
    }
  },
)
