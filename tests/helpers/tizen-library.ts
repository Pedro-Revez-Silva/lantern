// Fixture and TV harness for the Samsung/Tizen Library filter and sort tests.
// The packaged TvApp runs over happy-dom against the production HTTP handler
// and real SQLite; only the DOM, the fetch transport and remote keys are
// simulated. Profiles, titles, episodes, files and configured libraries are
// synthetic native rows: nothing is decoded, scanned or sent to a metadata
// provider. Callers compare only strings, IDs and small rows, never DOM nodes,
// windows, the app or the store.
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Window } from 'happy-dom'
import { TvApp } from '../../clients/tizen/main.ts'
import { Store, id, digest } from '../../src/server/store.ts'
import { handleRequest } from '../../src/server/http.ts'
import {
  active,
  attachAccount,
  catalogue,
  createAccount,
  profiles,
  selectProfile,
} from '../../src/server/domain.ts'
import { ensureLibrarySchema } from '../../src/server/library-sources.ts'
import { approvePairing } from '../../src/server/tv-devices.ts'
import type { Profile } from '../../src/lib/types.ts'

export const password = 'public-tv-library-fixture'

export const deferred = () => {
  let release!: () => void, reject!: (error: Error) => void
  const promise = new Promise<void>((done, fail) => {
    release = done
    reject = fail
  })
  return { promise, release, reject }
}

/** Title IDs by name, so visible cards can be compared as IDs. */
export const titleIds: Record<string, string> = {
  Aurora: 'aurora',
  Beacon: 'beacon',
  'Cedar Lane': 'cedar',
  Delta: 'delta',
  Ember: 'ember',
  Fable: 'fable',
  Grove: 'grove',
  Ion: 'ion',
}

/**
 * Household (administrator owner), an unrestricted Viewer and a 12+ Child.
 *
 * | id     | kind   | age  | year | genres             | media                                   |
 * | aurora | movie  | 12   | 2024 | Drama              | present file in `films`                 |
 * | beacon | movie  | 18   | 2024 | Thriller           | present file in `late`                  |
 * | cedar  | series | 12   | 2022 | Comedy, Drama      | two present episode files in `shows`    |
 * | ion    | movie  | 12   | 2021 | Documentary        | file row in offline `archive` library   |
 * | delta  | movie  | 12   | 2020 | Documentary        | catalogued file marked missing (`films`)|
 * | ember  | movie  | null | 2019 | Drama              | none                                    |
 * | fable  | series | 12   | 2026 | Animation          | none                                    |
 * | grove  | movie  | 18   | 2018 | Horror             | none                                    |
 *
 * Viewer: Aurora in progress, Cedar Lane and Delta watched, favourites
 * Beacon and Fable, requests Fable. Child: Aurora watched, favourite Delta.
 * Overviews of Aurora and Cedar Lane mention a lighthouse.
 */
export async function libraryFixture(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'tizen-library-'))
  const dirs = {
    legacy: join(root, 'legacy'),
    films: join(root, 'films'),
    late: join(root, 'late'),
    shows: join(root, 'shows'),
    archive: join(root, 'archive'),
  }
  for (const dir of [dirs.legacy, dirs.films, dirs.late, dirs.shows]) await mkdir(dir)
  const store = new Store(join(root, 'lantern.db'), {
    demo: false,
    mediaRoot: dirs.legacy,
    playbackCacheRoot: join(root, 'cache'),
  })
  // `archive` is never created: it is configured but offline.
  store.options.libraries = [
    { id: 'films', name: 'Film shelf', path: dirs.films, kind: 'movies' },
    { id: 'late', name: 'Late shelf', path: dirs.late, kind: 'movies' },
    { id: 'shows', name: 'Series shelf', path: dirs.shows, kind: 'series' },
    { id: 'archive', name: 'Archive shelf', path: dirs.archive, kind: 'mixed' },
  ]
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  ensureLibrarySchema(store)
  const account = await createAccount(store, 'library-owner', password, 'Household')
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
    `INSERT INTO titles (id,name,kind,age_rating,year,genres,overview) VALUES
      ('aurora','Aurora','movie',12,2024,'["Drama"]','A lighthouse keeper’s long winter.'),
      ('beacon','Beacon','movie',18,2024,'["Thriller"]','Signals at sea.'),
      ('cedar','Cedar Lane','series',12,2022,'["Comedy","Drama"]','Neighbours share a LIGHTHOUSE.'),
      ('ion','Ion','movie',12,2021,'["Documentary"]','Particles and patience.'),
      ('delta','Delta','movie',12,2020,'["Documentary"]','River life.'),
      ('ember','Ember','movie',NULL,2019,'["Drama"]','An unclassified fire.'),
      ('fable','Fable','series',12,2026,'["Animation"]','Drawn stories.'),
      ('grove','Grove','movie',18,2018,'["Horror"]','Trees at night.')`,
  )
  store.run(
    "INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES ('cedar',1,'Season 1',2,1),('fable',1,'Season 1',2,1)",
  )
  store.run(
    "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('c1','cedar',1,1,'Moving in'),('c2','cedar',1,2,'The lamp'),('fa1','fable',1,1,'Once')",
  )
  const media: [string, string, string | null, string, string, boolean][] = [
    ['f-aurora', 'aurora', null, 'films', dirs.films, true],
    ['f-beacon', 'beacon', null, 'late', dirs.late, true],
    ['f-c1', 'cedar', 'c1', 'shows', dirs.shows, true],
    ['f-c2', 'cedar', 'c2', 'shows', dirs.shows, true],
  ]
  for (const [file, title, episode, library, dir] of media) {
    const path = join(dir, `${file}.mp4`)
    await writeFile(path, `Synthetic Library fixture ${file}`)
    store.run(
      "INSERT INTO files (id,title_id,episode_id,path,mime,duration,present,source,library_id) VALUES (?,?,?,?,'video/mp4',1200,1,'library',?)",
      file,
      title,
      episode,
      path,
      library,
    )
  }
  // A catalogued file Lantern can no longer find, and one in an offline library.
  store.run(
    "INSERT INTO files (id,title_id,episode_id,path,mime,duration,present,source,library_id) VALUES ('f-delta','delta',NULL,?,'video/mp4',900,0,'library','films'),('f-ion','ion',NULL,?,'video/mp4',900,1,'library','archive')",
    join(dirs.films, 'f-delta.mp4'),
    join(dirs.archive, 'f-ion.mp4'),
  )
  const progress = (
    profile: string,
    item: string,
    title: string,
    position: number,
    duration: number,
    completed: number,
    order: number,
  ) =>
    store.run(
      'INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed,activity_order) VALUES (?,?,?,?,?,?,?)',
      profile,
      item,
      title,
      position,
      duration,
      completed,
      order,
    )
  progress('viewer', 'aurora', 'aurora', 600, 1200, 0, 30)
  progress('viewer', 'c1', 'cedar', 1200, 1200, 1, 20)
  progress('viewer', 'c2', 'cedar', 1200, 1200, 1, 21)
  progress('viewer', 'delta', 'delta', 900, 900, 1, 10)
  progress('child', 'aurora', 'aurora', 1200, 1200, 1, 40)
  store.run(
    `INSERT INTO viewing_sessions (id,profile_id,title_id,item_id,session_key,source,position,duration,completed) VALUES
      ('vs-play','viewer','aurora','aurora','key-play','playback',600,1200,0),
      ('vs-manual','viewer','delta','delta','key-manual','manual',900,900,1),
      ('vs-child','child','aurora','aurora','key-child','playback',1200,1200,1)`,
  )
  store.run(
    "INSERT INTO interests (id,profile_id,title_id) VALUES ('i-fable','viewer','fable'),('i-child','child','fable')",
  )
  store.run("INSERT INTO watchlist VALUES ('viewer','ember'),('child','cedar')")
  store.run("INSERT INTO favorites VALUES ('viewer','beacon'),('viewer','fable'),('child','delta')")
  store.run(
    "INSERT INTO collections (id,profile_id,name,created_at,updated_at) VALUES ('c-viewer','viewer','Evenings',1,1)",
  )
  store.run("INSERT INTO collection_titles VALUES ('c-viewer','aurora',0)")
  store.run(
    "INSERT INTO recommendation_feedback (profile_id,title_id,signal,updated_at) VALUES ('viewer','grove','hide',1),('child','delta','like',1)",
  )
  await selectProfile(store, device, owner.id)
  const profile = (name: string) => profiles(store, device).find((p) => p.id === name) as Profile
  /** The production catalogue's IDs for a profile and query, in server order. */
  const server = (name: string, filters: Record<string, string> = {}) =>
    catalogue(store, profile(name), filters).map((title) => title.id)
  return { store, root, dirs, account, device, raw, owner, profile, server }
}
export type Fixture = Awaited<ReturnType<typeof libraryFixture>>

/** Everything Library browsing must leave alone, as one comparable string. */
export const untouched = (store: Store) =>
  JSON.stringify({
    // Fixed columns: unrelated lazy migrations may add columns during a run.
    titles: store.all(
      'SELECT id,name,kind,year,age_rating,genres,overview,poster FROM titles ORDER BY id',
    ),
    seasons: store.all(
      'SELECT title_id,number,episode_count,loaded FROM title_seasons ORDER BY 1,2',
    ),
    episodes: store.all('SELECT id,title_id,season,number,name FROM episodes ORDER BY id'),
    files: store.all(
      'SELECT id,title_id,episode_id,path,mime,duration,present,source,library_id FROM files ORDER BY id',
    ),
    progress: store.all(
      'SELECT profile_id,item_id,title_id,position,duration,completed,updated_at,activity_order FROM progress ORDER BY profile_id,item_id',
    ),
    sessions: store.all(
      'SELECT id,profile_id,title_id,item_id,source,position,duration,completed,updated_at FROM viewing_sessions ORDER BY id',
    ),
    interests: store.all('SELECT id,profile_id,title_id,withdrawn FROM interests ORDER BY id'),
    decisions: store.all('SELECT interest_id,state,seasons FROM request_decisions ORDER BY 1'),
    watchlist: store.all('SELECT * FROM watchlist ORDER BY profile_id,title_id'),
    favorites: store.all('SELECT * FROM favorites ORDER BY profile_id,title_id'),
    collections: store.all('SELECT id,profile_id,name,updated_at FROM collections ORDER BY id'),
    members: store.all('SELECT * FROM collection_titles ORDER BY collection_id,title_id'),
    feedback: store.all(
      'SELECT profile_id,title_id,signal,updated_at FROM recommendation_feedback ORDER BY profile_id,title_id',
    ),
    metadata: store.all('SELECT title_id FROM title_metadata ORDER BY title_id'),
    scans: store.all('SELECT id,state,scanned_at FROM library_sources ORDER BY id'),
    probes: store.all('SELECT path FROM library_probes ORDER BY path'),
    profiles: store.all('SELECT id,name,age_limit FROM profiles ORDER BY id'),
  })

/** Mounts the packaged TV client over happy-dom and the real HTTP handler, pairs, then chooses a profile. */
export async function tvHarness(t: TestContext, f: Fixture, profileName = 'Viewer') {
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
      search: string
      profile: string | null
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
      search: url.search,
      profile: headers.get('X-Lantern-Profile'),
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
      if (Date.now() > end) assert.fail(`TV Library view did not reach ${what}: ${text()}`)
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
  const up = () => key(38)
  const back = () => key(10009)
  const focused = () => (doc.activeElement as unknown as HTMLElement | null) ?? null
  const focusedText = () => focused()?.textContent ?? ''
  /** Remote OK on the focused control. */
  const ok = () => focused()!.click()
  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise((done) => setTimeout(done, 10))
  }
  const requests = (pathname: string, method = 'GET') =>
    control.sent.filter((r) => r.method === method && r.pathname === `/api/${pathname}`)
  /** Catalogue queries sent, each as sorted `key=value` pairs (decoded). */
  const queries = () =>
    requests('catalogue').map((r) =>
      [...new URLSearchParams(r.search)].map(([k, v]) => `${k}=${v}`).sort(),
    )
  const lastQuery = () => queries().at(-1)
  /** Writes other than pairing and choosing a profile. */
  const writes = () =>
    control.sent
      .filter(
        (r) =>
          r.method !== 'GET' &&
          r.pathname !== '/api/tv-pairing' &&
          !r.pathname.startsWith('/api/profiles/'),
      )
      .map((r) => `${r.method} ${r.pathname}`)
  /** Any request that could start or report playback, scan or fetch metadata. */
  const sideEffects = () =>
    control.sent
      .filter((r) =>
        /^\/api\/(playback|progress|tv\/session|hls|metadata|library\/scan|discovery)/.test(
          r.pathname,
        ),
      )
      .map((r) => `${r.method} ${r.pathname}`)
  const chooseProfile = async (name: string) => {
    await wait(() => h1() === 'Who’s watching?', 'profile picker')
    button(name)
    await wait(
      () => h1() === 'Your library.' && !!find('Filters and sort') && settledLibrary(),
      'library',
    )
  }
  const switchProfile = async (name: string) => {
    button(/^Switch profile · /)
    await chooseProfile(name)
  }
  const panel = () => doc.querySelector('#app .library-results')
  /** True once the library page shows results, an empty state or a failure. */
  const settledLibrary = () => !!panel() && !/Loading library…/.test(panel()?.textContent ?? '')
  /** Visible library cards as title IDs, in page order. */
  const shown = () =>
    Array.from(doc.querySelectorAll('#app .library-results .grid .card strong')).map(
      (node) => titleIds[node.textContent ?? ''] ?? `?${node.textContent}`,
    )
  const showing = () =>
    Array.from(doc.querySelectorAll('#app .library-results p[role="status"]'))
      .map((node) => node.textContent ?? '')
      .find((line) => line.startsWith('Showing: '))
      ?.slice('Showing: '.length) ?? ''
  const input = () =>
    doc.querySelector('input[aria-label="Search library"]') as unknown as HTMLInputElement
  /** Types into the Search library field as the on-screen keyboard would. */
  const type = (value: string) => {
    const field = input()
    field.focus()
    field.value = value
    field.dispatchEvent(new win.Event('input', { bubbles: true }) as never)
  }
  /** Waits for a new catalogue load to finish on the library page. */
  const loadedAfter = async (count: number, what = 'library load') => {
    await wait(
      () => requests('catalogue').length > count && h1() === 'Your library.' && settledLibrary(),
      what,
    )
  }
  const search = async (value: string) => {
    const count = requests('catalogue').length
    type(value)
    button('Search')
    await loadedAfter(count, `search for ${value}`)
  }
  const facetsLoaded = () => !/Loading genres, release years and media libraries…/.test(text())
  const openFilters = async () => {
    const count = requests('catalogue/facets').length
    button('Filters and sort')
    await wait(
      () =>
        h1() === 'Filters and sort.' &&
        requests('catalogue/facets').length > count &&
        facetsLoaded(),
      'filters page',
    )
  }
  /** On the filters page: open a criterion and pick one option by its label. */
  const choose = async (criterion: string, option: string | RegExp) => {
    button(new RegExp(`^${criterion} · `))
    await wait(() => h1() === `${criterion}.`, `${criterion} choices`)
    button(typeof option === 'string' ? new RegExp(`^${escape(option)}( · Selected)?$`) : option)
    await wait(() => h1() === 'Filters and sort.', 'filters overview')
  }
  /** Option labels on an open choice page, in order. */
  const options = () =>
    Array.from(doc.querySelectorAll('#app .library-filters button[aria-pressed]')).map(
      (node) => node.textContent ?? '',
    )
  const apply = async () => {
    const count = requests('catalogue').length
    button('Apply filters')
    await loadedAfter(count, 'applied filters')
  }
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
    up,
    back,
    focused,
    focusedText,
    ok,
    settle,
    requests,
    queries,
    lastQuery,
    writes,
    sideEffects,
    chooseProfile,
    switchProfile,
    settledLibrary,
    shown,
    showing,
    input,
    type,
    loadedAfter,
    search,
    openFilters,
    choose,
    options,
    apply,
  }
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
