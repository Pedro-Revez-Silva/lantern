/**
 * Web recurring-rule airing-policy UI. JSX needs Bun (Node's type stripping cannot compile TSX):
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/dvr-guide-evidence-web.test.tsx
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

const six = '<rating system="age"><value>6+</value></rating>'
const fresh = `${six}<new/><episode-num system="xmltv_ns">0.4.</episode-num>`
const repeat = `${six}<previously-shown/>`

test(
  'web rule dialogs explain, send and preserve the airing policy, and reject stale changes',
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
        listing(base + 3600000, base + 5400000, 'Web quiz', fresh) +
          listing(base + 90000000, base + 91800000, 'Web quiz', repeat),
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

      const radio = (label: string) =>
        Array.from(win.document.querySelectorAll('label'))
          .find((l) => l.textContent?.trim() === label)
          ?.querySelector('input[type="radio"]') as unknown as HTMLInputElement | null
      const lastBody = (path: string) =>
        sent.filter((r) => r.method === 'POST' && r.path === path).at(-1)!.body!

      await settle(
        () => !!buttonNamed('Record all airings') && !buttonNamed('Record all airings')!.disabled,
        'enabled guide action',
      )
      await click('Record all airings')
      await settle(() => !!radio('All matching airings'), 'create dialog')
      // All matching airings is first and the default.
      assert.equal(radio('All matching airings')!.checked, true)
      assert.equal(radio('Only guide-labelled new broadcasts')!.checked, false)
      assert.match(text(), /Airings to record/)
      assert.match(text(), /including repeats/)
      assert.match(text(), /repeats are recorded and renamed episodes are not/)
      await act(async () => radio('Only guide-labelled new broadcasts')!.click())
      await settle(() => radio('Only guide-labelled new broadcasts')!.checked, 'new-only chosen')
      assert.match(text(), /explicitly labels as new/)
      assert.match(text(), /does not label at all are skipped/)
      assert.match(
        text(),
        /does not verify episodes, match renamed episodes or promise a complete series/,
      )
      assert.doesNotMatch(text(), /repeats are recorded and renamed episodes are not/)
      await click('Save rule')
      await settle(() => /Recording rule saved/.test(text()), 'saved rule')
      const created = lastBody('/api/dvr-rules')
      assert.equal(created.airingPolicy, 'guide-new-only')
      assert.equal(created.programmeId, programme.id)
      const rule = f.store.one('SELECT * FROM dvr_rules')!
      assert.equal(rule.airing_policy, 'guide-new-only')
      assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 1)
      assert.match(text(), /Only guide-labelled new broadcasts · 1\s*scheduled now/)

      // The card shows the policy and the readable skip reason for the repeat.
      await settle(() => /The guide labels this airing as a repeat\./.test(text()), 'rule card')
      assert.match(text(), /priority 50 ·\s*Only guide-labelled new broadcasts/)

      // A priority-only change omits the unchanged policy, which the server keeps.
      await click('Edit')
      await settle(() => /Edit recording rule/.test(text()), 'edit dialog')
      assert.equal(radio('Only guide-labelled new broadcasts')!.checked, true)
      assert.match(text(), /keep the airing policy they were created with/)
      await type(numberInput('Rule priority (0–100)')!, '20')
      await click('Save changes')
      await settle(() => f.store.one('SELECT priority FROM dvr_rules')!.priority === 20, 'saved')
      const priorityOnly = lastBody(`/api/dvr-rules/${rule.id}`)
      assert.equal('airingPolicy' in priorityOnly, false)
      assert.equal(
        f.store.one('SELECT airing_policy FROM dvr_rules')!.airing_policy,
        'guide-new-only',
      )

      // Switching to all airings is sent explicitly; new schedules include the repeat.
      await settle(() => /priority 20/.test(text()), 'updated card')
      await click('Edit')
      await settle(() => /Edit recording rule/.test(text()), 'edit dialog again')
      await act(async () => radio('All matching airings')!.click())
      await settle(() => radio('All matching airings')!.checked, 'all chosen')
      await click('Save changes')
      await settle(
        () => f.store.one('SELECT airing_policy FROM dvr_rules')!.airing_policy === 'all-airings',
        'policy saved',
      )
      const switched = lastBody(`/api/dvr-rules/${rule.id}`)
      assert.equal(switched.airingPolicy, 'all-airings')
      assert.equal(typeof switched.expectedRevision, 'number')
      assert.equal(
        f.store.one("SELECT COUNT(*) n FROM dvr_recordings WHERE state='scheduled'")!.n,
        2,
      )
      await settle(() => /priority 20 ·\s*All matching airings/.test(text()), 'card policy')

      // Another device edits the rule; this page's stale policy change is refused.
      await editDvrRule(f.store, f.owner, rule.id, { paddingAfterSeconds: 60 })
      await click('Edit')
      await settle(() => /Edit recording rule/.test(text()), 'stale edit dialog')
      await act(async () => radio('Only guide-labelled new broadcasts')!.click())
      await click('Save changes')
      await settle(() => /This rule changed/.test(text()), 'stale refusal')
      assert.equal(f.store.one('SELECT airing_policy FROM dvr_rules')!.airing_policy, 'all-airings')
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
