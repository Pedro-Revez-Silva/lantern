/**
 * Web reviewed extension of an attached series. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/metadata-attachment-extensions-web.test.tsx
 * Real AppProvider and the existing MetadataManager entry; every request goes
 * through the production `handleRequest` against on-disk SQLite and a loopback
 * synthetic TMDB server. Assertions compare small strings and numbers.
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
import { active } from '../src/server/domain.ts'
import { attachmentContext } from '../src/server/metadata-attachment.ts'
import {
  confirmExtension,
  extensionFacts,
  previewExtension,
} from '../src/server/metadata-attachment-extensions.ts'
import type { Title } from '../src/lib/types.ts'
import {
  TOKEN,
  attachmentFixture,
  call,
  confirm,
  prepare,
  protectedState,
} from './helpers/metadata-attachment.ts'
import {
  EXTENSION_TABLES,
  addNative,
  addProvider,
  bust,
  stamp,
} from './helpers/metadata-attachment-extensions.ts'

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
const EVIDENCE = 'Compared each new synopsis with the provider listing.'

/** Attaches through the production API first, then renders the title's metadata manager. */
async function mount(size = 0) {
  const cleanups: (() => unknown)[] = []
  const f = await attachmentFixture({
    after: (fn: () => unknown) => cleanups.push(fn),
  } as unknown as TestContext)
  const store = f.store
  const extra: Record<string, string> = {}
  if (size) {
    // `size` native and provider episodes; the original attachment decided the
    // first 1000 provider episodes (500 linked, 500 unlinked), leaving 500 new.
    const natives = [f.native.s1e1, f.native.s1e2, f.native.s2e1]
    store.transaction(() => {
      for (let i = 4; i <= size; i++) {
        store.run(
          'INSERT INTO episodes(id,title_id,season,number,name) VALUES(?,?,?,?,?)',
          'bounded-' + i,
          f.titleId,
          3,
          i,
          'Native ' + i,
        )
        natives.push('bounded-' + i)
      }
    })
    const provider = f.provider.catalogue.get(500)!
    provider.seasons = {}
    const coordinates: { season: number; episode: number }[] = []
    const list = (from: number, to: number) => {
      for (let i = from; i < to; i++) {
        const season = 1 + Math.floor(i / 300)
        ;(provider.seasons[season] ??= []).push({
          episode_number: 1 + (i % 300),
          name: 'Provider ' + (i + 1),
        })
        coordinates.push({ season, episode: 1 + (i % 300) })
      }
      provider.details.seasons = Object.entries(provider.seasons).map(([number, episodes]) => ({
        season_number: Number(number),
        name: 'Season ' + number,
        episode_count: episodes.length,
      }))
    }
    // At attachment time the provider listed 1000 episodes; 500 more aired later.
    list(0, 1000)
    const { preview } = await prepare(f, {
      links: coordinates.slice(0, 500).map((c, i) => ({ ...c, episodeId: natives[i] })),
      unlinked: coordinates.slice(500, 1000),
    })
    assert.equal((await confirm(f, preview.body)).status, 200, preview.text)
    list(1000, size)
  } else {
    const { preview } = await prepare(f)
    assert.equal((await confirm(f, preview.body)).status, 200)
    addProvider(f, 1, 4, 'Encore')
    addProvider(f, 3, 1, 'Third Dawn')
    extra.s2e2 = addNative(f, 2, 2, 'Local encore')
    extra.s3e1 = addNative(f, 3, 1, 'Local third')
  }
  stamp(f)
  bust(f)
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
  const control = {
    loseNext: null as RegExp | null,
    holdReply: null as null | { pattern: RegExp; wait: Promise<void>; reached: () => void },
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://lantern.local')
    if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
    sent.push({ method: init?.method ?? 'GET', path: url.pathname })
    const headers = new Headers(init?.headers)
    headers.set('Cookie', `lantern_device=${f.raw}`)
    headers.set('Origin', 'http://lantern.local')
    const { signal: _signal, ...rest } = init ?? {}
    const response = await handleRequest(store, new Request(url.href, { ...rest, headers }))
    const held = control.holdReply
    if (held?.pattern.test(url.pathname)) {
      control.holdReply = null
      held.reached()
      await held.wait
    }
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
    const end = Date.now() + 20000
    while (!check()) {
      if (Date.now() > end) assert.fail(`Did not reach ${what}: ${text().slice(0, 600)}`)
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
  const check = async (selector: string) => {
    const box = doc.querySelector(selector) as unknown as HTMLInputElement
    assert.ok(box, `Missing ${selector}`)
    await act(async () => box.click())
  }
  const value = (selector: string) =>
    (doc.querySelector(selector) as unknown as HTMLSelectElement | null)?.value
  await act(async () => {
    reactRoot.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>,
    )
  })
  await settle(() => /Reviewed provider attachment/.test(text()), 'attachment summary')
  const generations = () =>
    store.one("SELECT 1 FROM sqlite_master WHERE name='metadata_attachment_generations'")
      ? Number(store.one('SELECT COUNT(*) n FROM metadata_attachment_generations')!.n)
      : 0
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
    check,
    value,
    control,
    sent,
    extra,
    generations,
    cleanup,
  }
}
const posts = (ui: Awaited<ReturnType<typeof mount>>) =>
  ui.sent.filter((r) => r.method === 'POST').length

async function assertDismissalBlocked(ui: Awaited<ReturnType<typeof mount>>) {
  const dialog = ui.doc.querySelector('dialog')!
  const close = dialog.querySelector('[aria-label="Close dialog"]') as unknown as HTMLButtonElement
  assert.equal(close.disabled, true, 'the generic close button must be disabled')
  const w = ui.doc.defaultView!
  for (const dismiss of [
    () => close.click(),
    () => dialog.dispatchEvent(new w.Event('cancel', { bubbles: true, cancelable: true })),
    () =>
      dialog.dispatchEvent(
        new w.MouseEvent('click', { bubbles: true, clientX: 10000, clientY: 10000 }),
      ),
  ]) {
    await act(async () => {
      dismiss()
    })
    assert.equal(
      ui.doc.querySelector('dialog'),
      dialog,
      'close, Escape and backdrop keep recovery available',
    )
  }
}

test(
  'dialog dismissal cannot discard a committed confirmation whose reply is still pending',
  { timeout: 120000 },
  async () => {
    const ui = await mount()
    let release = () => {}
    try {
      await ui.click('Review new provider episodes')
      await ui.click('Load current provider episodes')
      await ui.settle(() => !!ui.doc.querySelector('select[name="extension-1:4"]'), 'facts')
      await ui.setField('select[name="extension-1:4"]', ui.extra.s2e2, 'select')
      await ui.check('input[name="extension-baseline"]')
      await ui.setField('textarea[name="extension-evidence"]', EVIDENCE, 'textarea')
      await ui.click('Review extension')
      await ui.settle(() => !!ui.doc.querySelector('dialog'), 'review')
      await ui.check('dialog input[type="checkbox"]')
      let reached!: () => void
      const atReply = new Promise<void>((r) => {
        reached = r
      })
      ui.control.holdReply = {
        pattern: /\/extensions\/previews\/[^/]+\/confirm$/,
        wait: new Promise<void>((r) => {
          release = r
        }),
        reached,
      }
      await ui.click('Confirm extension')
      await atReply
      assert.equal(ui.generations(), 1, 'committed before reply')
      await assertDismissalBlocked(ui)
      release()
      await ui.settle(() => /Extended: 1 new link/.test(ui.text()), 'successful confirmation')
      await ui.settle(
        () => /Reviewed extensions: 1 · stored now: 4 linked episodes/.test(ui.text()),
        'current summary',
      )
      assert.equal(ui.doc.querySelector('dialog'), null)
      assert.equal(ui.generations(), 1)
    } finally {
      release()
      await ui.cleanup()
    }
  },
)

test(
  'earlier decisions are read-only, nothing is preselected, keeping cancels and confirming extends with new names only',
  { timeout: 120000 },
  async () => {
    const ui = await mount()
    try {
      const state = protectedState(ui.store, EXTENSION_TABLES)
      assert.match(ui.text(), /3 linked episodes, 2 left unlinked/)
      await ui.click('Review new provider episodes')
      assert.match(ui.text(), /provider identity stays TMDB 500/)
      assert.equal(
        ui.doc.querySelector('input[name="attachment-provider"]'),
        null,
        'no editable provider id',
      )
      await ui.click('Load current provider episodes')
      await ui.settle(() => /Earlier decisions \(read-only\)/.test(ui.text()), 'facts')
      assert.equal(posts(ui), 0, 'loading writes nothing')
      assert.equal(ui.generations(), 0)
      assert.match(ui.text(), /does not prove what the provider listed earlier/)
      assert.match(
        ui.text(),
        /S1 E1 · saved “Arrival” → S1 E1 · Arrival · now TMDB episode 5001001 “Arrival” · needs your recheck/,
      )
      assert.match(ui.text(), /S2 E1 · saved “Second Dawn” → Left unlinked/)
      const selects = Array.from(
        ui.doc.querySelectorAll('select[name^="extension-"]'),
      ) as unknown as HTMLSelectElement[]
      assert.deepEqual(
        selects.map((s) => [s.name, s.value]),
        [
          ['extension-1:4', ''],
          ['extension-3:1', ''],
        ],
        'only new provider episodes, nothing preselected',
      )
      const earlier = ui.doc.querySelector(
        `select[name="extension-1:4"] option[value="${ui.f.native.s1e1}"]`,
      ) as unknown as HTMLOptionElement
      assert.equal(earlier.disabled, true, 'targets of earlier decisions are disabled')
      assert.match(earlier.textContent ?? '', /already linked/)
      assert.equal(ui.button('Review extension')!.disabled, true)
      await ui.setField('select[name="extension-1:4"]', ui.extra.s2e2, 'select')
      await ui.setField('textarea[name="extension-evidence"]', EVIDENCE, 'textarea')
      assert.equal(ui.button('Review extension')!.disabled, true, 'baseline recheck required')
      await ui.check('input[name="extension-baseline"]')
      assert.equal(ui.button('Review extension')!.disabled, false)
      const taken = ui.doc.querySelector(
        `select[name="extension-3:1"] option[value="${ui.extra.s2e2}"]`,
      ) as unknown as HTMLOptionElement
      assert.equal(taken.disabled, true, 'one native target per provider episode')
      assert.match(ui.text(), /1 new link, 0 to leave unlinked, 1 not decided/)
      assert.equal(posts(ui), 0, 'choosing writes nothing')

      await ui.click('Review extension')
      await ui.settle(() => !!ui.doc.querySelector('dialog'), 'review dialog')
      assert.equal(ui.doc.activeElement?.textContent?.trim(), 'Keep current attachment')
      assert.deepEqual(
        Array.from(ui.doc.querySelectorAll('dialog .inbox-actions button')).map((b) =>
          b.textContent?.trim(),
        ),
        ['Keep current attachment', 'Confirm extension'],
      )
      assert.equal(ui.button('Confirm extension')!.disabled, true, 'needs acknowledgement')
      const dialog = () => ui.doc.querySelector('dialog')?.textContent ?? ''
      assert.match(
        dialog(),
        /current provider episode id of all 5 earlier decisions \(3 linked, 2 unlinked\)/,
      )
      assert.match(dialog(), /1 new provider episode stays undecided/)
      assert.match(dialog(), /S1 E4 · Encore → S2 E2 · Local encore \(renamed “Encore”\)/)
      assert.match(dialog(), /Afterwards: 4 linked episodes, 2 left unlinked/)
      assert.match(dialog(), /History imports still need their own episode choices/)
      await ui.click('Keep current attachment')
      assert.equal(ui.doc.querySelector('dialog'), null)
      assert.equal(ui.generations(), 0, 'keeping writes nothing')
      assert.equal(ui.value('select[name="extension-1:4"]'), ui.extra.s2e2, 'draft kept')

      await ui.click('Review extension')
      await ui.settle(() => !!ui.doc.querySelector('dialog'), 'second review')
      await ui.check('dialog input[type="checkbox"]')
      const before = ui.sent.length
      await ui.click('Confirm extension')
      await ui.settle(() => /Extended: 1 new link/.test(ui.text()), 'extended')
      await ui.settle(
        () =>
          /Reviewed extensions: 1 · stored now: 4 linked episodes, 2 left unlinked/.test(ui.text()),
        'cumulative summary',
      )
      assert.ok(
        ui.sent
          .slice(before)
          .some((r) => r.method === 'GET' && r.path === `/api/titles/${ui.f.titleId}`),
        'the title is reloaded for viewers',
      )
      assert.equal(ui.generations(), 1)
      assert.equal(
        ui.store.one('SELECT name FROM episodes WHERE id=?', ui.extra.s2e2)!.name,
        'Encore',
      )
      assert.deepEqual(protectedState(ui.store, EXTENSION_TABLES), state)
      await ui.click('Review new provider episodes')
      assert.ok(ui.button('Load current provider episodes'))
      assert.equal(ui.text().includes(TOKEN), false)
      assert.equal(ui.text().includes(ui.f.root), false)
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'late, expired, lost and stale answers never claim success or lose the draft',
  { timeout: 120000 },
  async () => {
    const ui = await mount()
    try {
      // A late provider answer after leaving the workflow is discarded.
      let reached!: () => void, release!: () => void
      const atProvider = new Promise<void>((r) => (reached = r))
      ui.f.provider.hold = {
        pattern: /\/season\/1$/,
        wait: new Promise<void>((r) => (release = r)),
        reached: () => reached(),
      }
      await ui.click('Review new provider episodes')
      await ui.click('Load current provider episodes')
      await atProvider
      await ui.click('Close without changes')
      release()
      await new Promise((r) => setTimeout(r, 100))
      await ui.click('Review new provider episodes')
      assert.equal(/Earlier decisions \(read-only\)/.test(ui.text()), false, 'stale answer dropped')

      // Expired review: readable refusal, draft retained.
      await ui.click('Load current provider episodes')
      await ui.settle(() => /Earlier decisions \(read-only\)/.test(ui.text()), 'facts')
      await ui.setField('select[name="extension-1:4"]', ui.extra.s2e2, 'select')
      await ui.check('input[name="extension-baseline"]')
      await ui.setField('textarea[name="extension-evidence"]', EVIDENCE, 'textarea')
      await ui.click('Review extension')
      await ui.settle(() => !!ui.doc.querySelector('dialog'), 'review')
      ui.store.run('UPDATE metadata_attachment_extension_previews SET expires_at=1')
      await ui.check('dialog input[type="checkbox"]')
      await ui.click('Confirm extension')
      await ui.settle(() => /This review expired/.test(ui.text()), 'expiry refusal')
      assert.equal(ui.doc.querySelector('dialog'), null)
      assert.equal(ui.generations(), 0)
      assert.equal(ui.value('select[name="extension-1:4"]'), ui.extra.s2e2)
      assert.equal(ui.value('textarea[name="extension-evidence"]'), EVIDENCE)

      // Lost confirmation reply: honest unknown state, then the exact same review again.
      await ui.click('Review extension')
      await ui.settle(() => !!ui.doc.querySelector('dialog'), 'new review')
      await ui.check('dialog input[type="checkbox"]')
      ui.control.loseNext = /\/extensions\/previews\/[^/]+\/confirm$/
      await ui.click('Confirm extension')
      await ui.settle(
        () => /did not confirm whether the extension was saved/.test(ui.text()),
        'unknown',
      )
      assert.equal(ui.generations(), 1, 'applied on the server')
      await assertDismissalBlocked(ui)
      assert.match(ui.text(), /did not confirm whether the extension was saved/)
      assert.ok(ui.button('Confirm this review again'))
      assert.ok(ui.button('Reload series'))
      assert.equal(ui.button('Keep current attachment'), undefined, 'no fake rollback')
      assert.equal(ui.text().includes('Extended:'), false, 'no false success')
      await ui.click('Confirm this review again')
      await ui.settle(() => /This extension review was already confirmed/.test(ui.text()), 'replay')
      assert.match(ui.text(), /Stored now: 4 linked episodes, 2 left unlinked/)
      const confirms = ui.sent.filter((r) => r.path.endsWith('/confirm'))
      assert.equal(confirms.length, 3)
      assert.equal(new Set(confirms.slice(1).map((r) => r.path)).size, 1, 'the same review')
      assert.equal(ui.generations(), 1)

      // Another generation is saved while this draft is open: refused, reload path shown.
      await ui.settle(() => !!ui.button('Review new provider episodes'), 'summary')
      addProvider(ui.f, 3, 2, 'Third Dusk')
      const extra = addNative(ui.f, 3, 2, 'Local third two')
      stamp(ui.f)
      bust(ui.f)
      await ui.click('Review new provider episodes')
      await ui.click('Load current provider episodes')
      await ui.settle(() => !!ui.doc.querySelector('select[name="extension-3:2"]'), 'new facts')
      const fresh = () => active(ui.store, ui.f.device)
      const ctx = attachmentContext(ui.store, fresh(), ui.f.titleId)
      const loaded = await extensionFacts(ui.store, fresh, ui.f.titleId)
      const other = await previewExtension(ui.store, fresh, ui.f.titleId, {
        providerDigest: loaded.providerDigest,
        nativeRevision: ctx.nativeRevision,
        revision: ctx.attachment!.effective!.revision,
        baselineChecked: false,
        links: [{ season: 3, episode: 2, providerEpisodeId: 5003002, episodeId: extra }],
        unlinked: [],
        evidence: EVIDENCE,
      })
      confirmExtension(ui.store, fresh, ui.f.titleId, other.id, {
        digest: other.digest,
        acknowledge: true,
      })
      await ui.setField('select[name="extension-3:1"]', ui.extra.s3e1, 'select')
      await ui.setField('textarea[name="extension-evidence"]', EVIDENCE, 'textarea')
      await ui.click('Review extension')
      await ui.settle(() => /attachment changed since/.test(ui.text()), 'stale refusal')
      await ui.settle(
        () => /changed since these provider episodes were loaded. Load them again/.test(ui.text()),
        'reload path',
      )
      assert.equal(ui.button('Review extension')!.disabled, true)
      assert.equal(ui.generations(), 2)
    } finally {
      await ui.cleanup()
    }
  },
)

test(
  'supported maximum keeps baseline, choices, summaries and review bounded across pages and searches',
  { timeout: 180000 },
  async () => {
    const ui = await mount(1500)
    try {
      const items = (label: string) =>
        ui.doc.querySelectorAll(`ul[aria-label="${label}"] > li`).length
      await ui.click('Review new provider episodes')
      await ui.click('Load current provider episodes')
      await ui.settle(() => /500 new provider episodes/.test(ui.text()), 'maximum facts')
      assert.equal(items('Earlier decisions'), 20)
      assert.match(ui.text(), /1000 shown in 50 pages/)
      assert.match(ui.text(), /I rechecked all 1000 earlier decisions/)
      assert.equal(ui.doc.querySelectorAll('select[name^="extension-"]').length, 20)
      assert.ok(ui.doc.querySelectorAll('option').length <= 560, 'no per-row 1500 options')
      const firstPage = Array.from(
        ui.doc.querySelectorAll('select[name="extension-4:101"] option'),
      ).slice(2) as unknown as HTMLOptionElement[]
      assert.ok(
        firstPage.every((o) => o.disabled),
        'earlier targets stay disabled',
      )
      await ui.setField('input[name="extension-native-search"]', 'Native 1200', 'input')
      await ui.setField('select[name="extension-4:101"]', 'bounded-1200', 'select')
      await ui.setField('input[name="extension-provider-search"]', 'Provider 1499', 'input')
      const reserved = ui.doc.querySelector(
        'select[name="extension-5:299"] option[value="bounded-1200"]',
      ) as unknown as HTMLOptionElement
      assert.equal(reserved.disabled, true, 'a hidden draft decision still reserves its target')
      await ui.setField('input[name="extension-provider-search"]', '', 'input')
      await ui.setField('input[name="extension-native-search"]', '', 'input')
      assert.equal(ui.value('select[name="extension-4:101"]'), 'bounded-1200', 'retained choice')
      assert.ok(ui.doc.querySelectorAll('option').length <= 560)
      await ui.check('input[name="extension-baseline"]')
      await ui.setField('textarea[name="extension-evidence"]', EVIDENCE, 'textarea')
      await ui.click('Review extension')
      await ui.settle(() => !!ui.doc.querySelector('dialog'), 'review')
      assert.match(ui.text(), /current provider episode id of all 1000 earlier decisions/)
      assert.match(ui.text(), /499 new provider episodes stay undecided/)
      assert.ok(items('New links') <= 20)
      assert.equal(ui.generations(), 0, 'browsing and drafting save nothing')
      await ui.click('Keep current attachment')
      assert.ok(items('Episode decisions') <= 20, 'summary decisions are paged')
    } finally {
      await ui.cleanup()
    }
  },
)
