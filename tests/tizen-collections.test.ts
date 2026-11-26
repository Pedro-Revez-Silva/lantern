// Samsung/Tizen private collections, driven through the packaged TvApp over
// happy-dom, the production HTTP handler and real SQLite. Only the TV
// boundary is simulated: the DOM, the fetch transport and remote keys.
// Profiles, titles and the one file are synthetic native rows; nothing is
// decoded and no metadata, downloader or provider service is contacted.
// Failures compare only strings, IDs and small row objects, never DOM nodes.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Window } from 'happy-dom'
import { TvApp } from '../clients/tizen/main.ts'
import { collectionPlan } from '../clients/tizen/collections.ts'
import { Store, id, digest } from '../src/server/store.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  active,
  attachAccount,
  createAccount,
  profiles,
  selectProfile,
} from '../src/server/domain.ts'
import { collectTitle, createCollection, editCollection } from '../src/server/collections.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import type { Profile } from '../src/lib/types.ts'

const password = 'public-tv-collections-fixture'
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
 * A file-backed 12+ film, a 12+ series, an 18+ film and an unclassified film.
 * Viewer has list, favourite, progress and history rows that must not change.
 */
async function collectionsFixture(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'tizen-collections-'))
  const store = new Store(join(root, 'lantern.db'), {
    demo: false,
    mediaRoot: root,
    playbackCacheRoot: join(root, 'cache'),
  })
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const account = await createAccount(store, 'collections-owner', password, 'Household')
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
    "INSERT INTO titles (id,name,kind,age_rating,year) VALUES ('film','Film','movie',12,2026),('saga','Saga','series',12,2024),('adult','Adult film','movie',18,2025),('unknown','Unknown film','movie',NULL,2023)",
  )
  store.run(
    "INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES ('saga',1,'Season 1',1,1)",
  )
  store.run(
    "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('s1e1','saga',1,1,'One')",
  )
  // A real file inside the media root; collections must never touch it.
  const file = join(root, 'synthetic-film.mp4')
  await writeFile(file, 'Synthetic collection file fixture')
  store.run(
    "INSERT INTO files (id,title_id,path,mime,duration,present) VALUES ('f-film','film',?,'video/mp4',1200,1)",
    file,
  )
  store.run("INSERT INTO watchlist VALUES ('viewer','film')")
  store.run("INSERT INTO favorites VALUES ('viewer','saga')")
  store.run(
    "INSERT INTO progress (profile_id,item_id,title_id,position,duration) VALUES ('viewer','film','film',300,1200)",
  )
  store.run(
    "INSERT INTO viewing_sessions (id,profile_id,title_id,item_id,session_key,source,position,duration,completed) VALUES ('vs-1','viewer','film','film','key-vs-1','playback',300,1200,0)",
  )
  await selectProfile(store, device, owner.id)
  const profile = (name: string) => profiles(store, device).find((p) => p.id === name) as Profile
  return { store, root, file, account, device, raw, owner, profile }
}
type Fixture = Awaited<ReturnType<typeof collectionsFixture>>

/** Everything collections must leave alone, as one comparable string. */
const untouched = (store: Store) =>
  JSON.stringify({
    // Fixed columns: unrelated lazy migrations may add columns during a run.
    titles: store.all('SELECT id,name,kind,year,age_rating,poster FROM titles ORDER BY id'),
    files: store.all(
      'SELECT id,title_id,episode_id,path,mime,duration,present,source FROM files ORDER BY id',
    ),
    watchlist: store.all('SELECT * FROM watchlist ORDER BY profile_id,title_id'),
    favorites: store.all('SELECT * FROM favorites ORDER BY profile_id,title_id'),
    progress: store.all('SELECT * FROM progress ORDER BY profile_id,item_id'),
    sessions: store.all('SELECT * FROM viewing_sessions ORDER BY id'),
    interests: store.all('SELECT * FROM interests ORDER BY rowid'),
  })
const rows = (store: Store, profile?: string) =>
  (
    store.all(
      'SELECT id,profile_id,name,description,archived_at FROM collections WHERE (? IS NULL OR profile_id=?) ORDER BY created_at,rowid',
      profile ?? null,
      profile ?? null,
    ) as {
      id: string
      profile_id: string
      name: string
      description: string
      archived_at: number | null
    }[]
  ).map((row) => ({ ...row, archived: row.archived_at != null }))
const members = (store: Store, collection: string) =>
  store
    .all(
      'SELECT title_id FROM collection_titles WHERE collection_id=? ORDER BY position',
      collection,
    )
    .map((row) => row.title_id as string)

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
    return response
  }
  const app = new TvApp('http://lantern.local')
  t.after(async () => {
    control.hold = null
    control.after = null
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
      if (Date.now() > end) assert.fail(`TV collections view did not reach ${what}: ${text()}`)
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
  const nameField = () =>
    doc.querySelector('input[aria-label="Collection name"]') as unknown as HTMLInputElement
  const descriptionField = () =>
    doc.querySelector(
      'textarea[aria-label="Collection description"]',
    ) as unknown as HTMLTextAreaElement
  /** Remote keyboard typing into the focused field, leaving the caret at the end. */
  const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    assert.ok(focused() === field, `the field has focus, currently: ${focusedText()}`)
    field.value = value
    field.setSelectionRange(value.length, value.length)
    field.dispatchEvent(new win.Event('input', { bubbles: true }) as never)
  }
  const requests = (pathname: string, method = 'GET') =>
    control.sent.filter((r) => r.method === method && r.pathname === `/api/${pathname}`)
  const collectionWrites = () =>
    control.sent.filter((r) => r.method === 'POST' && r.pathname.startsWith('/api/collections'))
  const chooseProfile = async (name: string) => {
    await wait(() => h1() === 'Who’s watching?', 'profile picker')
    button(name)
    await wait(() => h1() === 'Your library.' && !!find('Collections'), 'library')
  }
  const switchProfile = async (name: string) => {
    button(/^Switch profile · /)
    await chooseProfile(name)
  }
  /** Menu → Collections, waiting for the loaded list. */
  const openCollections = async () => {
    button('Collections')
    await wait(() => h1() === 'Collections.' && !!find('Show archived collections'), 'collections')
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
    await wait(() => h1() === name && !!find('Manage collections'), `${name} details`)
  }
  const manage = async (name: string) => {
    button('Manage collections')
    await wait(
      () => h1() === `Collections for ${name}` && !!find('Back to title details'),
      'title collections',
    )
  }
  /** Collection row labels on the current page. */
  const rowsShown = (group: string) =>
    Array.from(doc.querySelectorAll(`[aria-label="${group}"] button`)).map((b) => b.textContent)
  const cards = () =>
    Array.from(doc.querySelectorAll('.card strong')).map((node) => node.textContent ?? '')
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
    nameField,
    descriptionField,
    type,
    requests,
    collectionWrites,
    chooseProfile,
    switchProfile,
    openCollections,
    openTitle,
    manage,
    rowsShown,
    cards,
  }
}
type Ui = Awaited<ReturnType<typeof tvHarness>>
/** Opens one collection row from the current list page. */
const openRow = async (ui: Ui, label: RegExp, name: string) => {
  ui.button(label)
  await ui.wait(() => ui.h1() === name && !!ui.find('Edit details'), `${name} details`)
}

test('collection editor plans mirror the server limits and send trimmed text', () => {
  assert.equal(collectionPlan('   ', '').blocked, 'Enter a collection name.')
  assert.equal(collectionPlan('x'.repeat(100), '').blocked, null)
  assert.match(collectionPlan('x'.repeat(101), '').blocked ?? '', /up to 100 characters/)
  assert.equal(
    collectionPlan(`  ${'x'.repeat(100)}  `, '').blocked,
    null,
    'trimmed like the server',
  )
  assert.equal(collectionPlan('A', 'd'.repeat(1000)).blocked, null)
  assert.match(collectionPlan('A', 'd'.repeat(1001)).blocked ?? '', /up to 1000 characters/)
  assert.deepEqual(collectionPlan('  A  ', '  B  ').body, { name: 'A', description: 'B' })
  assert.equal(
    collectionPlan(' A ', 'B ', { name: 'A', description: 'B' }).blocked,
    'No changes to save.',
  )
})

test('Samsung creates a private collection from the menu; typing, Cancel and Back write nothing', async (t) => {
  const f = await collectionsFixture(t)
  const before = untouched(f.store)
  const ui = await tvHarness(t, f)
  await ui.openCollections()
  assert.equal(ui.requests('collections').at(-1)!.path, '/api/collections?archived=false')
  assert.equal(ui.requests('collections').at(-1)!.profile, 'viewer')
  assert.match(ui.text(), /No collections yet\. Create one, then add titles from their details\./)
  assert.match(ui.text(), /Private to Viewer\. Other profiles, including household administrators/)
  assert.match(ui.text(), /up to 100 collections, including archived ones, with up to 500 titles/)
  assert.equal(ui.focusedText(), 'Create collection')
  ui.ok()
  await ui.wait(() => ui.h1() === 'Create a collection', 'editor')
  assert.ok(ui.focused() === ui.nameField(), 'the name field has the first focus')
  assert.equal(ui.nameField().maxLength, 100)
  assert.equal(ui.descriptionField().maxLength, 1000)
  assert.equal(ui.get('Create collection').disabled, true)
  assert.match(ui.text(), /Enter a collection name\./)
  ui.type(ui.nameField(), '  Weekend films  ')
  assert.match(ui.text(), /Name 13 of 100 characters · Description 0 of 1000 characters/)
  await ui.settle()
  assert.equal(ui.collectionWrites().length, 0, 'typing sends nothing')
  ui.back()
  await ui.wait(() => ui.h1() === 'Collections.' && !!ui.find('Create collection'), 'list again')
  // Cancel is also unsent.
  ui.button('Create collection')
  await ui.wait(() => ui.h1() === 'Create a collection')
  ui.type(ui.nameField(), 'Never saved')
  ui.downTo(/^Cancel$/)
  ui.ok()
  await ui.wait(() => ui.h1() === 'Collections.' && !!ui.find('Create collection'))
  assert.equal(ui.collectionWrites().length, 0)
  assert.deepEqual(rows(f.store), [])

  ui.button('Create collection')
  await ui.wait(() => ui.h1() === 'Create a collection')
  ui.type(ui.nameField(), '  Weekend films  ')
  ui.down()
  ui.type(ui.descriptionField(), '  For Saturday nights  ')
  ui.down()
  assert.equal(ui.focusedText(), 'Create collection')
  // Busy guard: a held save shows its state, and a repeated press sends nothing more.
  const gate = deferred()
  ui.control.hold = (path, method) =>
    path === '/api/collections' && method === 'POST' ? gate.promise : undefined
  ui.ok()
  await ui.settle()
  const busy = ui.get('Creating…')
  assert.equal(busy.disabled, true)
  assert.equal(busy.getAttribute('aria-busy'), 'true')
  assert.equal(ui.nameField().disabled, true)
  assert.equal(ui.get('Cancel').disabled, true)
  busy.click()
  busy.onclick?.(new ui.doc.defaultView!.MouseEvent('click') as never)
  await ui.settle()
  assert.equal(ui.requests('collections', 'POST').length, 1, 'one press, one write')
  ui.control.hold = null
  gate.release()
  await ui.wait(() => ui.h1() === 'Weekend films', 'created collection')
  const [post] = ui.requests('collections', 'POST')
  assert.equal(post.profile, 'viewer')
  assert.deepEqual(post.body, { name: 'Weekend films', description: 'For Saturday nights' })
  assert.equal(post.status, 200)
  const [row] = rows(f.store)
  assert.match(row.id, /^[a-f0-9]{32}$/)
  assert.deepEqual(
    {
      profile: row.profile_id,
      name: row.name,
      description: row.description,
      archived: row.archived,
    },
    {
      profile: 'viewer',
      name: 'Weekend films',
      description: 'For Saturday nights',
      archived: false,
    },
  )
  assert.match(ui.text(), /Collection created for Viewer\. Add titles from their details/)
  assert.match(ui.text(), /Active · 0 titles available to this profile/)
  assert.match(ui.text(), /No titles available to this profile are in this collection\./)
  ui.back()
  await ui.wait(() => ui.h1() === 'Collections.' && !!ui.find(/^Weekend films/))
  assert.deepEqual(ui.rowsShown('Your collections'), ['Weekend films · 0 titles'])
  assert.equal(ui.focusedText(), 'Weekend films · 0 titles', 'the first collection has focus')
  const description = ui.doc.getElementById(`collection-${row.id}`)
  assert.equal(description?.textContent, 'For Saturday nights')
  assert.equal(ui.focused()?.getAttribute('aria-describedby'), `collection-${row.id}`)
  assert.equal(untouched(f.store), before, 'catalogue, files, list, progress and history unchanged')
  assert.equal(await readFile(f.file, 'utf8'), 'Synthetic collection file fixture')
  assert.equal(ui.message(), '')
})

test('Samsung editor mirrors limits and keeps choices on duplicate and collection-limit refusals', async (t) => {
  const f = await collectionsFixture(t)
  const viewer = f.profile('viewer')
  createCollection(f.store, viewer, 'Weekend films', 'Original')
  const ui = await tvHarness(t, f)
  await ui.openCollections()
  ui.button('Create collection')
  await ui.wait(() => ui.h1() === 'Create a collection')
  ui.type(ui.nameField(), 'x'.repeat(101))
  assert.match(ui.text(), /Use up to 100 characters for the name\./)
  assert.equal(ui.get('Create collection').disabled, true)
  ui.type(ui.nameField(), '   ')
  assert.equal(ui.get('Create collection').disabled, true)
  ui.type(ui.nameField(), 'WEEKEND FILMS')
  ui.down()
  ui.type(ui.descriptionField(), 'd'.repeat(1001))
  assert.match(ui.text(), /Use up to 1000 characters for the description\./)
  assert.equal(ui.get('Create collection').disabled, true)
  ui.type(ui.descriptionField(), 'Duplicate attempt')
  ui.down()
  ui.ok()
  await ui.wait(() => !!ui.message(), 'duplicate refusal')
  assert.equal(ui.message(), 'Choose a different collection name.')
  assert.equal(ui.requests('collections', 'POST').at(-1)!.status, 409)
  assert.ok(ui.focused() === ui.nameField(), 'focus returns to the name')
  assert.equal(ui.nameField().value, 'WEEKEND FILMS')
  assert.equal(ui.descriptionField().value, 'Duplicate attempt')
  assert.equal(ui.get('Create collection').disabled, false)
  assert.equal(rows(f.store).length, 1)

  // 100 collections in total, including archived ones, is the server limit.
  for (let i = 1; i < 100; i++) {
    const made = createCollection(f.store, viewer, `Filler ${i}`)
    if (i % 2)
      editCollection(f.store, viewer, made.id, { name: made.name, description: '', archived: true })
  }
  ui.type(ui.nameField(), 'Fresh name')
  ui.downTo(/^Create collection$/)
  ui.ok()
  await ui.wait(() => /100 collection limit/.test(ui.message()), 'limit refusal')
  assert.equal(ui.requests('collections', 'POST').at(-1)!.status, 409)
  assert.equal(ui.focusedText(), 'Create collection', 'a limit refusal keeps focus on Save')
  assert.equal(ui.nameField().value, 'Fresh name')
  assert.equal(ui.descriptionField().value, 'Duplicate attempt')
  assert.equal(rows(f.store).length, 100)
  assert.equal(rows(f.store, 'viewer').filter((r) => r.name === 'Fresh name').length, 0)
  ui.back()
  await ui.wait(() => ui.h1() === 'Collections.' && !!ui.find(/^Weekend films/))
  assert.equal(ui.collectionWrites().length, 2, 'only the two explicit saves were sent')
})

test('Samsung edits metadata, keeps archive state and shows a changed collection before saving', async (t) => {
  const f = await collectionsFixture(t)
  const viewer = f.profile('viewer')
  const made = createCollection(f.store, viewer, 'Weekend films', 'Old notes')
  const before = untouched(f.store)
  const ui = await tvHarness(t, f)
  await ui.openCollections()
  await openRow(ui, /^Weekend films/, 'Weekend films')
  ui.button('Edit details')
  await ui.wait(() => ui.h1() === 'Edit Weekend films', 'metadata editor')
  assert.equal(ui.nameField().value, 'Weekend films')
  assert.equal(ui.descriptionField().value, 'Old notes')
  assert.equal(ui.get('Save changes').disabled, true)
  assert.match(ui.text(), /No changes to save\./)
  ui.type(ui.nameField(), 'Sunday films ')
  ui.downTo(/^Save changes$/)
  ui.ok()
  await ui.wait(() => ui.h1() === 'Sunday films', 'saved details')
  assert.match(ui.text(), /Collection details saved\./)
  const writes = ui.collectionWrites()
  assert.equal(writes.length, 1)
  assert.equal(writes[0].path, `/api/collections/${made.id}`)
  assert.deepEqual(writes[0].body, {
    name: 'Sunday films',
    description: 'Old notes',
    archived: false,
  })
  assert.equal(writes[0].profile, 'viewer')

  // Another device archives and edits it while this editor is open.
  ui.button('Edit details')
  await ui.wait(() => ui.h1() === 'Edit Sunday films')
  editCollection(f.store, viewer, made.id, {
    name: 'Sunday films',
    description: 'From the web',
    archived: true,
  })
  ui.down()
  ui.type(ui.descriptionField(), 'From the TV')
  ui.down()
  ui.ok()
  await ui.wait(() => /changed since you opened it/.test(ui.text()), 'latest copy shown')
  assert.equal(ui.collectionWrites().length, 1, 'nothing is sent from a stale review')
  assert.match(ui.text(), /Latest: “Sunday films” · From the web · Archived/)
  assert.equal(ui.descriptionField().value, 'From the TV', 'typed text is kept')
  assert.equal(ui.focusedText(), 'Save changes')
  ui.ok()
  await ui.wait(() => ui.h1() === 'Sunday films' && /Collection details saved/.test(ui.text()))
  assert.deepEqual(ui.collectionWrites().at(-1)!.body, {
    name: 'Sunday films',
    description: 'From the TV',
    archived: true,
  })
  const [row] = rows(f.store)
  assert.equal(row.archived, true, 'an edit never silently restores')
  assert.equal(row.description, 'From the TV')
  assert.ok(ui.find('Restore collection'))
  assert.equal(untouched(f.store), before)
})

test('Samsung archive confirmation keeps titles, reviews a changed collection and restores explicitly', async (t) => {
  const f = await collectionsFixture(t)
  const viewer = f.profile('viewer')
  const made = createCollection(f.store, viewer, 'Weekend')
  collectTitle(f.store, viewer, made.id, 'film', true)
  collectTitle(f.store, viewer, made.id, 'saga', true)
  const before = untouched(f.store)
  const ui = await tvHarness(t, f)
  await ui.openCollections()
  assert.deepEqual(ui.rowsShown('Your collections'), ['Weekend · 2 titles'])
  await openRow(ui, /^Weekend/, 'Weekend')
  assert.deepEqual(ui.cards(), ['Film', 'Saga'])
  ui.button('Archive collection')
  await ui.wait(() => ui.h1() === 'Archive Weekend?', 'archive confirmation')
  assert.equal(ui.focusedText(), 'Keep collection', 'the safe choice has first focus')
  assert.deepEqual(ui.buttons(), ['Keep collection', 'Archive collection'])
  assert.match(ui.text(), /keeps “Weekend”, its description and all of its titles/)
  assert.match(ui.text(), /restore it at any time/)
  assert.match(
    ui.text(),
    /Nothing is deleted: titles, files, requests, watch progress and viewing history/,
  )
  ui.ok()
  await ui.wait(() => ui.h1() === 'Weekend' && !!ui.find('Archive collection'), 'kept')
  assert.equal(ui.collectionWrites().length, 0, 'Keep collection writes nothing')

  ui.button('Archive collection')
  await ui.wait(() => ui.h1() === 'Archive Weekend?')
  // Renamed elsewhere after this review was loaded.
  editCollection(f.store, viewer, made.id, {
    name: 'Weekend plans',
    description: 'Web',
    archived: false,
  })
  ui.down()
  assert.equal(ui.focusedText(), 'Archive collection')
  ui.ok()
  await ui.wait(() => ui.h1() === 'Archive Weekend plans?', 'latest copy for review')
  assert.match(ui.text(), /changed since you reviewed it, so nothing was archived/)
  assert.match(ui.text(), /Latest: “Weekend plans” · Web · Active/)
  assert.equal(ui.collectionWrites().length, 0)
  assert.equal(ui.focusedText(), 'Keep collection')
  const archiveGate = deferred()
  ui.control.hold = (path, method) =>
    method === 'POST' && path === `/api/collections/${made.id}` ? archiveGate.promise : undefined
  ui.down()
  ui.ok()
  await ui.wait(() => !!ui.find('Archiving…'), 'archive busy state')
  assert.equal(
    ui.get('Keep collection').disabled,
    true,
    'Keep cannot cancel an already sent archive',
  )
  ui.get('Keep collection').click()
  assert.equal(ui.h1(), 'Archive Weekend plans?')
  ui.control.hold = null
  archiveGate.release()
  await ui.wait(() => ui.h1() === 'Weekend plans' && /Collection archived/.test(ui.text()))
  assert.deepEqual(
    ui.collectionWrites().map((w) => w.body),
    [{ name: 'Weekend plans', description: 'Web', archived: true }],
  )
  assert.equal(rows(f.store)[0].archived, true)
  assert.deepEqual(members(f.store, made.id), ['film', 'saga'], 'archive keeps membership')
  // Archived collections stay browsable but offer no membership change here.
  assert.deepEqual(ui.cards(), ['Film', 'Saga'])
  assert.match(ui.text(), /Restore it to add or remove titles/)
  assert.ok(!ui.find('Archive collection'))
  assert.ok(!ui.buttons().some((label) => /delete|remove/i.test(label)))
  ui.back()
  await ui.wait(() => ui.h1() === 'Archived collections.' && !!ui.find(/^Weekend plans/))
  assert.deepEqual(ui.rowsShown('Archived collections'), ['Weekend plans · 2 titles · Archived'])
  assert.ok(!ui.find('Create collection'), 'new collections are created from the active list')

  // A same-named active collection makes the server refuse the restore.
  createCollection(f.store, viewer, 'weekend PLANS')
  await openRow(ui, /^Weekend plans/, 'Weekend plans')
  ui.button('Restore collection')
  await ui.wait(() => !!ui.message(), 'restore refusal')
  assert.match(ui.message(), /^Choose a different collection name\. Another active collection/)
  assert.equal(ui.focusedText(), 'Restore collection')
  assert.equal(ui.collectionWrites().at(-1)!.status, 409)
  assert.equal(rows(f.store)[0].archived, true)
  // Rename while archived, then restore.
  ui.button('Edit details')
  await ui.wait(() => ui.h1() === 'Edit Weekend plans')
  assert.match(ui.text(), /This collection is archived\. Saving keeps it archived\./)
  ui.type(ui.nameField(), 'Old weekend')
  ui.downTo(/^Save changes$/)
  ui.ok()
  await ui.wait(() => ui.h1() === 'Old weekend' && !!ui.find('Restore collection'))
  assert.equal(rows(f.store)[0].archived, true)
  ui.button('Restore collection')
  await ui.wait(() => /Collection restored/.test(ui.text()), 'restored')
  assert.deepEqual(ui.collectionWrites().at(-1)!.body, {
    name: 'Old weekend',
    description: 'Web',
    archived: false,
  })
  assert.equal(rows(f.store)[0].archived, false)
  assert.deepEqual(members(f.store, made.id), ['film', 'saga'], 'restore keeps membership')
  assert.ok(ui.find('Archive collection'))
  // A restore reviewed from a stale page shows the latest copy instead.
  editCollection(f.store, viewer, made.id, {
    name: 'Old weekend',
    description: 'Web',
    archived: true,
  })
  ui.back()
  await ui.wait(() => ui.h1() === 'Collections.')
  ui.button('Show archived collections')
  await ui.wait(() => ui.h1() === 'Archived collections.' && !!ui.find(/^Old weekend/))
  await openRow(ui, /^Old weekend/, 'Old weekend')
  editCollection(f.store, viewer, made.id, {
    name: 'Old weekend',
    description: 'Changed',
    archived: true,
  })
  const writes = ui.collectionWrites().length
  ui.button('Restore collection')
  await ui.wait(() => /nothing was restored/.test(ui.text()), 'stale restore')
  assert.equal(ui.collectionWrites().length, writes)
  assert.match(ui.text(), /Latest: “Old weekend” · Changed · Archived/)
  assert.equal(rows(f.store)[0].archived, true)
  assert.equal(untouched(f.store), before, 'catalogue, files, list, progress and history unchanged')
  assert.equal(await readFile(f.file, 'utf8'), 'Synthetic collection file fixture')
})

test('Samsung manages exact membership from title details, one write per press, with retry and archived refusal', async (t) => {
  const f = await collectionsFixture(t)
  const viewer = f.profile('viewer')
  const night = createCollection(f.store, viewer, 'Movie night')
  collectTitle(f.store, viewer, night.id, 'film', true)
  const binge = createCollection(f.store, viewer, 'Series binge')
  const old = createCollection(f.store, viewer, 'Old')
  collectTitle(f.store, viewer, old.id, 'film', true)
  editCollection(f.store, viewer, old.id, { name: 'Old', description: '', archived: true })
  const ownerPicks = createCollection(f.store, f.owner, 'Owner picks')
  collectTitle(f.store, f.owner, ownerPicks.id, 'film', true)
  const before = untouched(f.store)
  const ui = await tvHarness(t, f)
  await ui.openTitle('Film')
  await ui.manage('Film')
  const load = ui.requests('collections').at(-1)!
  assert.equal(load.path, '/api/collections?title=film')
  assert.equal(load.profile, 'viewer')
  const shown = ui.rowsShown('Collections for Film').sort()
  assert.deepEqual(shown, [
    'Movie night · Included · 1 title',
    'Series binge · Not included · 0 titles',
  ])
  assert.equal(ui.get(/^Movie night/).getAttribute('aria-pressed'), 'true')
  assert.equal(ui.get(/^Series binge/).getAttribute('aria-pressed'), 'false')
  assert.ok(!ui.find(/^Old/), 'archived collections are not offered')
  assert.ok(!ui.find(/^Owner picks/), 'another profile’s collections are not offered')
  assert.match(ui.text(), /Your list, favourites and watch progress are not changed/)
  assert.match(ui.focusedText(), /^(Movie night|Series binge)/, 'a collection has first focus')

  // Add, with a held write and a repeated press.
  const gate = deferred()
  ui.control.hold = (path, method) => (method === 'POST' ? gate.promise : undefined)
  const row = ui.get(/^Series binge/)
  row.focus()
  ui.ok()
  await ui.settle()
  assert.equal(row.textContent, 'Series binge · Adding…')
  assert.equal(row.getAttribute('aria-busy'), 'true')
  assert.equal(ui.get(/^Movie night/).disabled, true, 'one change at a time')
  row.onclick?.(new ui.doc.defaultView!.MouseEvent('click') as never)
  ui.get(/^Movie night/).onclick?.(new ui.doc.defaultView!.MouseEvent('click') as never)
  await ui.settle()
  assert.equal(ui.collectionWrites().length, 1)
  ui.control.hold = null
  gate.release()
  await ui.wait(() => row.textContent === 'Series binge · Included · 1 title', 'added')
  assert.ok(ui.focused() === row, 'focus stays on the row')
  assert.equal(row.getAttribute('aria-pressed'), 'true')
  assert.match(ui.text(), /Film is in Series binge\./)
  assert.deepEqual(ui.collectionWrites()[0].body, { included: true })
  assert.equal(ui.collectionWrites()[0].path, `/api/collections/${binge.id}/titles/film`)
  assert.equal(ui.collectionWrites()[0].profile, 'viewer')
  assert.deepEqual(members(f.store, binge.id), ['film'])

  // A network failure keeps the server state shown and offers retry.
  ui.control.hold = (path, method) =>
    method === 'POST' ? Promise.reject(new Error('Network unavailable.')) : undefined
  ui.ok()
  await ui.wait(() => !!ui.message(), 'failed removal')
  assert.equal(ui.message(), 'Network unavailable.')
  assert.equal(row.textContent, 'Last known: Series binge · Included · 1 title')
  assert.match(ui.text(), /Series binge change could not be confirmed/)
  assert.equal(row.getAttribute('aria-pressed'), 'mixed')
  assert.ok(ui.focused() === row)
  assert.deepEqual(members(f.store, binge.id), ['film'])
  ui.control.hold = null
  ui.ok()
  await ui.wait(
    () => row.textContent === 'Series binge · Not included · 0 titles',
    'retried removal',
  )
  assert.equal(ui.message(), '')
  assert.deepEqual(members(f.store, binge.id), [])
  assert.deepEqual(ui.collectionWrites().at(-1)!.body, { included: false })

  // Archived on another device: the server refuses, nothing is restored.
  editCollection(f.store, viewer, night.id, {
    name: 'Movie night',
    description: '',
    archived: true,
  })
  const nightRow = ui.get(/^Movie night/)
  nightRow.focus()
  ui.ok()
  await ui.wait(() => !!ui.message(), 'archived refusal')
  assert.equal(ui.message(), 'Restore this collection before changing its titles.')
  assert.equal(ui.collectionWrites().at(-1)!.status, 409)
  assert.equal(nightRow.textContent, 'Movie night · Included · 1 title')
  assert.equal(rows(f.store).find((r) => r.id === night.id)!.archived, true)
  assert.deepEqual(members(f.store, night.id), ['film'])
  ui.button('Reload collections')
  await ui.wait(() => ui.h1() === 'Collections for Film' && !ui.find(/^Movie night/), 'reloaded')
  assert.deepEqual(ui.rowsShown('Collections for Film'), ['Series binge · Not included · 0 titles'])
  assert.deepEqual(members(f.store, ownerPicks.id), ['film'], 'other profiles are untouched')
  assert.deepEqual(members(f.store, old.id), ['film'])
  assert.equal(untouched(f.store), before, 'list, favourite, progress and history unchanged')
  ui.back()
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Manage collections'), 'title details')
  assert.ok(ui.find('Remove from my list'), 'saved-list state is unchanged')
})

test('Samsung membership retains an unknown outcome after a lost response and retries the intended change safely', async (t) => {
  const f = await collectionsFixture(t)
  const mine = createCollection(f.store, f.profile('viewer'), 'Lost response')
  const before = untouched(f.store)
  const ui = await tvHarness(t, f)
  await ui.openTitle('Film')
  await ui.manage('Film')
  const row = ui.get(/^Lost response/)
  const loseResponse = () => {
    ui.control.after = (path, method) =>
      method === 'POST' && path === `/api/collections/${mine.id}/titles/film`
        ? Promise.reject(new Error('Response lost after saving.'))
        : undefined
  }
  loseResponse()
  row.click()
  await ui.wait(() => !!ui.message(), 'lost add response')
  assert.deepEqual(members(f.store, mine.id), ['film'], 'the real handler saved the add')
  assert.match(row.textContent ?? '', /Last known: Lost response · Not included/)
  assert.equal(row.getAttribute('aria-pressed'), 'mixed')
  assert.match(ui.text(), /change could not be confirmed/)
  assert.doesNotMatch(ui.text(), /Lost response was not changed/)
  ui.control.after = null
  editCollection(f.store, f.profile('viewer'), mine.id, {
    name: 'Lost response',
    description: '',
    archived: true,
  })
  row.click()
  await ui.wait(() => /Restore this collection/.test(ui.message()), 'refused retry')
  assert.equal(
    row.getAttribute('aria-pressed'),
    'mixed',
    'a refused retry cannot resolve the earlier lost response',
  )
  assert.match(row.textContent ?? '', /Last known/)
  editCollection(f.store, f.profile('viewer'), mine.id, {
    name: 'Lost response',
    description: '',
    archived: false,
  })
  row.click()
  await ui.wait(() => row.textContent === 'Lost response · Included · 1 title', 'add retry')
  assert.deepEqual(
    ui.collectionWrites().map((w) => w.body),
    [{ included: true }, { included: true }, { included: true }],
  )
  assert.deepEqual(members(f.store, mine.id), ['film'], 'retry adds no duplicate membership')
  loseResponse()
  row.click()
  await ui.wait(() => !!ui.message(), 'lost remove response')
  assert.deepEqual(members(f.store, mine.id), [], 'the real handler saved the removal')
  assert.match(row.textContent ?? '', /Last known: Lost response · Included/)
  assert.equal(row.getAttribute('aria-pressed'), 'mixed')
  ui.control.after = null
  row.click()
  await ui.wait(() => row.textContent === 'Lost response · Not included · 0 titles', 'remove retry')
  assert.deepEqual(
    ui
      .collectionWrites()
      .slice(3)
      .map((w) => w.body),
    [{ included: false }, { included: false }],
  )
  assert.equal(row.getAttribute('aria-pressed'), 'false')
  assert.deepEqual(members(f.store, mine.id), [])
  assert.equal(untouched(f.store), before)
})

test('Samsung offers a create path when no collection is active and never adds a title automatically', async (t) => {
  const f = await collectionsFixture(t)
  const viewer = f.profile('viewer')
  const old = createCollection(f.store, viewer, 'Old shows')
  editCollection(f.store, viewer, old.id, { name: 'Old shows', description: '', archived: true })
  const ui = await tvHarness(t, f)
  await ui.openTitle('Saga')
  await ui.manage('Saga')
  assert.match(ui.text(), /You have no active collections yet\. Create one, then add Saga to it\./)
  assert.equal(ui.focusedText(), 'Create collection')
  ui.ok()
  await ui.wait(() => ui.h1() === 'Create a collection')
  ui.back()
  await ui.wait(() => ui.h1() === 'Collections for Saga' && !!ui.find('Create collection'))
  assert.equal(ui.collectionWrites().length, 0, 'Back from the editor writes nothing')
  ui.button('Create collection')
  await ui.wait(() => ui.h1() === 'Create a collection')
  ui.type(ui.nameField(), 'Box sets')
  ui.downTo(/^Create collection$/)
  ui.ok()
  await ui.wait(
    () => /Created “Box sets”\. Choose it to add Saga\./.test(ui.text()),
    'back to title',
  )
  assert.equal(ui.h1(), 'Collections for Saga')
  assert.deepEqual(ui.rowsShown('Collections for Saga'), ['Box sets · Not included · 0 titles'])
  const made = rows(f.store, 'viewer').find((r) => r.name === 'Box sets')!
  assert.deepEqual(members(f.store, made.id), [], 'creating does not add the title')
  assert.equal(rows(f.store, 'viewer').find((r) => r.id === old.id)!.archived, true)
  assert.equal(ui.collectionWrites().length, 1)
  ui.button('Back to title details')
  await ui.wait(() => ui.h1() === 'Saga' && !!ui.find('Manage collections'))
})

test('Samsung collections are own-profile only, even for administrators, and follow age limits', async (t) => {
  const f = await collectionsFixture(t)
  const viewer = f.profile('viewer')
  const ownerPicks = createCollection(f.store, f.owner, 'Owner picks', 'Admin only')
  collectTitle(f.store, f.owner, ownerPicks.id, 'film', true)
  const mine = createCollection(f.store, viewer, 'Viewer picks')
  // The Child collected 18+ and unclassified titles while unrestricted.
  f.store.run("UPDATE profiles SET age_limit=NULL WHERE id='child'")
  const kids = createCollection(f.store, f.profile('child'), 'Kids')
  for (const title of ['film', 'adult', 'unknown'])
    collectTitle(f.store, f.profile('child'), kids.id, title, true)
  f.store.run("UPDATE profiles SET age_limit=12 WHERE id='child'")

  const ui = await tvHarness(t, f)
  await ui.openCollections()
  assert.deepEqual(ui.rowsShown('Your collections'), ['Viewer picks · 0 titles'])
  const open = (id: string) =>
    (ui.app as unknown as { collection(id: string): Promise<void> }).collection(id)
  await open(ownerPicks.id)
  await ui.wait(() => !!ui.find('Retry'), 'foreign collection refused')
  assert.equal(ui.message(), 'Collection unavailable.')
  assert.match(ui.text(), /Lantern could not load this collection\./)
  assert.ok(!/Owner picks|Admin only/.test(ui.text()))
  assert.equal(ui.focusedText(), 'Retry')
  ui.button('Back')
  await ui.wait(() => ui.h1() === 'Collections.' && !!ui.find(/^Viewer picks/))

  // The household administrator sees only its own collections.
  await ui.switchProfile('Household')
  await ui.openCollections()
  assert.deepEqual(ui.rowsShown('Your collections'), ['Owner picks · 1 title'])
  await open(mine.id)
  await ui.wait(() => !!ui.find('Retry'))
  assert.equal(ui.message(), 'Collection unavailable.')
  assert.ok(!/Viewer picks/.test(ui.text()))
  ui.button('Back')
  await ui.wait(() => ui.h1() === 'Collections.')

  // The Child sees only titles inside its age limit, in counts and details.
  ui.button('Library')
  await ui.wait(() => ui.h1() === 'Your library.')
  await ui.switchProfile('Child')
  await ui.openCollections()
  assert.deepEqual(ui.rowsShown('Your collections'), ['Kids · 1 title'])
  await openRow(ui, /^Kids/, 'Kids')
  assert.deepEqual(ui.cards(), ['Film'])
  assert.match(ui.text(), /1 title available to this profile/)
  assert.ok(!/Adult film|Unknown film/.test(ui.text()))
  ui.back()
  await ui.wait(() => ui.h1() === 'Collections.' && !!ui.find(/^Kids/))
  await ui.openTitle('Film')
  await ui.manage('Film')
  assert.deepEqual(ui.rowsShown('Collections for Film'), ['Kids · Included · 1 title'])
  assert.deepEqual(members(f.store, kids.id), ['film', 'adult', 'unknown'], 'hidden rows are kept')
  for (const write of ui.collectionWrites()) assert.fail(`unexpected write ${write.path}`)
  for (const sent of ui.control.sent.filter((r) => r.pathname.startsWith('/api/collections')))
    assert.ok(sent.profile, `${sent.path} carries a profile`)
})

test('Samsung discards delayed collection loads, saves and failures after Back or a profile switch', async (t) => {
  const f = await collectionsFixture(t)
  const viewer = f.profile('viewer')
  const night = createCollection(f.store, viewer, 'Movie night')
  const ui = await tvHarness(t, f)

  // 1. A list load held across Back and a profile switch never reaches the Child.
  let gate = deferred()
  ui.control.hold = (path, method) =>
    path === '/api/collections' && method === 'GET' ? gate.promise : undefined
  ui.button('Collections')
  await ui.wait(() => /Loading collections…/.test(ui.text()), 'loading state')
  ui.back()
  await ui.wait(() => ui.h1() === 'Your library.')
  ui.control.hold = null
  await ui.switchProfile('Child')
  gate.release()
  await ui.settle()
  assert.equal(ui.h1(), 'Your library.')
  assert.equal(ui.message(), '', 'the old page’s rejection is discarded')
  assert.ok(!/Movie night/.test(ui.text()))
  assert.equal(
    ui.requests('collections').find((r) => r.path === '/api/collections?archived=false')!.status,
    409,
    'the held load carried Viewer and the server refused it after the switch',
  )

  // 2. A create held until after a profile switch is refused for everyone.
  await ui.switchProfile('Viewer')
  await ui.openCollections()
  ui.button('Create collection')
  await ui.wait(() => ui.h1() === 'Create a collection')
  ui.type(ui.nameField(), 'Late create')
  gate = deferred()
  ui.control.hold = (path, method) =>
    path === '/api/collections' && method === 'POST' ? gate.promise : undefined
  ui.downTo(/^Create collection$/)
  ui.ok()
  await ui.wait(() => !!ui.find('Creating…'))
  ui.back()
  await ui.wait(() => ui.h1() === 'Collections.' && !!ui.find(/^Movie night/))
  ui.control.hold = null
  await ui.switchProfile('Child')
  gate.release()
  await ui.settle()
  assert.equal(ui.requests('collections', 'POST').at(-1)!.profile, 'viewer')
  assert.equal(ui.requests('collections', 'POST').at(-1)!.status, 409)
  assert.equal(ui.message(), '')
  assert.equal(ui.h1(), 'Your library.')
  assert.deepEqual(
    rows(f.store).map((r) => r.name),
    ['Movie night'],
    'no collection for Viewer or Child',
  )

  // 3. A membership save that succeeds after Back does not take over the page.
  await ui.switchProfile('Viewer')
  await ui.openTitle('Film')
  await ui.manage('Film')
  gate = deferred()
  ui.control.after = (path, method) => (method === 'POST' ? gate.promise : undefined)
  ui.get(/^Movie night/).click()
  await ui.wait(() => ui.collectionWrites().at(-1)?.status === 200, 'server saved')
  ui.back()
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Manage collections'))
  ui.control.after = null
  gate.release()
  await ui.settle()
  assert.equal(ui.h1(), 'Film', 'the late success is not shown on another page')
  assert.equal(ui.message(), '')
  assert.deepEqual(members(f.store, night.id), ['film'], 'the server answer was real')

  // 4. A membership failure that arrives after a profile switch is discarded.
  await ui.manage('Film')
  assert.deepEqual(ui.rowsShown('Collections for Film'), ['Movie night · Included · 1 title'])
  gate = deferred()
  ui.control.hold = (path, method) => (method === 'POST' ? gate.promise : undefined)
  ui.get(/^Movie night/).click()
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
  assert.deepEqual(members(f.store, night.id), ['film'])

  // 5. A delayed detail load from Viewer is not shown after switching.
  await ui.switchProfile('Viewer')
  await ui.openCollections()
  gate = deferred()
  ui.control.hold = (path, method) =>
    path === `/api/collections/${night.id}` && method === 'GET' ? gate.promise : undefined
  ui.button(/^Movie night/)
  await ui.wait(() => ui.h1() === 'Loading collection…')
  ui.back()
  await ui.wait(() => ui.h1() === 'Collections.' && !!ui.find(/^Movie night/))
  ui.control.hold = null
  ui.button('Library')
  await ui.wait(() => ui.h1() === 'Your library.')
  await ui.switchProfile('Child')
  gate.release()
  await ui.settle()
  assert.equal(ui.h1(), 'Your library.')
  assert.equal(ui.message(), '')
  for (const sent of ui.control.sent.filter((r) => r.pathname.startsWith('/api/collections')))
    assert.ok(sent.profile, `${sent.path} carries a profile`)
})
