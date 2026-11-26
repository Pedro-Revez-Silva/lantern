/**
 * Web viewing-history export. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/history-export-web.test.tsx
 *
 * Every Activity and export request goes through the production
 * `handleRequest` with the real AppProvider, router and Activity page.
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
import { HISTORY_EXPORT_MAX_EVENTS, type HistoryExport } from '../src/lib/history-export.ts'

const SAME = '2026-01-01 00:00:00'

async function mount(options: { overflow?: boolean } = {}) {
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
  const insert = (profile: string, title: string, source = 'playback') =>
    store.run(
      'INSERT INTO viewing_sessions (id,profile_id,title_id,item_id,session_key,source,position,duration,completed,updated_at) VALUES (?,?,?,?,?,?,30,600,?,?)',
      id(),
      profile,
      title,
      title,
      `s-${id()}`,
      source,
      source === 'manual' ? 1 : 0,
      SAME,
    )
  store.transaction(() => {
    const total = options.overflow ? HISTORY_EXPORT_MAX_EVENTS + 1 : 120
    for (let i = 0; i < total; i++) insert(owner, 'family')
    insert(owner, 'adult', 'manual')
    for (let i = 0; i < 3; i++) insert('child', 'family')
    for (let i = 0; i < 4; i++) insert('child', 'adult')
    for (let i = 0; i < 5; i++) insert('sam', 'family')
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
  // Downloads: capture blobs and link clicks instead of navigating.
  const savedCreate = URL.createObjectURL,
    savedRevoke = URL.revokeObjectURL
  const blobs: { url: string; blob: Blob }[] = []
  const revoked: string[] = []
  const clicks: { href: string; download: string }[] = []
  URL.createObjectURL = (blob: Blob) => {
    const url = `blob:http://lantern.local/${blobs.length + 1}`
    blobs.push({ url, blob })
    return url
  }
  URL.revokeObjectURL = (url: string) => void revoked.push(url)
  win.document.addEventListener(
    'click',
    (event) => {
      const target = event.target as unknown as HTMLAnchorElement | null
      if (target?.tagName === 'A' && target.hasAttribute('download')) {
        clicks.push({ href: target.getAttribute('href') ?? '', download: target.download })
        event.preventDefault()
      }
    },
    true,
  )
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
    const request = new Request(url.href, { ...rest, headers })
    // The response is computed for the context that sent it, then delivered late.
    const response = await handleRequest(store, request)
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
  const settle = async (check: () => boolean, what: string, ms = 20000) => {
    const end = Date.now() + ms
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
  const choose = async (name: string) => {
    await settle(() => /Who’s watching/.test(text()), 'the profile picker')
    const tile = (
      Array.from(doc.querySelectorAll('button.profile-tile')) as unknown as HTMLButtonElement[]
    ).find((b) => b.querySelector('strong')?.textContent === name)
    await click(tile, `${name} profile tile`)
  }
  const exportPanel = () => doc.querySelector('.history-export')
  const exportStatus = () => exportPanel()?.querySelector('[role=status]')?.textContent ?? ''
  const exportAlert = () => exportPanel()?.querySelector('[role=alert]')?.textContent ?? ''
  const exports = () => sent.filter((s) => s.startsWith('GET /api/history-export')).length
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
    URL.createObjectURL = savedCreate
    URL.revokeObjectURL = savedRevoke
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
    choose,
    sent,
    holdNext,
    cleanup,
    blobs,
    revoked,
    clicks,
    exportPanel,
    exportStatus,
    exportAlert,
    exports,
  }
}
const isExport = (url: URL) => url.pathname === '/api/history-export'

test(
  'web export downloads only on an explicit click and leaves Activity paging intact',
  { timeout: 90000 },
  async () => {
    const ui = await mount()
    try {
      await ui.choose('Owner')
      await ui.settle(() => ui.count('.viewing-history article') === 50, 'the first history page')
      assert.ok(ui.exportPanel(), 'the export control sits with Recent viewing')
      assert.match(ui.exportPanel()!.textContent ?? '', /not how long you watched/)
      // Nothing is fetched or saved on render.
      for (let i = 0; i < 5; i++) await ui.settle(() => true, 'idle')
      assert.equal(ui.exports(), 0)
      assert.equal(ui.blobs.length, 0)
      const held = ui.holdNext(isExport)
      await ui.click(ui.button('Download viewing history'), 'Download viewing history')
      await ui.settle(() => held.entry.hit, 'the held export')
      assert.equal(ui.button('Preparing download…')?.getAttribute('aria-busy'), 'true')
      assert.ok(ui.button('Preparing download…')?.disabled)
      assert.match(ui.exportStatus(), /Preparing your viewing history…/)
      held.release()
      await ui.settle(() => ui.clicks.length === 1, 'the download')
      assert.equal(ui.exports(), 1)
      assert.match(ui.clicks[0].download, /^lantern-viewing-history-\d{4}-\d{2}-\d{2}\.json$/)
      assert.equal(ui.clicks[0].href, ui.blobs[0].url)
      assert.match(ui.blobs[0].blob.type, /^application\/json/)
      const document = JSON.parse(await ui.blobs[0].blob.text()) as HistoryExport
      assert.equal(document.complete, true)
      assert.equal(document.events.length, 121, 'complete beyond the first Activity page')
      assert.deepEqual(document.counts, {
        playbackSessions: 120,
        manualChanges: 1,
        importedRecords: 0,
      })
      assert.equal(document.profile.name, 'Owner')
      await ui.settle(
        () =>
          /Downloaded 120 playback sessions, 1 watched-state change and 0 imported records\./.test(
            ui.exportStatus(),
          ),
        'the done status',
      )
      assert.equal(
        ui.doc.querySelectorAll('a[download]').length,
        0,
        'the temporary link is removed',
      )
      await ui.settle(() => ui.revoked.includes(ui.blobs[0].url), 'the revoked blob URL', 5000)
      // Activity paging is unchanged.
      assert.equal(ui.count('.viewing-history article'), 50)
      await ui.click(ui.button('Load older viewing entries'), 'history Load older')
      await ui.settle(() => ui.count('.viewing-history article') === 100, 'the second page')
      assert.equal(ui.exports(), 1, 'paging never re-downloads')
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'web export discards a download in flight after a profile switch and exports only the new profile',
  { timeout: 90000 },
  async () => {
    const ui = await mount()
    try {
      await ui.choose('Owner')
      await ui.settle(() => !!ui.button('Download viewing history'), 'the export button')
      const held = ui.holdNext(isExport)
      await ui.click(ui.button('Download viewing history'), 'Download viewing history')
      await ui.settle(() => held.entry.hit, 'the held owner export')
      await ui.click(ui.button(/^Switch profile/), 'Switch profile')
      await ui.choose('Child')
      await ui.settle(() => ui.count('.viewing-history article') === 3, 'the child history')
      held.release()
      for (let i = 0; i < 10; i++) await ui.settle(() => true, 'idle')
      await new Promise((r) => setTimeout(r, 200))
      await ui.settle(() => true, 'idle')
      assert.equal(ui.clicks.length, 0, 'the owner’s export was never saved')
      assert.equal(ui.blobs.length, 0)
      assert.equal(ui.exportStatus(), '')
      assert.equal(ui.exportAlert(), '')
      // The child's own export, under the child's age limit.
      await ui.click(ui.button('Download viewing history'), 'child Download viewing history')
      await ui.settle(() => ui.clicks.length === 1, 'the child download')
      const document = JSON.parse(await ui.blobs[0].blob.text()) as HistoryExport
      assert.equal(document.profile.name, 'Child')
      assert.equal(document.scope.ageLimit, 8)
      assert.equal(document.events.length, 3)
      assert.ok(document.events.every((e) => e.title.lanternId === 'family'))
      assert.doesNotMatch(await ui.blobs[0].blob.text(), /Adult film|Owner|"Sam"/)
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'web export shows a readable error and saves nothing when the history is over the limit',
  { timeout: 90000 },
  async () => {
    const ui = await mount({ overflow: true })
    try {
      await ui.choose('Owner')
      await ui.settle(() => !!ui.button('Download viewing history'), 'the export button')
      await ui.click(ui.button('Download viewing history'), 'Download viewing history')
      await ui.settle(() => !!ui.exportAlert(), 'the export error')
      assert.match(
        ui.exportAlert(),
        /could not be downloaded\. Your viewing history has 50,002 viewing entries, more than the 50,000 .*Nothing was downloaded/,
      )
      assert.equal(ui.blobs.length, 0)
      assert.equal(ui.clicks.length, 0)
      assert.ok(ui.button('Try downloading viewing history again'), 'retry label')
      // The paged list still works for a very long history.
      await ui.settle(() => ui.count('.viewing-history article') === 50, 'the first history page')
    } finally {
      await ui.cleanup()
    }
  },
)
