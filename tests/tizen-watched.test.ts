// Samsung/Tizen manual watched/unwatched controls and the watched route's
// boundary guards, driven through the packaged TvApp over happy-dom, the
// production HTTP handler and real SQLite. Only the TV boundary is simulated:
// the DOM, the fetch transport and remote keys. Profiles, titles, episodes and
// the two files are synthetic native rows; nothing is decoded, no playback or
// real viewing is claimed and no metadata, downloader or provider service is
// contacted. Failures compare only strings, IDs and small rows, never DOM
// nodes, windows, the app or the store.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Window } from 'happy-dom'
import { TvApp } from '../clients/tizen/main.ts'
import {
  episodeLabel,
  fullSeriesScope,
  itemStatus,
  sameReview,
  type WatchedIntent,
} from '../clients/tizen/watched.ts'
import { Store, id, digest } from '../src/server/store.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  active,
  attachAccount,
  createAccount,
  profiles,
  selectProfile,
  setWatched,
  titleDto,
  titleRow,
} from '../src/server/domain.ts'
import { saveRecommendationFeedback } from '../src/server/collections.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import type { Profile, Title } from '../src/lib/types.ts'

const password = 'public-tv-watched-fixture'
const deferred = () => {
  let release!: () => void, reject!: (error: Error) => void
  const promise = new Promise<void>((done, fail) => {
    release = done
    reject = fail
  })
  return { promise, release, reject }
}

/**
 * Household (administrator owner), an unrestricted Viewer and another
 * profile, Other. A file-backed 12+ Film Viewer is part way through by
 * playback (Other finished it), a 12+ Archive film with no file, a 12+ Saga
 * series with a loaded Specials season (one episode, no file) and a loaded
 * Season 1 (s1e1 with a file Viewer is part way through, s1e2 without a
 * file), and a 12+ Partial series whose Season 2 details are not loaded.
 * Viewer's list, favourite, collection, feedback and request rows, every
 * playback row and Other's state must never change.
 */
async function watchedFixture(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'tizen-watched-'))
  const store = new Store(join(root, 'lantern.db'), {
    demo: false,
    mediaRoot: root,
    playbackCacheRoot: join(root, 'cache'),
  })
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const account = await createAccount(store, 'watched-owner', password, 'Household')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const owner = profiles(store, device)[0]
  assert.ok(owner.isManager)
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('viewer',?,'Viewer','blue',NULL),('other',?,'Other','green',NULL)",
    account,
    account,
  )
  store.run(
    `INSERT INTO titles (id,name,kind,age_rating,year,duration) VALUES
      ('film','Film','movie',12,2026,1200),
      ('archive','Archive','movie',12,2020,3000),
      ('saga','Saga','series',12,2024,0),
      ('partial','Partial','series',12,2023,0)`,
  )
  store.run(
    `INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES
      ('saga',0,'Specials',1,1),('saga',1,'Season 1',2,1),
      ('partial',1,'Season 1',1,1),('partial',2,'Season 2',2,0)`,
  )
  store.run(
    `INSERT INTO episodes (id,title_id,season,number,name) VALUES
      ('sp1','saga',0,1,'Behind the scenes'),('s1e1','saga',1,1,'One'),('s1e2','saga',1,2,'Two'),
      ('p1e1','partial',1,1,'Pilot')`,
  )
  // Real files inside the media root; watched changes must never touch them.
  const filmFile = join(root, 'synthetic-film.mp4'),
    episodeFile = join(root, 'synthetic-episode.mp4')
  await writeFile(filmFile, 'Synthetic watched film fixture')
  await writeFile(episodeFile, 'Synthetic watched episode fixture')
  store.run(
    "INSERT INTO files (id,title_id,episode_id,path,mime,duration,present) VALUES ('f-film','film',NULL,?,'video/mp4',1200,1),('f-s1e1','saga','s1e1',?,'video/mp4',1500,1)",
    filmFile,
    episodeFile,
  )
  store.run(
    `INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed,activity_order) VALUES
      ('viewer','film','film',400,1200,0,1),('viewer','s1e1','saga',300,1500,0,2),
      ('other','film','film',1200,1200,1,3)`,
  )
  store.run(
    `INSERT INTO viewing_sessions (id,profile_id,title_id,item_id,session_key,source,position,duration,completed) VALUES
      ('vs-film','viewer','film','film','key-film','playback',400,1200,0),
      ('vs-s1e1','viewer','saga','s1e1','key-s1e1','playback',300,1500,0),
      ('vs-other','other','film','film','key-other','playback',1200,1200,1)`,
  )
  store.run("INSERT INTO watchlist VALUES ('viewer','saga')")
  store.run("INSERT INTO favorites VALUES ('viewer','film')")
  store.run(
    "INSERT INTO collections (id,profile_id,name,created_at,updated_at) VALUES ('c-1','viewer','Weekend',1,1)",
  )
  store.run("INSERT INTO collection_titles VALUES ('c-1','film',0)")
  store.run(
    "INSERT INTO interests (id,profile_id,title_id) VALUES ('i-archive','viewer','archive')",
  )
  await selectProfile(store, device, 'viewer')
  const profile = (name: string) => profiles(store, device).find((p) => p.id === name) as Profile
  saveRecommendationFeedback(store, profile('viewer'), 'saga', 'like')
  return { store, root, account, device, raw, owner, profile }
}
type Fixture = Awaited<ReturnType<typeof watchedFixture>>

/** Everything a watched change must leave alone, as one comparable string. */
const untouched = (store: Store) =>
  JSON.stringify({
    // Fixed columns: unrelated lazy migrations may add columns during a run.
    titles: store.all('SELECT id,name,kind,year,age_rating,duration FROM titles ORDER BY id'),
    seasons: store.all('SELECT * FROM title_seasons ORDER BY title_id,number'),
    files: store.all(
      'SELECT id,title_id,episode_id,path,mime,duration,present,source FROM files ORDER BY id',
    ),
    watchlist: store.all('SELECT * FROM watchlist ORDER BY profile_id,title_id'),
    favorites: store.all('SELECT * FROM favorites ORDER BY profile_id,title_id'),
    collections: store.all('SELECT id,profile_id,name FROM collections ORDER BY id'),
    members: store.all('SELECT * FROM collection_titles ORDER BY collection_id,title_id'),
    feedback: store.all('SELECT profile_id,title_id,signal FROM recommendation_feedback'),
    interests: store.all('SELECT id,profile_id,title_id,withdrawn FROM interests ORDER BY id'),
    playback: store.all(
      "SELECT id,profile_id,item_id,source,position,duration,completed FROM viewing_sessions WHERE source='playback' ORDER BY id",
    ),
    others: store.all("SELECT * FROM progress WHERE profile_id<>'viewer' ORDER BY item_id"),
    otherSessions: store.all(
      "SELECT id,item_id,source,completed FROM viewing_sessions WHERE profile_id<>'viewer' ORDER BY id",
    ),
  })
/** Viewer's progress as `item:completed:position` labels. */
const progress = (store: Store, profile = 'viewer') =>
  store
    .all(
      'SELECT item_id,completed,position FROM progress WHERE profile_id=? ORDER BY item_id',
      profile,
    )
    .map((row) => `${row.item_id}:${row.completed}:${row.position}`)
/** Viewer's manual history rows, oldest first, as `item:completed` labels. */
const manual = (store: Store, profile = 'viewer') =>
  store
    .all(
      "SELECT item_id,completed FROM viewing_sessions WHERE profile_id=? AND source='manual' ORDER BY rowid",
      profile,
    )
    .map((row) => `${row.item_id}:${row.completed}`)
const dto = (f: Fixture, titleId: string, profile = 'viewer') =>
  titleDto(f.store, f.profile(profile), titleRow(f.store, f.profile(profile), titleId))

/** A browser-session request to the production handler. */
const web = (f: Fixture, path: string, method = 'GET', data?: unknown, init: RequestInit = {}) =>
  new Request(`http://lantern.local/api/${path}`, {
    method,
    headers: {
      Cookie: `lantern_device=${f.raw}`,
      'Content-Type': 'application/json',
      'X-Lantern-Request': '1',
      Origin: 'http://lantern.local',
    },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    ...init,
  })
/** A watched POST whose body arrives only after `during` ran, like a slow connection. */
async function lateBody(f: Fixture, path: string, data: unknown, during: () => void) {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const request = web(f, path, 'POST', undefined, {
    body: new ReadableStream<Uint8Array>({
      start: (value) => {
        controller = value
      },
    }),
    duplex: 'half',
  } as RequestInit & { duplex: 'half' })
  const pending = handleRequest(f.store, request)
  assert.equal(request.body?.locked, true, 'the handler is waiting for the body')
  during()
  controller.enqueue(new TextEncoder().encode(JSON.stringify(data)))
  controller.close()
  return pending
}

test('watched route re-checks the profile after the body: switch, disable and lowered age write nothing', async (t) => {
  const f = await watchedFixture(t)
  const before = untouched(f.store),
    progressBefore = progress(f.store)
  // Another device on this session chose a different profile while the body was in flight.
  const switched = await lateBody(f, 'watched/film', { watched: true }, () => {
    f.store.run("UPDATE devices SET active_profile_id='other' WHERE token=?", f.device)
  })
  assert.equal(switched.status, 409)
  f.store.run("UPDATE devices SET active_profile_id='viewer' WHERE token=?", f.device)
  // The profile was disabled while the body was in flight.
  const disabled = await lateBody(f, 'watched/saga', { watched: true, episodeId: 's1e2' }, () => {
    f.store.run("UPDATE profiles SET disabled=1 WHERE id='viewer'")
  })
  assert.equal(disabled.status, 403)
  f.store.run("UPDATE profiles SET disabled=0 WHERE id='viewer'")
  // The profile's content limit dropped below the title's rating.
  const lowered = await lateBody(f, 'watched/film', { watched: false }, () => {
    f.store.run("UPDATE profiles SET age_limit=6 WHERE id='viewer'")
  })
  assert.equal(lowered.status, 404)
  f.store.run("UPDATE profiles SET age_limit=NULL WHERE id='viewer'")
  assert.deepEqual(progress(f.store), progressBefore, 'no progress write after a refusal')
  assert.deepEqual(progress(f.store, 'other'), ['film:1:1200'])
  assert.deepEqual(manual(f.store), [], 'no manual history after a refusal')
  assert.deepEqual(manual(f.store, 'other'), [])
  assert.equal(untouched(f.store), before)
  // The same delayed request with nothing changed still applies, once.
  const allowed = await lateBody(f, 'watched/film', { watched: true }, () => {})
  assert.equal(allowed.status, 200)
  assert.deepEqual(await allowed.json(), { ok: true })
  assert.deepEqual(progress(f.store), ['film:1:1200', 's1e1:0:300'])
  assert.deepEqual(manual(f.store), ['film:1'])
})

test('reviewed episode IDs bind a whole-series change to its exact scope, atomically', async (t) => {
  const f = await watchedFixture(t)
  const before = untouched(f.store)
  const reviewed = ['sp1', 's1e1', 's1e2']
  const post = (data: unknown) => handleRequest(f.store, web(f, 'watched/saga', 'POST', data))
  // Malformed guards are refused before anything is read or written.
  for (const bad of [
    { watched: true, reviewedEpisodeIds: [] },
    { watched: true, reviewedEpisodeIds: ['sp1', 'sp1', 's1e1', 's1e2'] },
    { watched: true, reviewedEpisodeIds: [''] },
    { watched: true, reviewedEpisodeIds: 'sp1' },
    { watched: true, episodeId: 's1e2', reviewedEpisodeIds: reviewed },
    { watched: true, reviewedEpisodeIds: Array.from({ length: 1001 }, (_, i) => `e${i}`) },
  ])
    assert.equal((await post(bad)).status, 400, JSON.stringify(bad).slice(0, 80))
  const film = await handleRequest(
    f.store,
    web(f, 'watched/film', 'POST', { watched: true, reviewedEpisodeIds: ['film'] }),
  )
  assert.equal(film.status, 400, 'a film has no episode scope')
  // A missing or extra reviewed ID is a changed scope.
  assert.equal((await post({ watched: true, reviewedEpisodeIds: ['sp1', 's1e1'] })).status, 409)
  assert.equal(
    (await post({ watched: true, reviewedEpisodeIds: [...reviewed, 'ghost'] })).status,
    409,
  )
  assert.equal(
    (await post({ watched: true, reviewedEpisodeIds: ['sp1', 's1e1', 'p1e1'] })).status,
    409,
    'another series’ episode is not part of this scope',
  )
  assert.deepEqual(progress(f.store), ['film:0:400', 's1e1:0:300'])
  assert.deepEqual(manual(f.store), [])
  // New episode details arrive after review (still complete, so the legacy rule accepts them).
  f.store.run("UPDATE title_seasons SET episode_count=3 WHERE title_id='saga' AND number=1")
  f.store.run(
    "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('s1e3','saga',1,3,'Three')",
  )
  const stale = await post({ watched: true, reviewedEpisodeIds: reviewed })
  assert.equal(stale.status, 409)
  assert.match((await stale.json()).error, /episodes .*changed/i)
  assert.deepEqual(progress(f.store), ['film:0:400', 's1e1:0:300'], 'no partial update')
  assert.deepEqual(manual(f.store), [])
  // The guard is checked inside the write transaction: an insert made by the
  // first statement of that transaction is still seen and refused.
  const transaction = f.store.transaction.bind(f.store)
  f.store.transaction = <T>(fn: () => T) =>
    transaction(() => {
      f.store.run(
        "INSERT OR IGNORE INTO episodes (id,title_id,season,number,name) VALUES ('s1e4','saga',1,4,'Four')",
      )
      f.store.run("UPDATE title_seasons SET episode_count=4 WHERE title_id='saga' AND number=1")
      return fn()
    })
  assert.throws(
    () => setWatched(f.store, f.profile('viewer'), 'saga', true, undefined, [...reviewed, 's1e3']),
    /changed/,
  )
  f.store.transaction = transaction
  assert.equal(f.store.one("SELECT id FROM episodes WHERE id='s1e4'"), undefined, 'rolled back')
  assert.deepEqual(progress(f.store), ['film:0:400', 's1e1:0:300'])
  // The exact current scope applies, in any order, and repeating it is a no-op.
  const exact = ['s1e3', 's1e2', 's1e1', 'sp1']
  assert.equal((await post({ watched: true, reviewedEpisodeIds: exact })).status, 200)
  assert.equal((await post({ watched: true, reviewedEpisodeIds: exact })).status, 200)
  assert.deepEqual(progress(f.store), [
    'film:0:400',
    's1e1:1:1500',
    's1e2:1:0',
    's1e3:1:0',
    'sp1:1:0',
  ])
  assert.deepEqual(manual(f.store), ['sp1:1', 's1e1:1', 's1e2:1', 's1e3:1'])
  // Whole-series unwatched with the guard: one reset, beginning chosen last.
  assert.equal((await post({ watched: false, reviewedEpisodeIds: exact })).status, 200)
  assert.equal((await post({ watched: false, reviewedEpisodeIds: exact })).status, 200)
  assert.deepEqual(manual(f.store).slice(4), ['s1e3:0', 's1e2:0', 's1e1:0', 'sp1:0'])
  assert.equal(dto(f, 'saga').playEpisodeId, 'sp1', 'the reset chooses the beginning')
  // An incomplete series still refuses whole-series watched, guarded or not.
  const partial = await handleRequest(
    f.store,
    web(f, 'watched/partial', 'POST', { watched: true, reviewedEpisodeIds: ['p1e1'] }),
  )
  assert.equal(partial.status, 409)
  assert.match((await partial.json()).error, /Load all season/)
  // Existing callers without the field keep the legacy behaviour and response.
  const legacy = await handleRequest(f.store, web(f, 'watched/saga', 'POST', { watched: true }))
  assert.equal(legacy.status, 200)
  assert.deepEqual(await legacy.json(), { ok: true })
  assert.equal(dto(f, 'saga').completed, true)
  const one = await handleRequest(
    f.store,
    web(f, 'watched/saga', 'POST', { watched: false, episodeId: 's1e2' }),
  )
  assert.deepEqual(await one.json(), { ok: true })
  // Only the inserted episodes and Viewer's own rows changed.
  const after = JSON.parse(untouched(f.store)),
    was = JSON.parse(before)
  for (const key of Object.keys(was).filter((k) => k !== 'seasons'))
    assert.equal(JSON.stringify(after[key]), JSON.stringify(was[key]), key)
})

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
    /** Awaited after the server answered, before the TV sees the reply; a rejection loses it. */
    after: null as null | ((path: string, method: string) => Promise<void> | undefined),
    /** Replaces the server's reply after it handled the request. */
    replace: null as null | ((path: string, method: string) => Response | undefined),
    sent: [] as {
      method: string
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
      if (Date.now() > end) assert.fail(`TV watched view did not reach ${what}: ${text()}`)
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
  const focusedText = () => (doc.activeElement as unknown as HTMLElement | null)?.textContent ?? ''
  /** Remote OK on the focused control. */
  const ok = () => (doc.activeElement as unknown as HTMLElement).click()
  const downTo = (label: RegExp, limit = 80) => {
    for (let i = 0; i < limit && !label.test(focusedText()); i++) down()
    assert.match(focusedText(), label)
  }
  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise((done) => setTimeout(done, 10))
  }
  /** A direct activation that bypasses the disabled attribute, like a repeated remote press. */
  const press = (b: HTMLButtonElement) => b.onclick?.(new win.MouseEvent('click') as never)
  const watchedWrites = () =>
    control.sent.filter((r) => r.method === 'POST' && r.pathname.startsWith('/api/watched/'))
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
    await wait(() => h1() === 'Your library.' && !!find('Collections'), 'library')
  }
  const notice = () => doc.querySelector('[role="status"]')?.textContent ?? ''
  /** Opens a title card from the library, then its watched status page. */
  const openWatched = async (name: string) => {
    if (h1() !== 'Your library.') {
      button(find('Back to library') ? 'Back to library' : 'Library')
      await wait(() => h1() === 'Your library.', 'library')
    }
    await wait(() => !!doc.querySelector('.grid .card'), 'library titles')
    const card = (Array.from(doc.querySelectorAll('.card')) as unknown as HTMLElement[]).find(
      (c) => c.querySelector('strong')?.textContent === name,
    )
    assert.ok(card, `Missing library card ${name}`)
    card.click()
    await wait(() => h1() === name && !!find('Report a problem'), `${name} details`)
    button(/^Watched status · /)
    await watchedPage(name)
  }
  const watchedPage = (name: string) =>
    wait(
      () => h1() === `Watched status for ${name}` && !!find('Back to title details'),
      `${name} watched status`,
    )
  /** Presses an action and waits for its safe-first confirmation. */
  const review = async (label: string) => {
    button(label)
    await wait(() => h1() === `${label}?` && !!find('Keep current status'), `${label} review`)
    assert.equal(focusedText(), 'Keep current status', 'the safe choice has focus')
  }
  /** Confirms the reviewed change with the remote and waits for the saved status. */
  const confirm = async (name: string, label: string) => {
    downTo(new RegExp(`^${label}$`))
    ok()
    await wait(
      () => h1() === `Watched status for ${name}` && /^Saved for /.test(notice()),
      `${label} saved`,
    )
  }
  await app.start()
  // Approving a TV needs the owner on the approving browser session.
  await selectProfile(f.store, f.device, f.owner.id)
  await approvePairing(
    f.store,
    f.device,
    active(f.store, f.device),
    f.store.one('SELECT code FROM tv_pairing')!.code,
    password,
  )
  await chooseProfile(profileName)
  return {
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
    back,
    focusedText,
    ok,
    downTo,
    settle,
    press,
    watchedWrites,
    writes,
    chooseProfile,
    notice,
    openWatched,
    watchedPage,
    review,
    confirm,
  }
}

test('watched helpers name Specials, require complete seasons and detect any reviewed change', () => {
  const episode = (id: string, season: number, number: number, extra = {}) => ({
    id,
    name: id,
    season,
    number,
    fileId: null,
    duration: 0,
    position: 0,
    completed: false,
    subtitles: [],
    ...extra,
  })
  const series = {
    id: 's',
    name: 'S',
    kind: 'series',
    completed: false,
    position: 0,
    seasons: [
      { number: 0, name: 'Specials', episodeCount: 1, loaded: true },
      { number: 1, name: 'Season 1', episodeCount: 2, loaded: true },
    ],
    episodes: [episode('a', 0, 1), episode('b', 1, 1, { position: 30 }), episode('c', 1, 2)],
  } as unknown as Title
  assert.equal(episodeLabel(series, series.episodes[0]), 'Specials · Episode 1 · a')
  assert.equal(itemStatus(series.episodes[1]), 'in-progress')
  const scope = fullSeriesScope(series)
  assert.equal(scope.ready, true)
  assert.deepEqual(scope.ids, ['a', 'b', 'c'])
  assert.equal(scope.specials, 1)
  const missing = {
    ...series,
    seasons: [...series.seasons, { number: 2, name: 'Season 2', episodeCount: 3, loaded: false }],
  } as Title
  assert.equal(fullSeriesScope(missing).ready, false)
  assert.deepEqual(fullSeriesScope(missing).missing, ['Season 2: 0 of 3 episodes known'])
  const intent: WatchedIntent = { watched: true, scope: 'series', episodeIds: ['a', 'b', 'c'] }
  assert.equal(sameReview(intent, series, series), true)
  const added = {
    ...series,
    seasons: [series.seasons[0], { ...series.seasons[1], episodeCount: 3 }],
    episodes: [...series.episodes, episode('d', 1, 3)],
  } as Title
  assert.equal(sameReview(intent, series, added), false, 'a newly known episode is a new scope')
  const moved = {
    ...series,
    episodes: series.episodes.map((e) => (e.id === 'b' ? { ...e, position: 60 } : e)),
  } as Title
  assert.equal(sameReview(intent, series, moved), false)
  assert.equal(sameReview({ watched: true, scope: 'episode', episodeId: 'c' }, series, moved), true)
  assert.equal(
    sameReview({ watched: true, scope: 'episode', episodeId: 'b' }, series, moved),
    false,
  )
})

test('Samsung watched status for a film and a fileless film: honest status, safe confirmations, exact explicit saves', async (t) => {
  const f = await watchedFixture(t)
  const before = untouched(f.store)
  const ui = await tvHarness(t, f)
  await ui.openWatched('Film')
  assert.match(ui.text(), /Film: In progress · resume at 6:40\./)
  assert.match(ui.text(), /For Viewer only\./)
  assert.match(ui.text(), /Not marked watched does not mean it was never watched/)
  assert.equal(ui.get('Mark watched').disabled, false)
  assert.equal(ui.get('Mark unwatched').disabled, false, 'an in-progress reset is offered')
  // Reviewing re-reads the title; Keep current status and Back both write nothing.
  const reads = () => ui.control.sent.filter((r) => r.pathname === '/api/titles/film').length
  const opened = reads()
  await ui.review('Mark unwatched')
  assert.equal(reads(), opened + 1, 're-read for review')
  assert.match(
    ui.text(),
    /resume point at 6:40 is reset to the beginning\. Nothing was marked watched\./,
  )
  assert.match(ui.text(), /for Viewer only/)
  assert.match(ui.text(), /not a playback record and adds no watch time/)
  assert.match(ui.text(), /Media files, requests, your list, favourites, collections/)
  ui.ok()
  await ui.watchedPage('Film')
  await ui.review('Mark unwatched')
  ui.back()
  await ui.watchedPage('Film')
  assert.equal(ui.writes().length, 0, 'Cancel and Back sent nothing')
  assert.equal(untouched(f.store), before)
  // Confirm the reset: a repeated press sends exactly one explicit request.
  await ui.review('Mark unwatched')
  const go = ui.get('Mark unwatched')
  ui.press(go)
  ui.press(go)
  assert.ok(!ui.find('Keep current status'), 'no cancellation is offered once committed')
  await ui.wait(() => /^Saved for Viewer: Mark unwatched for Film\./.test(ui.notice()), 'saved')
  assert.equal(ui.watchedWrites().length, 1)
  assert.deepEqual(ui.watchedWrites()[0].body, { watched: false })
  assert.equal(ui.watchedWrites()[0].profile, 'viewer')
  assert.deepEqual(progress(f.store), ['film:0:0', 's1e1:0:300'])
  assert.deepEqual(manual(f.store), ['film:0'])
  assert.match(ui.text(), /Film: Not marked watched\./, 'the reloaded status is painted')
  assert.equal(ui.get('Mark unwatched').disabled, true, 'a no-op is not offered')
  // Mark watched from the remote.
  await ui.review('Mark watched')
  await ui.confirm('Film', 'Mark watched')
  assert.deepEqual(ui.watchedWrites()[1].body, { watched: true })
  assert.deepEqual(progress(f.store), ['film:1:1200', 's1e1:0:300'])
  assert.deepEqual(manual(f.store), ['film:0', 'film:1'])
  assert.match(ui.text(), /Film: Watched\./)
  assert.equal(ui.get('Mark watched').disabled, true)
  // Archive has no file: its status page works and never offers playback.
  ui.button('Back to title details')
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find(/^Watched status · Watched$/), 'details')
  await ui.openWatched('Archive')
  assert.match(ui.text(), /Archive: Not marked watched · No playable file\./)
  assert.ok(!ui.find('Play') && !ui.find('Resume'))
  assert.equal(ui.get('Mark unwatched').disabled, true)
  await ui.review('Mark watched')
  await ui.confirm('Archive', 'Mark watched')
  assert.deepEqual(progress(f.store), ['archive:1:3000', 'film:1:1200', 's1e1:0:300'])
  assert.deepEqual(manual(f.store), ['film:0', 'film:1', 'archive:1'])
  // Only watched POSTs were sent; nothing played, requested or downloaded.
  assert.deepEqual(
    ui.writes().map((w) => w.pathname),
    ['/api/watched/film', '/api/watched/film', '/api/watched/archive'],
  )
  assert.equal(untouched(f.store), before)
  assert.equal(ui.message(), '')
})

test('Samsung series watched: known episodes incl. Specials and unavailable ones, complete-series scope, missing details', async (t) => {
  const f = await watchedFixture(t)
  const before = untouched(f.store)
  const ui = await tvHarness(t, f)
  await ui.openWatched('Saga')
  assert.match(ui.text(), /0 of 3 known episodes watched, 1 in progress\./)
  assert.match(
    ui.text(),
    /Entire series: all 3 episodes of Saga \(including 1 episode in Specials\)\./,
  )
  ui.get('Specials · Episode 1 · Behind the scenes · Not marked watched · No file')
  ui.get('Season 1 · Episode 1 · One · In progress · resume at 5:00')
  ui.get('Season 1 · Episode 2 · Two · Not marked watched · No file')
  // One unavailable Special, on its own page.
  ui.button(/^Specials · Episode 1/)
  await ui.wait(() => ui.h1() === 'Saga: Specials · Episode 1 · Behind the scenes', 'episode page')
  assert.match(ui.text(), /Not marked watched · No playable file\./)
  assert.equal(ui.get('Mark unwatched').disabled, true)
  await ui.review('Mark watched')
  assert.match(
    ui.text(),
    /Mark watched for Saga · Specials · Episode 1 · Behind the scenes, for Viewer only\./,
  )
  await ui.confirm('Saga', 'Mark watched')
  assert.deepEqual(ui.watchedWrites()[0].body, { watched: true, episodeId: 'sp1' })
  assert.match(
    ui.focusedText(),
    /^Specials · Episode 1 · Behind the scenes · Watched/,
    'focus returns to the row',
  )
  assert.deepEqual(manual(f.store), ['sp1:1'])
  // The entire series, bound to the exact reviewed episodes.
  await ui.review('Mark entire series watched')
  assert.match(ui.text(), /all 3 episodes of Saga \(including 1 episode in Specials\)/)
  assert.match(ui.text(), /2 episodes not yet watched will be marked watched/)
  assert.match(
    ui.text(),
    /If more episodes are added before you confirm, Lantern refuses this change/,
  )
  assert.equal(ui.doc.querySelectorAll('li').length, 3)
  await ui.confirm('Saga', 'Mark entire series watched')
  assert.deepEqual(ui.watchedWrites()[1].body, {
    watched: true,
    reviewedEpisodeIds: ['sp1', 's1e1', 's1e2'],
  })
  assert.deepEqual(
    manual(f.store),
    ['sp1:1', 's1e1:1', 's1e2:1'],
    'already-watched Special not repeated',
  )
  assert.match(ui.text(), /3 of 3 known episodes watched\./)
  // Reset the entire series; the series then starts from the beginning.
  await ui.review('Mark entire series unwatched')
  assert.match(
    ui.text(),
    /3 episodes marked watched will be marked unwatched and 0 episodes in progress will be reset/,
  )
  await ui.confirm('Saga', 'Mark entire series unwatched')
  assert.deepEqual(manual(f.store).slice(3), ['s1e2:0', 's1e1:0', 'sp1:0'])
  assert.equal(dto(f, 'saga').playEpisodeId, 'sp1')
  assert.equal(ui.get('Mark entire series unwatched').disabled, true)
  // Partial: no whole-series scope until Season 2 is loaded; Pilot still works.
  ui.button('Back to title details')
  await ui.wait(() => ui.h1() === 'Saga' && !!ui.find('Report a problem'), 'details')
  ui.button('Back to library')
  await ui.openWatched('Partial')
  assert.ok(!ui.find('Mark entire series watched') && !ui.find('Mark entire series unwatched'))
  assert.match(ui.text(), /first load the missing season details from the title details page/)
  assert.match(ui.text(), /Season 2: 0 of 2 episodes known/)
  assert.match(ui.text(), /Each known episode below can still be changed on its own\./)
  ui.button(/^Season 1 · Episode 1 · Pilot/)
  await ui.wait(() => ui.h1() === 'Partial: Season 1 · Episode 1 · Pilot', 'pilot')
  await ui.review('Mark watched')
  await ui.confirm('Partial', 'Mark watched')
  assert.deepEqual(ui.watchedWrites().at(-1)!.body, { watched: true, episodeId: 'p1e1' })
  assert.equal(
    f.store.all("SELECT id FROM episodes WHERE title_id='partial'").length,
    1,
    'nothing loaded or invented',
  )
  assert.ok(!ui.control.sent.some((r) => r.pathname.startsWith('/api/metadata/')))
  assert.equal(untouched(f.store), before)
})

test('Samsung watched changes are re-checked: changed status or newly known episodes are shown for review, never applied', async (t) => {
  const f = await watchedFixture(t)
  const before = untouched(f.store)
  const ui = await tvHarness(t, f)
  await ui.openWatched('Saga')
  // New episode details arrive while the status page is open.
  f.store.run("UPDATE title_seasons SET episode_count=3 WHERE title_id='saga' AND number=1")
  f.store.run(
    "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('s1e3','saga',1,3,'Three')",
  )
  ui.button('Mark entire series watched')
  await ui.wait(
    () => /episode list changed, so nothing was changed/.test(ui.notice()),
    'changed at review',
  )
  assert.match(ui.text(), /0 of 4 known episodes watched/)
  // Reviewed at 4; a fifth arrives while the confirmation is shown.
  await ui.review('Mark entire series watched')
  assert.equal(ui.doc.querySelectorAll('li').length, 4)
  f.store.run("UPDATE title_seasons SET episode_count=4 WHERE title_id='saga' AND number=1")
  f.store.run(
    "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('s1e4','saga',1,4,'Four')",
  )
  ui.button('Mark entire series watched')
  await ui.wait(
    () => /episode list changed, so nothing was changed/.test(ui.notice()),
    'changed before send',
  )
  assert.equal(ui.watchedWrites().length, 0)
  // Reviewed at 5 and re-checked, but a sixth lands between the re-check and the write:
  // the server's reviewed-scope guard refuses it atomically.
  await ui.review('Mark entire series watched')
  ui.control.hold = (path, method) => {
    if (path === '/api/watched/saga' && method === 'POST') {
      f.store.run("UPDATE title_seasons SET episode_count=5 WHERE title_id='saga' AND number=1")
      f.store.run(
        "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('s1e5','saga',1,5,'Five')",
      )
    }
    return undefined
  }
  ui.button('Mark entire series watched')
  await ui.wait(() => /Lantern refused Mark entire series watched/.test(ui.notice()), 'refused')
  ui.control.hold = null
  assert.match(ui.message(), /episodes of this series changed/)
  assert.equal(ui.watchedWrites().at(-1)!.status, 409)
  assert.deepEqual(ui.watchedWrites().at(-1)!.body!.reviewedEpisodeIds, [
    'sp1',
    's1e1',
    's1e2',
    's1e3',
    's1e4',
  ])
  assert.ok(!ui.find(/^Retry/), 'a definite refusal is not an unknown outcome')
  assert.deepEqual(progress(f.store), ['film:0:400', 's1e1:0:300'], 'no partial update')
  assert.deepEqual(manual(f.store), [])
  // A status change on another device between review and confirmation.
  ui.button(/^Season 1 · Episode 1 · One/)
  await ui.wait(() => ui.h1() === 'Saga: Season 1 · Episode 1 · One')
  await ui.review('Mark unwatched')
  setWatched(f.store, f.profile('viewer'), 'saga', true, 's1e1')
  ui.button('Mark unwatched')
  await ui.wait(() => /status or episode list changed/.test(ui.notice()), 'status changed')
  assert.equal(ui.watchedWrites().length, 1, 'the stale reset was not sent')
  assert.match(ui.text(), /Season 1 · Episode 1 · One · Watched/)
  assert.deepEqual(manual(f.store), ['s1e1:1'], 'only the other device’s change')
  const after = JSON.parse(untouched(f.store)),
    was = JSON.parse(before)
  for (const key of Object.keys(was).filter((k) => k !== 'seasons'))
    assert.equal(JSON.stringify(after[key]), JSON.stringify(was[key]), key)
})

test('Samsung watched outcomes that cannot be confirmed stay unknown until reloaded; retries are identical and never duplicate', async (t) => {
  const f = await watchedFixture(t)
  const before = untouched(f.store)
  const ui = await tvHarness(t, f)
  await ui.openWatched('Film')
  // 1. The reply is lost after the server applied it.
  await ui.review('Mark watched')
  ui.control.after = (path, method) =>
    path === '/api/watched/film' && method === 'POST'
      ? Promise.reject(new TypeError('Network connection lost.'))
      : undefined
  ui.button('Mark watched')
  await ui.wait(() => /Mark watched could not be confirmed\./.test(ui.notice()), 'lost reply')
  ui.control.after = null
  assert.match(
    ui.text(),
    /could not confirm whether Mark watched for Film was saved\. It may or may not have been applied\./,
  )
  assert.match(
    ui.text(),
    /Last confirmed · Film: In progress · resume at 6:40\./,
    'never claims unchanged or flips',
  )
  assert.equal(ui.focusedText(), 'Retry Mark watched')
  assert.equal(ui.get('Mark watched').disabled, true)
  assert.equal(ui.get('Mark unwatched').disabled, true)
  assert.deepEqual(manual(f.store), ['film:1'], 'the server did apply it')
  // Retry re-reads first: the saved change is found and nothing more is sent.
  ui.ok()
  await ui.wait(
    () => /earlier change may have been applied/.test(ui.notice()),
    'resolved by re-read',
  )
  assert.equal(ui.watchedWrites().length, 1)
  assert.match(ui.text(), /Film: Watched\./)
  assert.ok(!ui.find(/^Retry/))
  // 2. A 5xx reply, then a transport failure before the server: retry sends the identical body once.
  await ui.review('Mark unwatched')
  ui.control.replace = (path, method) =>
    path === '/api/watched/film' && method === 'POST'
      ? new Response(JSON.stringify({ error: 'Lantern is busy.' }), { status: 503 })
      : undefined
  ui.button('Mark unwatched')
  await ui.wait(() => /could not be confirmed/.test(ui.notice()), '503')
  ui.control.replace = null
  assert.equal(ui.message(), 'Lantern is busy.')
  ui.button('Reload status')
  await ui.wait(() => /^Reloaded for Viewer\./.test(ui.notice()), 'reloaded')
  assert.match(ui.text(), /Film: Not marked watched\./, 'reload shows the saved state')
  assert.deepEqual(manual(f.store), ['film:1', 'film:0'])
  // 3. Failed before reaching the server: Retry sends the identical change, once.
  await ui.review('Mark watched')
  const gate = deferred()
  ui.control.hold = (path, method) =>
    path === '/api/watched/film' && method === 'POST' ? gate.promise : undefined
  ui.button('Mark watched')
  await ui.wait(() => ui.watchedWrites().length === 3, 'sent')
  gate.reject(new TypeError('Network unavailable.'))
  await ui.wait(() => !!ui.find('Retry Mark watched'), 'unknown')
  ui.control.hold = null
  assert.deepEqual(manual(f.store), ['film:1', 'film:0'], 'never reached the server')
  const retry = ui.get('Retry Mark watched')
  ui.press(retry)
  ui.press(retry)
  await ui.wait(() => /^Saved for Viewer: Mark watched for Film\./.test(ui.notice()), 'retried')
  assert.equal(ui.watchedWrites().length, 4)
  assert.deepEqual(ui.watchedWrites()[3].body, ui.watchedWrites()[2].body)
  assert.deepEqual(manual(f.store), ['film:1', 'film:0', 'film:1'])
  // 4. An unreadable success, then a refused retry keeps the earlier uncertainty.
  await ui.review('Mark unwatched')
  ui.control.replace = (path, method) =>
    path === '/api/watched/film' && method === 'POST'
      ? new Response('<html>', { status: 200 })
      : undefined
  ui.button('Mark unwatched')
  await ui.wait(() => !!ui.find('Retry Mark unwatched'), 'unreadable')
  ui.control.replace = null
  assert.deepEqual(manual(f.store).at(-1), 'film:0')
  // Make the re-read pass (as if from a stale copy) but the write refused: lower the limit after the GET.
  ui.control.hold = (path, method) => {
    if (path === '/api/watched/film' && method === 'POST')
      f.store.run("UPDATE profiles SET age_limit=6 WHERE id='viewer'")
    return undefined
  }
  // The re-read sees the applied change, so first restore the last confirmed state server-side.
  setWatched(f.store, f.profile('viewer'), 'film', true)
  ui.button('Retry Mark unwatched')
  await ui.wait(
    () => /was refused, so the earlier attempt is still unconfirmed/.test(ui.notice()),
    'refused retry',
  )
  ui.control.hold = null
  f.store.run("UPDATE profiles SET age_limit=NULL WHERE id='viewer'")
  assert.ok(ui.find('Retry Mark unwatched'), 'the earlier uncertainty is kept')
  assert.match(ui.text(), /could not confirm whether Mark unwatched for Film was saved/)
  ui.button('Reload status')
  await ui.wait(() => /^Reloaded for Viewer\./.test(ui.notice()), 'reloaded again')
  // 5. Acknowledged, but the status reload afterwards fails.
  await ui.review('Mark unwatched')
  let saved = false
  ui.control.after = (path, method) => {
    if (path === '/api/watched/film' && method === 'POST') saved = true
    else if (saved && path === '/api/titles/film')
      return Promise.reject(new TypeError('Network connection lost.'))
    return undefined
  }
  ui.button('Mark unwatched')
  await ui.wait(
    () => /accepted, but the status could not be reloaded/.test(ui.notice()),
    'post-ack failure',
  )
  ui.control.after = null
  assert.match(
    ui.text(),
    /Lantern accepted Mark unwatched for Film, but could not reload the status/,
  )
  assert.match(ui.text(), /Last confirmed · Film: Watched\./)
  assert.ok(!ui.find(/^Retry/), 'an acknowledged change is not resent')
  assert.equal(ui.focusedText(), 'Reload status')
  ui.ok()
  await ui.wait(() => /^Reloaded for Viewer\./.test(ui.notice()), 'reloaded after ack')
  assert.match(ui.text(), /Film: Not marked watched\./)
  // Each applied change has exactly one manual row (the fifth is this test's own
  // server-side restore); playback history is untouched.
  assert.deepEqual(manual(f.store), ['film:1', 'film:0', 'film:1', 'film:0', 'film:1', 'film:0'])
  assert.equal(untouched(f.store), before)
})

test('Samsung watched results never redraw another page or profile; Back after send leaves the original change', async (t) => {
  const f = await watchedFixture(t)
  const before = untouched(f.store)
  const ui = await tvHarness(t, f)
  await ui.openWatched('Film')
  // A late review load is discarded after Back.
  const review = deferred()
  ui.control.hold = (path, method) =>
    path === '/api/titles/film' && method === 'GET' ? review.promise : undefined
  ui.button('Mark watched')
  await ui.wait(() => ui.h1() === 'Checking watched status…')
  ui.control.hold = null
  ui.back()
  await ui.watchedPage('Film')
  review.release()
  await ui.settle()
  assert.equal(ui.h1(), 'Watched status for Film', 'no late confirmation')
  // A late success after Back applies the original profile's change but never redraws.
  await ui.review('Mark watched')
  const post = deferred()
  ui.control.hold = (path, method) =>
    path === '/api/watched/film' && method === 'POST' ? post.promise : undefined
  ui.button('Mark watched')
  await ui.wait(() => ui.watchedWrites().length === 1, 'sent')
  ui.back()
  await ui.watchedPage('Film')
  ui.button('Back to title details')
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Report a problem'))
  post.release()
  await ui.wait(() => ui.watchedWrites()[0].status === 200, 'applied')
  await ui.settle()
  assert.equal(ui.h1(), 'Film', 'no late redraw')
  assert.equal(ui.message(), '')
  assert.deepEqual(manual(f.store), ['film:1'])
  // A late transport failure after Back shows nothing on the new page.
  await ui.openWatched('Film')
  await ui.review('Mark unwatched')
  const dropped = deferred()
  ui.control.hold = (path, method) =>
    path === '/api/watched/film' && method === 'POST' ? dropped.promise : undefined
  ui.button('Mark unwatched')
  await ui.wait(() => ui.watchedWrites().length === 2, 'sent again')
  ui.control.hold = null
  ui.back()
  await ui.watchedPage('Film')
  dropped.reject(new TypeError('Network unavailable.'))
  await ui.settle()
  assert.equal(ui.h1(), 'Watched status for Film')
  assert.equal(ui.message(), '', 'no late message')
  assert.ok(!ui.find(/^Retry/), 'no late unknown state on another page')
  // A request still in flight when the profile switches is refused by the
  // server's profile check and draws nothing for the new profile.
  await ui.review('Mark unwatched')
  const late = deferred()
  ui.control.hold = (path, method) =>
    path === '/api/watched/film' && method === 'POST' ? late.promise : undefined
  ui.button('Mark unwatched')
  await ui.wait(() => ui.watchedWrites().length === 3, 'sent a third time')
  ui.control.hold = null
  ui.back()
  await ui.watchedPage('Film')
  ui.button('Back to title details')
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Back to library'))
  ui.button('Back to library')
  await ui.wait(() => ui.h1() === 'Your library.' && !!ui.find(/^Switch profile/))
  ui.button(/^Switch profile/)
  await ui.chooseProfile('Other')
  late.release()
  await ui.wait(() => ui.watchedWrites()[2].status !== undefined, 'late answer')
  await ui.settle()
  assert.equal(ui.watchedWrites()[2].status, 409)
  assert.equal(ui.h1(), 'Your library.')
  assert.equal(ui.message(), '')
  assert.deepEqual(manual(f.store), ['film:1'])
  assert.deepEqual(manual(f.store, 'other'), [])
  assert.deepEqual(progress(f.store, 'other'), ['film:1:1200'])
  assert.ok(ui.watchedWrites().every((w) => w.profile === 'viewer'))
  // Other's own page shows Other's status, not Viewer's.
  await ui.openWatched('Film')
  assert.match(ui.text(), /For Other only\./)
  assert.match(ui.text(), /Film: Watched\./)
  assert.equal(untouched(f.store), before)
})
