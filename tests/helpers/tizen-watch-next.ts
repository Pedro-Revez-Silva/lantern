// Fixture and TV harness for the Samsung/Tizen Watch next tests. The packaged
// TvApp runs over happy-dom against the production HTTP handler and real
// SQLite; only the DOM, the fetch transport and remote keys are simulated.
// Profiles, titles, episodes and files are synthetic native rows: nothing is
// decoded and no metadata, downloader or provider service is contacted.
// Callers compare only strings, IDs and small rows, never DOM nodes, windows,
// the app or the store.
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
  createAccount,
  profiles,
  selectProfile,
} from '../../src/server/domain.ts'
import { approvePairing } from '../../src/server/tv-devices.ts'
import type { Profile } from '../../src/lib/types.ts'

export const password = 'public-tv-watch-next-fixture'

export const deferred = () => {
  let release!: () => void, reject!: (error: Error) => void
  const promise = new Promise<void>((done, fail) => {
    release = done
    reject = fail
  })
  return { promise, release, reject }
}

/**
 * Household (administrator owner, no activity), an unrestricted Viewer and a
 * 12+ Child, all on one account.
 *
 * Viewer: `drama` (18+ series) episode D1 at 10:00 of 25:00, most recent;
 * `film` (12+ film) at 5:00 of 20:00, also requested; `saga` (12+ series)
 * S1E1 watched so S1E2 is next, also requested; requested and ready
 * `harbour` (12+ film) and `orchard` (12+ series, Specials and Season 1).
 * Child: `film` at 1:40, and `saga` S1E1 watched.
 * Lists, favourites, collections, feedback and manual and playback history
 * rows exist so tests can prove browsing leaves them alone.
 */
export async function watchNextFixture(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'tizen-watch-next-'))
  const store = new Store(join(root, 'lantern.db'), {
    demo: false,
    mediaRoot: root,
    playbackCacheRoot: join(root, 'cache'),
  })
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const account = await createAccount(store, 'watch-next-owner', password, 'Household')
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
      ('drama','Night Shift','series',18,2025,'["Drama"]'),
      ('film','Lighthouse','movie',12,2026,'["Drama"]'),
      ('saga','Saga','series',12,2024,'["Comedy"]'),
      ('harbour','Harbour','movie',12,2023,'["Drama"]'),
      ('orchard','Orchard','series',12,2022,'["Comedy"]'),
      ('idle','Idle film','movie',12,2021,'["Comedy"]')`,
  )
  store.run(
    `INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES
      ('drama',1,'Season 1',2,1),('saga',1,'Season 1',3,1),
      ('orchard',0,'Specials',1,1),('orchard',1,'Season 1',2,1)`,
  )
  store.run(
    `INSERT INTO episodes (id,title_id,season,number,name) VALUES
      ('d1','drama',1,1,'Dark one'),('d2','drama',1,2,'Dark two'),
      ('s1e1','saga',1,1,'One'),('s1e2','saga',1,2,'Two'),('s1e3','saga',1,3,'Three'),
      ('o0','orchard',0,1,'Bonus'),('o1','orchard',1,1,'First'),('o2','orchard',1,2,'Second')`,
  )
  // Real files inside the media root; browsing must never touch them.
  const media: [string, string, string | null, number][] = [
    ['f-film', 'film', null, 1200],
    ['f-harbour', 'harbour', null, 3600],
    ['f-idle', 'idle', null, 900],
    ['f-d1', 'drama', 'd1', 1500],
    ['f-d2', 'drama', 'd2', 1500],
    ['f-s1e1', 'saga', 's1e1', 1300],
    ['f-s1e2', 'saga', 's1e2', 1310],
    ['f-s1e3', 'saga', 's1e3', 1320],
    ['f-o0', 'orchard', 'o0', 600],
    ['f-o1', 'orchard', 'o1', 1400],
    ['f-o2', 'orchard', 'o2', 1400],
  ]
  for (const [file, title, episode, duration] of media) {
    const path = join(root, `${file}.mp4`)
    await writeFile(path, `Synthetic Watch next fixture ${file}`)
    store.run(
      'INSERT INTO files (id,title_id,episode_id,path,mime,duration,present) VALUES (?,?,?,?,?,?,1)',
      file,
      title,
      episode,
      path,
      'video/mp4',
      duration,
    )
  }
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
  progress('viewer', 'd1', 'drama', 600, 1500, 0, 50)
  progress('viewer', 'film', 'film', 300, 1200, 0, 30)
  progress('viewer', 's1e1', 'saga', 1300, 1300, 1, 20)
  progress('child', 'film', 'film', 100, 1200, 0, 40)
  progress('child', 's1e1', 'saga', 1300, 1300, 1, 41)
  store.run(
    `INSERT INTO viewing_sessions (id,profile_id,title_id,item_id,session_key,source,position,duration,completed) VALUES
      ('vs-play','viewer','film','film','key-play','playback',300,1200,0),
      ('vs-manual','viewer','saga','s1e1','key-manual','manual',1300,1300,1),
      ('vs-child','child','film','film','key-child','playback',100,1200,0)`,
  )
  store.run(
    `INSERT INTO interests (id,profile_id,title_id) VALUES
      ('i-film','viewer','film'),('i-saga','viewer','saga'),
      ('i-harbour','viewer','harbour'),('i-orchard','viewer','orchard'),
      ('i-child','child','harbour')`,
  )
  store.run("INSERT INTO watchlist VALUES ('viewer','orchard'),('child','film')")
  store.run("INSERT INTO favorites VALUES ('viewer','harbour')")
  store.run(
    "INSERT INTO collections (id,profile_id,name,created_at,updated_at) VALUES ('c-viewer','viewer','Evenings',1,1)",
  )
  store.run("INSERT INTO collection_titles VALUES ('c-viewer','film',0)")
  store.run(
    "INSERT INTO recommendation_feedback (profile_id,title_id,signal,updated_at) VALUES ('viewer','idle','like',1),(?,'film','hide',1)",
    owner.id,
  )
  await selectProfile(store, device, owner.id)
  const profile = (name: string) => profiles(store, device).find((p) => p.id === name) as Profile
  return { store, root, account, device, raw, owner, profile }
}
export type Fixture = Awaited<ReturnType<typeof watchNextFixture>>

/** Everything Watch next must leave alone, as one comparable string. */
export const untouched = (store: Store) =>
  JSON.stringify({
    // Fixed columns: unrelated lazy migrations may add columns during a run.
    titles: store.all('SELECT id,name,kind,year,age_rating,genres,poster FROM titles ORDER BY id'),
    episodes: store.all('SELECT id,title_id,season,number,name FROM episodes ORDER BY id'),
    files: store.all(
      'SELECT id,title_id,episode_id,path,mime,duration,present,source FROM files ORDER BY id',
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
      'SELECT profile_id,title_id,signal FROM recommendation_feedback ORDER BY profile_id,title_id',
    ),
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
      if (Date.now() > end) assert.fail(`TV Watch next view did not reach ${what}: ${text()}`)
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
  /** Any request that could start or report playback. */
  const playback = () =>
    control.sent
      .filter((r) => /^\/api\/(playback|progress|tv\/session|hls)\//.test(r.pathname))
      .map((r) => `${r.method} ${r.pathname}`)
  const chooseProfile = async (name: string) => {
    await wait(() => h1() === 'Who’s watching?', 'profile picker')
    button(name)
    await wait(() => h1() === 'Your library.' && !!find('Watch next'), 'library')
  }
  const switchProfile = async (name: string) => {
    button(/^Switch profile · /)
    await chooseProfile(name)
  }
  /** Section headings in page order. */
  const headings = () =>
    Array.from(doc.querySelectorAll('#app h2')).map((node) => node.textContent ?? '')
  /** One section's cards as `name | caption`, in page order. */
  const section = (heading: string) => {
    const grid = Array.from(doc.querySelectorAll('#app .grid')).find((node) =>
      node.getAttribute('aria-label')?.startsWith(`${heading} for `),
    )
    return grid
      ? Array.from(grid.querySelectorAll('.card')).map(
          (card) =>
            `${card.querySelector('strong')?.textContent} | ${card.querySelector('span')?.textContent}`,
        )
      : []
  }
  const gridLabels = () =>
    Array.from(doc.querySelectorAll('#app .grid')).map((g) => g.getAttribute('aria-label') ?? '')
  const loaded = () => h1() === 'Watch next.' && !!find('Reload Watch next')
  /** Menu → Watch next, waiting for the loaded page. */
  const openWatchNext = async () => {
    button('Watch next')
    await wait(loaded, 'Watch next')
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
    writes,
    playback,
    chooseProfile,
    switchProfile,
    headings,
    section,
    gridLabels,
    loaded,
    openWatchNext,
  }
}
