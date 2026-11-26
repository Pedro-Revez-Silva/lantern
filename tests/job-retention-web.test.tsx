/**
 * Web job event retention flow inside the native-admin automation panel. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/job-retention-web.test.tsx
 * Every request goes through the production `handleRequest`. Assertions compare
 * small strings and numbers only.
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
import { attachAccount, createAccount, profiles } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  confirmJobEventRetention,
  disableJobEventRetention,
  previewJobEventRetention,
  runJobEventRetentionPass,
} from '../src/server/job-retention.ts'
import { secondAdmin } from './helpers/job-retention.ts'

const DAY = 86400000
const GLOBALS = [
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
]

async function mount() {
  const store = new Store(':memory:', { demo: false })
  const account = await createAccount(store, `web-${id().slice(0, 6)}`, 'fixture-pw', 'Owner')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + DAY)
  attachAccount(store, device, account)
  const admin = profiles(store, device)[0]
  // One finished job with 30 synthetic events, far older than any cutoff.
  store.run(
    "INSERT INTO background_jobs (id,kind,target,state,next_at,updated_at) VALUES ('web-job','library','default','completed',?,0)",
    Date.now() + 365 * DAY,
  )
  store.transaction(() => {
    for (let i = 0; i < 30; i++)
      store.run(
        "INSERT INTO background_events VALUES (?,'web-job',NULL,'state','Synthetic web event',?)",
        id(),
        Date.now() - 400 * DAY + i,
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
  const savedFetch = globalThis.fetch
  const sent: { method: string; path: string; body: string }[] = []
  const control = { loseNext: null as RegExp | null }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://lantern.local')
    if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
    sent.push({
      method: init?.method ?? 'GET',
      path: url.pathname,
      body: typeof init?.body === 'string' ? init.body : '',
    })
    const headers = new Headers(init?.headers)
    headers.set('Cookie', `lantern_device=${raw}`)
    headers.set('Origin', 'http://lantern.local')
    const { signal: _signal, ...rest } = init ?? {}
    const response = await handleRequest(store, new Request(url.href, { ...rest, headers }))
    if (control.loseNext?.test(url.pathname)) {
      // The server applied the request but the reply never arrived.
      control.loseNext = null
      throw new TypeError('Failed to fetch')
    }
    return response
  }) as typeof fetch
  const { createRoot } = await import('react-dom/client')
  const { AutomationPanel } = await import('../src/components/automation.tsx')
  const { AppProvider } = await import('../src/lib/client.tsx')
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  })
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <AppProvider>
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
  const settle = async (check: () => boolean, what: string) => {
    const end = Date.now() + 15000
    while (!check()) {
      if (Date.now() > end) assert.fail(`Did not reach ${what}`)
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })
    }
  }
  const button = (label: string) =>
    Array.from(doc.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === label,
    ) as unknown as HTMLButtonElement | undefined
  const click = async (label: string) => {
    const target = button(label)
    assert.ok(target, `Missing button ${label}`)
    await act(async () => target!.click())
  }
  const field = (name: string) =>
    doc.querySelector(`input[name="${name}"]`) as unknown as HTMLInputElement
  const type = async (name: string, value: string) => {
    const input = field(name)
    const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(input, value)
      input.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event)
    })
  }
  const acknowledge = async () => {
    const box = doc.querySelector('dialog input[type="checkbox"]') as unknown as HTMLInputElement
    assert.ok(box, 'Missing acknowledgement')
    await act(async () => box.click())
  }
  await act(async () => {
    reactRoot.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>,
    )
  })
  const cleanup = async () => {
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
  const events = () => Number(store.one('SELECT COUNT(*) n FROM background_events')!.n)
  const policy = () => store.one('SELECT state,revision,retention_days FROM job_event_retention')
  return {
    store,
    admin,
    doc,
    text,
    settle,
    button,
    click,
    field,
    type,
    acknowledge,
    sent,
    control,
    events,
    policy,
    cleanup,
  }
}

test(
  'automation panel reviews retention, survives a lost confirmation reply and turns off',
  { timeout: 60000 },
  async () => {
    const ui = await mount()
    try {
      await ui.settle(() => /Off\. Lantern keeps every job event\./.test(ui.text()), 'off status')
      assert.match(ui.text(), /Keep things moving\./)
      assert.match(
        ui.text(),
        /Jobs, their current\s+status, downloads, requests, recordings and viewing history are always kept/,
      )
      assert.equal(ui.field('retentionDays').value, '90')
      await ui.type('retentionDays', '30')
      await ui.click('Review retention')
      await ui.settle(() => !!ui.button('Turn on retention'), 'review dialog')
      assert.match(ui.text(), /Would be removed now: 20 events from 1 finished job/)
      assert.match(ui.text(), /This is ongoing/)
      assert.match(ui.text(), /permanently delete events older than 30 days/)
      // The retention section (and its dialog) never repeats event messages.
      const section = ui.doc.querySelector('.job-event-retention')?.textContent ?? ''
      assert.match(section, /Kept as each job’s latest 10: 10/)
      assert.equal(section.includes('Synthetic web event'), false)
      assert.equal(ui.button('Turn on retention')!.disabled, true, 'needs acknowledgement')
      assert.equal(ui.policy(), undefined, 'reviewing writes no policy')
      await ui.acknowledge()
      ui.control.loseNext = /\/confirm$/
      await ui.click('Turn on retention')
      await ui.settle(
        () => /did not confirm whether this was saved/.test(ui.text()),
        'unknown outcome',
      )
      // Applied on the server, but the UI does not claim success without a reply.
      assert.equal(ui.policy()!.revision, 1)
      assert.equal(ui.text().includes('Job event retention is on.'), false)
      assert.equal(ui.button('Cancel')!.disabled, true, 'unknown confirmation cannot be cancelled')
      await act(async () => {
        const close = ui.doc.querySelector(
          '[aria-label="Close dialog"]',
        ) as unknown as HTMLButtonElement
        const dialog = ui.doc.querySelector('dialog') as unknown as HTMLDialogElement
        close.click()
        dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
      })
      assert.ok(ui.button('Confirm this review again'), 'close and Escape keep the unknown outcome')
      await ui.click('Confirm this review again')
      await ui.settle(
        () =>
          /This review was already confirmed\. Job event retention is currently on\./.test(
            ui.text(),
          ),
        'replayed confirmation notice',
      )
      await ui.settle(() => /On, confirmed by you/.test(ui.text()), 'on status')
      const confirms = ui.sent.filter((r) => r.path.endsWith('/confirm'))
      assert.equal(confirms.length, 2)
      assert.equal(confirms[0].path, confirms[1].path)
      assert.equal(confirms[0].body, confirms[1].body)
      assert.equal(ui.policy()!.revision, 1, 'applied once')
      assert.equal(ui.policy()!.retention_days, 30)
      assert.equal(ui.field('retentionDays').value, '30', 'draft kept')
      assert.equal(ui.events(), 30, 'nothing is deleted until a background pass')
      await ui.click('Turn off')
      await ui.settle(() => /Nothing was deleted\./.test(ui.text()), 'off notice')
      await ui.settle(() => /Off\. Lantern keeps every job event\./.test(ui.text()), 'off again')
      assert.equal(ui.policy()!.state, 'off')
      assert.equal(ui.events(), 30)
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'a review made stale by another administrator is refused and keeps the draft',
  { timeout: 60000 },
  async () => {
    const ui = await mount()
    try {
      await ui.settle(() => !!ui.button('Review retention'), 'off status')
      await ui.type('retentionDays', '45')
      await ui.click('Review retention')
      await ui.settle(() => !!ui.button('Turn on retention'), 'review dialog')
      // Another tab confirms a different policy meanwhile.
      const theirs = previewJobEventRetention(ui.store, ui.admin, {
        retentionDays: 120,
        keepPerJob: 20,
        expectedRevision: 0,
      })
      // That superseded this tab's pending review for the same profile.
      confirmJobEventRetention(ui.store, () => ui.admin, theirs.id, {
        digest: theirs.digest,
        acknowledge: true,
      })
      await ui.acknowledge()
      await ui.click('Turn on retention')
      await ui.settle(() => !!ui.doc.querySelector('.form-error'), 'refusal')
      assert.match(
        ui.doc.querySelector('.form-error')!.textContent ?? '',
        /Review the settings again/,
      )
      assert.equal(ui.button('Turn on retention'), undefined, 'review closed')
      assert.equal(ui.field('retentionDays').value, '45', 'draft kept')
      await ui.settle(() => /On, confirmed by you/.test(ui.text()), 'reloaded status')
      assert.equal(ui.policy()!.retention_days, 120, 'the stale proposal was not applied')
      assert.equal(ui.policy()!.revision, 1)
      assert.equal(ui.events(), 30)
    } finally {
      await ui.cleanup()
    }
  },
)

test('replaying a lost confirmation reports the current off, changed or paused policy', async () => {
  for (const scenario of ['off', 'changed', 'paused'] as const) {
    const ui = await mount()
    try {
      await ui.settle(() => !!ui.button('Review retention'), 'off status')
      await ui.type('retentionDays', '30')
      await ui.click('Review retention')
      await ui.settle(() => !!ui.button('Turn on retention'), 'review dialog')
      await ui.acknowledge()
      ui.control.loseNext = /\/confirm$/
      await ui.click('Turn on retention')
      await ui.settle(() => /did not confirm whether this was saved/.test(ui.text()), 'lost reply')
      assert.equal(ui.policy()!.revision, 1)

      const other = await secondAdmin(ui.store)
      if (scenario === 'off') disableJobEventRetention(ui.store, () => other.profile)
      else {
        const next = previewJobEventRetention(ui.store, other.profile, {
          retentionDays: 120,
          keepPerJob: 20,
          expectedRevision: 1,
        })
        confirmJobEventRetention(ui.store, () => other.profile, next.id, {
          digest: next.digest,
          acknowledge: true,
        })
        if (scenario === 'paused') {
          ui.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', other.accountId)
          runJobEventRetentionPass(ui.store)
        }
      }
      const before = ui.policy()!
      const expected = scenario === 'changed' ? 'on' : scenario
      assert.equal(before.state, expected)
      await ui.click('Confirm this review again')
      await ui.settle(() => !ui.button('Confirm this review again'), 'replay acknowledged')
      await ui.settle(
        () =>
          ui
            .text()
            .includes(
              `This review was already confirmed. Job event retention is currently ${expected}.`,
            ),
        'notice describes the returned current policy',
      )
      assert.equal(ui.policy()!.state, expected, 'replay never re-enables an old policy')
      assert.equal(ui.policy()!.revision, before.revision, 'replay changes nothing')
      assert.equal(ui.policy()!.retention_days, before.retention_days)
      assert.equal(ui.events(), 30, 'replay deletes no history')
      assert.equal(ui.text().includes('Job event retention is on.'), false)
    } finally {
      await ui.cleanup()
    }
  }
})
