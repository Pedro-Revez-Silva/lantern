// Samsung/Tizen recommendations and personal recommendation feedback, driven
// through the packaged TvApp over happy-dom, the production HTTP handler and
// real SQLite. Only the TV boundary is simulated: the DOM, the fetch
// transport and remote keys. Profiles, titles and the one file are synthetic
// native rows; nothing is decoded and no metadata, downloader or provider
// service is contacted. Failures compare only strings, IDs and small rows,
// never DOM nodes, windows, the app or the store.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Window } from 'happy-dom'
import { TvApp } from '../clients/tizen/main.ts'
import { nextSignal, parseSignal, recommendedTitles } from '../clients/tizen/recommendations.ts'
import { Store, id, digest } from '../src/server/store.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  active,
  attachAccount,
  createAccount,
  feed,
  profiles,
  selectProfile,
} from '../src/server/domain.ts'
import { saveRecommendationFeedback } from '../src/server/collections.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import type { Profile } from '../src/lib/types.ts'

const password = 'public-tv-recommendations-fixture'
const deferred = () => {
  let release!: () => void, reject!: (error: Error) => void
  const promise = new Promise<void>((done, fail) => {
    release = done
    reject = fail
  })
  return { promise, release, reject }
}

/**
 * Household (administrator owner), an unrestricted Viewer and a 12+ Child.
 * A file-backed 12+ drama film, a 12+ comedy series without files that
 * Viewer requested, an 18+ drama, an unclassified comedy and a 12+ drama
 * Viewer has partly watched. Viewer's list, favourite, progress, history,
 * request and collection rows, and the owner's own feedback, must not change.
 */
async function recommendationsFixture(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'tizen-recommendations-'))
  const store = new Store(join(root, 'lantern.db'), {
    demo: false,
    mediaRoot: root,
    playbackCacheRoot: join(root, 'cache'),
  })
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const account = await createAccount(store, 'recommendations-owner', password, 'Household')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const owner = profiles(store, device)[0]
  assert.ok(owner.isManager)
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('viewer',?,'Viewer','blue',NULL),('child',?,'Child','green',12)",
    account,
    account,
  )
  store.run(
    `INSERT INTO titles (id,name,kind,age_rating,year,genres) VALUES
      ('film','Film','movie',12,2026,'["Drama"]'),
      ('saga','Saga','series',12,2024,'["Comedy"]'),
      ('adult','Adult film','movie',18,2025,'["Drama"]'),
      ('unknown','Unknown film','movie',NULL,2023,'["Comedy"]'),
      ('watched','Watched film','movie',12,2022,'["Drama"]')`,
  )
  store.run(
    "INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES ('saga',1,'Season 1',1,1)",
  )
  store.run(
    "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('s1e1','saga',1,1,'One')",
  )
  // A real file inside the media root; feedback must never touch it.
  const file = join(root, 'synthetic-film.mp4')
  await writeFile(file, 'Synthetic recommendations file fixture')
  store.run(
    "INSERT INTO files (id,title_id,path,mime,duration,present) VALUES ('f-film','film',?,'video/mp4',1200,1)",
    file,
  )
  store.run("INSERT INTO watchlist VALUES ('viewer','saga')")
  store.run("INSERT INTO favorites VALUES ('viewer','adult')")
  store.run(
    "INSERT INTO progress (profile_id,item_id,title_id,position,duration) VALUES ('viewer','watched','watched',300,1200)",
  )
  store.run(
    "INSERT INTO viewing_sessions (id,profile_id,title_id,item_id,session_key,source,position,duration,completed) VALUES ('vs-1','viewer','watched','watched','key-vs-1','playback',300,1200,0)",
  )
  store.run("INSERT INTO interests (id,profile_id,title_id) VALUES ('i-saga','viewer','saga')")
  await selectProfile(store, device, owner.id)
  const profile = (name: string) => profiles(store, device).find((p) => p.id === name) as Profile
  // The owner's own feedback on the same title is another profile's and must survive.
  saveRecommendationFeedback(store, owner, 'film', 'hide')
  return { store, root, file, account, device, raw, owner, profile }
}
type Fixture = Awaited<ReturnType<typeof recommendationsFixture>>

/** Everything feedback must leave alone, as one comparable string. */
const untouched = (store: Store) =>
  JSON.stringify({
    // Fixed columns: unrelated lazy migrations may add columns during a run.
    titles: store.all('SELECT id,name,kind,year,age_rating,genres,poster FROM titles ORDER BY id'),
    files: store.all(
      'SELECT id,title_id,episode_id,path,mime,duration,present,source FROM files ORDER BY id',
    ),
    watchlist: store.all('SELECT * FROM watchlist ORDER BY profile_id,title_id'),
    favorites: store.all('SELECT * FROM favorites ORDER BY profile_id,title_id'),
    progress: store.all('SELECT * FROM progress ORDER BY profile_id,item_id'),
    sessions: store.all('SELECT * FROM viewing_sessions ORDER BY id'),
    interests: store.all('SELECT * FROM interests ORDER BY rowid'),
    collections: store.all('SELECT id,profile_id,name FROM collections ORDER BY id'),
    members: store.all('SELECT * FROM collection_titles ORDER BY collection_id,title_id'),
  })
/** One profile's stored feedback, as `title:signal` labels. */
const signals = (store: Store, profile: string) =>
  store
    .all(
      'SELECT title_id,signal FROM recommendation_feedback WHERE profile_id=? ORDER BY title_id',
      profile,
    )
    .map((row) => `${row.title_id}:${row.signal}`)
const suggested = (f: Fixture, profile: string) =>
  feed(f.store, f.profile(profile)).recommended.map((title) => title.id)

/** Mounts the packaged TV client over happy-dom and the real HTTP handler, pairs, then chooses a profile. */
async function tvHarness(t: TestContext, f: Fixture, profileName = 'Viewer') {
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
  const doc = win.document
  // happy-dom has no layout: give focusable controls a simple vertical layout
  // in document order so the production remote focus navigation runs.
  const focusables = 'button,a[href],input,select,textarea'
  Object.defineProperty(win.HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: HTMLElement) {
      const index = Array.from(doc.querySelectorAll(focusables)).indexOf(this as never)
      const top = index < 0 ? 0 : index * 100
      return { left: 0, top, width: index < 0 ? 0 : 400, height: 80, right: 400, bottom: top + 80 }
    },
  })
  Object.defineProperty(win.HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value() {},
  })
  const control = {
    /** Awaited before the server sees the request; a rejection is a network failure. */
    hold: null as null | ((path: string, method: string) => Promise<void> | undefined),
    /** Awaited after the server answered, before the TV sees the reply. */
    after: null as null | ((path: string, method: string) => Promise<void> | undefined),
    /** Replaces the server's reply after it handled the request (an unreadable body). */
    replace: null as null | ((path: string, method: string) => Response | undefined),
    sent: [] as {
      method: string
      path: string
      pathname: string
      profile: string | null
      body: Record<string, unknown> | null
      status?: number
    }[],
  }
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'http://lantern.local', 'TV client must only call Lantern')
    const method = init?.method ?? 'GET'
    const headers = new Headers(init?.headers)
    const entry: (typeof control.sent)[number] = {
      method,
      path: url.pathname + url.search,
      pathname: url.pathname,
      profile: headers.get('X-Lantern-Profile'),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    }
    control.sent.push(entry)
    await control.hold?.(url.pathname, method)
    headers.set('Origin', 'null')
    const response = await handleRequest(f.store, new Request(String(input), { ...init, headers }))
    entry.status = response.status
    await control.after?.(url.pathname, method)
    return control.replace?.(url.pathname, method) ?? response
  }
  const app = new TvApp('http://lantern.local')
  t.after(async () => {
    control.hold = null
    control.after = null
    control.replace = null
    await app.dispose()
    await win.happyDOM.abort()
    for (const name of ['window', 'document'] as const) {
      if (saved[name]) Object.defineProperty(globalThis, name, saved[name]!)
      else Reflect.deleteProperty(globalThis, name)
    }
    globalThis.fetch = saved.fetch
  })
  const text = () => doc.body.textContent ?? ''
  const h1 = () => doc.querySelector('h1')?.textContent ?? ''
  const message = () => doc.getElementById('message')?.textContent ?? ''
  const all = () => Array.from(doc.querySelectorAll('button')) as unknown as HTMLButtonElement[]
  const buttons = () => all().map((b) => b.textContent ?? '')
  const wait = async (check: () => boolean, what = 'expected state') => {
    const end = Date.now() + 10000
    while (!check()) {
      if (Date.now() > end) assert.fail(`TV recommendations view did not reach ${what}: ${text()}`)
      await new Promise((done) => setTimeout(done, 10))
    }
  }
  const find = (label: string | RegExp) =>
    all().find((b) =>
      typeof label === 'string' ? b.textContent === label : label.test(b.textContent ?? ''),
    )
  const get = (label: string | RegExp) => {
    const found = find(label)
    assert.ok(found, `Missing TV button: ${label} in ${buttons().join(' | ')}`)
    return found
  }
  const button = (label: string | RegExp) => get(label).click()
  const key = (keyCode: number) => doc.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode }))
  const down = () => key(40)
  const back = () => key(10009)
  const focused = () => (doc.activeElement as unknown as HTMLElement | null) ?? null
  const focusedText = () => focused()?.textContent ?? ''
  /** Remote OK on the focused control. */
  const ok = () => focused()!.click()
  const downTo = (label: RegExp, limit = 80) => {
    for (let i = 0; i < limit && !label.test(focusedText()); i++) down()
    assert.match(focusedText(), label)
  }
  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise((done) => setTimeout(done, 10))
  }
  /** A direct activation that bypasses the disabled attribute, like a repeated remote press. */
  const press = (b: HTMLButtonElement) => b.onclick?.(new win.MouseEvent('click') as never)
  const requests = (pathname: string, method = 'GET') =>
    control.sent.filter((r) => r.method === method && r.pathname === `/api/${pathname}`)
  const feedbackWrites = () =>
    control.sent.filter((r) => r.method === 'POST' && r.pathname.startsWith('/api/recommendations'))
  /** Writes other than pairing and choosing a profile. */
  const writes = () =>
    control.sent.filter(
      (r) =>
        r.method !== 'GET' &&
        r.pathname !== '/api/tv-pairing' &&
        !r.pathname.startsWith('/api/profiles/'),
    )
  const chooseProfile = async (name: string) => {
    await wait(() => h1() === 'Who’s watching?', 'profile picker')
    button(name)
    await wait(() => h1() === 'Your library.' && !!find('Recommendations'), 'library')
  }
  const switchProfile = async (name: string) => {
    button(/^Switch profile · /)
    await chooseProfile(name)
  }
  const cards = () =>
    Array.from(doc.querySelectorAll('.card strong')).map((node) => node.textContent ?? '')
  const reasons = () =>
    Array.from(doc.querySelectorAll('.card')).map(
      (card) =>
        `${card.querySelector('strong')?.textContent}: ${card.querySelector('.reason')?.textContent ?? '-'}`,
    )
  /** Menu → Recommendations, waiting for the loaded page. */
  const openRecommendations = async () => {
    button('Recommendations')
    await wait(
      () => h1() === 'Recommendations.' && !!find('Reload recommendations'),
      'recommendations',
    )
  }
  /** Opens a title card from the library and waits for its details. */
  const openTitle = async (name: string) => {
    if (h1() !== 'Your library.') {
      button('Library')
      await wait(() => h1() === 'Your library.', 'library')
    }
    await wait(() => !!doc.querySelector('.grid .card'), 'library titles')
    const card = (Array.from(doc.querySelectorAll('.card')) as unknown as HTMLElement[]).find(
      (c) => c.querySelector('strong')?.textContent === name,
    )
    assert.ok(card, `Missing library card ${name}`)
    card.click()
    await wait(() => h1() === name && !!find('Recommendation feedback'), `${name} details`)
  }
  /** Title details → Recommendation feedback, waiting until the choices are usable. */
  const openFeedback = async (name: string) => {
    button('Recommendation feedback')
    await wait(
      () => h1() === `Recommendation feedback for ${name}` && !!find('Back to title details'),
      'feedback page',
    )
  }
  const choice = (label: string) => get(new RegExp(`^${label}( · |$)`))
  const current = () => doc.querySelector('[role="status"]')?.textContent ?? ''
  await app.start()
  await approvePairing(
    f.store,
    f.device,
    active(f.store, f.device),
    f.store.one('SELECT code FROM tv_pairing')!.code,
    password,
  )
  await chooseProfile(profileName)
  return {
    app,
    control,
    doc,
    text,
    h1,
    message,
    buttons,
    wait,
    find,
    get,
    button,
    down,
    back,
    focused,
    focusedText,
    ok,
    downTo,
    settle,
    press,
    requests,
    feedbackWrites,
    writes,
    chooseProfile,
    switchProfile,
    cards,
    reasons,
    openRecommendations,
    openTitle,
    openFeedback,
    choice,
    current,
  }
}

test('feedback helpers never read a missing or malformed reply as “no feedback”', () => {
  assert.equal(parseSignal({ signal: null }), null)
  assert.equal(parseSignal({ signal: 'hide' }), 'hide')
  assert.equal(parseSignal({}), undefined)
  assert.equal(parseSignal(null), undefined)
  assert.equal(parseSignal({ signal: 'love' }), undefined)
  assert.equal(nextSignal('like', 'like'), null, 'the selected choice clears, as on the web')
  assert.equal(nextSignal('like', 'hide'), 'hide')
  assert.equal(nextSignal(null, 'dislike'), 'dislike')
  assert.equal(recommendedTitles({}), null)
  assert.deepEqual(
    recommendedTitles({ recommended: [{ id: 'a' }, null, { id: '' }] })?.map((t) => t.id),
    ['a'],
  )
})

test('Samsung Recommendations shows the server’s suggestions and reasons, read-only, per profile and age limit', async (t) => {
  const f = await recommendationsFixture(t)
  const before = untouched(f.store),
    feedbackBefore = signals(f.store, f.owner.id)
  const ui = await tvHarness(t, f)
  // Loading state, then a failed load with Retry and Back that writes nothing.
  const gate = deferred()
  ui.control.hold = (path) => (path === '/api/feed' ? gate.promise : undefined)
  ui.button('Recommendations')
  await ui.wait(() => /Loading recommendations…/.test(ui.text()), 'loading')
  assert.equal(ui.cards().length, 0)
  gate.reject(new Error('Network unavailable.'))
  await ui.wait(() => !!ui.find('Retry'), 'load failure')
  assert.equal(ui.message(), 'Network unavailable.')
  assert.match(ui.text(), /Lantern could not load recommendations\./)
  assert.equal(ui.focusedText(), 'Retry')
  assert.equal(ui.cards().length, 0, 'a failed load shows no suggestions')
  ui.control.hold = null
  ui.ok()
  await ui.wait(() => !!ui.find('Reload recommendations'), 'retried load')
  assert.equal(ui.message(), '')
  const load = ui.requests('feed').at(-1)!
  assert.equal(load.profile, 'viewer')
  assert.equal(load.status, 200)

  // Server order, reasons and age filtering, exactly as the feed computed them.
  const expected = feed(f.store, f.profile('viewer')).recommended
  assert.deepEqual(expected.map((title) => title.id).sort(), ['adult', 'film', 'saga', 'unknown'])
  assert.deepEqual(
    ui.cards(),
    expected.map((title) => title.name),
    'server order',
  )
  assert.deepEqual(
    ui.reasons(),
    expected.map((title) => `${title.name}: ${title.reason}`),
  )
  assert.ok(ui.reasons().includes('Film: More drama for you'))
  assert.ok(ui.reasons().includes('Saga: On your request list'))
  assert.ok(!ui.cards().includes('Watched film'), 'the server leaves out started titles')
  assert.match(ui.text(), /Lantern shows up to 10, in its own order\./)
  assert.match(ui.focusedText(), /^Film/, 'the first suggestion has focus')
  // A card opens the ordinary details; Back follows the existing Library behaviour.
  ui.ok()
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Recommendation feedback'), 'details')
  assert.ok(ui.find('Play'), 'the real file is playable')
  ui.back()
  await ui.wait(() => ui.h1() === 'Your library.', 'library')
  assert.equal(ui.writes().length, 0, 'browsing wrote nothing')

  // The Child sees only titles classified within 12.
  await ui.switchProfile('Child')
  await ui.openRecommendations()
  assert.equal(ui.requests('feed').at(-1)!.profile, 'child')
  // Viewer's progress, request and favourite are not the Child's.
  assert.deepEqual(suggested(f, 'child'), ['film', 'saga', 'watched'])
  assert.deepEqual(ui.cards(), ['Film', 'Saga', 'Watched film'])
  assert.deepEqual(ui.reasons(), [
    'Film: Something to discover',
    'Saga: Something to discover',
    'Watched film: Something to discover',
  ])
  assert.equal(ui.writes().length, 0)
  assert.equal(untouched(f.store), before)
  assert.deepEqual(signals(f.store, f.owner.id), feedbackBefore)
  assert.deepEqual(signals(f.store, 'viewer'), [])
})

test('Samsung feedback on a film and a fileless series toggles, resets and shapes only this profile’s suggestions', async (t) => {
  const f = await recommendationsFixture(t)
  const before = untouched(f.store)
  const ui = await tvHarness(t, f)
  await ui.openTitle('Film')
  await ui.openFeedback('Film')
  const load = ui.requests('recommendations/film/feedback').at(-1)!
  assert.equal(load.profile, 'viewer')
  assert.match(ui.current(), /No recommendation feedback is saved for this title\./)
  assert.match(ui.text(), /For Viewer only\./)
  assert.match(ui.text(), /Hiding does not remove Film from your library or search/)
  assert.match(
    ui.text(),
    /never changes your list, favourites, watched state, resume points or requests/,
  )
  assert.equal(ui.focusedText(), 'Like', 'the first choice has focus')
  assert.ok(!ui.find('Reset feedback'), 'nothing to reset yet')
  for (const label of ['Like', 'Less like this', 'Hide from recommendations'])
    assert.equal(ui.choice(label).getAttribute('aria-pressed'), 'false')

  // Like: the server's answer selects it and Reset appears.
  ui.ok()
  await ui.wait(() => ui.focusedText() === 'Like · Selected', 'liked')
  assert.deepEqual(ui.feedbackWrites().at(-1)!.body, { signal: 'like' })
  assert.equal(ui.feedbackWrites().at(-1)!.profile, 'viewer')
  assert.equal(ui.choice('Like').getAttribute('aria-pressed'), 'true')
  assert.match(ui.text(), /Saved for Viewer: Like\./)
  assert.ok(ui.find('Reset feedback'))
  assert.deepEqual(signals(f.store, 'viewer'), ['film:like'])
  // Choosing the selected option again clears it, as on the web.
  ui.ok()
  await ui.wait(() => ui.focusedText() === 'Like', 'cleared')
  assert.deepEqual(ui.feedbackWrites().at(-1)!.body, { signal: null })
  assert.deepEqual(signals(f.store, 'viewer'), [])
  assert.ok(!ui.find('Reset feedback'))
  assert.match(ui.text(), /Feedback reset for Viewer\./)

  // Like again, then check the suggestions page uses it.
  ui.ok()
  await ui.wait(() => ui.focusedText() === 'Like · Selected', 'liked again')
  ui.back()
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Recommendation feedback'), 'details')
  await ui.wait(() => !!ui.find('Back to library'))
  ui.button('Back to library')
  await ui.wait(() => ui.h1() === 'Your library.' && !!ui.find('Recommendations'))
  await ui.openRecommendations()
  assert.ok(ui.reasons().includes('Film: Because you liked this title'))

  // Less like this, from the suggestion itself: Film leaves the suggestions only.
  ui.get(/^Film/).click()
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Recommendation feedback'))
  await ui.openFeedback('Film')
  assert.equal(ui.focusedText(), 'Like · Selected', 'the saved choice has focus')
  ui.downTo(/^Less like this$/)
  ui.ok()
  await ui.wait(() => ui.focusedText() === 'Less like this · Selected', 'disliked')
  assert.equal(ui.choice('Like').getAttribute('aria-pressed'), 'false')
  assert.deepEqual(signals(f.store, 'viewer'), ['film:dislike'])
  assert.ok(!suggested(f, 'viewer').includes('film'))
  // Reset: the focused Reset disappears, so focus moves to the first choice.
  ui.downTo(/^Reset feedback$/)
  ui.ok()
  await ui.wait(() => /Feedback reset for Viewer\./.test(ui.text()), 'reset')
  assert.ok(!ui.find(/^Reset feedback/), 'Reset leaves with the cleared feedback')
  assert.equal(ui.focusedText(), 'Like', 'focus moved to a remaining choice')
  assert.deepEqual(ui.feedbackWrites().at(-1)!.body, { signal: null })
  assert.deepEqual(signals(f.store, 'viewer'), [])
  // Hide: removed from suggestions, still in the library and still playable.
  ui.button('Hide from recommendations')
  await ui.wait(() => !!ui.find('Hide from recommendations · Selected'), 'hidden')
  assert.deepEqual(signals(f.store, 'viewer'), ['film:hide'])
  ui.button('Back to title details')
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Play'), 'details still playable')
  ui.button('Back to library')
  await ui.wait(() => ui.h1() === 'Your library.' && ui.cards().includes('Film'), 'library')
  await ui.openRecommendations()
  assert.ok(!ui.cards().includes('Film'), 'a hidden title is not suggested')

  // A series without files offers feedback too.
  ui.button('Library')
  await ui.wait(() => ui.h1() === 'Your library.')
  await ui.openTitle('Saga')
  assert.ok(!ui.find('Play'), 'nothing playable for Saga')
  await ui.openFeedback('Saga')
  ui.button('Hide from recommendations')
  await ui.wait(() => !!ui.find('Hide from recommendations · Selected'), 'series hidden')
  assert.equal(ui.feedbackWrites().at(-1)!.path, '/api/recommendations/saga/feedback')
  assert.deepEqual(signals(f.store, 'viewer'), ['film:hide', 'saga:hide'])
  assert.deepEqual(suggested(f, 'viewer'), ['adult', 'unknown'])
  // Hidden titles stay in the Library and its search.
  ui.button('Back to title details')
  await ui.wait(() => ui.h1() === 'Saga' && !!ui.find('Back to library'))
  ui.button('Back to library')
  await ui.wait(() => ui.h1() === 'Your library.' && ui.cards().length > 0, 'library')
  assert.ok(['Film', 'Saga'].every((name) => ui.cards().includes(name)))
  const search = ui.doc.querySelector(
    'input[aria-label="Search library"]',
  ) as unknown as HTMLInputElement
  search.focus()
  search.value = 'sa'
  search.setSelectionRange(2, 2)
  search.dispatchEvent(new ui.doc.defaultView!.Event('input', { bubbles: true }) as never)
  ui.button('Search')
  await ui.wait(() => ui.cards().join() === 'Saga', 'search result')
  // Other profiles keep their own feedback and suggestions.
  assert.deepEqual(signals(f.store, f.owner.id), ['film:hide'])
  assert.deepEqual(signals(f.store, 'child'), [])
  assert.ok(suggested(f, 'child').includes('film'))
  assert.equal(
    untouched(f.store),
    before,
    'list, favourites, progress, history, requests unchanged',
  )
})

test('Samsung feedback is own-profile only, follows the current age limit and keeps the confirmed state on refusal', async (t) => {
  const f = await recommendationsFixture(t)
  saveRecommendationFeedback(f.store, f.profile('viewer'), 'film', 'like')
  const before = untouched(f.store)
  const ui = await tvHarness(t, f, 'Child')
  await ui.openTitle('Film')
  await ui.openFeedback('Film')
  assert.equal(ui.requests('recommendations/film/feedback').at(-1)!.profile, 'child')
  assert.match(ui.current(), /No recommendation feedback is saved/, 'Viewer’s like is not Child’s')
  ui.button('Less like this')
  await ui.wait(() => !!ui.find('Less like this · Selected'))
  assert.deepEqual(signals(f.store, 'child'), ['film:dislike'])
  assert.deepEqual(signals(f.store, 'viewer'), ['film:like'])

  // The title is reclassified above Child's limit while the page is open: refused.
  f.store.run("UPDATE titles SET age_rating=18 WHERE id='film'")
  const hide = ui.choice('Hide from recommendations')
  hide.focus()
  ui.ok()
  await ui.wait(() => !!ui.message(), 'refusal')
  assert.equal(ui.message(), 'This title is not available for this profile.')
  assert.equal(ui.feedbackWrites().at(-1)!.status, 404)
  assert.equal(ui.choice('Less like this').textContent, 'Less like this · Selected')
  assert.equal(ui.choice('Less like this').getAttribute('aria-pressed'), 'true')
  assert.equal(hide.getAttribute('aria-pressed'), 'false')
  assert.ok(ui.focused() === hide, 'focus stays on the refused choice')
  assert.equal(hide.disabled, false, 'a definite refusal can be retried')
  assert.match(ui.text(), /Your feedback was not changed\./)
  assert.ok(!ui.find(/^Retry /), 'a definite refusal is not an unknown outcome')
  assert.deepEqual(signals(f.store, 'child'), ['film:dislike'])
  // Reloading is refused too and never reads as "no feedback".
  ui.button('Reload feedback')
  await ui.wait(() => /could not be reloaded/.test(ui.text()), 'refused reload')
  assert.equal(ui.choice('Less like this').textContent, 'Less like this · Selected')
  f.store.run("UPDATE titles SET age_rating=12 WHERE id='film'")
  ui.ok()
  await ui.wait(() => /Reloaded for Child\./.test(ui.text()), 'reload')
  assert.match(ui.current(), /Current feedback: Less like this\./)
  // Unclassified and 18+ titles are not offered to the Child, and the server refuses them.
  ui.button('Back to title details')
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Back to library'))
  ui.button('Back to library')
  await ui.wait(() => ui.h1() === 'Your library.' && ui.cards().length > 0, 'library')
  assert.deepEqual(ui.cards().sort(), ['Film', 'Saga', 'Watched film'])
  for (const title of ['unknown', 'adult'])
    assert.throws(
      () => saveRecommendationFeedback(f.store, f.profile('child'), title, 'like'),
      /not available for this profile/,
    )
  assert.deepEqual(signals(f.store, 'child'), ['film:dislike'])
  assert.equal(untouched(f.store), before)
})

test('Samsung feedback load failures offer Retry with no choices and no write; unreadable replies are not neutral', async (t) => {
  const f = await recommendationsFixture(t)
  saveRecommendationFeedback(f.store, f.profile('viewer'), 'film', 'like')
  const ui = await tvHarness(t, f)
  await ui.openTitle('Film')
  ui.control.hold = (path, method) =>
    path === '/api/recommendations/film/feedback' && method === 'GET'
      ? Promise.reject(new Error('Network unavailable.'))
      : undefined
  ui.button('Recommendation feedback')
  await ui.wait(() => !!ui.find('Retry'), 'failed load')
  assert.match(ui.text(), /Lantern could not load your recommendation feedback\./)
  assert.equal(ui.focusedText(), 'Retry')
  assert.ok(!ui.find(/^Like/) && !ui.find(/^Reset/), 'no choices before the state is known')
  // An unreadable 200 is not read as "no feedback" either.
  ui.control.hold = null
  ui.control.replace = (path, method) =>
    path === '/api/recommendations/film/feedback' && method === 'GET'
      ? new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
      : undefined
  ui.ok()
  await ui.wait(() => /could not read your recommendation feedback/.test(ui.text()), 'unreadable')
  assert.ok(!ui.find(/^Like/))
  ui.control.replace = null
  ui.button('Retry')
  await ui.wait(() => !!ui.find('Like · Selected'), 'loaded')
  assert.equal(ui.focusedText(), 'Like · Selected')
  assert.equal(ui.feedbackWrites().length, 0, 'loading never writes')
  ui.button('Back to title details')
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Recommendation feedback'))
})

test('Samsung feedback sends one write per repeated press while saving', async (t) => {
  const f = await recommendationsFixture(t)
  const ui = await tvHarness(t, f)
  await ui.openTitle('Film')
  await ui.openFeedback('Film')
  const gate = deferred()
  ui.control.hold = (path, method) => (method === 'POST' ? gate.promise : undefined)
  const like = ui.choice('Like')
  ui.ok()
  await ui.settle()
  assert.equal(like.textContent, 'Like · Saving…')
  assert.equal(like.getAttribute('aria-busy'), 'true')
  assert.equal(like.getAttribute('aria-pressed'), 'false', 'nothing is claimed before the answer')
  assert.equal(ui.choice('Less like this').disabled, true)
  assert.equal(ui.get('Reload feedback').disabled, true)
  ui.press(like)
  ui.press(ui.choice('Less like this'))
  ui.press(ui.get('Reload feedback'))
  await ui.settle()
  assert.equal(ui.feedbackWrites().length, 1)
  assert.equal(ui.requests('recommendations/film/feedback').length, 1, 'no reload while saving')
  ui.control.hold = null
  gate.release()
  await ui.wait(() => like.textContent === 'Like · Selected', 'saved')
  assert.ok(ui.focused() === like)
  assert.deepEqual(signals(f.store, 'viewer'), ['film:like'])
})

test('Samsung feedback keeps an unknown outcome after a lost response and resolves it only by exact retry or reload', async (t) => {
  const f = await recommendationsFixture(t)
  const before = untouched(f.store)
  const ui = await tvHarness(t, f)
  await ui.openTitle('Film')
  await ui.openFeedback('Film')
  const loseResponse = () => {
    ui.control.after = (path, method) =>
      method === 'POST' && path === '/api/recommendations/film/feedback'
        ? Promise.reject(new Error('Response lost after saving.'))
        : undefined
  }
  loseResponse()
  ui.button('Hide from recommendations')
  await ui.wait(() => !!ui.message(), 'lost response')
  assert.deepEqual(signals(f.store, 'viewer'), ['film:hide'], 'the real handler saved it')
  assert.match(ui.current(), /could not confirm whether Hide from recommendations was saved/)
  assert.match(ui.current(), /Last confirmed: No feedback\./)
  assert.doesNotMatch(ui.text(), /not changed/)
  assert.equal(ui.focusedText(), 'Retry Hide from recommendations')
  for (const label of ['Like', 'Less like this', 'Hide from recommendations'])
    assert.equal(ui.choice(label).disabled, true, `${label} waits until the state is known`)
  assert.equal(ui.choice('Hide from recommendations').getAttribute('aria-pressed'), 'mixed')
  assert.ok(!ui.find('Reset feedback'))

  // A definite refusal of the retry does not resolve the earlier unknown outcome.
  ui.control.after = null
  f.store.run("UPDATE profiles SET age_limit=12 WHERE id='viewer'")
  f.store.run("UPDATE titles SET age_rating=NULL WHERE id='film'")
  ui.ok()
  await ui.wait(() => /was refused/.test(ui.text()), 'refused retry')
  assert.equal(ui.feedbackWrites().at(-1)!.status, 404)
  assert.match(ui.current(), /could not confirm whether Hide from recommendations was saved/)
  assert.equal(ui.choice('Like').disabled, true)
  assert.equal(ui.focusedText(), 'Retry Hide from recommendations')
  f.store.run("UPDATE profiles SET age_limit=NULL WHERE id='viewer'")
  f.store.run("UPDATE titles SET age_rating=12 WHERE id='film'")
  // The exact pending signal again, idempotently.
  ui.ok()
  await ui.wait(() => !!ui.find('Hide from recommendations · Selected'), 'retry saved')
  assert.deepEqual(
    ui.feedbackWrites().map((w) => w.body?.signal),
    ['hide', 'hide', 'hide'],
  )
  assert.ok(!ui.find(/^Retry /))
  assert.equal(ui.focusedText(), 'Hide from recommendations · Selected')
  assert.equal(ui.choice('Like').disabled, false)
  assert.deepEqual(signals(f.store, 'viewer'), ['film:hide'])

  // A lost reset, then a 5xx-free unreadable success: both unknown; Reload resolves.
  loseResponse()
  ui.downTo(/^Reset feedback$/)
  ui.ok()
  await ui.wait(() => !!ui.find('Retry Reset feedback'), 'lost reset')
  assert.deepEqual(signals(f.store, 'viewer'), [], 'the real handler cleared it')
  assert.match(ui.current(), /Last confirmed: Hide from recommendations\./)
  assert.equal(ui.focusedText(), 'Retry Reset feedback')
  ui.control.after = null
  ui.control.hold = (path, method) =>
    path === '/api/recommendations/film/feedback' && method === 'GET'
      ? Promise.reject(new Error('Network unavailable.'))
      : undefined
  ui.button('Reload feedback')
  await ui.wait(() => /could not be reloaded, so the earlier choice/.test(ui.text()))
  assert.ok(ui.find('Retry Reset feedback'), 'a failed reload keeps the outcome unknown')
  ui.control.hold = null
  ui.button('Reload feedback')
  await ui.wait(() => /Reloaded for Viewer\./.test(ui.text()), 'reloaded')
  assert.match(ui.current(), /No recommendation feedback is saved/)
  assert.ok(!ui.find(/^Retry /) && !ui.find('Reset feedback'))
  assert.equal(ui.choice('Like').disabled, false)
  assert.equal(ui.focusedText(), 'Reload feedback')
  // An unreadable success after a real save is unknown, not a claimed selection.
  ui.control.replace = (path, method) =>
    method === 'POST' && path === '/api/recommendations/film/feedback'
      ? new Response('not json', { status: 200 })
      : undefined
  ui.button('Like')
  await ui.wait(() => !!ui.find('Retry Like'), 'unreadable save')
  assert.deepEqual(signals(f.store, 'viewer'), ['film:like'])
  assert.equal(ui.choice('Like').getAttribute('aria-pressed'), 'mixed')
  ui.control.replace = null
  ui.button('Retry Like')
  await ui.wait(() => !!ui.find('Like · Selected'))
  assert.deepEqual(
    ui
      .feedbackWrites()
      .slice(3)
      .map((w) => w.body?.signal),
    [null, 'like', 'like'],
  )
  assert.deepEqual(signals(f.store, 'viewer'), ['film:like'])
  assert.deepEqual(signals(f.store, f.owner.id), ['film:hide'])
  assert.equal(untouched(f.store), before, 'nothing else changed')
})

test('Samsung discards delayed recommendation and feedback loads, saves and failures after Back or a profile switch', async (t) => {
  const f = await recommendationsFixture(t)
  const ui = await tvHarness(t, f)

  // 1. A suggestions load held across Back and a profile switch never reaches the Child.
  let gate = deferred()
  ui.control.hold = (path) => (path === '/api/feed' ? gate.promise : undefined)
  ui.button('Recommendations')
  await ui.wait(() => /Loading recommendations…/.test(ui.text()))
  ui.back()
  await ui.wait(() => ui.h1() === 'Your library.')
  ui.control.hold = null
  await ui.switchProfile('Child')
  gate.release()
  await ui.settle()
  assert.equal(ui.h1(), 'Your library.')
  assert.equal(ui.message(), '', 'the old page’s refusal is discarded')
  assert.ok(!ui.find('Reload recommendations'))
  assert.ok(!ui.text().includes('Adult film'), 'Viewer’s suggestions never reach the Child')
  const held = ui.requests('feed')[0]
  assert.equal(held.profile, 'viewer')
  assert.equal(held.status, 409, 'the held load carried Viewer and was refused after the switch')

  // 2. A feedback load that succeeds after Back does not open the page.
  await ui.switchProfile('Viewer')
  await ui.openTitle('Film')
  gate = deferred()
  ui.control.after = (path, method) =>
    path === '/api/recommendations/film/feedback' && method === 'GET' ? gate.promise : undefined
  ui.button('Recommendation feedback')
  await ui.wait(() => /Loading your recommendation feedback…/.test(ui.text()))
  ui.back()
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Recommendation feedback'))
  ui.control.after = null
  let focus = ui.focused()
  gate.release()
  await ui.settle()
  assert.equal(ui.h1(), 'Film')
  assert.ok(!ui.find(/^Like/))
  assert.ok(ui.focused() === focus, 'focus stays on the details page')

  // 3. A save the server applied, answered after Back, does not take over the page.
  await ui.openFeedback('Film')
  gate = deferred()
  ui.control.after = (path, method) => (method === 'POST' ? gate.promise : undefined)
  ui.button('Like')
  await ui.wait(() => ui.feedbackWrites().at(-1)?.status === 200, 'server saved')
  ui.back()
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Recommendation feedback'))
  ui.control.after = null
  focus = ui.focused()
  gate.release()
  await ui.settle()
  assert.equal(ui.h1(), 'Film', 'the late success is not shown on another page')
  assert.ok(ui.focused() === focus && !!focus?.isConnected, 'focus stays on the details page')
  assert.equal(ui.message(), '')
  assert.deepEqual(
    signals(f.store, 'viewer'),
    ['film:like'],
    'the original profile’s action stands',
  )

  // 4. A save failure that arrives after a profile switch is discarded.
  await ui.openFeedback('Film')
  gate = deferred()
  ui.control.hold = (path, method) => (method === 'POST' ? gate.promise : undefined)
  ui.button('Like · Selected')
  await ui.settle()
  ui.back()
  await ui.wait(() => ui.h1() === 'Film')
  ui.button('Back to library')
  await ui.wait(() => ui.h1() === 'Your library.')
  ui.control.hold = null
  await ui.switchProfile('Child')
  gate.reject(new Error('Network unavailable.'))
  await ui.settle()
  assert.equal(ui.message(), '')
  assert.equal(ui.h1(), 'Your library.')
  assert.deepEqual(signals(f.store, 'viewer'), ['film:like'])
  assert.deepEqual(signals(f.store, 'child'), [])

  // 5. A Viewer save released after switching to Child is refused for Viewer and never shown to Child.
  await ui.switchProfile('Viewer')
  await ui.openTitle('Film')
  await ui.openFeedback('Film')
  gate = deferred()
  ui.control.hold = (path, method) => (method === 'POST' ? gate.promise : undefined)
  ui.button('Hide from recommendations')
  await ui.settle()
  ui.back()
  await ui.wait(() => ui.h1() === 'Film')
  ui.button('Back to library')
  await ui.wait(() => ui.h1() === 'Your library.')
  ui.control.hold = null
  await ui.switchProfile('Child')
  gate.release()
  await ui.settle()
  assert.equal(ui.feedbackWrites().at(-1)!.profile, 'viewer')
  assert.equal(ui.feedbackWrites().at(-1)!.status, 409)
  assert.equal(ui.message(), '')
  assert.equal(ui.h1(), 'Your library.')
  assert.deepEqual(signals(f.store, 'viewer'), ['film:like'])
  assert.deepEqual(signals(f.store, 'child'), [])
  for (const sent of ui.control.sent.filter(
    (r) => r.pathname === '/api/feed' || r.pathname.startsWith('/api/recommendations'),
  ))
    assert.ok(sent.profile, `${sent.path} carries a profile`)
})
