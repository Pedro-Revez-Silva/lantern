/**
 * Web job-event timeline export inside the native-admin automation panel. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/job-event-export-web.test.tsx
 *
 * Every request goes through the production `handleRequest` with the real
 * AppProvider and AutomationPanel; only the transport and downloads are
 * captured. Assertions compare small strings, numbers and digests only.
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
import { id } from '../src/server/store.ts'
import { handleRequest } from '../src/server/http.ts'
import { useApp } from '../src/lib/client.tsx'
import {
  JOB_EVENT_EXPORT_FILENAME,
  JOB_EVENT_EXPORT_MAX_EVENTS,
  type JobEventExport,
} from '../src/lib/job-event-export.ts'
import { COUNTS, FORBIDDEN, T, TOTAL, seeded } from './helpers/job-event-export.ts'

const GLOBALS = [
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
]
const isExport = (url: URL) => url.pathname === '/api/manage/job-event-export'

async function mount(t: TestContext, options: { overflow?: boolean } = {}) {
  const { store, ids, admin, adminId } = await seeded(t)
  if (options.overflow)
    store.transaction(() => {
      for (let i = TOTAL; i <= JOB_EVENT_EXPORT_MAX_EVENTS; i++)
        store.run(
          "INSERT INTO background_events VALUES (?,?,NULL,'waiting','m',?)",
          id(),
          ids.library,
          T + i,
        )
    })
  const win = new Window({ url: 'http://lantern.local/manage' })
  const previous = new Map<string, PropertyDescriptor | undefined>()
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
  const control = {
    hold: null as { gate: Promise<void>; hit: boolean } | null,
    lose: false,
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://lantern.local')
    if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
    sent.push(`${init?.method ?? 'GET'} ${url.pathname}${url.search}`)
    const headers = new Headers(init?.headers)
    headers.set('Cookie', `lantern_device=${admin.raw}`)
    headers.set('Origin', 'http://lantern.local')
    const { signal: _signal, ...rest } = init ?? {}
    // Computed for the context that sent it, then possibly delivered late or lost.
    const response = await handleRequest(store, new Request(url.href, { ...rest, headers }))
    if (isExport(url)) {
      const held = control.hold
      if (held) {
        held.hit = true
        await held.gate
      }
      if (control.lose) {
        control.lose = false
        throw new TypeError('Failed to fetch')
      }
    }
    return response
  }) as typeof fetch
  const { createRoot } = await import('react-dom/client')
  const { AutomationPanel } = await import('../src/components/automation.tsx')
  const { AppProvider } = await import('../src/lib/client.tsx')
  const handle: { app: ReturnType<typeof useApp> | null } = { app: null }
  function Capture() {
    handle.app = useApp()
    return null
  }
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  })
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <AppProvider>
          <Capture />
          <AutomationPanel />
        </AppProvider>
      ),
    }),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  const container = win.document.createElement('div')
  win.document.body.appendChild(container)
  const reactRoot = createRoot(container as unknown as HTMLElement)
  const doc = win.document
  const text = () => doc.body.textContent ?? ''
  const settle = async (check: () => boolean, what: string, ms = 20000) => {
    const end = Date.now() + ms
    while (!check()) {
      if (Date.now() > end) assert.fail(`Did not reach ${what}: ${text().slice(0, 600)}`)
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })
    }
  }
  const idle = async (rounds = 10) => {
    for (let i = 0; i < rounds; i++) await settle(() => true, 'idle')
  }
  const panel = () => doc.querySelector('.job-event-export')
  const exportButton = () =>
    panel()?.querySelector('button') as unknown as HTMLButtonElement | undefined
  const status = () => panel()?.querySelector('[role=status]')?.textContent ?? ''
  const alert = () => panel()?.querySelector('[role=alert]')?.textContent ?? ''
  const hint = () => panel()?.querySelector('.field-hint')?.textContent ?? ''
  const exports = () => sent.filter((s) => s.startsWith('GET /api/manage/job-event-export'))
  const click = async () => {
    const target = exportButton()
    assert.ok(target, 'Missing the export button')
    await act(async () => target!.click())
  }
  const choose = async (label: 'Job type' | 'Job status', value: string) => {
    const select = Array.from(doc.querySelectorAll('label'))
      .find((l) => l.textContent?.startsWith(label))
      ?.querySelector('select') as unknown as HTMLSelectElement | undefined
    assert.ok(select, `Missing ${label}`)
    await act(async () => {
      select!.value = value
      select!.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event)
    })
    // A new filter reloads the jobs list (and remounts the control) before it reappears.
    await settle(() => !!exportButton(), `${label} reload`)
  }
  const holdNext = () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const entry = { gate, hit: false }
    control.hold = entry
    return {
      entry,
      release: () => {
        control.hold = null
        release()
      },
    }
  }
  const selectProfile = async (profileId: string) => {
    await settle(() => !!handle.app?.data, 'bootstrap')
    await act(async () => {
      if (handle.app!.profile) await handle.app!.switchProfile()
    })
    await settle(() => !!handle.app && !handle.app.profile, 'cleared profile')
    await act(async () => handle.app!.select(profileId))
    await settle(
      () => handle.app?.profile?.id === profileId && !handle.app.needsPicker,
      'selected profile',
    )
    await settle(() => !!exportButton(), 'the export control')
  }
  const document = async (index: number) => {
    const raw = await blobs[index].blob.text()
    return { raw, data: JSON.parse(raw) as JobEventExport }
  }
  await act(async () => {
    reactRoot.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>,
    )
  })
  let unmounted = false
  const unmount = async () => {
    if (unmounted) return
    unmounted = true
    await act(async () => reactRoot.unmount())
  }
  const cleanup = async () => {
    control.hold = null
    await unmount()
    client.clear()
    handle.app = null
    if (!store.closed) store.close()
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
    ids,
    adminId,
    doc,
    text,
    settle,
    idle,
    panel,
    exportButton,
    status,
    alert,
    hint,
    exports,
    click,
    choose,
    holdNext,
    selectProfile,
    control,
    blobs,
    revoked,
    clicks,
    document,
    unmount,
    cleanup,
  }
}

test(
  'exports only on an explicit click, honours the filters and downloads the real file',
  { timeout: 90000 },
  async (t) => {
    const ui = await mount(t)
    try {
      await ui.selectProfile(ui.adminId)
      await ui.settle(() => /Keep things moving\./.test(ui.text()), 'the automation panel')
      assert.match(ui.hint(), /all job types, any current status/)
      assert.match(ui.hint(), /Event messages and other details stay here in the jobs list/)
      assert.match(ui.hint(), /removed by job event retention cannot be exported/)
      assert.match(ui.hint(), /not a backup/)
      assert.equal(ui.exportButton()?.textContent, 'Export job-event timeline')
      // Nothing is fetched or saved on render or while browsing filters.
      await ui.choose('Job type', 'acquire')
      await ui.choose('Job status', 'review')
      await ui.settle(() => /acquisition jobs, current status review/.test(ui.hint()), 'scope')
      await ui.idle()
      assert.equal(ui.exports().length, 0)
      assert.equal(ui.blobs.length, 0)
      // The dashboard keeps showing only the latest 10 events per job.
      await ui.settle(
        () => ui.doc.querySelectorAll('.automation-jobs article').length === 1,
        'jobs',
      )
      assert.equal(ui.doc.querySelectorAll('.automation-jobs li').length, 10)

      const held = ui.holdNext()
      await ui.click()
      await ui.settle(() => held.entry.hit, 'the held export')
      assert.equal(ui.exportButton()?.getAttribute('aria-busy'), 'true')
      assert.equal(ui.exportButton()?.disabled, true)
      assert.equal(ui.exportButton()?.textContent, 'Preparing timeline…')
      assert.match(ui.status(), /Preparing the job-event timeline…/)
      assert.equal(ui.blobs.length, 0, 'nothing is saved before the reply')
      held.release()
      await ui.settle(() => ui.clicks.length === 1, 'the download')
      assert.equal(
        ui.exports().join('|'),
        'GET /api/manage/job-event-export?kind=acquire&state=review',
      )
      assert.equal(ui.clicks[0].download, JOB_EVENT_EXPORT_FILENAME)
      assert.equal(ui.clicks[0].href, ui.blobs[0].url)
      assert.match(ui.blobs[0].blob.type, /^application\/json/)
      const { raw, data } = await ui.document(0)
      assert.equal(data.complete, true)
      assert.equal(data.scope.filters.kind, 'acquire')
      assert.equal(data.scope.filters.currentState, 'review')
      assert.equal(data.counts.jobs, 1)
      assert.equal(data.jobs[0].id, ui.ids.family)
      assert.equal(data.counts.events, COUNTS.family, 'complete beyond the 10 shown per job')
      assert.equal(new Set(data.events.map((e) => e.id)).size, COUNTS.family)
      assert.deepEqual(
        FORBIDDEN.filter((marker) => raw.includes(marker)),
        [],
      )
      await ui.settle(
        () => /Downloaded 320 events from 1 job\./.test(ui.status()),
        'the done status',
      )
      assert.equal(
        ui.doc.querySelectorAll('a[download]').length,
        0,
        'the temporary link is removed',
      )
      await ui.settle(() => ui.revoked.includes(ui.blobs[0].url), 'the revoked blob URL', 5000)
      // Changing a filter clears the previous result instead of describing it.
      await ui.choose('Job status', '')
      await ui.settle(() => ui.status() === '', 'cleared status')
      assert.match(ui.hint(), /acquisition jobs, any current status/)
      await ui.idle()
      assert.equal(ui.exports().length, 1, 'no automatic re-download')
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'late replies after a filter change, a profile switch or unmount are discarded',
  { timeout: 90000 },
  async (t) => {
    const ui = await mount(t)
    try {
      await ui.selectProfile(ui.adminId)
      // Filter change while in flight.
      let held = ui.holdNext()
      await ui.click()
      await ui.settle(() => held.entry.hit, 'the held export')
      await ui.choose('Job type', 'library')
      await ui.settle(() => /library refresh jobs/.test(ui.hint()), 'library scope')
      assert.equal(ui.exportButton()?.disabled, false, 'the new scope can be exported')
      held.release()
      await ui.idle(15)
      assert.equal(ui.blobs.length, 0, 'the earlier scope’s reply was never saved')
      assert.equal(ui.clicks.length, 0)
      assert.equal(ui.status(), '')
      assert.equal(ui.alert(), '')
      await ui.click()
      await ui.settle(() => ui.clicks.length === 1, 'the library download')
      const library = (await ui.document(0)).data
      assert.equal(library.scope.filters.kind, 'library')
      assert.equal(library.jobs.map((j) => j.kind).join(','), 'library,library')
      assert.equal(library.counts.events, COUNTS.library + COUNTS.old)

      // Both scopes are cached now: moving away and back must not revive an old export.
      await ui.choose('Job type', '')
      held = ui.holdNext()
      await ui.click()
      await ui.settle(() => held.entry.hit, 'the held export before cached filter changes')
      await ui.choose('Job type', 'library')
      await ui.choose('Job type', '')
      held.release()
      await ui.idle(15)
      assert.equal(
        ui.blobs.length,
        1,
        'returning to cached filters never revives a cancelled export',
      )
      assert.equal(ui.status(), '')
      assert.equal(ui.exportButton()?.disabled, false, 'the current scope remains usable')

      // Profile switch while in flight: the reply was produced for the owner.
      await ui.choose('Job type', '')
      held = ui.holdNext()
      await ui.click()
      await ui.settle(() => held.entry.hit, 'the held owner export')
      await ui.selectProfile('limited-admin')
      held.release()
      await ui.idle(15)
      assert.equal(ui.blobs.length, 1, 'the owner’s reply was not saved for Limited')
      assert.equal(ui.status(), '')
      await ui.click()
      await ui.settle(() => ui.clicks.length === 2, 'the limited download')
      const limited = await ui.document(1)
      assert.equal(limited.data.scope.ageLimit, 12)
      assert.equal(limited.data.counts.events, TOTAL - COUNTS.adult - COUNTS.unrated)
      assert.equal(
        limited.data.jobs
          .map((j) => j.titleId)
          .filter(Boolean)
          .join(','),
        'family',
      )

      // Unmount while in flight, and right after a download: URLs are revoked.
      held = ui.holdNext()
      await ui.click()
      await ui.settle(() => held.entry.hit, 'the held export before unmount')
      const before = ui.blobs.length
      await ui.unmount()
      held.release()
      await new Promise((r) => setTimeout(r, 100))
      assert.equal(ui.blobs.length, before, 'nothing is saved after unmount')
      assert.ok(ui.revoked.includes(ui.blobs[1].url))
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'server refusals and lost replies show a readable error, save nothing and retry only on click',
  { timeout: 120000 },
  async (t) => {
    const ui = await mount(t, { overflow: true })
    try {
      await ui.selectProfile(ui.adminId)
      await ui.click()
      await ui.settle(() => !!ui.alert(), 'the size refusal')
      assert.match(
        ui.alert(),
        /could not be exported\. These filters match 50,001 events, more than the 50,000 .*Nothing was downloaded\. Choose a job type or status/,
      )
      assert.equal(ui.exportButton()?.textContent, 'Try exporting the job-event timeline again')
      assert.equal(ui.blobs.length, 0)
      await ui.idle()
      assert.equal(ui.exports().length, 1, 'no automatic retry')
      // Narrowing the filter fits under the limit.
      await ui.choose('Job type', 'iptv')
      await ui.settle(() => ui.alert() === '', 'cleared error')
      // A lost reply is an error, not a success.
      ui.control.lose = true
      await ui.click()
      await ui.settle(() => !!ui.alert(), 'the lost reply')
      assert.equal(ui.blobs.length, 0)
      assert.equal(ui.status().includes('Downloaded'), false)
      await ui.click()
      await ui.settle(() => ui.clicks.length === 1, 'the retried download')
      const { data } = await ui.document(0)
      assert.equal(data.counts.events, COUNTS.iptv)
      assert.equal(ui.exports().length, 3)
      // The per-device rate limit is a refusal too.
      for (let i = 0; i < 3; i++) {
        await ui.click()
        await ui.settle(() => ui.exports().length === 4 + i && !ui.exportButton()?.disabled, 'next')
      }
      await ui.click()
      await ui.settle(() => /Too many attempts/.test(ui.alert()), 'rate limit')
      assert.equal(ui.clicks.length, 4)
      assert.equal(ui.exports().length, 7)
    } finally {
      await ui.cleanup()
    }
  },
)
