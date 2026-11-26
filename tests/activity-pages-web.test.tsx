/**
 * Web Activity paging. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/activity-pages-web.test.tsx
 * Every request goes through the production `handleRequest` route (including the
 * `activity/*` adapter) with the real AppProvider, router, Shell and badge.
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
import { Store, id, digest } from '../src/server/store.ts'
import { attachAccount, createAccount } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'

const SAME = '2026-01-01 00:00:00'
const NEWER = '2026-06-01 00:00:00'
const OLD = '2025-01-01 00:00:00'

async function mount() {
  const store = new Store(':memory:', { demo: false })
  const account = await createAccount(
    store,
    `web-${id().slice(0, 6)}`,
    'public-fixture-pw',
    'Owner',
  )
  const owner = store.one('SELECT id FROM profiles WHERE account_id=?', account)!.id as string
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit,is_manager) VALUES ('child',?,'Child','blue',8,0),('sam',?,'Sam','sage',NULL,0)",
    account,
    account,
  )
  store.run(
    "INSERT INTO titles (id,name,age_rating) VALUES ('family','Family film',6),('adult','Adult film',18)",
  )
  const note = (profile: string, title: string, message: string, at: string, issue?: string) =>
    store.run(
      'INSERT INTO notifications (id,profile_id,title_id,event_key,kind,message,issue_id,created_at) VALUES (?,?,?,?,?,?,?,?)',
      id(),
      profile,
      title,
      `fixture:${id()}`,
      issue ? 'issue' : 'request',
      message,
      issue ?? null,
      at,
    )
  const report = (profile: string, description: string, at: string) => {
    const rowId = id()
    store.run(
      "INSERT INTO issues (id,profile_id,title_id,category,description,created_at,updated_at) VALUES (?,?,'family','subtitles',?,?,?)",
      rowId,
      profile,
      description,
      at,
      at,
    )
    return rowId
  }
  const oldReport = report('sam', 'Oldest subtitle drift report', OLD)
  store.transaction(() => {
    for (let i = 0; i < 120; i++) note(owner, 'family', `Owner update ${i}`, SAME)
    note(owner, 'family', 'A media report has a new reply.', NEWER, oldReport)
    for (let i = 0; i < 60; i++) report('sam', `Sam report ${i}`, SAME)
    report('child', 'Child own report', SAME)
    for (let i = 0; i < 70; i++)
      store.run(
        "INSERT INTO viewing_sessions (id,profile_id,title_id,item_id,session_key,source,position,duration,completed,updated_at) VALUES (?,?,'family','family',?,'playback',30,600,0,?)",
        id(),
        owner,
        `s-${id()}`,
        SAME,
      )
    for (let i = 0; i < 3; i++) note('child', 'family', `Child message ${i}`, SAME)
    for (let i = 0; i < 2; i++) note('child', 'adult', `Hidden adult message ${i}`, SAME)
  })
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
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
    'HTMLDetailsElement',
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
  const sent: string[] = []
  let hold: { match: (url: URL) => boolean; gate: Promise<void>; hit: boolean } | null = null
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://lantern.local')
    if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
    sent.push(`${init?.method ?? 'GET'} ${url.pathname}${url.search}`)
    const headers = new Headers(init?.headers)
    headers.set('Cookie', `lantern_device=${raw}`)
    headers.set('Origin', 'http://lantern.local')
    const { signal: _signal, ...rest } = init ?? {}
    // The response is computed for the context that sent it, then delivered late.
    const response = await handleRequest(store, new Request(url.href, { ...rest, headers }))
    const current = hold
    if (current?.match(url)) {
      current.hit = true
      await current.gate
    }
    return response
  }) as typeof fetch
  const { createRoot } = await import('react-dom/client')
  const { ActivityPage } = await import('../src/components/activity.tsx')
  const { AppProvider } = await import('../src/lib/client.tsx')
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  })
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <AppProvider>
          <ActivityPage />
        </AppProvider>
      ),
    }),
    history: createMemoryHistory({ initialEntries: ['/activity'] }),
  })
  const container = win.document.createElement('div')
  win.document.body.appendChild(container)
  const reactRoot = createRoot(container as unknown as HTMLElement)
  const doc = win.document
  const text = () => doc.body.textContent ?? ''
  const settle = async (check: () => boolean, what: string) => {
    const end = Date.now() + 20000
    while (!check()) {
      if (Date.now() > end) assert.fail(`Did not reach ${what}: ${text().slice(0, 2000)}`)
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })
    }
  }
  const buttons = () => Array.from(doc.querySelectorAll('button')) as unknown as HTMLButtonElement[]
  const button = (label: string | RegExp) =>
    buttons().find((b) =>
      typeof label === 'string'
        ? b.textContent?.trim() === label || b.getAttribute('aria-label') === label
        : label.test(b.textContent ?? '') || label.test(b.getAttribute('aria-label') ?? ''),
    )
  const click = async (target: { click: () => void } | undefined | null, what: string) => {
    assert.ok(target, `Missing ${what}: ${text().slice(0, 2000)}`)
    await act(async () => target!.click())
  }
  const count = (selector: string) => doc.querySelectorAll(selector).length
  const badge = () => doc.querySelector('.inbox-link')?.getAttribute('aria-label') ?? ''
  const choose = async (name: string) => {
    await settle(() => /Who’s watching/.test(text()), 'the profile picker')
    const tile = (
      Array.from(doc.querySelectorAll('button.profile-tile')) as unknown as HTMLButtonElement[]
    ).find((b) => b.querySelector('strong')?.textContent === name)
    await click(tile, `${name} profile tile`)
  }
  await act(async () => {
    reactRoot.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>,
    )
  })
  const holdNext = (match: (url: URL) => boolean) => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const entry = { match, gate, hit: false }
    hold = entry
    return {
      entry,
      release: () => {
        hold = null
        release()
      },
    }
  }
  const cleanup = async () => {
    hold = null
    await act(async () => reactRoot.unmount())
    client.clear()
    store.close()
    await win.happyDOM.abort()
    globalThis.fetch = savedFetch
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
  return {
    store,
    doc,
    text,
    settle,
    button,
    click,
    count,
    badge,
    choose,
    client,
    sent,
    holdNext,
    cleanup,
    oldReport,
  }
}

test(
  'web activity loads older inbox, viewing and report pages, focuses an older report and keeps the badge accurate',
  { timeout: 90000 },
  async () => {
    const ui = await mount()
    try {
      await ui.choose('Owner')
      await ui.settle(() => ui.count('.inbox-item') === 50, 'the first inbox page')
      assert.match(ui.text(), /Inbox \(121 unread\)/)
      await ui.settle(() => ui.badge() === 'Activity, 121 unread updates', 'the Shell badge')
      assert.ok(
        ui.sent.some((s) => s === 'GET /api/notifications'),
        'legacy badge request',
      )
      // Inbox: two more pages, de-duplicated, then an accessible end state.
      await ui.click(ui.button('Load older inbox updates'), 'inbox Load older')
      await ui.settle(() => ui.count('.inbox-item') === 100, 'the second inbox page')
      await ui.click(ui.button('Load older inbox updates'), 'inbox Load older')
      await ui.settle(() => ui.count('.inbox-item') === 121, 'the last inbox page')
      await ui.settle(
        () => /Showing all 121 inbox updates\. There is nothing older\./.test(ui.text()),
        'the inbox end state',
      )
      assert.equal(ui.button('Load older inbox updates'), undefined)
      const titles = Array.from(ui.doc.querySelectorAll('.inbox-item p')).map((p) => p.textContent)
      assert.equal(new Set(titles).size, titles.length, 'no duplicated inbox rows')
      // Reading an older-page item updates the full unread total and the badge.
      const lastItem = ui.doc.querySelectorAll('.inbox-item')[120]
      const markOne = Array.from(lastItem.querySelectorAll('button')).find(
        (b) => b.textContent === 'Mark read',
      )
      await ui.click(markOne as unknown as HTMLButtonElement, 'Mark read on the oldest item')
      await ui.settle(() => /Inbox \(120 unread\)/.test(ui.text()), 'the updated unread total')
      await ui.settle(() => ui.badge() === 'Activity, 120 unread updates', 'the updated badge')
      assert.equal(ui.count('.inbox-item'), 121, 'loaded pages are refreshed, not dropped')
      // Viewing history.
      await ui.settle(() => ui.count('.viewing-history article') === 50, 'the first history page')
      assert.match(ui.text(), /never creates viewing sessions/)
      await ui.click(ui.button('Load older viewing entries'), 'history Load older')
      await ui.settle(() => ui.count('.viewing-history article') === 70, 'all history')
      // Reports: the inbox opens an older report outside the first page.
      assert.match(ui.text(), /No reports in this view\./)
      const view = Array.from(ui.doc.querySelectorAll('.inbox-item a')).find(
        (a) => a.textContent === 'View report',
      )
      await ui.click(view as unknown as HTMLAnchorElement, 'View report')
      const pinnedSelector = `#issue-${ui.oldReport}`
      await ui.settle(
        () =>
          (ui.doc.querySelector(pinnedSelector) as unknown as HTMLDetailsElement | null)?.open ===
          true,
        'the focused older report',
      )
      assert.match(ui.doc.querySelector(pinnedSelector)!.textContent ?? '', /Oldest subtitle drift/)
      await ui.settle(() => ui.count('.issue-thread') === 51, 'pinned report plus first page')
      assert.equal(ui.count(pinnedSelector), 1)
      assert.ok(ui.sent.some((s) => s === `GET /api/activity/issues/${ui.oldReport}`))
      assert.ok(
        (ui.doc.querySelector('input[type=checkbox]') as HTMLInputElement | null)?.checked,
        'administrators switch to all profiles for inbox reports',
      )
      // Collapsing it and refreshing in the background never reopens it.
      ;(ui.doc.querySelector(pinnedSelector) as unknown as HTMLDetailsElement).open = false
      const detailReads = () =>
        ui.sent.filter((s) => s === `GET /api/activity/issues/${ui.oldReport}`).length
      const before = detailReads()
      // Same scope as app.refresh(): every query except bootstrap.
      await ui.client.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'bootstrap' })
      await ui.settle(() => detailReads() > before, 'a background refresh')
      await ui.settle(() => ui.count('.issue-thread') === 51, 'the refreshed reports')
      assert.equal(
        (ui.doc.querySelector(pinnedSelector) as unknown as HTMLDetailsElement).open,
        false,
      )
      await ui.click(ui.button('Load older reports'), 'reports Load older')
      await ui.settle(() => ui.count('.issue-thread') === 62, 'all reports')
      assert.equal(ui.count(pinnedSelector), 1, 'the pinned report is not repeated by paging')
      // A filter change drops the pinned report and starts a fresh own-reports list.
      await ui.click(ui.doc.querySelector('input[type=checkbox]') as never, 'All profiles')
      await ui.settle(() => /No reports in this view\./.test(ui.text()), 'own reports only')
      assert.equal(ui.count('.issue-thread'), 0)
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'web activity discards in-flight older pages after a profile switch and applies the new profile’s limits',
  { timeout: 90000 },
  async () => {
    const ui = await mount()
    try {
      await ui.choose('Owner')
      await ui.settle(() => ui.count('.inbox-item') === 50, 'the owner inbox')
      await ui.click(ui.doc.querySelector('input[type=checkbox]') as never, 'All profiles')
      await ui.settle(() => ui.count('.issue-thread') === 50, 'the all-profiles reports')
      const held = ui.holdNext(
        (url) => url.pathname === '/api/activity/issues' && url.searchParams.has('cursor'),
      )
      await ui.click(ui.button('Load older reports'), 'reports Load older')
      await ui.settle(() => held.entry.hit, 'the held older page')
      assert.ok(ui.button('Loading…')?.getAttribute('aria-busy') === 'true', 'busy state')
      await ui.settle(() => /Loading older reports…/.test(ui.text()), 'the busy announcement')
      await ui.click(ui.button(/^Switch profile/), 'Switch profile')
      await ui.choose('Child')
      await ui.settle(() => ui.count('.inbox-item') === 3, 'the child inbox')
      held.release()
      await ui.settle(() => /Child own report/.test(ui.text()), 'the child reports')
      // Let the stale response resolve, then prove it never rendered.
      for (let i = 0; i < 10; i++) await ui.settle(() => true, 'idle')
      await new Promise((r) => setTimeout(r, 200))
      await ui.settle(() => true, 'idle')
      assert.doesNotMatch(ui.text(), /Sam report|Owner update|Oldest subtitle|Hidden adult/)
      assert.equal(ui.count('.issue-thread'), 1)
      assert.equal(ui.doc.querySelector('input[type=checkbox]'), null, 'no admin toggle')
      assert.match(ui.text(), /Inbox \(3 unread\)/)
      await ui.settle(() => ui.badge() === 'Activity, 3 unread updates', 'the child badge')
      assert.match(ui.text(), /Your viewing activity will appear here\./)
      // Mark all read only affects this profile's visible messages.
      await ui.click(ui.button('Mark all read'), 'Mark all read')
      await ui.settle(() => ui.badge() === 'Activity', 'the cleared badge')
      assert.equal(
        ui.store.one(
          "SELECT COUNT(*) n FROM notifications WHERE profile_id='child' AND read_at IS NULL",
        )!.n,
        2,
        'hidden messages are not marked read',
      )
      assert.ok(
        (ui.store.one(
          "SELECT COUNT(*) n FROM notifications n JOIN profiles p ON p.id=n.profile_id WHERE p.name='Owner' AND n.read_at IS NULL",
        )!.n as number) === 121,
      )
    } finally {
      await ui.cleanup()
    }
  },
)
