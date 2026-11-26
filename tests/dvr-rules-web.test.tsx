/**
 * Web recurring-rule priority UI. JSX needs Bun (Node's type stripping cannot compile TSX):
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/dvr-rules-web.test.tsx
 * The node test script (`tests/*.test.ts`) does not pick this file up.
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
import { refreshTv, tvGuide, classifyChannel } from '../src/server/tv.ts'
import { editDvrRule, settleDvrRules } from '../src/server/dvr-rules.ts'
import type { TvProgramme } from '../src/lib/types.ts'
import { tvFixture, guideXml, listing } from './helpers/tv.ts'

test(
  'web rule dialogs send priority, explain future-only edits and reject stale changes',
  { timeout: 60000 },
  async () => {
    const cleanups: (() => unknown)[] = []
    const context = { after: (fn: () => unknown) => cleanups.push(fn) } as unknown as TestContext
    const previous = new Map<string, PropertyDescriptor | undefined>()
    const savedFetch = globalThis.fetch
    try {
      const f = await tvFixture(context)
      f.store.options.recordingsRoot = join(f.root, 'archive')
      f.state.playlistId = 'guide-family'
      const base = Math.ceil(Date.now() / 1000) * 1000
      f.state.guide = guideXml(
        listing(base + 3600000, base + 5400000, 'Web quiz') +
          listing(base + 90000000, base + 91800000, 'Web quiz'),
      )
      await refreshTv(f.store, true)
      const channel = (await tvGuide(f.store, f.owner)).channels[0]
      classifyChannel(f.store, f.owner, channel.id, 6)
      // One available profile keeps the web bootstrap on the owner without a picker.
      f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.child.id)
      const row = f.store.one(
        'SELECT * FROM tv_programmes WHERE channel_id=? ORDER BY starts_at LIMIT 1',
        channel.id,
      )!
      const programme: TvProgramme = {
        id: row.id,
        title: row.title,
        description: row.description,
        start: row.starts_at,
        end: row.ends_at,
        category: row.category,
        ratings: [],
        ageRating: 6,
        restricted: false,
      }

      const win = new Window({ url: 'http://lantern.local/tv' })
      for (const name of [
        'window',
        'document',
        'navigator',
        'location',
        'history',
        'HTMLElement',
        'HTMLDialogElement',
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
      const sent: { path: string; method: string; body: Record<string, unknown> | null }[] = []
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), 'http://lantern.local')
        if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
        sent.push({
          path: url.pathname,
          method: init?.method ?? 'GET',
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
        })
        const real = f.request(
          url.pathname.slice('/api/'.length) + url.search,
          init?.method ?? 'GET',
          typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
        )
        return handleRequest(f.store, real)
      }) as typeof fetch

      // react-dom detects DOM event support when it loads, so import it after the globals.
      const { createRoot } = await import('react-dom/client')
      const { AppProvider } = await import('../src/lib/client.tsx')
      const { RecordAllAirings, DvrRulesSection } = await import('../src/components/dvr-rules.tsx')
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
      })
      const rootRoute = createRootRoute({
        component: () => (
          <AppProvider>
            <RecordAllAirings
              channelId={channel.id}
              channelName={channel.name}
              programme={programme}
            />
            <DvrRulesSection />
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
      cleanups.unshift(async () => {
        await act(async () => reactRoot.unmount())
        client.clear()
        await settleDvrRules(f.store)
        await win.happyDOM.abort()
      })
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
          if (Date.now() > end)
            assert.fail(`Web rules did not reach ${what}: ${container.textContent}`)
          await act(async () => {
            await new Promise((r) => setTimeout(r, 20))
          })
        }
      }
      const text = () => win.document.body.textContent ?? ''
      const buttonNamed = (name: string) =>
        Array.from(win.document.querySelectorAll('button')).find(
          (b) => b.textContent?.trim() === name,
        ) as unknown as HTMLButtonElement | undefined
      const click = async (name: string) => {
        const button = buttonNamed(name)
        assert.ok(button, `Missing button ${name}`)
        await act(async () => button.click())
      }
      const numberInput = (label: string) =>
        Array.from(win.document.querySelectorAll('label'))
          .find((l) => l.textContent?.trim().startsWith(label))
          ?.querySelector('input') as unknown as HTMLInputElement | null
      const type = async (input: HTMLInputElement, value: string) => {
        const setter = Object.getOwnPropertyDescriptor(
          win.HTMLInputElement.prototype,
          'value',
        )!.set!
        await act(async () => {
          setter.call(input, value)
          input.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event)
          input.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event)
        })
      }

      await settle(
        () => !!buttonNamed('Record all airings') && !buttonNamed('Record all airings')!.disabled,
        'enabled guide action',
      )
      await click('Record all airings')
      await settle(() => !!numberInput('Rule priority (0–100)'), 'create dialog')
      assert.equal(numberInput('Rule priority (0–100)')!.value, '50')
      assert.match(text(), /repeats are recorded and renamed episodes are not/)
      await type(numberInput('Rule priority (0–100)')!, '65')
      await click('Save rule')
      await settle(() => /Recording rule saved/.test(text()), 'saved rule')
      const created = sent.find((r) => r.method === 'POST' && r.path === '/api/dvr-rules')!
      assert.equal(created.body!.priority, 65)
      assert.equal(created.body!.programmeId, programme.id)
      const rule = f.store.one('SELECT * FROM dvr_rules')!
      assert.equal(rule.priority, 65)
      assert.deepEqual(
        f.store.all('SELECT priority FROM dvr_recordings').map((r) => r.priority),
        [65, 65],
      )

      await settle(() => /priority 65/.test(text()), 'rule card')
      await click('Edit')
      await settle(() => /Edit recording rule/.test(text()), 'edit dialog')
      assert.match(text(), /apply only to programmes the rule schedules from now on/)
      assert.match(text(), /keep\s+their window and priority/)
      await type(numberInput('Rule priority (0–100)')!, '15')
      await click('Save changes')
      await settle(
        () => f.store.one('SELECT priority FROM dvr_rules')!.priority === 15,
        'edit saved',
      )
      const edit = sent
        .filter((r) => r.method === 'POST' && r.path === `/api/dvr-rules/${rule.id}`)
        .at(-1)!
      assert.equal(edit.body!.priority, 15)
      assert.equal(edit.body!.expectedRevision, rule.revision)
      assert.equal('title' in edit.body!, false)
      assert.deepEqual(
        f.store.all('SELECT priority FROM dvr_recordings').map((r) => r.priority),
        [65, 65],
      )
      await settle(() => /priority 15/.test(text()), 'updated card')

      // Another device edits the rule; this page's stale Disable is refused.
      await editDvrRule(f.store, f.owner, rule.id, { paddingAfterSeconds: 60 })
      await click('Disable')
      await settle(() => !!buttonNamed('Disable rule'), 'disable dialog')
      await click('Disable rule')
      await settle(() => /This rule changed/.test(text()), 'stale refusal')
      assert.equal(f.store.one('SELECT enabled FROM dvr_rules')!.enabled, 1)
      assert.equal(
        f.store.one("SELECT COUNT(*) n FROM dvr_recordings WHERE state='scheduled'")!.n,
        2,
      )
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
