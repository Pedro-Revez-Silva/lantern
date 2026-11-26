// Samsung/Tizen personal requests through the production HTTP routes and real
// SQLite. Only the TV boundary is simulated: the DOM, the fetch transport and
// remote keys. Titles, seasons and files are synthetic native rows; no
// metadata, IPTV, downloader, provider or AI service is contacted.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Window } from 'happy-dom'
import { TvApp } from '../clients/tizen/main.ts'
import { Store, id, digest } from '../src/server/store.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  active,
  attachAccount,
  createAccount,
  profileDto,
  profiles,
  requestAllowance,
  requestTitle,
  selectProfile,
} from '../src/server/domain.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import type { Profile, RequestContext, Title } from '../src/lib/types.ts'
import { requestPlan, seasonOptions } from '../clients/tizen/requests.ts'

const password = 'public-tv-request-fixture'
const loadProfile = (store: Store, profileId: string): Profile =>
  profileDto(
    store.one(
      'SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?',
      profileId,
    )!,
  )
const deferred = () => {
  let release!: () => void
  const promise = new Promise<void>((done) => (release = done))
  return { promise, release }
}

/** Household with a series (Specials + three seasons, one metadata-only), a second series without Specials and a film. */
async function requestFixture(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'tizen-requests-'))
  const store = new Store(join(root, 'lantern.db'), {
    demo: false,
    mediaRoot: root,
    playbackCacheRoot: join(root, 'cache'),
  })
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const account = await createAccount(store, 'request-owner', password, 'Household')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const owner = profiles(store, device)[0]
  await selectProfile(store, device, owner.id)
  for (const [profileId, name] of [
    ['viewer', 'Viewer'],
    ['sibling', 'Sibling'],
  ])
    store.run(
      "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES (?,?,?,'blue',NULL)",
      profileId,
      account,
      name,
    )
  store.run(
    "INSERT INTO titles (id,name,kind,age_rating,year) VALUES ('saga','Saga','series',12,2024),('plain','Plain series','series',12,2025),('film','Film','movie',12,2026)",
  )
  store.run(
    "INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES ('saga',0,'Specials',1,1),('saga',1,'Season 1',2,1),('saga',2,'Season 2',2,1),('saga',3,'Season 3',3,0),('plain',1,'Season 1',1,1)",
  )
  store.run(
    "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('s0e1','saga',0,1,'Special'),('s1e1','saga',1,1,'One'),('s1e2','saga',1,2,'Two'),('s2e1','saga',2,1,'Three'),('s2e2','saga',2,2,'Four'),('p1e1','plain',1,1,'Pilot')",
  )
  await mkdir(join(root, 'saga'), { recursive: true })
  for (const episode of ['s1e1', 's1e2', 's2e1']) {
    const path = join(root, 'saga', `${episode}.mkv`)
    await writeFile(path, 'public-media-fixture')
    store.run(
      "INSERT INTO files (id,title_id,episode_id,path,mime,duration) VALUES (?,'saga',?,?,'video/x-matroska',60)",
      `file-${episode}`,
      episode,
      path,
    )
  }
  return { store, root, account, device, owner }
}

/** Mounts the packaged TV client over happy-dom and the real HTTP handler, then pairs and chooses Household. */
async function tvHarness(t: TestContext, f: Awaited<ReturnType<typeof requestFixture>>) {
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
  // happy-dom has no layout. Give focusable controls a simple vertical layout in
  // document order so the production remote focus navigation can be exercised.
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
    /** Awaited at the network boundary before the server sees the request. */
    hold: null as null | ((path: string, method: string) => Promise<void> | undefined),
    /** Awaited after the server answered, before the TV sees the reply. */
    after: null as null | ((path: string, method: string) => Promise<void> | undefined),
    sent: [] as {
      method: string
      path: string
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
      if (Date.now() > end) assert.fail(`TV request view did not reach ${what}: ${text()}`)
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
  const focused = () => (doc.activeElement as unknown as HTMLButtonElement | null) ?? null
  const focusedText = () => focused()?.textContent ?? ''
  /** Remote OK on the focused control. */
  const ok = () => focused()!.click()
  /** Moves focus down until the focused control matches. */
  const downTo = (label: RegExp) => {
    for (let i = 0; i < 20 && !label.test(focusedText()); i++) down()
    assert.match(focusedText(), label)
  }
  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise((done) => setTimeout(done, 10))
  }
  const posts = (path: string) =>
    control.sent.filter((r) => r.method === 'POST' && r.path === `/api/requests/${path}`)
  const openTitle = async (name: string) => {
    if (h1() !== 'Your library.') {
      button(find('Back to library') ? 'Back to library' : 'Library')
      await wait(() => h1() === 'Your library.', 'library')
    }
    await wait(() => !!doc.querySelector('.card'), 'library cards')
    const card = all().find(
      (b) => b.classList.contains('card') && b.querySelector('strong')?.textContent === name,
    )
    assert.ok(card, `Missing card ${name}`)
    card.click()
    await wait(() => h1() === name && !!find('Back to library'), `${name} details`)
  }
  const chooseProfile = async (name: string) => {
    await wait(() => h1() === 'Who’s watching?', 'profile picker')
    button(name)
    await wait(() => h1() === 'Your library.' && !!doc.querySelector('.card'), 'library')
  }
  await app.start()
  await approvePairing(
    f.store,
    f.device,
    active(f.store, f.device),
    f.store.one('SELECT code FROM tv_pairing')!.code,
    password,
  )
  await chooseProfile('Household')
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
    downTo,
    settle,
    posts,
    openTitle,
    chooseProfile,
  }
}

const decision = (store: Store, profileId: string, titleId: string) => {
  const row = store.one(
    'SELECT i.withdrawn,d.state,d.seasons FROM interests i JOIN request_decisions d ON d.interest_id=i.id WHERE i.profile_id=? AND i.title_id=?',
    profileId,
    titleId,
  )
  return row && { ...row }
}
const events = (store: Store, profileId: string, titleId: string) =>
  store
    .all(
      'SELECT kind FROM request_events WHERE profile_id=? AND title_id=? ORDER BY occurred_at,rowid',
      profileId,
      titleId,
    )
    .map((e) => e.kind)

test('Samsung series request chooses an exact season subset with Specials by remote, rejects an empty choice and sends once', async (t) => {
  const f = await requestFixture(t)
  const ui = await tvHarness(t, f)
  await ui.openTitle('Saga')
  // Not requested yet: only the ordinary request action.
  assert.ok(!ui.find('Track request'))
  ui.button('Request to watch')
  await ui.wait(() => ui.h1() === 'Request Saga?', 'request editor')
  assert.match(ui.text(), /For Household\. 2024 · Series\./)
  assert.match(ui.text(), /Which seasons\?/)
  // All seasons is the default, explicit, focused first and listed before sending.
  assert.equal(ui.focusedText(), 'All seasons, including future additions · Selected')
  assert.equal(ui.focused()!.getAttribute('aria-pressed'), 'true')
  assert.match(ui.text(), /Request scope: All seasons, including future additions/)
  assert.match(
    ui.text(),
    /20 of 20 household requests remaining over the last 24 hours\. Saving uses one request\./,
  )
  assert.match(ui.text(), /Acquisition is not connected, so this does not start a download\./)
  // Season toggles exist only for known native seasons and stay hidden until chosen.
  const seasonButtons = () => ui.buttons().filter((b) => /^(Specials|Season \d) ·/.test(b))
  assert.deepEqual(seasonButtons(), [
    'Specials · 0 of 1 episodes available · Not included',
    'Season 1 · 2 of 2 episodes available · Not included',
    'Season 2 · 1 of 2 episodes available · Not included',
    'Season 3 · 0 of 3 episodes available · Not included',
  ])
  assert.ok(ui.get(/^Specials ·/).hidden)

  // Remote: Down to Choose seasons, OK. All known seasons start included and focus stays.
  ui.down()
  assert.equal(ui.focusedText(), 'Choose seasons')
  ui.ok()
  assert.equal(ui.focusedText(), 'Choose seasons · Selected')
  assert.match(ui.text(), /Request scope: Specials, Season 1, Season 2, Season 3/)
  assert.ok(!ui.get(/^Specials ·/).hidden)
  ui.downTo(/^Season 2 ·/)
  ui.ok()
  assert.equal(ui.focusedText(), 'Season 2 · 1 of 2 episodes available · Not included')
  assert.equal(ui.focused()!.getAttribute('aria-pressed'), 'false')
  ui.down()
  ui.ok()
  assert.match(ui.focusedText(), /^Season 3 · .* · Not included$/)
  assert.match(ui.text(), /Request scope: Specials, Season 1(?!,)/)

  // An empty explicit choice is not sendable and never widens to all seasons.
  ui.up()
  ui.up()
  ui.ok()
  ui.up()
  assert.match(ui.focusedText(), /^Specials ·/)
  ui.ok()
  assert.match(ui.text(), /Request scope: no seasons chosen/)
  assert.match(ui.text(), /Choose at least one season, or choose all seasons\./)
  const confirm = ui.get('Confirm request')
  assert.equal(confirm.disabled, true)
  confirm.click()
  await ui.settle()
  assert.equal(ui.posts('saga').length, 0)
  ui.ok()
  ui.down()
  ui.ok()
  assert.match(ui.text(), /Request scope: Specials, Season 1(?!,)/)
  assert.equal(confirm.disabled, false)

  // Double OK while the save is in flight sends one request.
  const gate = deferred()
  ui.control.hold = (path, method) =>
    method === 'POST' && path === '/api/requests/saga' ? gate.promise : undefined
  ui.downTo(/^Confirm request$/)
  ui.ok()
  ui.ok()
  confirm.click()
  await ui.settle()
  assert.equal(confirm.textContent, 'Saving request…')
  assert.equal(confirm.disabled, true)
  assert.ok(ui.get(/^Specials ·/).disabled)
  gate.release()
  ui.control.hold = null
  await ui.wait(() => /Request saved for Household\./.test(ui.text()), 'saved request')
  assert.equal(ui.posts('saga').length, 1)
  assert.deepEqual(ui.posts('saga')[0].body, { seasons: [0, 1] })
  assert.equal(ui.posts('saga')[0].profile, f.owner.id)
  assert.deepEqual(decision(f.store, f.owner.id, 'saga'), {
    withdrawn: 0,
    state: 'approved',
    seasons: '[0,1]',
  })
  assert.equal(ui.h1(), 'Saga')
  assert.match(ui.text(), /Requested seasons: Specials, Season 1/)
  assert.match(ui.text(), /Review: Approved/)
  // Specials have no file yet: the request is truthfully partial, not ready.
  assert.match(ui.text(), /Partially available/)
  assert.match(ui.text(), /Availability: Partially available · 2 of 3 requested episodes playable/)
  assert.match(ui.text(), /You requested this title/)
  assert.deepEqual(ui.buttons().slice(0, 4), [
    'Change requested seasons',
    'Title details',
    'Refresh status',
    'Withdraw request',
  ])
  assert.equal(ui.focusedText(), 'Change requested seasons')

  // The title page now tracks, and does not claim the whole series is requested.
  ui.button('Title details')
  await ui.wait(() => ui.h1() === 'Saga' && !!ui.find('Track request'), 'tracked title')
  assert.ok(ui.find('Change requested seasons'))
  assert.doesNotMatch(ui.text(), /All seasons/)

  // A series without Specials never offers them; a film keeps its ordinary confirmation.
  await ui.openTitle('Plain series')
  ui.button('Request to watch')
  await ui.wait(() => ui.h1() === 'Request Plain series?')
  ui.button('Choose seasons')
  assert.deepEqual(seasonButtons(), ['Season 1 · 0 of 1 episodes available · Included'])
  assert.ok(!ui.find(/^Specials/))
  ui.button('Cancel')
  await ui.wait(() => ui.h1() === 'Plain series' && !!ui.find('Request to watch'))
  assert.equal(ui.posts('plain').length, 0)
  await ui.openTitle('Film')
  ui.button('Request to watch')
  await ui.wait(() => ui.h1() === 'Request Film?')
  assert.doesNotMatch(ui.text(), /Which seasons\?/)
  assert.match(ui.text(), /Request scope: this film/)
  // Saga is counted already; the film is a second household request.
  assert.match(ui.text(), /19 of 20 household requests remaining/)
  assert.equal(ui.focusedText(), 'Confirm request')
  ui.ok()
  await ui.wait(() => /Request saved for Household\./.test(ui.text()), 'film saved')
  assert.deepEqual(ui.posts('film')[0].body, { seasons: null })
  assert.equal(decision(f.store, f.owner.id, 'film')!.seasons, 'null')
  assert.doesNotMatch(ui.text(), /Requested seasons/)
  assert.ok(!ui.find('Change requested seasons'))
  assert.ok(ui.find('Withdraw request'))
})

test('Samsung scope edit keeps the exact subset, makes unchanged edits a no-op, re-enters approval and respects the allowance', async (t) => {
  const f = await requestFixture(t)
  const owner = loadProfile(f.store, f.owner.id)
  requestTitle(f.store, owner, 'saga', [1, 0])
  f.store.run('INSERT INTO request_policies (account_id,requires_approval) VALUES (?,1)', f.account)
  const ui = await tvHarness(t, f)
  await ui.openTitle('Saga')
  ui.button('Track request')
  await ui.wait(() => !!ui.find('Withdraw request'), 'request details')
  assert.match(ui.text(), /Requested seasons: Specials, Season 1/)
  ui.ok()
  await ui.wait(() => ui.h1() === 'Change your request for Saga?', 'scope editor')
  // Loads the exact personal scope: no all-season expansion.
  assert.ok(ui.find('Choose seasons · Selected'))
  assert.ok(ui.find('All seasons, including future additions'))
  assert.match(ui.text(), /Current request: Specials, Season 1 · Partially available/)
  assert.match(ui.text(), /Request scope: Specials, Season 1(?!,)/)
  assert.deepEqual(
    ui
      .buttons()
      .filter((b) => /^(Specials|Season \d) ·/.test(b))
      .map((b) => b.split(' · ').pop()),
    ['Included', 'Included', 'Not included', 'Not included'],
  )
  assert.match(ui.text(), /Changing this request sends it for household approval again\./)
  assert.match(ui.text(), /This title is already counted; saving uses no extra request\./)
  const update = ui.get('Update request')
  assert.equal(update.disabled, true)
  assert.match(ui.text(), /This is already your requested scope\. Choose different seasons/)
  // Toggling away and back is still unchanged; All seasons is a real change.
  ui.button(/^Season 2 ·/)
  assert.equal(update.disabled, false)
  ui.button(/^Season 2 ·/)
  assert.equal(update.disabled, true)
  ui.button('All seasons, including future additions')
  assert.equal(update.disabled, false)
  ui.button('Choose seasons')
  assert.match(ui.text(), /Request scope: Specials, Season 1(?!,)/)
  assert.equal(update.disabled, true)
  update.click()
  await ui.settle()
  assert.equal(ui.posts('saga').length, 0)

  // The server stays authoritative: an allowance change after the context loaded is shown.
  ui.button(/^Season 2 ·/)
  f.store.run("UPDATE interests SET requested_at=datetime('now','-2 day') WHERE title_id='saga'")
  f.store.run('UPDATE accounts SET request_limit=0 WHERE id=?', f.account)
  update.click()
  await ui.wait(() => /daily request allowance/.test(ui.message()), 'allowance refusal')
  assert.equal(ui.h1(), 'Change your request for Saga?')
  assert.equal(update.disabled, false)
  assert.equal(update.textContent, 'Update request')
  assert.equal(ui.focusedText(), 'Update request')
  assert.equal(decision(f.store, f.owner.id, 'saga')!.seasons, '[0,1]')
  f.store.run("UPDATE interests SET requested_at=datetime('now') WHERE title_id='saga'")
  f.store.run('UPDATE accounts SET request_limit=1 WHERE id=?', f.account)

  ui.ok()
  await ui.wait(() =>
    /Request updated\. The change is awaiting household approval\./.test(ui.text()),
  )
  assert.deepEqual(ui.posts('saga').at(-1)!.body, { seasons: [0, 1, 2] })
  assert.deepEqual(decision(f.store, f.owner.id, 'saga'), {
    withdrawn: 0,
    state: 'pending',
    seasons: '[0,1,2]',
  })
  assert.match(ui.text(), /Awaiting approval/)
  assert.match(ui.text(), /Requested seasons: Specials, Season 1, Season 2/)
  assert.match(ui.text(), /Review: Awaiting household approval/)
  assert.match(ui.text(), /You changed the requested seasons/)
  // The approved request re-enters approval; the change is recorded, not a new request.
  assert.deepEqual(events(f.store, f.owner.id, 'saga'), [
    'requested',
    'scope-updated',
    'pending-approval',
  ])
  // One interest, one counted household request; nothing duplicated.
  assert.equal(f.store.one("SELECT COUNT(*) n FROM interests WHERE title_id='saga'")!.n, 1)
  assert.equal(requestAllowance(f.store, owner).used, 1)

  // A full household allowance blocks a new title but not this counted title.
  ui.button('Title details')
  await ui.wait(() => ui.h1() === 'Saga' && !!ui.find('Back to library'))
  await ui.openTitle('Film')
  ui.button('Request to watch')
  await ui.wait(() => ui.h1() === 'Request Film?')
  assert.match(ui.text(), /0 of 1 household requests remaining/)
  assert.match(ui.text(), /Your household has reached its request allowance/)
  assert.match(ui.text(), /The next allowance becomes available/)
  assert.equal(ui.get('Confirm request').disabled, true)
  assert.equal(ui.focusedText(), 'Cancel')
  ui.back()
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Request to watch'))
  assert.equal(ui.posts('film').length, 0)

  // A declined request may be requested again with the same scope.
  f.store.run(
    "UPDATE request_decisions SET state='declined',note='Choose fewer seasons' WHERE interest_id=(SELECT id FROM interests WHERE title_id='saga')",
  )
  await ui.openTitle('Saga')
  ui.button('Track request')
  await ui.wait(() => !!ui.find('Request again'), 'declined request')
  assert.match(ui.text(), /Review: Declined · Choose fewer seasons/)
  ui.button('Request again')
  await ui.wait(() => ui.h1() === 'Request Saga again?')
  const again = ui.get('Request again')
  assert.equal(again.disabled, false)
  assert.match(ui.text(), /Request scope: Specials, Season 1, Season 2/)
  again.click()
  await ui.wait(() =>
    /Request saved for Household\. It is awaiting household approval\./.test(ui.text()),
  )
  assert.deepEqual(ui.posts('saga').at(-1)!.body, { seasons: [0, 1, 2] })
  assert.deepEqual(decision(f.store, f.owner.id, 'saga'), {
    withdrawn: 0,
    state: 'pending',
    seasons: '[0,1,2]',
  })
})

test('Samsung withdrawal is explicit, safe-first and keeps media, history and other interest; a withdrawn request can return with all seasons', async (t) => {
  const f = await requestFixture(t)
  const owner = loadProfile(f.store, f.owner.id)
  requestTitle(f.store, owner, 'saga', [0, 1, 2])
  requestTitle(f.store, loadProfile(f.store, 'sibling'), 'saga', [1])
  f.store.run(
    "INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed) VALUES (?,'s1e1','saga',30,60,0)",
    f.owner.id,
  )
  const before = {
    files: f.store.one("SELECT COUNT(*) n FROM files WHERE title_id='saga' AND present=1")!.n,
    progress: f.store.one('SELECT COUNT(*) n FROM progress WHERE profile_id=?', f.owner.id)!.n,
  }
  const ui = await tvHarness(t, f)
  ui.button('My requests')
  await ui.wait(() => !!ui.find('Saga · Specials, Season 1, Season 2 · Partially available'))
  ui.button('Saga · Specials, Season 1, Season 2 · Partially available')
  await ui.wait(() => !!ui.find('Withdraw request'), 'request details')
  assert.match(
    ui.text(),
    /1 other profile wants this too\. Their requests are separate from yours\./,
  )
  ui.downTo(/^Withdraw request$/)
  ui.ok()
  await ui.wait(() => ui.h1() === 'Withdraw Saga?', 'withdraw confirmation')
  // Keep request is the safe first focus; OK on it keeps everything.
  assert.equal(ui.focusedText(), 'Keep request')
  assert.match(ui.text(), /withdraws only Household’s request \(Specials, Season 1, Season 2\)/)
  assert.match(
    ui.text(),
    /Nothing is deleted: files already in the library, viewing history and other profiles’ requests are kept\./,
  )
  assert.match(ui.text(), /1 other profile is still interested\./)
  assert.match(ui.text(), /does not refund/)
  assert.ok(!ui.text().match(/download|approve/i))
  ui.ok()
  await ui.wait(() => ui.h1() === 'Saga' && !!ui.find('Withdraw request'), 'kept request')
  assert.equal(decision(f.store, f.owner.id, 'saga')!.withdrawn, 0)
  assert.equal(ui.control.sent.filter((r) => r.method === 'DELETE').length, 0)

  // Back from the confirmation also keeps the request.
  ui.button('Withdraw request')
  await ui.wait(() => ui.h1() === 'Withdraw Saga?')
  ui.back()
  await ui.wait(() => ui.h1() === 'Saga' && !!ui.find('Withdraw request'))
  ui.button('Withdraw request')
  await ui.wait(() => ui.h1() === 'Withdraw Saga?')
  const gate = deferred()
  ui.control.hold = (path, method) =>
    method === 'DELETE' && path === '/api/requests/saga' ? gate.promise : undefined
  ui.down()
  assert.equal(ui.focusedText(), 'Withdraw request')
  ui.ok()
  ui.ok()
  const withdraw = ui.get('Withdrawing…')
  assert.equal(withdraw.disabled, true)
  withdraw.click()
  await ui.settle()
  gate.release()
  ui.control.hold = null
  await ui.wait(() => /Request withdrawn\. It stays in your request history/.test(ui.text()))
  const deletes = ui.control.sent.filter((r) => r.method === 'DELETE')
  assert.equal(deletes.length, 1)
  assert.equal(deletes[0].profile, f.owner.id)
  assert.match(ui.text(), /Withdrawn/)
  assert.match(ui.text(), /You withdrew your request/)
  assert.ok(!ui.find('Withdraw request'))
  assert.ok(!ui.find('Change requested seasons'))
  assert.equal(decision(f.store, f.owner.id, 'saga')!.withdrawn, 1)
  // Only this profile's interest changed.
  assert.deepEqual(decision(f.store, 'sibling', 'saga'), {
    withdrawn: 0,
    state: 'approved',
    seasons: '[1]',
  })
  assert.equal(
    f.store.one("SELECT COUNT(*) n FROM files WHERE title_id='saga' AND present=1")!.n,
    before.files,
  )
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM progress WHERE profile_id=?', f.owner.id)!.n,
    before.progress,
  )
  assert.equal(events(f.store, f.owner.id, 'saga').filter((e) => e === 'withdrawn').length, 1)

  // History lists it; re-requesting starts from the old exact scope and can choose all seasons.
  ui.back()
  await ui.wait(() => ui.h1() === 'My requests.' && !!ui.find('Withdrawn requests'))
  assert.ok(!ui.find(/^Saga ·/))
  ui.button('Withdrawn requests')
  await ui.wait(() => ui.h1() === 'Request history.' && !!ui.find(/^Saga ·/))
  ui.button('Saga · Specials, Season 1, Season 2 · Withdrawn')
  await ui.wait(() => !!ui.find('Request again'))
  ui.button('Request again')
  await ui.wait(() => ui.h1() === 'Request Saga again?')
  assert.match(ui.text(), /Current request: Specials, Season 1, Season 2 · Withdrawn/)
  assert.match(ui.text(), /Request scope: Specials, Season 1, Season 2/)
  ui.button('All seasons, including future additions')
  assert.match(ui.text(), /Request scope: All seasons, including future additions/)
  ui.button('Request again')
  await ui.wait(() => /Request saved for Household\./.test(ui.text()))
  assert.deepEqual(ui.posts('saga').at(-1)!.body, { seasons: null })
  assert.deepEqual(decision(f.store, f.owner.id, 'saga'), {
    withdrawn: 0,
    state: 'approved',
    seasons: 'null',
  })
  assert.match(ui.text(), /Requested seasons: All seasons, including future additions/)
  assert.equal(f.store.one("SELECT COUNT(*) n FROM interests WHERE title_id='saga'")!.n, 2)
})

test('Samsung request pages ignore late context and save replies after Back, a permission change or a profile switch', async (t) => {
  const f = await requestFixture(t)
  const ui = await tvHarness(t, f)
  const hold = (match: (path: string, method: string) => boolean) => {
    const gate = deferred()
    let entered = false
    ui.control.hold = (path, method) => {
      if (!match(path, method)) return undefined
      entered = true
      return gate.promise
    }
    return { ...gate, entered: () => entered }
  }
  const context = (path: string, method: string) =>
    method === 'GET' && path === '/api/requests/saga/context'

  // Back wins while the request context is delayed.
  await ui.openTitle('Saga')
  let gate = hold(context)
  ui.button('Request to watch')
  await ui.wait(() => gate.entered() && ui.h1() === 'Checking your request…')
  ui.back()
  await ui.wait(() => ui.h1() === 'Saga' && !!ui.find('Request to watch'), 'details after Back')
  gate.release()
  ui.control.hold = null
  await ui.settle()
  assert.equal(ui.h1(), 'Saga')
  assert.ok(!ui.find('Confirm request'))

  // A permission change while the context is delayed is shown truthfully.
  gate = hold(context)
  ui.button('Request to watch')
  await ui.wait(() => gate.entered())
  f.store.run('UPDATE profiles SET can_request=0 WHERE id=?', f.owner.id)
  gate.release()
  ui.control.hold = null
  await ui.wait(() => ui.h1() === 'Request Saga?')
  assert.match(ui.text(), /Requests are disabled for this profile\./)
  assert.equal(ui.get('Confirm request').disabled, true)
  ui.get('Confirm request').click()
  await ui.settle()
  assert.equal(ui.posts('saga').length, 0)
  f.store.run('UPDATE profiles SET can_request=1 WHERE id=?', f.owner.id)

  // Back wins while the save reply is delayed: the reply never redraws.
  ui.back()
  await ui.wait(() => ui.h1() === 'Saga' && !!ui.find('Request to watch'))
  ui.button('Request to watch')
  await ui.wait(() => ui.h1() === 'Request Saga?')
  ui.button('Choose seasons')
  ui.button(/^Season 3 ·/)
  ui.button(/^Season 2 ·/)
  gate = hold((path, method) => method === 'POST' && path === '/api/requests/saga')
  ui.button('Confirm request')
  await ui.wait(() => gate.entered())
  ui.back()
  await ui.wait(() => ui.h1() === 'Saga' && !!ui.find('Back to library'))
  gate.release()
  ui.control.hold = null
  await ui.wait(
    () => decision(f.store, f.owner.id, 'saga') != null,
    'server saved the sent request',
  )
  await ui.settle()
  assert.equal(ui.h1(), 'Saga')
  assert.doesNotMatch(ui.text(), /Request saved/)
  assert.ok(!ui.find('Withdraw request'))
  assert.equal(ui.posts('saga').length, 1)
  assert.deepEqual(ui.posts('saga')[0].body, { seasons: [0, 1] })

  // A profile switch while the owner's save is still being sent: the server
  // refuses the stale profile, nothing is written and nothing redraws for Viewer.
  const switchDuring = async (to: string, from: string) => {
    ui.back()
    await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Back to library'))
    ui.button('Back to library')
    await ui.wait(() => ui.h1() === 'Your library.' && !!ui.find(`Switch profile · ${from}`))
    ui.button(`Switch profile · ${from}`)
    await ui.chooseProfile(to)
  }
  await ui.openTitle('Film')
  ui.button('Request to watch')
  await ui.wait(() => ui.h1() === 'Request Film?')
  gate = hold((path, method) => method === 'POST' && path === '/api/requests/film')
  ui.button('Confirm request')
  await ui.wait(() => gate.entered())
  await switchDuring('Viewer', 'Household')
  gate.release()
  ui.control.hold = null
  await ui.wait(() => ui.posts('film')[0]?.status === 409, 'stale profile refused')
  await ui.settle()
  assert.equal(ui.h1(), 'Your library.')
  assert.doesNotMatch(ui.text(), /Request saved|active profile changed/)
  assert.equal(ui.posts('film')[0].profile, f.owner.id)
  assert.ok(decision(f.store, f.owner.id, 'film') == null)
  assert.ok(decision(f.store, 'viewer', 'film') == null)

  // The owner's save reply is delayed after the server saved it: switching to
  // Viewer still wins and the late reply never redraws.
  ui.button('Switch profile · Viewer')
  await ui.chooseProfile('Household')
  await ui.openTitle('Film')
  ui.button('Request to watch')
  await ui.wait(() => ui.h1() === 'Request Film?')
  const reply = deferred()
  let replied = false
  ui.control.after = (path, method) => {
    if (method !== 'POST' || path !== '/api/requests/film') return undefined
    replied = true
    return reply.promise
  }
  ui.button('Confirm request')
  await ui.wait(() => replied, 'server answered the save')
  assert.equal(decision(f.store, f.owner.id, 'film')!.withdrawn, 0)
  await switchDuring('Viewer', 'Household')
  reply.release()
  ui.control.after = null
  await ui.settle()
  assert.equal(ui.h1(), 'Your library.')
  assert.doesNotMatch(ui.text(), /Request saved/)
  assert.equal(ui.posts('film').length, 2)
  assert.ok(ui.posts('film').every((r) => r.profile === f.owner.id))
  assert.ok(decision(f.store, 'viewer', 'film') == null)

  // Viewer's own editor reads Viewer's context; the owner's request is not reused.
  await ui.openTitle('Film')
  ui.button('Request to watch')
  await ui.wait(() => ui.h1() === 'Request Film?')
  assert.doesNotMatch(ui.text(), /Current request/)
  assert.match(ui.text(), /For Viewer\./)
  assert.match(ui.text(), /1 other profile wants this too/)
  assert.equal(
    ui.control.sent.filter((r) => r.path === '/api/requests/film/context').at(-1)!.profile,
    'viewer',
  )

  // And a delayed Viewer context cannot redraw after switching back to Household.
  ui.back()
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Back to library'))
  await ui.openTitle('Plain series')
  gate = hold((path, method) => method === 'GET' && path === '/api/requests/plain/context')
  ui.button('Request to watch')
  await ui.wait(() => gate.entered())
  ui.back()
  await ui.wait(() => ui.h1() === 'Plain series' && !!ui.find('Back to library'))
  await ui.openTitle('Saga')
  ui.button('Back to library')
  await ui.wait(() => ui.h1() === 'Your library.' && !!ui.find('Switch profile · Viewer'))
  ui.button('Switch profile · Viewer')
  await ui.chooseProfile('Household')
  gate.release()
  ui.control.hold = null
  await ui.settle()
  assert.equal(ui.h1(), 'Your library.')
  assert.doesNotMatch(ui.text(), /For Viewer/)
  assert.equal(
    ui.control.sent.filter(
      (r) => r.method !== 'GET' && r.path.startsWith('/api/requests/') && r.profile === 'viewer',
    ).length,
    0,
  )
})

test('Samsung request loaders ignore stale rejections while current-page failures remain visible', async (t) => {
  const f = await requestFixture(t)
  requestTitle(f.store, f.owner, 'saga', [1])
  const ui = await tvHarness(t, f)
  const ownerLibrary = async () => {
    if (ui.find('Switch profile · Viewer')) {
      ui.button('Switch profile · Viewer')
      await ui.chooseProfile('Household')
    }
  }
  for (const loader of ['context', 'tracking', 'list'] as const) {
    await ownerLibrary()
    if (loader !== 'list') await ui.openTitle(loader === 'context' ? 'Film' : 'Saga')
    const gate = deferred()
    let entered = false
    const path =
      loader === 'context'
        ? '/api/requests/film/context'
        : loader === 'tracking'
          ? '/api/requests/saga'
          : '/api/requests'
    ui.control.hold = (url, method) => {
      if (url !== path || method !== 'GET') return undefined
      entered = true
      return gate.promise
    }
    ui.button(
      loader === 'context'
        ? 'Request to watch'
        : loader === 'tracking'
          ? 'Track request'
          : 'My requests',
    )
    await ui.wait(() => entered, `${loader} request held`)
    ui.back()
    if (loader === 'context') {
      await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Back to library'))
      ui.button('Back to library')
    }
    await ui.wait(() => !!ui.find('Switch profile · Household'))
    ui.button('Switch profile · Household')
    await ui.chooseProfile('Viewer')
    gate.release()
    ui.control.hold = null
    await ui.wait(
      () => ui.control.sent.some((r) => r.path === path && r.status === 409),
      `${loader} stale request rejected`,
    )
    await ui.settle()
    assert.equal(ui.h1(), 'Your library.')
    assert.equal(ui.message(), '', `${loader} rejection must not write into Viewer's library`)
  }
  await ownerLibrary()
  await ui.openTitle('Film')
  const gate = deferred()
  let entered = false
  ui.control.hold = (path, method) => {
    if (path !== '/api/requests/film/context' || method !== 'GET') return undefined
    entered = true
    return gate.promise
  }
  ui.button('Request to watch')
  await ui.wait(() => entered)
  f.store.run('UPDATE profiles SET age_limit=7 WHERE id=?', f.owner.id)
  gate.release()
  ui.control.hold = null
  await ui.wait(() => ui.message().length > 0, 'current-page access error is visible')
  assert.equal(ui.h1(), 'Checking your request…')
  assert.match(ui.message(), /unavailable|not available/i)
  assert.equal(ui.posts('film').length, 0)
})

test('TV request scope rules keep a full explicit list distinct from all seasons and surface unlisted seasons', () => {
  const title = {
    kind: 'series',
    seasons: [
      { number: 1, name: 'Season 1', episodeCount: 2, loaded: true },
      { number: 2, name: 'Season 2', episodeCount: 1, loaded: false },
    ],
    episodes: [{ id: 'e1', season: 1, number: 1, fileId: 'f1' }],
  } as unknown as Title
  const context = (existing: RequestContext['existing']) =>
    ({
      requiresApproval: false,
      allowance: { limit: 2, used: 1, remaining: 1, resetsAt: null },
      countsAgainstAllowance: false,
      canRequest: true,
      reason: null,
      existing,
      alsoWanted: 0,
    }) as RequestContext
  const active = { status: 'requested', seasons: null } as RequestContext['existing']
  // Every listed season is still a change from all seasons: future seasons differ.
  assert.deepEqual(requestPlan(title, context(active), [2, 1]), {
    mode: 'update',
    label: 'Update request',
    blocked: null,
    seasons: [1, 2],
  })
  assert.match(requestPlan(title, context(active), null).blocked!, /already your requested scope/)
  assert.match(requestPlan(title, context(null), []).blocked!, /Choose at least one season/)
  // A season in the old scope that the title no longer lists stays visible.
  assert.deepEqual(
    seasonOptions(title, [1, 4]).map((o) => [o.label, o.available, o.total, o.listed]),
    [
      ['Season 1', 1, 2, true],
      ['Season 2', 0, 1, true],
      ['Season 4', 0, 0, false],
    ],
  )
  // Movies always send null.
  assert.equal(requestPlan({ ...title, kind: 'movie' }, context(null), [1]).seasons, null)
})
