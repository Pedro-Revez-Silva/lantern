/**
 * Web provider tuner-group status and honest DVR forecast reasons. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/tuner-groups-web.test.tsx
 * Real AppProvider and production handleRequest; small text assertions only.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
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
import { refreshTv } from '../src/server/tv.ts'
import { scheduleRecording } from '../src/server/dvr.ts'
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
  'TV settings show safe group budgets and configuration errors; the plan explains incomplete forecasts',
  { timeout: 60000 },
  async () => {
    const cleanups: (() => unknown)[] = []
    const context = { after: (fn: () => unknown) => cleanups.push(fn) } as unknown as TestContext
    const previous = new Map<string, PropertyDescriptor | undefined>()
    const savedFetch = globalThis.fetch
    try {
      const f = await tvFixture(context)
      f.store.options.iptvGuide = undefined
      f.store.options.recordingsRoot = join(f.root, 'archive')
      const policy = (id: string) =>
        JSON.stringify([
          { id, name: 'Household provider', origins: [f.origin], tuners: 1 },
          { id: 'spare', name: 'Spare provider', origins: ['https://spare.example'], tuners: 2 },
        ])
      f.store.options.iptvTunerGroups = policy('household')
      await refreshTv(f.store, true)
      f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.child.id)
      const opened = await handleRequest(f.store, f.request(`tv/playback/${f.channel.id}`, 'POST'))
      assert.equal(opened.status, 200, await opened.clone().text())
      await scheduleRecording(f.store, f.owner, f.channel.id, { durationSeconds: 600 })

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
        return handleRequest(
          f.store,
          f.request(
            url.pathname.slice('/api/'.length) + url.search,
            init?.method ?? 'GET',
            typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
          ),
        )
      }) as typeof fetch
      const { createRoot } = await import('react-dom/client')
      const { AppProvider } = await import('../src/lib/client.tsx')
      const { TvSettingsPage } = await import('../src/components/tv-settings.tsx')
      const { DvrPlanSection, incompletePlanMessage } =
        await import('../src/components/dvr-plan.tsx')
      // Older servers omit the reason: keep the historical overflow wording.
      assert.match(incompletePlanMessage({}), /exceeds the forecast limit/)
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
      })
      const router = createRouter({
        routeTree: createRootRoute({
          component: () => (
            <AppProvider>
              <TvSettingsPage />
              <DvrPlanSection />
            </AppProvider>
          ),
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
          if (Date.now() > end) assert.fail(`Did not reach ${what}: ${text().slice(0, 400)}`)
          await act(async () => {
            await new Promise((r) => setTimeout(r, 20))
          })
        }
      }
      const reload = () => act(async () => void (await client.invalidateQueries()))
      const groupsCard = () =>
        win.document.querySelector('[aria-label="Provider tuner groups"]')?.textContent ?? ''

      await settle(() => /Provider group household/.test(groupsCard()), 'group status')
      assert.match(groupsCard(), /Household provider/)
      assert.match(groupsCard(), /Provider group household · 1 of 1 channels in use/)
      assert.match(groupsCard(), /Spare provider.*0 of 2 channels in use/)
      assert.match(groupsCard(), /Other providers0 channels in use · limited only by the 2-channel/)
      assert.match(groupsCard(), /not network connections/)
      assert.match(text(), /Household provider · 1 viewers/)
      await settle(() => /Provider tuner-group budgets also apply/.test(text()), 'grouped plan')
      assert.match(text(), /A tuner is expected to be available/)
      for (const secret of [f.origin, 'spare.example', 'public-provider-fixture'])
        assert.ok(!text().includes(secret), secret)

      // A changed group identity leaves the recording's group unknown: no promise.
      f.store.options.iptvTunerGroups = policy('renamed')
      await reload()
      await settle(() => /current channel source is not loaded/.test(text()), 'unresolved plan')
      assert.ok(!/exceeds the forecast limit/.test(text()))

      // An invalid setting is an administrator alert without the raw value.
      f.store.options.iptvTunerGroups = `[{"id":"x","name":"X","origins":["https://hidden-host.example/path"],"tuners":1}]`
      await reload()
      await settle(
        () =>
          Array.from(win.document.querySelectorAll('[role="alert"]')).some((n) =>
            /tuner groups are misconfigured.*group 1 origin 1/.test(n.textContent ?? ''),
          ),
        'configuration alert',
      )
      await settle(() => /Provider tuner groups are misconfigured, so no/.test(text()), 'plan')
      assert.ok(!text().includes('hidden-host'))
      assert.equal(groupsCard(), '')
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
