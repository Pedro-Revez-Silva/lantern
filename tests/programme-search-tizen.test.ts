// Samsung/Tizen Find a programme → exact review → reviewed recording through the
// packaged TV client, production handleRequest, real SQLite and the loopback
// synthetic M3U/XMLTV fixture. Only the TV boundary (DOM, fetch transport and
// remote keys) is simulated. See docs/programme-search.md.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { TvApp } from '../clients/tizen/main.ts'
import {
  airingLabel,
  airingWindow,
  nextProgrammePage,
  programmeQueryProblem,
  programmeSearchView,
} from '../clients/tizen/programme-search.ts'
import { Store } from '../src/server/store.ts'
import { handleRequest } from '../src/server/http.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import { refreshTv, classifyChannel } from '../src/server/tv.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { settleDvr } from '../src/server/dvr.ts'
import { selectProfile } from '../src/server/domain.ts'
import type { TvProgrammeSearch } from '../src/lib/types.ts'
import { searchFixture, searchGuide, hour } from './helpers/programme-search.ts'

const deferred = () => {
  let release!: () => void
  const promise = new Promise<void>((done) => (release = done))
  return { promise, release }
}

async function tvHarness(t: TestContext, target: () => Store) {
  const win = new Window({ url: 'file:///lantern/index.html' })
  const saved = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    fetch: globalThis.fetch,
  }
  win.document.body.innerHTML =
    '<main id="app"></main><div id="controls"></div><p id="message"></p><div id="captions"></div><div id="position"></div>'
  Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: win.document })
  const control = {
    hold: null as
      null | ((path: string, method: string, query: URLSearchParams) => Promise<void> | undefined),
    /** Delivers the request to the server but loses its reply. */
    lose: null as null | ((path: string, method: string) => boolean),
    requests: [] as string[],
    bodies: [] as { method: string; path: string; body: Record<string, unknown> | null }[],
  }
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.origin !== 'http://lantern.local') return saved.fetch(input, init)
    const method = init?.method ?? 'GET'
    control.requests.push(`${method} ${url.pathname}${url.search}`)
    control.bodies.push({
      method,
      path: url.pathname,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    })
    await control.hold?.(url.pathname, method, url.searchParams)
    const headers = new Headers(init?.headers)
    headers.set('Origin', 'null')
    const response = await handleRequest(target(), new Request(String(input), { ...init, headers }))
    if (control.lose?.(url.pathname, method)) throw new TypeError('Failed to fetch')
    return response
  }
  const app = new TvApp('http://lantern.local')
  t.after(async () => {
    control.hold = null
    await app.dispose()
    await win.happyDOM.abort()
    for (const name of ['window', 'document'] as const) {
      if (saved[name]) Object.defineProperty(globalThis, name, saved[name]!)
      else Reflect.deleteProperty(globalThis, name)
    }
    globalThis.fetch = saved.fetch
  })
  const doc = win.document
  const text = () => doc.body.textContent ?? ''
  const h1 = () => doc.querySelector('h1')?.textContent ?? ''
  const message = () => doc.getElementById('message')?.textContent ?? ''
  const buttons = () => Array.from(doc.querySelectorAll('button')).map((b) => b.textContent ?? '')
  const wait = async (check: () => boolean, what = 'expected state') => {
    const end = Date.now() + 10000
    while (!check()) {
      if (Date.now() > end) assert.fail(`TV search did not reach ${what}: ${text()}`)
      await new Promise((done) => setTimeout(done, 15))
    }
  }
  const find = (label: string) =>
    Array.from(doc.querySelectorAll('button')).find((b) => b.textContent === label)
  const button = (label: string) => {
    const found = find(label)
    assert.ok(found, `Missing TV button: ${label} in ${buttons().join(' | ')}`)
    found.click()
  }
  const input = (label: string) =>
    doc.querySelector(`input[aria-label="${label}"]`) as unknown as HTMLInputElement | null
  const setInput = (label: string, value: string) => {
    const found = input(label)
    assert.ok(found, `Missing TV input: ${label}`)
    found.value = value
  }
  const back = () => doc.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
  const focused = () => doc.activeElement?.textContent ?? ''
  const results = () =>
    Array.from(doc.querySelectorAll('.grid button')).map((b) => b.textContent ?? '')
  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise((done) => setTimeout(done, 10))
  }
  const searches = () => control.requests.filter((r) => r.startsWith('GET /api/tv/programmes'))
  const schedules = () => control.requests.filter((r) => /^POST .*\/schedule$/.test(r))
  return {
    app,
    control,
    text,
    h1,
    message,
    buttons,
    wait,
    find,
    button,
    input,
    setInput,
    back,
    focused,
    results,
    settle,
    searches,
    schedules,
  }
}

async function signedIn(t: TestContext) {
  const f = await searchFixture(t)
  t.after(() => settleDvr(f.store))
  const ui = await tvHarness(t, () => f.store)
  await ui.app.start()
  await approvePairing(
    f.store,
    f.device,
    f.owner,
    f.store.one('SELECT code FROM tv_pairing')!.code,
    'public-guide-fixture',
  )
  await ui.wait(() => ui.h1() === 'Who’s watching?', 'profile picker')
  ui.button('Guide admin')
  await ui.wait(() => ui.h1() === 'Your library.', 'library')
  ui.button('Live TV')
  await ui.wait(() => !!ui.find('Find a programme'), 'Live TV')
  return { f, ui }
}

test('new Samsung search wins over a pending older results page in either reply order', async (t) => {
  for (const olderFirst of [true, false]) {
    await t.test(olderFirst ? 'older page first' : 'new search first', async (t) => {
      const { f, ui } = await signedIn(t)
      ui.button('Find a programme')
      await ui.wait(() => !!ui.input('Programme title'))
      ui.setInput('Programme title', 'paging show')
      ui.button('Search programmes')
      await ui.wait(() => ui.results().length === 40)
      const paging = deferred(),
        search = deferred()
      let pagingHeld = false,
        searchHeld = false
      ui.control.hold = (path, _method, query) => {
        if (path !== '/api/tv/programmes') return
        if (query.has('cursor')) {
          pagingHeld = true
          return paging.promise
        }
        if (query.get('q') === 'quiz') {
          searchHeld = true
          return search.promise
        }
      }
      try {
        ui.button('More airings')
        await ui.wait(() => pagingHeld)
        ui.setInput('Programme title', 'quiz')
        ui.button('Search programmes')
        await ui.wait(() => searchHeld)
        if (olderFirst) {
          paging.release()
          await ui.settle()
          assert.equal(ui.input('Programme title')?.value, 'quiz')
          assert.equal(ui.results().length, 40)
        }
        search.release()
        await ui.wait(
          () => ui.results().length === 4 && ui.results().every((row) => /quiz/i.test(row)),
        )
        paging.release()
        await ui.settle()
        assert.equal(ui.input('Programme title')?.value, 'quiz')
        assert.equal(ui.results().length, 4)
        assert.equal(ui.text().includes('Loading more airings'), false)
        assert.equal(
          f.state.requests.some((path) => /master|media|segment/.test(path)),
          false,
        )
      } finally {
        ui.control.hold = null
        paging.release()
        search.release()
        await ui.settle()
      }
    })
  }
})

test('browser-safe programme helpers label complete airings and keep pages', () => {
  assert.equal(programmeQueryProblem(' a '), 'Enter 2 to 100 characters of a programme title.')
  assert.equal(programmeQueryProblem('éé'), null)
  assert.equal(programmeQueryProblem('x'.repeat(101)) !== null, true)
  const start = new Date(2026, 10, 9, 21, 5).toISOString(),
    end = new Date(2026, 10, 9, 22, 0).toISOString(),
    late = new Date(2026, 10, 10, 0, 30).toISOString()
  assert.equal(airingWindow(start, end), 'Mon 9 Nov 21:05–22:00')
  assert.equal(airingWindow(start, late), 'Mon 9 Nov 21:05 – Tue 10 Nov 00:30')
  const result = (n: number) => ({
    channel: { id: 'c', name: 'Alpha', number: 1, group: 'News', ageRating: 6 },
    programme: {
      id: `p${n}`,
      title: `Show ${n}`,
      description: '',
      start,
      end,
      category: '',
      ratings: [],
      ageRating: 6,
      restricted: false,
    },
  })
  assert.equal(airingLabel(result(1)), 'Mon 9 Nov 21:05–22:00 · 1 Alpha · Show 1 · 6+')
  const page = (n: number[], next: string | null): TvProgrammeSearch => ({
    state: 'ok',
    message: null,
    query: 'show',
    serverTime: start,
    horizonEnd: end,
    updatedAt: null,
    warning: null,
    results: n.map(result),
    nextCursor: next,
  })
  const first = programmeSearchView('p', 'show', page([1, 2], 'c1'))
  const second = nextProgrammePage(first, page([3], null))
  assert.deepEqual(
    second.results.map((r) => r.programme.id),
    ['p1', 'p2', 'p3'],
  )
  assert.equal(second.focus, 2, 'focus moves to the first new result')
  assert.equal(second.cursor, null)
  assert.equal(first.results.length, 2, 'the previous view is unchanged')
})

test('Samsung programme search: explicit submit, pages, stale cursor, review Back and focus', async (t) => {
  const { f, ui } = await signedIn(t)
  ui.button('Find a programme')
  await ui.wait(() => ui.h1() === 'Find a programme.', 'search page')
  assert.match(ui.text(), /starting in the next seven days/)
  assert.equal(ui.focused(), '', 'the query field is focused')
  assert.equal(ui.searches().length, 0, 'opening the page does not search')
  ui.setInput('Programme title', 'q')
  ui.button('Search programmes')
  await ui.wait(() => /Enter 2 to 100 characters/.test(ui.message()), 'local validation')
  assert.equal(ui.searches().length, 0)
  ui.setInput('Programme title', 'quiz night')
  // A double press sends one search.
  ui.button('Search programmes')
  ui.button('Search programmes')
  await ui.wait(() => ui.results().length === 3, 'results')
  assert.equal(ui.searches().length, 1)
  assert.match(ui.results()[0], /· 1 Alpha · Quiz Night · 6\+$/)
  assert.match(ui.results()[1], /· 2 Beta · Quiz Night · 6\+$/)
  assert.match(ui.results()[2], /· 3 Gamma · Quiz Night · 18\+$/)
  assert.equal(ui.focused(), ui.results()[0])

  // Review Beta; remote Back restores query, results and focus without a new search.
  const beta = ui.results()[1]
  ui.button(beta)
  await ui.wait(() => ui.h1() === 'Quiz Night', 'review')
  assert.match(ui.text(), /2 · Beta · Family/)
  assert.match(
    ui.text(),
    new RegExp(
      airingWindow(
        new Date(f.base + 7 * hour).toISOString(),
        new Date(f.base + 8 * hour).toISOString(),
      ),
    ),
  )
  assert.match(ui.text(), /Programme description/)
  assert.ok(ui.find('Record this airing'))
  const searched = ui.searches().length
  ui.back()
  await ui.wait(() => ui.h1() === 'Find a programme.', 'Back to results')
  assert.equal(ui.input('Programme title')!.value, 'quiz night')
  assert.equal(ui.results().length, 3)
  assert.equal(ui.focused(), beta)
  assert.equal(ui.searches().length, searched)

  // A slow review reply never replaces the page the viewer went Back to.
  const gate = deferred()
  ui.control.hold = (path) => (path.startsWith('/api/tv/programmes/') ? gate.promise : undefined)
  ui.button(beta)
  await ui.wait(() => ui.h1() === 'Loading programme…', 'loading review')
  ui.back()
  await ui.wait(() => ui.h1() === 'Find a programme.', 'Back while loading')
  ui.control.hold = null
  gate.release()
  await ui.settle()
  assert.equal(ui.h1(), 'Find a programme.')
  assert.equal(ui.focused(), beta)

  // Paging: More airings appends and focuses the first new result.
  ui.setInput('Programme title', 'paging show')
  ui.button('Search programmes')
  await ui.wait(() => ui.results().length === 40, 'first page')
  ui.button('More airings')
  await ui.wait(() => ui.results().length === 80, 'second page')
  assert.equal(ui.focused(), ui.results()[40])
  // A guide/access change makes the next page stale; refresh starts again.
  classifyChannel(f.store, f.owner, f.ids.Beta, 8)
  ui.button('More airings')
  await ui.wait(() => /changed since these results loaded/.test(ui.message()), 'stale')
  assert.equal(ui.results().length, 80, 'shown results are kept')
  assert.equal(ui.focused(), 'Refresh results')
  ui.button('Refresh results')
  await ui.wait(() => ui.results().length === 40 && !ui.find('Refresh results'), 'refreshed')
  // Failure then explicit Retry.
  f.store.options.iptvTunerGroups = '{not json'
  ui.setInput('Programme title', 'quiz night')
  ui.button('Search programmes')
  await ui.wait(() => /need an administrator/.test(ui.text()), 'unavailable state')
  assert.equal(ui.results().length, 0)
  f.store.options.iptvTunerGroups = undefined
  const failing = deferred()
  ui.control.hold = (path) =>
    path === '/api/tv/programmes'
      ? (() => {
          ui.control.hold = null
          ui.control.lose = () => {
            ui.control.lose = null
            return true
          }
          failing.release()
          return undefined
        })()
      : undefined
  ui.button('Search programmes')
  await failing.promise
  await ui.wait(() => !!ui.find('Retry'), 'retry offered')
  assert.equal(ui.focused(), 'Retry')
  ui.button('Retry')
  await ui.wait(() => ui.results().length === 3, 'retried')
  // Nothing in this journey played or opened a channel.
  assert.equal(
    ui.control.requests.some((r) => /\/api\/tv\/(playback|stream|session|channel)\//.test(r)),
    false,
  )
  assert.equal(liveManager(f.store).stats().viewers, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 0)
})

test('Samsung reviewed recording: cancel, stale refusal, double press, lost reply and profile guard', async (t) => {
  const { f, ui } = await signedIn(t)
  ui.button('Find a programme')
  await ui.wait(() => ui.h1() === 'Find a programme.')
  ui.setInput('Programme title', 'quiz night')
  ui.button('Search programmes')
  await ui.wait(() => ui.results().length === 3)
  const alpha = ui.results()[0]
  ui.button(alpha)
  await ui.wait(() => !!ui.find('Record this airing'), 'review')
  ui.button('Record this airing')
  await ui.wait(() => ui.h1() === 'Record Quiz Night?', 'confirmation')
  assert.equal(ui.input('Minutes before')!.value, '0')
  assert.equal(ui.input('Recording priority (0–100)')!.value, '50')
  // Cancel and Back before confirming schedule nothing.
  ui.button('Cancel')
  await ui.wait(() => ui.h1() === 'Quiz Night' && !!ui.find('Record this airing'), 'cancelled')
  ui.button('Record this airing')
  await ui.wait(() => ui.h1() === 'Record Quiz Night?')
  ui.back()
  await ui.wait(() => !!ui.find('Record this airing'), 'Back to review')
  assert.equal(ui.schedules().length, 0)

  // The guide changes after review: refused, with an explicit new review.
  ui.button('Record this airing')
  await ui.wait(() => ui.h1() === 'Record Quiz Night?')
  f.state.guide = searchGuide(f.base).replace(
    '<title>Quiz Night</title><desc>Programme description</desc>',
    '<title>Quiz Night</title><desc>Updated after review</desc>',
  )
  await refreshTv(f.store, true)
  ui.button('Confirm recording')
  await ui.wait(() => /Review the programme again/.test(ui.message()), 'stale refusal')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 0)
  ui.button('Review again')
  await ui.wait(() => /Updated after review/.test(ui.text()), 'reviewed again')

  // Double press with a slow reply: one request, then the exact recording's details.
  ui.button('Record this airing')
  await ui.wait(() => ui.h1() === 'Record Quiz Night?')
  ui.setInput('Minutes before', '5')
  ui.setInput('Minutes after', '10')
  ui.setInput('Recording priority (0–100)', '70')
  const gate = deferred()
  ui.control.hold = (path, method) =>
    method === 'POST' && path.endsWith('/schedule') ? gate.promise : undefined
  const before = ui.schedules().length
  ui.button('Confirm recording')
  ui.button('Confirm recording')
  await ui.settle()
  assert.equal(ui.schedules().length, before + 1)
  ui.control.hold = null
  gate.release()
  await ui.wait(() => ui.h1() === 'Quiz Night' && /scheduled/.test(ui.text()), 'details')
  const recording = f.store.one('SELECT * FROM dvr_recordings')!
  assert.equal(recording.programme_id, f.programme(f.ids.Alpha, 'Quiz Night'))
  assert.equal(recording.starts_at, f.base + 7 * hour - 300000)
  assert.equal(recording.ends_at, f.base + 8 * hour + 600000)
  assert.equal(recording.priority, 70)
  const body = ui.control.bodies.filter((b) => b.path.endsWith('/schedule')).at(-1)!.body!
  assert.deepEqual(Object.keys(body).sort(), [
    'paddingAfterSeconds',
    'paddingBeforeSeconds',
    'priority',
    'programmeId',
    'review',
  ])

  // A lost reply, then an explicit retry: the same recording, reported truthfully.
  ui.back()
  await ui.wait(() => ui.h1() === 'Your recordings.', 'recordings')
  ui.button('Live TV')
  await ui.wait(() => !!ui.find('Find a programme'))
  ui.button('Find a programme')
  await ui.wait(() => ui.h1() === 'Find a programme.')
  ui.setInput('Programme title', 'wild_life')
  ui.button('Search programmes')
  await ui.wait(() => ui.results().length === 1)
  ui.button(ui.results()[0])
  await ui.wait(() => !!ui.find('Record this airing'))
  ui.button('Record this airing')
  await ui.wait(() => ui.h1() === 'Record 100% Wild_Life \\ Docs?')
  ui.control.lose = (path, method) => {
    if (method !== 'POST' || !path.endsWith('/schedule')) return false
    ui.control.lose = null
    return true
  }
  ui.button('Confirm recording')
  await ui.wait(() => /Failed to fetch/.test(ui.message()), 'lost reply')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 2)
  assert.equal(ui.h1(), 'Record 100% Wild_Life \\ Docs?', 'no false success')
  ui.button('Confirm recording')
  await ui.wait(() => /already scheduled this recording/.test(ui.message()), 'truthful retry')
  assert.equal(ui.h1(), '100% Wild_Life \\ Docs')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 2)

  // A profile change on the server during confirmation: the reply never renders a stale page.
  ui.back()
  await ui.wait(() => ui.h1() === 'Your recordings.', 'recordings')
  ui.button('Live TV')
  await ui.wait(() => !!ui.find('Find a programme'))
  ui.button('Find a programme')
  await ui.wait(() => ui.h1() === 'Find a programme.')
  ui.setInput('Programme title', 'café')
  ui.button('Search programmes')
  await ui.wait(() => ui.results().length === 1)
  ui.button(ui.results()[0])
  await ui.wait(() => !!ui.find('Record this airing'))
  ui.button('Record this airing')
  await ui.wait(() => ui.h1() === 'Record Café Ünïcode?')
  const held = deferred()
  ui.control.hold = (path, method) =>
    method === 'POST' && path.endsWith('/schedule') ? held.promise : undefined
  ui.button('Confirm recording')
  await ui.settle()
  const tvDevice = f.store.one(
    'SELECT device_token FROM native_devices ORDER BY rowid DESC LIMIT 1',
  )!.device_token
  await selectProfile(f.store, tvDevice, f.child.id)
  ui.control.hold = null
  held.release()
  await ui.wait(() => ui.h1() === 'Who’s watching?', 'profile picker after the change')
  await ui.settle()
  assert.equal(ui.message(), '', 'the rejected reply did not write onto the new page')
  assert.equal(ui.find('Review again'), undefined)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 2)
  assert.equal(
    ui.control.requests.some((r) => /\/api\/tv\/(playback|stream|session)\//.test(r)),
    false,
  )
})
