/**
 * Web reviewed episode links (admin) and native-episode rules over the
 * production handleRequest, real SQLite and the loopback IPTV/XMLTV fixture.
 * JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/dvr-episode-identity-web.test.tsx
 * Only the browser boundary (happy-dom, fetch transport) is simulated; there is
 * no real layout, focus ring or player.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { act, useSyncExternalStore } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router'
import { handleRequest } from '../src/server/http.ts'
import { settleDvrEpisodeRules } from '../src/server/dvr-episode-rules.ts'
import { identityFixture } from './helpers/dvr-episode-identity.ts'

type Page = { name: 'admin' | 'series' | 'recordings' | 'blank'; key: number }
let page: Page = { name: 'admin', key: 0 }
const listeners = new Set<() => void>()
const show = (name: Page['name']) => {
  page = { name, key: page.key + 1 }
  for (const l of listeners) l()
}

test(
  'web episode links and native-episode rules: review, double press, unknown outcome, scopes, stale and late replies',
  { timeout: 90000 },
  async () => {
    const cleanups: (() => unknown)[] = []
    const context = { after: (fn: () => unknown) => cleanups.push(fn) } as unknown as TestContext
    const previous = new Map<string, PropertyDescriptor | undefined>()
    const savedFetch = globalThis.fetch
    try {
      const f = await identityFixture(context)
      // One available profile keeps the web bootstrap on the owner without a picker.
      f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.child.id)
      const win = new Window({ url: 'http://lantern.local/tv-settings' })
      for (const name of [
        'window',
        'document',
        'navigator',
        'location',
        'history',
        'HTMLElement',
        'HTMLDialogElement',
        'HTMLInputElement',
        'HTMLSelectElement',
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
      const control = {
        hold: null as null | ((path: string) => Promise<void> | null),
        /** Processes the request, then loses the reply (an unknown outcome). */
        lose: null as null | ((path: string) => boolean),
        refuse: null as null | ((path: string) => boolean),
      }
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), 'http://lantern.local')
        if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
        const method = init?.method ?? 'GET'
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
        sent.push({ path: url.pathname, method, body })
        const held = control.hold?.(url.pathname)
        if (held) await held
        if (control.refuse?.(url.pathname))
          return new Response(JSON.stringify({ error: 'Refused by the fixture.' }), { status: 409 })
        const response = await handleRequest(
          f.store,
          f.request(url.pathname.slice('/api/'.length) + url.search, method, body ?? undefined),
        )
        if (control.lose?.(url.pathname)) {
          control.lose = null
          return new Response(JSON.stringify({ error: 'Bad gateway.' }), { status: 502 })
        }
        return response
      }) as typeof fetch

      const { createRoot } = await import('react-dom/client')
      const { AppProvider } = await import('../src/lib/client.tsx')
      const { EpisodeLinksPanel, EpisodeRecordingRules, EpisodeRulesSection } =
        await import('../src/components/dvr-episode-identity.tsx')
      function Screen() {
        const current = useSyncExternalStore(
          (l) => {
            listeners.add(l)
            return () => listeners.delete(l)
          },
          () => page,
        )
        if (current.name === 'admin') return <EpisodeLinksPanel key={current.key} />
        if (current.name === 'series')
          return (
            <EpisodeRecordingRules
              key={current.key}
              titleId="native-series"
              titleName="Native series"
            />
          )
        if (current.name === 'recordings') return <EpisodeRulesSection key={current.key} />
        return <p>Another page</p>
      }
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
      })
      const router = createRouter({
        routeTree: createRootRoute({
          component: () => (
            <AppProvider>
              <Screen />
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
        await settleDvrEpisodeRules(f.store)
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
          if (Date.now() > end) assert.fail(`Web episode view did not reach ${what}: ${text()}`)
          await act(async () => {
            await new Promise((r) => setTimeout(r, 20))
          })
        }
      }
      const pause = () =>
        act(async () => {
          for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 10))
        })
      const buttonNamed = (name: string) =>
        Array.from(win.document.querySelectorAll('button')).find(
          (b) => b.textContent?.trim() === name,
        ) as unknown as HTMLButtonElement | undefined
      const click = async (name: string) => {
        const button = buttonNamed(name)
        assert.ok(button, `Missing button ${name}`)
        await act(async () => button.click())
      }
      const labelled = (fragment: string) =>
        Array.from(win.document.querySelectorAll('label')).find((l) =>
          l.textContent?.includes(fragment),
        )
      const control2 = (fragment: string) =>
        labelled(fragment)?.querySelector('input,select') as unknown as
          HTMLInputElement | HTMLSelectElement | null
      const tick = async (fragment: string) => {
        const input = control2(fragment) as HTMLInputElement
        assert.ok(input, `Missing choice ${fragment}`)
        await act(async () => input.click())
      }
      const setValue = async (fragment: string, value: string) => {
        const input = control2(fragment)!
        assert.ok(input, `Missing field ${fragment}`)
        const proto =
          input.tagName === 'SELECT'
            ? win.HTMLSelectElement.prototype
            : win.HTMLInputElement.prototype
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!
        await act(async () => {
          setter.call(input, value)
          input.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event)
          input.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event)
        })
      }
      const posts = (suffix: string) =>
        sent.filter((r) => r.method === 'POST' && r.path.endsWith(suffix))

      // ---------------------------------------------------------- admin link
      await settle(() => !!buttonNamed('Review link for One episode'), 'link candidates')
      assert.match(text(), /Not linked/)
      assert.ok(!/EP01234567/.test(text()), 'no raw identifier in the page')
      await click('Review link for One episode')
      await settle(() => !!labelled('Lantern series'), 'link dialog')
      assert.match(text(), /The guide says/)
      assert.ok(buttonNamed('Review link')!.disabled, 'nothing is preselected')
      await setValue('Lantern series', 'Native')
      await click('Find series')
      await settle(() => !!buttonNamed('Native series'), 'series results')
      await click('Native series')
      await settle(() => !!control2('Lantern episode'), 'episode choices')
      await setValue('Lantern episode', 'native-episode')
      await click('Review link')
      await settle(() => /Review guide episode link/.test(text()), 'link review')
      assert.match(text(), /S1 E2/, 'guide numbering shown as the guide assertion')
      assert.match(text(), /After: Native series S3 E7 · Native target/)
      assert.match(text(), /does not verify what is broadcast/)
      assert.equal(win.document.activeElement?.textContent, 'Keep current link')
      assert.ok(buttonNamed('Confirm link')!.disabled, 'explicit acknowledgement required')
      await tick('I checked that this guide identifier')
      control.lose = (path) => path.endsWith('/confirm')
      const confirm = buttonNamed('Confirm link')!
      await act(async () => {
        confirm.click()
        confirm.click()
      })
      await settle(() => !!buttonNamed('Confirm this review again'), 'unknown outcome')
      assert.equal(posts('/confirm').length, 1, 'a double press sends one confirmation')
      assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_episode_links')!.n, 1)
      await click('Confirm this review again')
      await settle(() => /This review was already confirmed/.test(text()), 'replayed receipt')
      assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_episode_links')!.n, 1, 'applied once')
      await click('Done')
      await settle(() => /Linked to Native series S3 E7/.test(text()), 'candidate shows link')

      // ------------------------------------------------- late replies discarded
      await act(async () => show('series'))
      await settle(
        () => !!buttonNamed('New episode rule') && !buttonNamed('New episode rule')!.disabled,
        'series rules',
      )
      assert.match(text(), /no episode rules for this series/)
      for (const outcome of ['success', 'rejection'] as const) {
        await click('New episode rule')
        await settle(() => !!labelled('Alpha'), 'rule editor')
        await tick('Alpha')
        assert.ok(buttonNamed('Review rule')!.disabled, 'scope must be chosen explicitly')
        await tick('Only the episodes I choose')
        await settle(() => !!labelled('Native other'), 'season episodes')
        await tick('Native other')
        let release!: () => void
        const gate = new Promise<void>((done) => (release = done))
        control.hold = (path) => (path.endsWith('/rules/previews') ? gate : null)
        if (outcome === 'rejection') control.refuse = (path) => path.endsWith('/rules/previews')
        await click('Review rule')
        await act(async () => show('blank'))
        await act(async () => show('series'))
        release()
        control.hold = null
        await pause()
        control.refuse = null
        assert.ok(!/Review episode rule/.test(text()), `late ${outcome} replaced the new page`)
        assert.ok(!/Refused by the fixture/.test(text()), `late ${outcome} error shown`)
      }

      // ------------------------------------------------------- create a rule
      await settle(() => !!buttonNamed('New episode rule'), 'series rules again')
      await click('New episode rule')
      await settle(() => !!labelled('Alpha'), 'rule editor')
      await tick('Alpha')
      await tick('Beta')
      await tick('All episodes of this series')
      await click('Review rule')
      await settle(() => /Review episode rule/.test(text()), 'rule review')
      assert.match(text(), /1 episode covered by this rule currently has a reviewed guide link/)
      assert.equal(win.document.activeElement?.textContent, 'Keep editing')
      await tick('I reviewed which episodes')
      await click('Confirm rule')
      await settle(() => /Stored now: enabled/.test(text()), 'rule receipt')
      assert.match(text(), /1 scheduled/)
      const created = posts('/rules/previews').at(-1)!
      assert.deepEqual(created.body!.scope, { kind: 'all' })
      assert.equal((created.body!.channelIds as string[]).length, 2)
      assert.equal(
        f.store.one("SELECT COUNT(*) n FROM dvr_recordings WHERE state='scheduled'")!.n,
        1,
      )
      await click('Done')

      // ------------------------- explicit scope change, keep editing, stale refusal
      await settle(() => !!buttonNamed('Review changes'), 'rule card')
      const rule = f.store.one('SELECT * FROM dvr_episode_rules')!
      await click('Review changes')
      await settle(() => !!labelled('Only the episodes I choose'), 'edit editor')
      await tick('Only the episodes I choose')
      await settle(() => !!labelled('Native target'), 'season episodes')
      await tick('Native target')
      await click('Review rule')
      await settle(() => /Review episode rule/.test(text()), 'edit review')
      const edit = posts('/rules/previews').at(-1)!
      assert.deepEqual(edit.body!.scope, { kind: 'episodes', episodeIds: ['native-episode'] })
      assert.equal(edit.body!.ruleId, rule.id)
      assert.equal(edit.body!.expectedRevision, rule.revision)
      await click('Keep editing')
      await settle(() => !!labelled('Native target'), 'draft kept')
      assert.equal((control2('Native target') as HTMLInputElement).checked, true)
      // Another device disables the rule; this page's stale review is refused and the draft stays.
      const disabled = await f.api(`dvr-episodes/rules/${rule.id}/disable`, 'POST', {
        expectedRevision: rule.revision,
      })
      assert.equal(disabled.status, 200)
      await click('Review rule')
      await settle(() => /This rule changed/.test(text()), 'stale refusal')
      assert.equal((control2('Native target') as HTMLInputElement).checked, true)
      assert.equal(f.store.one('SELECT enabled FROM dvr_episode_rules')!.enabled, 0)

      // ------------------------------------------------------ recordings page
      await act(async () => show('recordings'))
      await settle(
        () => /Episode rules/.test(text()) && /Review and enable/.test(text()),
        'recordings section',
      )
      assert.match(text(), /Native series · All episodes of this series/)
      assert.ok(!/EP01234567|source_key|identity_key/.test(text()))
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
