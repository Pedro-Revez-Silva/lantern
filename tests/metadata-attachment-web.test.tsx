/**
 * Web reviewed provider attachment. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/metadata-attachment-web.test.tsx
 * Real AppProvider and the existing MetadataManager entry; every request goes
 * through the production `handleRequest` against on-disk SQLite and a
 * loopback synthetic TMDB server. Assertions compare small strings and numbers.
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
import type { Title } from '../src/lib/types.ts'
import { TOKEN, attachmentFixture, protectedState } from './helpers/metadata-attachment.ts'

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
  'HTMLTextAreaElement',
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
const EVIDENCE = 'Compared each synopsis with the provider listing.'

async function mount(size = 3) {
  const cleanups: (() => unknown)[] = []
  const f = await attachmentFixture({
    after: (fn: () => unknown) => cleanups.push(fn),
  } as unknown as TestContext)
  const store = f.store
  if (size > 3) {
    store.transaction(() => {
      for (let i = 4; i <= size; i++)
        store.run(
          'INSERT INTO episodes(id,title_id,season,number,name) VALUES(?,?,?,?,?)',
          'bounded-' + i,
          f.titleId,
          3,
          i,
          'Native ' + i,
        )
    })
    const provider = f.provider.catalogue.get(500)!
    provider.seasons = {}
    for (let i = 0; i < size; i++)
      (provider.seasons[1 + Math.floor(i / 300)] ??= []).push({
        episode_number: 1 + (i % 300),
        name: 'Provider ' + (i + 1),
      })
    provider.details.seasons = Object.entries(provider.seasons).map(([number, episodes]) => ({
      season_number: Number(number),
      name: 'Season ' + number,
      episode_count: episodes.length,
    }))
  }
  // The web app opens straight into the only available profile.
  store.run("UPDATE profiles SET disabled=1 WHERE id<>'pedro'")
  const win = new Window({ url: `http://lantern.local/title/${f.titleId}` })
  const nativeShowModal = win.HTMLDialogElement.prototype.showModal
  win.HTMLDialogElement.prototype.showModal = function () {
    nativeShowModal.call(this)
    this.querySelector('button')?.focus()
  }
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
  const sent: { method: string; path: string }[] = []
  const control = { loseNext: null as RegExp | null, failNext: null as RegExp | null }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://lantern.local')
    if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
    const method = init?.method ?? 'GET'
    sent.push({ method, path: url.pathname })
    if (control.failNext?.test(url.pathname)) {
      control.failNext = null
      throw new TypeError('Failed to fetch')
    }
    const headers = new Headers(init?.headers)
    headers.set('Cookie', `lantern_device=${f.raw}`)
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
  const { MetadataManager } = await import('../src/components/discovery.tsx')
  const { AppProvider, useData } = await import('../src/lib/client.tsx')
  function Page() {
    const title = useData<Title>('title', `titles/${f.titleId}`)
    return title.data ? <MetadataManager title={title.data} /> : null
  }
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  })
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <AppProvider>
          <Page />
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
      if (Date.now() > end) assert.fail(`Did not reach ${what}: ${text().slice(0, 400)}`)
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })
    }
  }
  const button = (label: string) =>
    Array.from(doc.querySelectorAll('button')).find((b) => b.textContent?.trim() === label) as
      HTMLButtonElement | undefined
  const click = async (label: string) => {
    const target = button(label)
    assert.ok(target, `Missing button ${label}`)
    await act(async () => target!.click())
  }
  const setField = async (
    selector: string,
    value: string,
    proto: 'input' | 'select' | 'textarea',
  ) => {
    const element = doc.querySelector(selector) as unknown as HTMLElement
    assert.ok(element, `Missing ${selector}`)
    const Proto =
      proto === 'input'
        ? win.HTMLInputElement
        : proto === 'select'
          ? win.HTMLSelectElement
          : win.HTMLTextAreaElement
    const setter = Object.getOwnPropertyDescriptor(Proto.prototype, 'value')!.set!
    await act(async () => {
      setter.call(element, value)
      element.dispatchEvent(
        new win.Event(proto === 'select' ? 'change' : 'input', {
          bubbles: true,
        }) as unknown as Event,
      )
    })
  }
  const loadFacts = async (providerId = '500') => {
    await setField('input[name="attachment-provider"]', providerId, 'input')
    await click('Load provider episodes')
  }
  /** Explicit decisions: provider S1E1–S1E3 are local S1E1, S1E2 and S2E1; the rest unlinked. */
  const decide = async () => {
    await setField('select[name="attachment-1:1"]', f.native.s1e1, 'select')
    await setField('select[name="attachment-1:2"]', f.native.s1e2, 'select')
    await setField('select[name="attachment-1:3"]', f.native.s2e1, 'select')
    await click('Leave every undecided episode unlinked')
    await setField('textarea[name="attachment-evidence"]', EVIDENCE, 'textarea')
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
  await settle(() => /Attach provider episodes/.test(text()), 'attachment section')
  const count = (sql: string) => Number(store.one(sql)!.n)
  const attached = () =>
    store.one("SELECT 1 FROM sqlite_master WHERE name='metadata_attachments'")
      ? count('SELECT COUNT(*) n FROM metadata_attachments')
      : 0
  const linked = () => count('SELECT COUNT(*) n FROM title_metadata WHERE provider_id=500')
  const cleanup = async () => {
    win.HTMLDialogElement.prototype.showModal = nativeShowModal
    await act(async () => reactRoot.unmount())
    client.clear()
    await win.happyDOM.abort()
    globalThis.fetch = savedFetch
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    for (const fn of cleanups.reverse()) await fn()
  }
  return {
    f,
    store,
    doc,
    text,
    settle,
    button,
    click,
    setField,
    loadFacts,
    decide,
    acknowledge,
    control,
    sent,
    attached,
    linked,
    cleanup,
  }
}

test(
  'loading and choosing write nothing, nothing is preselected, keeping the identity cancels and confirming attaches',
  { timeout: 90000 },
  async () => {
    const ui = await mount()
    try {
      ui.store.run(
        'UPDATE titles SET overview=?,poster=? WHERE id=?',
        'Original local overview.',
        'https://image.tmdb.org/t/p/w342/before-poster.jpg',
        ui.f.titleId,
      )
      const state = protectedState(ui.store)
      const posts = () => ui.sent.filter((r) => r.method === 'POST').length
      assert.equal(ui.button('Link metadata'), undefined, 'the ordinary link is not offered')
      await ui.loadFacts()
      await ui.settle(() => /Provider Saga/.test(ui.text()), 'provider facts')
      assert.equal(posts(), 0, 'loading facts sends no write')
      const selects = Array.from(
        ui.doc.querySelectorAll('select[name^="attachment-"]'),
      ) as unknown as HTMLSelectElement[]
      assert.equal(selects.length, 5)
      assert.deepEqual(
        selects.map((s) => s.value),
        ['', '', '', '', ''],
        'no provider episode is preselected or guessed',
      )
      assert.match(ui.text(), /5 provider episodes still to decide/)
      assert.match(ui.text(), /M\/16 is shown for information only/)
      assert.equal(ui.button('Review attachment')!.disabled, true)
      await ui.decide()
      assert.match(ui.text(), /Every provider episode is decided/)
      // A native episode already chosen cannot be chosen again.
      const chosen = ui.doc.querySelector(
        `select[name="attachment-2:1"] option[value="${ui.f.native.s1e1}"]`,
      ) as unknown as HTMLOptionElement
      assert.equal(chosen.disabled, true)
      assert.equal(posts(), 0, 'choosing sends nothing')
      await ui.click('Review attachment')
      await ui.settle(() => /Review provider attachment/.test(ui.text()), 'review dialog')
      assert.equal(ui.doc.activeElement?.textContent?.trim(), 'Keep current identity')
      const actions = Array.from(ui.doc.querySelectorAll('dialog .inbox-actions button')).map((b) =>
        b.textContent?.trim(),
      )
      assert.deepEqual(actions, ['Keep current identity', 'Confirm attachment'])
      assert.equal(ui.button('Confirm attachment')!.disabled, true, 'needs acknowledgement')
      assert.match(ui.text(), /Provider identity: none → TMDB 500/)
      assert.match(ui.text(), /Name and year stay Local Saga/)
      assert.match(
        ui.doc.querySelector('[aria-label="Current overview"]')?.textContent ?? '',
        /Original local overview\./,
      )
      assert.match(
        ui.doc.querySelector('[aria-label="Proposed overview"]')?.textContent ?? '',
        /Provider Saga provider overview\./,
      )
      assert.equal(
        ui.doc.querySelector('dialog img[alt="Current poster"]')?.getAttribute('src'),
        'https://image.tmdb.org/t/p/w342/before-poster.jpg',
      )
      assert.equal(
        ui.doc.querySelector('dialog img[alt="Proposed poster"]')?.getAttribute('src'),
        'https://image.tmdb.org/t/p/w342/provider-poster.jpg',
      )
      assert.match(
        ui.text(),
        /Age classification stays 12\+; the provider’s PT M\/16 is not applied/,
      )
      assert.match(ui.text(), /S1 E3 → S2 E1 · /)
      assert.match(ui.text(), /2 provider episodes stay unlinked: S2 E1, S2 E2/)
      assert.match(ui.text(), /Kept unchanged: episode ids, seasons and numbers/)
      assert.equal(ui.attached(), 0, 'reviewing writes nothing')
      await ui.click('Keep current identity')
      assert.equal(/Review provider attachment/.test(ui.text()), false)
      assert.equal(ui.attached(), 0)
      assert.equal(ui.linked(), 0)
      await ui.click('Review attachment')
      await ui.settle(() => /Review provider attachment/.test(ui.text()), 'second review')
      await ui.acknowledge()
      await ui.click('Confirm attachment')
      await ui.settle(() => /Attached: TMDB 500 · Provider Saga/.test(ui.text()), 'attached')
      await ui.settle(() => /Reviewed provider attachment/.test(ui.text()), 'summary')
      assert.match(ui.text(), /3 linked episodes, 2 left unlinked/)
      assert.match(ui.text(), /Provider seasons are not loaded for this series/)
      assert.ok(!ui.text().includes('Refresh cast, artwork and season summaries'))
      assert.equal(ui.attached(), 1)
      assert.deepEqual(protectedState(ui.store), state)
      assert.equal(ui.text().includes(TOKEN), false)
      assert.equal(ui.text().includes(ui.f.root), false)
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'a lost reply is retried exactly once; failed, stale and superseded answers save nothing',
  { timeout: 90000 },
  async () => {
    const ui = await mount()
    try {
      // A late provider answer for an abandoned id is discarded.
      let reached!: () => void, release!: () => void
      const atProvider = new Promise<void>((r) => (reached = r))
      ui.f.provider.hold = {
        pattern: /\/season\/1$/,
        wait: new Promise<void>((r) => (release = r)),
        reached: () => reached(),
      }
      await ui.loadFacts()
      await atProvider
      await ui.setField('input[name="attachment-provider"]', '', 'input')
      release()
      await ui.settle(() => !/Loading provider episodes/.test(ui.text()), 'facts settled')
      assert.equal(/Provider Saga/.test(ui.text()), false, 'the stale answer is not shown')

      // A failed preview request changes nothing.
      await ui.loadFacts()
      await ui.settle(() => /Provider Saga/.test(ui.text()), 'facts')
      await ui.decide()
      ui.control.failNext = /\/previews$/
      await ui.click('Review attachment')
      await ui.settle(
        () => /could not prepare the review. Nothing was changed/.test(ui.text()),
        'failed',
      )
      // The native list changes before review: refused, nothing saved, list reloaded.
      ui.store.run('UPDATE episodes SET name=? WHERE id=?', 'Renamed locally', ui.f.native.s1e2)
      await ui.click('Review attachment')
      await ui.settle(() => /native episode list changed/.test(ui.text()), 'stale refusal')
      assert.equal(ui.attached(), 0)
      assert.equal(
        Number(ui.store.one('SELECT COUNT(*) n FROM metadata_attachment_previews')!.n),
        0,
      )
      await ui.settle(() => /Renamed locally/.test(ui.text()), 'reloaded native list')

      // Lost confirmation reply: honest unknown state, then an idempotent retry.
      await ui.click('Review attachment')
      await ui.settle(() => /Review provider attachment/.test(ui.text()), 'review')
      await ui.acknowledge()
      ui.control.loseNext = /\/confirm$/
      await ui.click('Confirm attachment')
      await ui.settle(
        () => /did not confirm whether the attachment was saved/.test(ui.text()),
        'unknown',
      )
      assert.equal(ui.attached(), 1, 'applied on the server')
      const dialog = ui.doc.querySelector('dialog')!
      const close = dialog.querySelector(
        '[aria-label="Close dialog"]',
      ) as unknown as HTMLButtonElement
      assert.equal(close.disabled, true, 'unknown confirmation cannot be dismissed')
      const w = ui.doc.defaultView!
      await act(async () => {
        close.click()
        dialog.dispatchEvent(new w.Event('cancel', { bubbles: true, cancelable: true }))
        dialog.dispatchEvent(
          new w.MouseEvent('click', { bubbles: true, clientX: 10000, clientY: 10000 }),
        )
      })
      assert.equal(ui.doc.querySelector('dialog'), dialog)
      assert.ok(ui.button('Confirm this review again'))
      assert.equal(ui.button('Keep current identity'), undefined, 'no fake rollback')
      assert.equal(ui.text().includes('Attached:'), false)
      await ui.click('Confirm this review again')
      await ui.settle(() => /This review was already confirmed/.test(ui.text()), 'replayed')
      assert.equal(ui.attached(), 1)
      assert.equal(Number(ui.store.one('SELECT COUNT(*) n FROM metadata_attachment_changes')!.n), 1)
      const confirms = ui.sent.filter((r) => r.path.endsWith('/confirm'))
      assert.equal(confirms.length, 2)
      assert.equal(new Set(confirms.map((r) => r.path)).size, 1, 'the same review both times')
      await ui.settle(() => /Reviewed provider attachment/.test(ui.text()), 'summary')
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'large episode lists keep rendered choices bounded and preserve decisions across searches and pages',
  { timeout: 90000 },
  async () => {
    const ui = await mount(80)
    try {
      await ui.loadFacts()
      await ui.settle(() => /80 provider episodes/.test(ui.text()), 'large provider facts')
      assert.ok(
        ui.doc.querySelectorAll('option').length <= 560,
        'native choices must not multiply with the full provider list',
      )
      assert.ok(ui.doc.querySelectorAll('select[name^="attachment-"]').length <= 20)
      await ui.setField('select[name="attachment-1:1"]', ui.f.native.s1e1, 'select')
      await ui.setField('input[name="attachment-native-search"]', 'Native 79', 'input')
      assert.ok(ui.doc.querySelectorAll('option').length <= 560)
      assert.equal(
        (ui.doc.querySelector('select[name="attachment-1:1"]') as unknown as HTMLSelectElement)
          .value,
        ui.f.native.s1e1,
        'a choice stays visible outside the search results',
      )
      await ui.setField('select[name="attachment-1:2"]', 'bounded-79', 'select')
      await ui.click('Next provider episodes')
      assert.ok(ui.doc.querySelector('select[name="attachment-1:21"]'))
      await ui.setField('select[name="attachment-1:21"]', 'unlinked', 'select')
      await ui.click('Previous provider episodes')
      assert.equal(
        (ui.doc.querySelector('select[name="attachment-1:2"]') as unknown as HTMLSelectElement)
          .value,
        'bounded-79',
      )
      await ui.click('Leave every undecided episode unlinked')
      assert.match(ui.text(), /Every provider episode is decided/)
      assert.match(ui.text(), /2 links to Lantern episodes/)
      assert.equal(ui.attached(), 0)
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'supported maximum uses bounded pages and keeps one-to-one decisions across filters',
  { timeout: 90000 },
  async () => {
    const ui = await mount(1500)
    try {
      await ui.loadFacts()
      await ui.settle(() => /1500 provider episodes/.test(ui.text()), 'maximum provider facts')
      assert.equal(ui.doc.querySelectorAll('select[name^="attachment-"]').length, 20)
      assert.ok(ui.doc.querySelectorAll('option').length <= 560)
      await ui.setField('input[name="attachment-native-search"]', 'Native 1499', 'input')
      await ui.setField('select[name="attachment-1:1"]', 'bounded-1499', 'select')
      await ui.setField('input[name="attachment-provider-search"]', 'Provider 1499', 'input')
      const duplicate = ui.doc.querySelector(
        'select[name="attachment-5:299"] option[value="bounded-1499"]',
      ) as unknown as HTMLOptionElement
      assert.equal(
        duplicate.disabled,
        true,
        'a hidden earlier decision still reserves its native target',
      )
      await ui.setField('input[name="attachment-provider-search"]', '', 'input')
      await ui.setField('input[name="attachment-native-search"]', '', 'input')
      assert.equal(
        (ui.doc.querySelector('select[name="attachment-1:1"]') as unknown as HTMLSelectElement)
          .value,
        'bounded-1499',
      )
      await ui.click('Next Lantern choices')
      await ui.setField('select[name="attachment-1:2"]', 'bounded-40', 'select')
      await ui.click('Previous Lantern choices')
      assert.equal(
        (ui.doc.querySelector('select[name="attachment-1:2"]') as unknown as HTMLSelectElement)
          .value,
        'bounded-40',
      )
      await ui.click('Leave every undecided episode unlinked')
      assert.match(ui.text(), /Every provider episode is decided/)
      assert.match(ui.text(), /2 links to Lantern episodes/)
      assert.ok(ui.doc.querySelectorAll('option').length <= 560)
      assert.equal(ui.attached(), 0, 'browsing and draft decisions save no attachment')
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'expired attachment review shows its refusal and keeps the existing draft for another review',
  { timeout: 90000 },
  async () => {
    const ui = await mount()
    try {
      await ui.loadFacts()
      await ui.settle(() => /Provider Saga/.test(ui.text()), 'provider facts')
      await ui.decide()
      await ui.click('Review attachment')
      await ui.settle(() => /Review provider attachment/.test(ui.text()), 'review')
      ui.store.run(
        'UPDATE metadata_attachment_previews SET expires_at=? WHERE confirmed_at IS NULL',
        Date.now() - 1,
      )
      await ui.acknowledge()
      await ui.click('Confirm attachment')
      await ui.settle(() => /This review expired/.test(ui.text()), 'visible expiry refusal')
      assert.equal(ui.attached(), 0)
      assert.equal(ui.doc.querySelector('dialog'), null)
      assert.equal(
        (ui.doc.querySelector('input[name="attachment-provider"]') as unknown as HTMLInputElement)
          .value,
        '500',
      )
      assert.equal(
        (ui.doc.querySelector('select[name="attachment-1:3"]') as unknown as HTMLSelectElement)
          .value,
        ui.f.native.s2e1,
      )
      assert.equal(
        (
          ui.doc.querySelector(
            'textarea[name="attachment-evidence"]',
          ) as unknown as HTMLTextAreaElement
        ).value,
        EVIDENCE,
      )
      await ui.click('Review attachment')
      await ui.settle(
        () => /Review provider attachment/.test(ui.text()),
        'new review from retained draft',
      )
      assert.equal(ui.attached(), 0)
    } finally {
      await ui.cleanup()
    }
  },
)
