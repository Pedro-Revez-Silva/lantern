// Samsung/Tizen Activity (personal inbox, private viewing history and own media
// reports) through the production HTTP routes and real SQLite. Only the TV
// boundary is simulated: the DOM, the fetch transport and remote keys. Titles,
// profiles, notifications, reports and viewing sessions are synthetic native
// rows; no metadata, IPTV, downloader, provider or AI service is contacted.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Window } from 'happy-dom'
import { TvApp } from '../clients/tizen/main.ts'
import {
  historyLabel,
  ownStatusChoices,
  PagedList,
  positionLabel,
  replyPlan,
} from '../clients/tizen/activity.ts'
import { Store, id, digest } from '../src/server/store.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  active,
  attachAccount,
  createAccount,
  profileDto,
  profiles,
  requestTitle,
  selectProfile,
} from '../src/server/domain.ts'
import { materializeInbox } from '../src/server/activity.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import type { MediaIssue, Profile, ViewingSession } from '../src/lib/types.ts'

const password = 'public-tv-activity-fixture'
const SAME = '2026-11-01 10:00:00'
const loadProfile = (store: Store, profileId: string): Profile =>
  profileDto(
    store.one(
      'SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?',
      profileId,
    )!,
  )
const deferred = () => {
  let release!: () => void, reject!: (error: Error) => void
  const promise = new Promise<void>((done, fail) => {
    release = done
    reject = fail
  })
  return { promise, release, reject }
}
const pad = (n: number) => String(n).padStart(2, '0')

/**
 * Household (administrator owner), a Viewer and a 12+ Child. 45 equal-time
 * inbox rows plus one materialized request event for the owner, 26 own reports
 * (the oldest has a conversation), other profiles' reports, 25 equal-time
 * viewing sessions and age-hidden rows.
 */
async function activityFixture(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'tizen-activity-'))
  const store = new Store(join(root, 'lantern.db'), {
    demo: false,
    mediaRoot: root,
    playbackCacheRoot: join(root, 'cache'),
  })
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const account = await createAccount(store, 'activity-owner', password, 'Household')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const owner = profiles(store, device)[0]
  assert.ok(owner.isManager)
  await selectProfile(store, device, owner.id)
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('viewer',?,'Viewer','blue',NULL),('child',?,'Child','green',12)",
    account,
    account,
  )
  store.run(
    "INSERT INTO titles (id,name,kind,age_rating,year) VALUES ('film','Film','movie',12,2026),('saga','Saga','series',12,2024),('adult','Adult film','movie',18,2025)",
  )
  store.run(
    "INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES ('saga',1,'Season 1',2,1)",
  )
  store.run(
    "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('s1e1','saga',1,1,'One'),('s1e2','saga',1,2,'Two')",
  )
  // A real request whose approval event the first inbox page materializes.
  requestTitle(store, loadProfile(store, owner.id), 'film')
  store.run(
    "INSERT INTO request_events (id,title_id,profile_id,kind) VALUES ('approval-event','film',?,'approved')",
    owner.id,
  )
  materializeInbox(store, loadProfile(store, owner.id))
  store.run(
    "UPDATE notifications SET created_at='2026-11-02 12:00:00' WHERE profile_id=?",
    owner.id,
  )
  const issue = (
    issueId: string,
    profileId: string,
    titleId: string,
    updated: string,
    extra: Partial<{ episode: string; category: string; state: string; description: string }> = {},
  ) =>
    store.run(
      'INSERT INTO issues (id,profile_id,title_id,episode_id,category,state,description,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
      issueId,
      profileId,
      titleId,
      extra.episode ?? null,
      extra.category ?? 'playback',
      extra.state ?? 'open',
      extra.description ?? `Fixture report ${issueId}`,
      updated,
      updated,
    )
  for (let i = 0; i < 25; i++) issue(`r-${pad(i)}`, owner.id, 'film', '2026-10-01 09:00:00')
  issue('old-report', owner.id, 'saga', '2026-01-01 08:00:00', {
    episode: 's1e2',
    category: 'subtitles',
    description: 'Subtitles drift after ten minutes.',
  })
  store.run(
    "INSERT INTO issue_comments (id,issue_id,profile_id,message,state,created_at) VALUES ('old-comment','old-report',?,'Still drifting on the TV.','open','2026-01-01 08:00:00')",
    owner.id,
  )
  issue('viewer-report', 'viewer', 'film', '2026-11-03 09:00:00', {
    description: 'Viewer private report text.',
  })
  issue('child-adult', 'child', 'adult', '2026-11-03 09:00:00')
  issue('child-film', 'child', 'film', '2026-11-03 08:00:00')
  const notification = (
    notificationId: string,
    profileId: string,
    titleId: string,
    kind: string,
    message: string,
    issueId: string | null = null,
    read = false,
    at = SAME,
  ) =>
    store.run(
      'INSERT INTO notifications (id,profile_id,title_id,event_key,kind,message,issue_id,read_at,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      notificationId,
      profileId,
      titleId,
      `fixture:${notificationId}`,
      kind,
      message,
      issueId,
      read ? SAME : null,
      at,
    )
  for (let i = 0; i < 45; i++) {
    const n = pad(i)
    if (i === 44)
      notification(`n-${n}`, owner.id, 'saga', 'issue', `Report update ${n}`, 'old-report')
    else if (i === 43)
      notification(`n-${n}`, owner.id, 'film', 'issue', `New report ${n}`, 'viewer-report')
    else
      notification(
        `n-${n}`,
        owner.id,
        i % 2 ? 'film' : 'saga',
        i % 2 ? 'request' : 'available',
        `Update ${n}`,
        null,
        i === 42 || i === 41,
      )
  }
  notification('c-film', 'child', 'film', 'request', 'Child film update')
  notification('c-adult', 'child', 'adult', 'request', 'Hidden adult update')
  notification('v-forged', 'viewer', 'film', 'issue', 'Someone else’s report', 'r-00')
  const session = (
    sessionId: string,
    profileId: string,
    titleId: string,
    source: 'playback' | 'manual',
    position: number,
    completed: boolean,
    item = titleId,
  ) =>
    store.run(
      'INSERT INTO viewing_sessions (id,profile_id,title_id,item_id,session_key,source,position,duration,completed,started_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      sessionId,
      profileId,
      titleId,
      item,
      `key-${sessionId}`,
      source,
      position,
      3600,
      completed ? 1 : 0,
      '2026-10-31 20:00:00',
      SAME,
    )
  for (let i = 0; i < 25; i++) {
    const h = `h-${pad(i)}`
    if (i === 24) session(h, owner.id, 'film', 'playback', 754, false)
    else if (i === 23) session(h, owner.id, 'saga', 'manual', 0, true, 's1e2')
    else if (i === 22) session(h, owner.id, 'saga', 'manual', 0, false, 's1e1')
    else if (i === 21) session(h, owner.id, 'film', 'playback', 3600, true)
    else
      session(
        h,
        owner.id,
        i % 2 ? 'film' : 'saga',
        'playback',
        60 + i,
        false,
        i % 2 ? 'film' : 's1e1',
      )
  }
  session('h-viewer', 'viewer', 'film', 'playback', 10, false)
  return { store, root, account, device, raw, owner }
}
type Fixture = Awaited<ReturnType<typeof activityFixture>>

/** Mounts the packaged TV client over happy-dom and the real HTTP handler, then pairs and chooses Household. */
async function tvHarness(t: TestContext, f: Fixture) {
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
      if (Date.now() > end) assert.fail(`TV activity view did not reach ${what}: ${text()}`)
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
  const downTo = (label: RegExp, limit = 80) => {
    for (let i = 0; i < limit && !label.test(focusedText()); i++) down()
    assert.match(focusedText(), label)
  }
  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise((done) => setTimeout(done, 10))
  }
  const rows = () =>
    Array.from(doc.querySelectorAll('[role="listitem"]')) as unknown as HTMLElement[]
  const row = (match: RegExp) => {
    const found = rows().find((r) => match.test(r.textContent ?? ''))
    assert.ok(found, `Missing activity row ${match}`)
    return found
  }
  const rowButton = (match: RegExp, label: RegExp) => {
    const found = (Array.from(row(match).querySelectorAll('button')) as HTMLButtonElement[]).find(
      (b) => label.test(b.textContent ?? ''),
    )
    assert.ok(found, `Missing ${label} in row ${match}`)
    return found
  }
  const requests = (pathname: string, method = 'GET') =>
    control.sent.filter((r) => r.method === method && r.pathname === `/api/${pathname}`)
  const chooseProfile = async (name: string) => {
    await wait(() => h1() === 'Who’s watching?', 'profile picker')
    button(name)
    await wait(() => h1() === 'Your library.' && !!find('Activity'), 'library')
  }
  const openActivity = async () => {
    const before = requests('activity/notifications').length
    button('Activity')
    await wait(
      () =>
        requests('activity/notifications').length > before &&
        h1() === 'Inbox.' &&
        /^Inbox · /.test(focusedText()),
      'inbox',
    )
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
    rows,
    row,
    rowButton,
    requests,
    chooseProfile,
    openActivity,
  }
}
type Ui = Awaited<ReturnType<typeof tvHarness>>

const unread = (store: Store, profileId: string) =>
  store.one(
    'SELECT COUNT(*) n FROM notifications WHERE profile_id=? AND read_at IS NULL',
    profileId,
  )!.n as number
const readIds = (store: Store, profileId: string) =>
  store
    .all(
      'SELECT id FROM notifications WHERE profile_id=? AND read_at IS NOT NULL ORDER BY id',
      profileId,
    )
    .map((r) => r.id as string)
/** Messages of the shown inbox rows, in on-screen order. */
const shownMessages = (ui: Ui) =>
  ui.rows().map((r) => r.querySelectorAll('p')[1]?.textContent ?? '')
const expectedInbox = (store: Store, profileId: string) =>
  store
    .all(
      'SELECT message FROM notifications WHERE profile_id=? ORDER BY created_at DESC,id DESC',
      profileId,
    )
    .map((r) => r.message as string)
const activitySnapshot = (store: Store) =>
  JSON.stringify(
    [
      'SELECT * FROM viewing_sessions ORDER BY id',
      'SELECT * FROM progress ORDER BY rowid',
      'SELECT * FROM notifications ORDER BY id',
      'SELECT * FROM issues ORDER BY id',
      'SELECT * FROM issue_comments ORDER BY id',
      'SELECT * FROM request_events ORDER BY id',
    ].map((sql) => store.all(sql).map((r) => ({ ...r }))),
  )

test('Samsung inbox pages by server cursor, never marks read by browsing and marks one or all explicitly', async (t) => {
  const f = await activityFixture(t)
  const ui = await tvHarness(t, f)
  const startUnread = unread(f.store, f.owner.id),
    startRead = readIds(f.store, f.owner.id)
  assert.equal(startUnread, 44)
  await ui.openActivity()

  // First bounded page: tabs, the authoritative unread total and the explanation.
  assert.equal(ui.focusedText(), 'Inbox · 44 unread')
  assert.equal(ui.focused()!.getAttribute('aria-current'), 'page')
  assert.ok(ui.find('Viewing history') && ui.find('My reports'))
  assert.match(ui.text(), /44 unread notifications for this profile\./)
  assert.match(ui.text(), /Opening the inbox or a notification never marks it read\./)
  assert.match(
    ui.text(),
    /Mark all read marks every notification this profile can currently see as read, including older ones not loaded below\./,
  )
  const expected = expectedInbox(f.store, f.owner.id)
  assert.equal(expected.length, 46)
  assert.deepEqual(shownMessages(ui), expected.slice(0, 20))
  assert.match(ui.row(/Report update 44/).textContent!, /Saga · Unread · Nov 1, 2026/)
  assert.match(ui.row(/Update 42/).textContent!, /Saga · Read/)
  assert.deepEqual(
    ui.requests('activity/notifications').map((r) => r.path),
    ['/api/activity/notifications?limit=20'],
  )
  assert.equal(ui.requests('notifications/read', 'POST').length, 0)

  // Load older: one request per press, the server cursor only, focus kept.
  const gate = deferred()
  ui.control.after = (path) => (path === '/api/activity/notifications' ? gate.promise : undefined)
  ui.downTo(/^Load older notifications$/)
  ui.ok()
  await ui.settle()
  assert.equal(ui.focusedText(), 'Loading older notifications…')
  assert.equal(ui.focused()!.getAttribute('aria-busy'), 'true')
  ui.ok()
  ui.get('Loading older notifications…').click()
  await ui.settle()
  gate.release()
  ui.control.after = null
  await ui.wait(() => ui.rows().length === 40, 'second page')
  const pages = ui.requests('activity/notifications')
  assert.equal(pages.length, 2)
  assert.match(pages[1].path, /^\/api\/activity\/notifications\?limit=20&cursor=[A-Za-z0-9_-]+$/)
  assert.deepEqual(shownMessages(ui), expected.slice(0, 40))
  assert.equal(new Set(shownMessages(ui)).size, 40)
  assert.equal(ui.focusedText(), 'Load older notifications')
  assert.equal(ui.focused()!.hasAttribute('aria-busy'), false)

  // Opening a report notification does not mark it (or anything) read.
  ui.rowButton(/Report update 44/, /^View report · Saga$/).click()
  await ui.wait(() => ui.h1() === 'Report · Saga', 'report')
  assert.equal(unread(f.store, f.owner.id), startUnread)
  ui.back()
  await ui.wait(() => ui.h1() === 'Inbox.' && ui.rows().length === 20, 'inbox again')
  // A request notification opens this profile's request, still without marking.
  ui.rowButton(/Your request was approved/, /^View request · Film$/).click()
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Withdraw request'), 'request details')
  assert.equal(unread(f.store, f.owner.id), startUnread)
  assert.deepEqual(readIds(f.store, f.owner.id), startRead)
  ui.back()
  await ui.wait(() => ui.h1() === 'My requests.' && !!ui.find('Activity'))
  await ui.openActivity()

  // Mark one: double OK sends once, buttons are busy, then focus moves to its row.
  const markGate = deferred()
  ui.control.hold = (path, method) =>
    method === 'POST' && path === '/api/notifications/read' ? markGate.promise : undefined
  const markOne = ui.rowButton(/Update 30/, /^Mark read · Saga$/)
  markOne.focus()
  ui.ok()
  ui.ok()
  markOne.click()
  await ui.settle()
  assert.equal(markOne.textContent, 'Marking read…')
  assert.ok(
    ui
      .rows()
      .every((r) =>
        Array.from(r.querySelectorAll('button')).every(
          (b) => !/^Mark read/.test(b.textContent!) || b.disabled,
        ),
      ),
  )
  assert.equal(ui.get('Mark all read').disabled, true)
  markGate.release()
  ui.control.hold = null
  await ui.wait(() => ui.find(/^Inbox · /)?.textContent === 'Inbox · 43 unread', 'one marked')
  const marks = ui.requests('notifications/read', 'POST')
  assert.equal(marks.length, 1)
  assert.deepEqual(marks[0].body, { ids: ['n-30'] })
  assert.equal(marks[0].profile, f.owner.id)
  assert.deepEqual(readIds(f.store, f.owner.id), [...startRead, 'n-30'].sort())
  assert.match(ui.row(/Update 30/).textContent!, /Saga · Read/)
  assert.ok(!ui.row(/Update 30/).textContent!.includes('Mark read'))
  assert.equal(ui.focusedText(), 'View request · Saga')
  assert.ok(ui.focused()!.closest('[role="listitem"]')!.textContent!.includes('Update 30'))
  assert.match(ui.text(), /43 unread notifications for this profile\./)

  // Mark all marks every visible notification, including rows on pages not
  // loaded here and one that arrived after the page opened.
  f.store.run(
    "INSERT INTO notifications (id,profile_id,title_id,event_key,kind,message,created_at) VALUES ('n-new',?,'film','fixture:new','request','Arrived later','2026-11-05 10:00:00')",
    f.owner.id,
  )
  const allGate = deferred()
  ui.control.hold = (path, method) =>
    method === 'POST' && path === '/api/notifications/read' ? allGate.promise : undefined
  const markAll = ui.get('Mark all read')
  markAll.focus()
  ui.ok()
  ui.ok()
  await ui.settle()
  assert.equal(markAll.textContent, 'Marking all read…')
  allGate.release()
  ui.control.hold = null
  await ui.wait(() => /No unread notifications for this profile\./.test(ui.text()), 'all read')
  assert.equal(ui.requests('notifications/read', 'POST').length, 2)
  assert.deepEqual(ui.requests('notifications/read', 'POST')[1].body, { all: true })
  assert.equal(unread(f.store, f.owner.id), 0)
  assert.equal(ui.find(/^Inbox · /)!.textContent, 'Inbox · No unread notifications')
  assert.equal(ui.get('Mark all read').disabled, true)
  assert.ok(!ui.find(/^Mark read/))
  assert.match(ui.focusedText(), /^View (report|request) · /)
  // An explicit read refreshes the loaded prefix, including newer arrivals.
  // Older rows then load as read, with no duplicates, and the end is announced.
  ui.button('Load older notifications')
  await ui.wait(() => ui.rows().length === 40)
  ui.button('Load older notifications')
  await ui.wait(() => /There is nothing older\./.test(ui.text()), 'end of inbox')
  assert.equal(ui.rows().length, 47)
  assert.equal(new Set(shownMessages(ui)).size, 47)
  assert.ok(
    shownMessages(ui).includes('Arrived later'),
    'read actions reconcile current server rows',
  )
  assert.match(ui.text(), /Showing all 47 notifications\. There is nothing older\./)
  assert.equal(ui.get('Load older notifications').hidden, true)
  assert.ok(ui.rows().every((r) => /· Read ·/.test(r.textContent!)))
  assert.equal(ui.message(), '')
})

test('Samsung reports list only this profile’s reports, open an older report by ID and reply or close safely', async (t) => {
  const f = await activityFixture(t)
  const ui = await tvHarness(t, f)
  await ui.openActivity()
  ui.button('My reports')
  await ui.wait(() => ui.h1() === 'My reports.' && ui.rows().length === 20, 'reports')
  assert.equal(ui.focusedText(), 'My reports')
  const listed = ui.requests('activity/issues')
  assert.equal(listed.length, 1)
  assert.equal(listed[0].path, '/api/activity/issues?all=false&limit=20')
  assert.match(ui.text(), /manage household reports in Lantern on the web/)
  // Even an administrator sees only their own reports here.
  assert.doesNotMatch(ui.text(), /Viewer private report|child-/)
  assert.ok(!ui.find(/Saga · Two/), 'the oldest report is not on the first page')
  ui.downTo(/^Load older reports$/)
  ui.ok()
  await ui.wait(() => /There is nothing older\./.test(ui.text()), 'all reports')
  assert.equal(ui.rows().length, 26)
  assert.match(
    ui.requests('activity/issues')[1].path,
    /^\/api\/activity\/issues\?all=false&limit=20&cursor=/,
  )
  // Focus moves to the first newly loaded row; the oldest report is last.
  assert.equal(ui.focused()!.closest('[role="listitem"]'), ui.rows()[20])
  assert.match(ui.rows()[25].textContent!, /^Saga · Two · Subtitles · Open · Updated Jan 1, 2026/)

  // From the inbox, the report notification fetches that exact report.
  ui.button('Inbox')
  await ui.wait(() => ui.h1() === 'Inbox.' && ui.focusedText() === 'Inbox · 44 unread')
  ui.rowButton(/Report update 44/, /^View report · Saga$/).click()
  await ui.wait(() => ui.h1() === 'Report · Saga', 'report from inbox')
  assert.equal(ui.requests('activity/issues/old-report').length, 1)
  assert.match(ui.text(), /Saga · Episode: Two/)
  assert.match(ui.text(), /Subtitles · Status: Open/)
  assert.match(ui.text(), /Reported by Household · Jan 1, 2026/)
  assert.match(ui.text(), /Subtitles drift after ten minutes\./)
  assert.match(ui.text(), /Household · Open · Jan 1, 2026.*Still drifting on the TV\./)
  assert.deepEqual(
    ui.buttons().filter((b) => /^(Keep|Close|Reopen)/.test(b)),
    ['Keep open · Selected', 'Close report'],
  )
  const draft = ui.doc.querySelector('textarea') as unknown as HTMLTextAreaElement
  assert.equal(draft.getAttribute('aria-label'), 'Reply about Saga')
  const send = ui.get('Send reply')
  assert.equal(send.disabled, true)
  assert.match(ui.text(), /Write a reply or choose a status change\./)

  // Typing never sends; arrow keys inside the textarea keep native caret moves.
  draft.focus()
  draft.value = 'Line one\nLine two'
  draft.dispatchEvent(new (ui.doc.defaultView as unknown as typeof globalThis).Event('input'))
  draft.selectionStart = draft.selectionEnd = 3
  ui.down()
  assert.equal(ui.focused(), draft as unknown as HTMLButtonElement)
  await ui.settle()
  assert.equal(ui.requests('issues/old-report', 'POST').length, 0)
  assert.equal(send.disabled, false)
  assert.equal(send.textContent, 'Send reply')

  // Double OK while sending posts once and keeps the controls busy.
  const gate = deferred()
  ui.control.hold = (path, method) =>
    method === 'POST' && path === '/api/issues/old-report' ? gate.promise : undefined
  send.focus()
  ui.ok()
  ui.ok()
  await ui.settle()
  assert.equal(send.textContent, 'Sending…')
  assert.equal(draft.disabled, true)
  assert.ok(ui.get(/^Close report/).disabled)
  gate.release()
  ui.control.hold = null
  await ui.wait(() => /Reply sent\./.test(ui.text()), 'reply sent')
  const posts = ui.requests('issues/old-report', 'POST')
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].body, { message: 'Line one\nLine two' })
  assert.equal(
    f.store.one("SELECT COUNT(*) n FROM issue_comments WHERE issue_id='old-report'")!.n,
    2,
  )
  assert.match(ui.text(), /Line one\nLine two/)
  assert.equal((ui.doc.querySelector('textarea') as unknown as HTMLTextAreaElement).value, '')

  // Close without a message, then reopen: only the status changes are sent.
  ui.button('Close report')
  assert.equal(ui.get('Close report · Selected').getAttribute('aria-pressed'), 'true')
  ui.button('Close report')
  await ui.wait(() => /Report closed\./.test(ui.text()), 'closed')
  assert.deepEqual(ui.requests('issues/old-report', 'POST')[1].body, {
    message: '',
    state: 'closed',
  })
  assert.match(ui.text(), /Status: Closed/)
  assert.deepEqual(
    ui.buttons().filter((b) => /^(Keep|Close|Reopen)/.test(b)),
    ['Keep closed · Selected', 'Reopen report'],
  )
  ui.button('Reopen report')
  ui.button('Reopen report')
  await ui.wait(() => /Report reopened\./.test(ui.text()), 'reopened')
  assert.equal(f.store.one("SELECT state FROM issues WHERE id='old-report'")!.state, 'open')

  // A report that loses content access keeps the draft and shows the server error.
  f.store.run("UPDATE titles SET age_rating=18 WHERE id='saga'")
  f.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', f.owner.id)
  const kept = ui.doc.querySelector('textarea') as unknown as HTMLTextAreaElement
  kept.value = 'Keep this draft'
  kept.dispatchEvent(new (ui.doc.defaultView as unknown as typeof globalThis).Event('input'))
  ui.button('Send reply')
  await ui.wait(() => ui.message() !== '', 'refused reply')
  assert.equal(ui.message(), 'This report is not available for this profile.')
  assert.equal(kept.value, 'Keep this draft')
  assert.equal(ui.focusedText(), 'Send reply')
  assert.equal(ui.get('Send reply').disabled, false)
  f.store.run("UPDATE titles SET age_rating=12 WHERE id='saga'")
  f.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', f.owner.id)

  // Back returns to the inbox it came from.
  ui.back()
  await ui.wait(() => ui.h1() === 'Inbox.', 'back to inbox')
  // An administrator may read another profile's reported problem from the
  // inbox, but this TV offers no household management: no reply or status.
  ui.rowButton(/New report 43/, /^View report · Film$/).click()
  await ui.wait(() => ui.h1() === 'Report · Film', 'other report')
  assert.match(ui.text(), /This report belongs to another profile\./)
  assert.ok(!ui.doc.querySelector('textarea'))
  assert.ok(!ui.find(/^(Send reply|Close report)/))
})

test('Samsung Activity keeps privacy server-side: hidden-age rows, other profiles’ reports and own history', async (t) => {
  const f = await activityFixture(t)
  const ui = await tvHarness(t, f)
  // Child (12+): the age-hidden notification is neither shown, counted nor marked.
  ui.button(/^Switch profile/)
  await ui.chooseProfile('Child')
  await ui.openActivity()
  assert.deepEqual(shownMessages(ui), ['Child film update'])
  assert.equal(ui.find(/^Inbox · /)!.textContent, 'Inbox · 1 unread')
  ui.button('Mark all read')
  await ui.wait(() => /No unread notifications for this profile\./.test(ui.text()))
  assert.deepEqual(readIds(f.store, 'child'), ['c-film'])
  assert.equal(f.store.one("SELECT read_at FROM notifications WHERE id='c-adult'")!.read_at, null)
  assert.doesNotMatch(ui.text(), /Hidden adult/)
  ui.button('My reports')
  await ui.wait(() => ui.h1() === 'My reports.' && ui.rows().length === 1)
  assert.match(ui.rows()[0].textContent!, /^Film · Playback · Open/)
  ui.button('Viewing history')
  await ui.wait(() => ui.h1() === 'Viewing history.')
  assert.match(ui.text(), /Your viewing activity will appear here\./)

  // Viewer: a notification naming another profile's report cannot open it.
  ui.button(/^Switch profile/)
  await ui.chooseProfile('Viewer')
  await ui.openActivity()
  ui.rowButton(/Someone else’s report/, /^View report · Film$/).click()
  await ui.wait(() => ui.message() !== '', 'refused report')
  assert.equal(ui.message(), 'This report is not available for this profile.')
  assert.doesNotMatch(ui.text(), /Fixture report r-00/)
  assert.equal(ui.focusedText(), 'Back')
  assert.equal(f.store.one("SELECT read_at FROM notifications WHERE id='v-forged'")!.read_at, null)
  ui.button('Back')
  await ui.wait(() => ui.h1() === 'Inbox.')
  ui.button('My reports')
  await ui.wait(() => ui.h1() === 'My reports.' && ui.rows().length === 1)
  assert.match(ui.text(), /Film · Playback · Open/)
  assert.doesNotMatch(ui.text(), /Saga|Fixture report r-/)
  ui.button('Viewing history')
  await ui.wait(() => ui.h1() === 'Viewing history.' && ui.rows().length === 1)
  assert.match(ui.rows()[0].textContent!, /^Film · From playback · Last reported position 0:10 · /)
})

test('Samsung viewing history is read-only, paged and labels origin and last reported position', async (t) => {
  const f = await activityFixture(t)
  const ui = await tvHarness(t, f)
  await ui.openActivity()
  const before = activitySnapshot(f.store)
  ui.button('Viewing history')
  await ui.wait(() => ui.h1() === 'Viewing history.' && ui.rows().length === 20, 'history')
  assert.equal(ui.focusedText(), 'Viewing history')
  assert.match(ui.text(), /not how long anyone watched/)
  assert.match(ui.text(), /never changes your history, progress or watched state/)
  const labels = () => ui.rows().map((r) => r.textContent!)
  assert.match(labels()[0], /^Film · From playback · Last reported position 12:34 · Nov 1, 2026/)
  assert.match(labels()[1], /^Saga · S1 E2 · Two · Changed by hand · Marked watched · /)
  assert.match(labels()[2], /^Saga · S1 E1 · One · Changed by hand · Marked unwatched · /)
  assert.match(labels()[3], /^Film · From playback · Playback completed · /)
  assert.ok(labels().every((l) => !/Viewer|watch time|minutes watched/.test(l)))
  ui.downTo(/^Load older viewing entries$/)
  ui.ok()
  await ui.wait(() => /There is nothing older\./.test(ui.text()), 'history end')
  assert.equal(ui.rows().length, 25)
  assert.equal(new Set(labels()).size <= 25, true)
  assert.match(ui.text(), /Showing all 25 viewing entries\. There is nothing older\./)
  // Focus moves to the first newly loaded row when the Load older button goes away.
  assert.equal(ui.focused()!.closest('[role="listitem"]'), ui.rows()[20])
  assert.equal(ui.requests('activity/history').length, 2)
  // Opening a title from history only reads it.
  ui.rows()[0].querySelector('button')!.click()
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Back to library'), 'title details')
  ui.back()
  await ui.wait(() => ui.h1() === 'Your library.')
  assert.equal(activitySnapshot(f.store), before, 'browsing history wrote nothing')

  // A row whose title is no longer allowed shows the server's refusal.
  await ui.openActivity()
  ui.button('Viewing history')
  await ui.wait(() => ui.h1() === 'Viewing history.' && ui.rows().length === 20)
  f.store.run("UPDATE titles SET age_rating=18 WHERE id='saga'")
  f.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', f.owner.id)
  ui.rows()[1].querySelector('button')!.click()
  await ui.wait(() => ui.message() !== '', 'refused title')
  assert.equal(ui.message(), 'This title is not available for this profile.')
  assert.notEqual(ui.h1(), 'Saga')
  assert.equal(activitySnapshot(f.store).length > 0, true)
})

test('Samsung Activity drops stale and cross-profile replies and errors, and restarts after a context change', async (t) => {
  const f = await activityFixture(t)
  const ui = await tvHarness(t, f)

  // A slow first inbox page for Household never reaches the Viewer.
  const first = deferred()
  ui.control.after = (path) => (path === '/api/activity/notifications' ? first.promise : undefined)
  ui.button('Activity')
  await ui.wait(() => ui.requests('activity/notifications').length === 1)
  ui.button(/^Switch profile/)
  await ui.chooseProfile('Viewer')
  first.release()
  ui.control.after = null
  await ui.settle()
  assert.equal(ui.h1(), 'Your library.')
  assert.doesNotMatch(ui.text(), /unread|Inbox|Report update/)
  assert.equal(ui.message(), '')
  ui.button(/^Switch profile/)
  await ui.chooseProfile('Household')

  // A failing Load older on the shown page keeps the rows and offers a retry.
  await ui.openActivity()
  const failure = deferred()
  ui.control.hold = (path) => (path === '/api/activity/notifications' ? failure.promise : undefined)
  ui.downTo(/^Load older notifications$/)
  ui.ok()
  failure.reject(new Error('Fixture network failure.'))
  await ui.wait(() => ui.message() !== '', 'load older failure')
  ui.control.hold = null
  assert.equal(ui.message(), 'Fixture network failure.')
  assert.equal(ui.rows().length, 20)
  assert.equal(ui.focusedText(), 'Retry loading older notifications')
  ui.ok()
  await ui.wait(() => ui.rows().length === 40, 'retried page')
  assert.equal(ui.message(), '')

  // A rejected Load older after Back leaves the new page untouched.
  await ui.openActivity()
  const late = deferred()
  ui.control.hold = (path) => (path === '/api/activity/notifications' ? late.promise : undefined)
  ui.downTo(/^Load older notifications$/)
  ui.ok()
  await ui.settle()
  ui.back()
  await ui.wait(() => ui.h1() === 'Your library.')
  late.reject(new Error('Late fixture failure.'))
  ui.control.hold = null
  await ui.settle()
  assert.equal(ui.message(), '')
  assert.equal(ui.h1(), 'Your library.')

  // A mark that succeeds after a profile switch updates nothing on the new profile.
  await ui.openActivity()
  const mark = deferred()
  ui.control.after = (path, method) =>
    method === 'POST' && path === '/api/notifications/read' ? mark.promise : undefined
  ui.button('Mark all read')
  await ui.wait(() => ui.requests('notifications/read', 'POST').length === 1)
  ui.button(/^Switch profile/)
  await ui.chooseProfile('Child')
  await ui.openActivity()
  mark.release()
  ui.control.after = null
  await ui.settle()
  assert.equal(ui.find(/^Inbox · /)!.textContent, 'Inbox · 1 unread')
  assert.deepEqual(shownMessages(ui), ['Child film update'])
  assert.equal(ui.message(), '')

  // A reply resolved after Back neither shows its notice nor reopens the report.
  ui.button(/^Switch profile/)
  await ui.chooseProfile('Household')
  await ui.openActivity()
  ui.rowButton(/Report update 44/, /^View report · Saga$/).click()
  await ui.wait(() => ui.h1() === 'Report · Saga')
  const draft = ui.doc.querySelector('textarea') as unknown as HTMLTextAreaElement
  draft.value = 'Sent before leaving'
  draft.dispatchEvent(new (ui.doc.defaultView as unknown as typeof globalThis).Event('input'))
  const reply = deferred()
  ui.control.after = (path, method) =>
    method === 'POST' && path === '/api/issues/old-report' ? reply.promise : undefined
  ui.button('Send reply')
  await ui.wait(() => ui.requests('issues/old-report', 'POST').length === 1)
  ui.back()
  await ui.wait(() => ui.h1() === 'Inbox.' && ui.rows().length === 20)
  reply.release()
  ui.control.after = null
  await ui.settle()
  assert.equal(ui.h1(), 'Inbox.')
  assert.doesNotMatch(ui.text(), /Reply sent|Sent before leaving/)
  assert.ok(!ui.doc.querySelector('textarea'))

  // A 409 cursor context change (the age limit changed) restarts from the newest page.
  f.store.run('UPDATE profiles SET age_limit=18 WHERE id=?', f.owner.id)
  ui.downTo(/^Load older notifications$/)
  ui.ok()
  await ui.wait(() => /This list changed for this profile\./.test(ui.text()), 'restart notice')
  assert.equal(ui.h1(), 'Inbox.')
  assert.match(ui.text(), /Showing the newest notifications again\./)
  assert.equal(ui.rows().length, 20)
  assert.equal(ui.focusedText(), 'Inbox · 44 unread')
  const last = ui.requests('activity/notifications').at(-1)!
  assert.equal(last.path, '/api/activity/notifications?limit=20')
  assert.equal(ui.message(), '')
})

/** Delayed HTTP body: changes the profile, permission or age while the production handler reads it. */
async function delayedPost(f: Fixture, path: string, payload: unknown, change: () => unknown) {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start: (value) => {
      controller = value
    },
  })
  const request = new Request(`http://lantern.local/api/${path}`, {
    method: 'POST',
    headers: {
      Origin: 'http://lantern.local',
      'X-Lantern-Request': '1',
      'Content-Type': 'application/json',
      Cookie: `lantern_device=${f.raw}`,
      'X-Lantern-Profile': f.owner.id,
    },
    body,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' })
  const pending = handleRequest(f.store, request)
  for (let i = 0; i < 50 && !request.body?.locked; i++) await new Promise((r) => setImmediate(r))
  assert.equal(request.body?.locked, true, 'production handler has begun consuming the body')
  await change()
  controller.enqueue(new TextEncoder().encode(JSON.stringify(payload)))
  controller.close()
  return pending
}

for (const change of ['profile', 'disabled', 'age'] as const) {
  test(`marking all read rechecks the ${change} after reading a delayed HTTP body`, async (t) => {
    const f = await activityFixture(t)
    const before = readIds(f.store, f.owner.id)
    const result = await delayedPost(f, 'notifications/read', { all: true }, async () => {
      if (change === 'profile') await selectProfile(f.store, f.device, 'viewer')
      if (change === 'disabled')
        f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.owner.id)
      if (change === 'age') {
        f.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', f.owner.id)
        f.store.run(
          "INSERT INTO notifications (id,profile_id,title_id,event_key,kind,message) VALUES ('n-adult',?,'adult','fixture:adult','request','Adult update')",
          f.owner.id,
        )
      }
    })
    if (change === 'age') {
      // The current (12+) profile marks what it can see; the hidden row stays unread.
      assert.equal(result.status, 200)
      assert.equal(
        f.store.one("SELECT read_at FROM notifications WHERE id='n-adult'")!.read_at,
        null,
      )
      assert.equal(unread(f.store, f.owner.id), 1)
    } else {
      assert.equal(result.status, change === 'profile' ? 409 : 403)
      assert.deepEqual(readIds(f.store, f.owner.id), before)
      assert.equal(unread(f.store, 'viewer'), 1)
    }
  })
}

test('marking one notification read rechecks the active profile after a delayed HTTP body', async (t) => {
  const f = await activityFixture(t)
  const result = await delayedPost(f, 'notifications/read', { ids: ['n-30'] }, () =>
    selectProfile(f.store, f.device, 'viewer'),
  )
  assert.equal(result.status, 409)
  assert.equal(f.store.one("SELECT read_at FROM notifications WHERE id='n-30'")!.read_at, null)
})

for (const change of ['profile', 'permission', 'age'] as const) {
  test(`replying to a report rechecks the ${change} after reading a delayed HTTP body`, async (t) => {
    const f = await activityFixture(t)
    // An administrator may set "resolved"; a reporter may not.
    const payload = {
      message: 'Late reply',
      ...(change === 'permission' ? { state: 'resolved' } : {}),
    }
    const result = await delayedPost(f, 'issues/old-report', payload, async () => {
      if (change === 'profile') await selectProfile(f.store, f.device, 'viewer')
      if (change === 'permission')
        f.store.run('UPDATE profiles SET is_manager=0 WHERE id=?', f.owner.id)
      if (change === 'age') f.store.run('UPDATE profiles SET age_limit=7 WHERE id=?', f.owner.id)
    })
    assert.equal(result.status, change === 'profile' ? 409 : change === 'permission' ? 403 : 404)
    assert.equal(
      f.store.one("SELECT COUNT(*) n FROM issue_comments WHERE issue_id='old-report'")!.n,
      1,
    )
    assert.equal(f.store.one("SELECT state FROM issues WHERE id='old-report'")!.state, 'open')
    assert.equal(
      f.store.one(
        "SELECT COUNT(*) n FROM notifications WHERE event_key NOT LIKE 'fixture:%' AND issue_id='old-report'",
      )!.n,
      0,
    )
  })
}

for (const all of [false, true]) {
  test(`Samsung ${all ? 'mark-all' : 'individual read'} reconciles visibility-skipped rows without claiming they were read`, async (t) => {
    const f = await activityFixture(t)
    const ui = await tvHarness(t, f)
    await ui.openActivity()
    const gate = deferred()
    let entered = false
    ui.control.hold = (path, method) => {
      if (path !== '/api/notifications/read' || method !== 'POST') return undefined
      entered = true
      return gate.promise
    }
    if (all) ui.button('Mark all read')
    else ui.rowButton(/Report update 44/, /^Mark read · Saga$/).click()
    await ui.wait(() => entered)
    f.store.run("UPDATE titles SET age_rating=18 WHERE id='saga'")
    f.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', f.owner.id)
    gate.release()
    ui.control.hold = null
    await ui.wait(
      () => ui.rows().length > 0 && !shownMessages(ui).includes('Report update 44'),
      'hidden row removed during reconciliation',
    )
    assert.equal(f.store.one("SELECT read_at FROM notifications WHERE id='n-44'")!.read_at, null)
    assert.ok(ui.rows().every((row) => !/Saga · Read/.test(row.textContent ?? '')))
    const visibleUnread = f.store.one(
      'SELECT COUNT(*) n FROM notifications n JOIN titles t ON t.id=n.title_id WHERE n.profile_id=? AND n.read_at IS NULL AND t.age_rating IS NOT NULL AND t.age_rating<=12',
      f.owner.id,
    )!.n
    assert.equal(
      ui.find(/^Inbox · /)!.textContent,
      `Inbox · ${visibleUnread ? visibleUnread + ' unread' : 'No unread notifications'}`,
    )
    f.store.run("UPDATE titles SET age_rating=12 WHERE id='saga'")
    f.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', f.owner.id)
    await ui.openActivity()
    assert.match(ui.row(/Report update 44/).textContent ?? '', /Saga · Unread/)
    assert.ok(ui.rowButton(/Report update 44/, /^Mark read · Saga$/))
  })
}

test('Samsung inbox discards an older page captured before mark-all and reloads current read state', async (t) => {
  const f = await activityFixture(t)
  const ui = await tvHarness(t, f)
  await ui.openActivity()
  const gate = deferred()
  let held = false
  ui.control.after = (path, method) => {
    if (path !== '/api/activity/notifications' || method !== 'GET' || held) return undefined
    held = true
    return gate.promise
  }
  ui.button('Load older notifications')
  await ui.wait(() => held)
  ui.button('Mark all read')
  await ui.wait(
    () => ui.find(/^Inbox · /)?.textContent === 'Inbox · No unread notifications',
    'confirmed mark-all refresh',
  )
  assert.equal(unread(f.store, f.owner.id), 0)
  gate.release()
  ui.control.after = null
  await ui.settle()
  assert.equal(ui.rows().length, 20, 'pre-mutation older response is discarded')
  assert.ok(ui.rows().every((row) => /· Read ·/.test(row.textContent ?? '')))
  assert.ok(!ui.find(/^Mark read/))
  ui.button('Load older notifications')
  await ui.wait(() => ui.rows().length === 40)
  assert.ok(ui.rows().every((row) => /· Read ·/.test(row.textContent ?? '')))
  assert.equal(new Set(shownMessages(ui)).size, 40)
})

test('Samsung inbox shows unknown state if a confirmed read cannot be reconciled and can refresh safely', async (t) => {
  const f = await activityFixture(t)
  const ui = await tvHarness(t, f)
  await ui.openActivity()
  ui.control.hold = (path, method) => {
    if (path === '/api/activity/notifications' && method === 'GET')
      throw new Error('Fixture connection lost')
  }
  ui.rowButton(/Update 30/, /^Mark read · Saga$/).click()
  await ui.wait(() => ui.find(/^Inbox · /)?.textContent === 'Inbox · Refresh needed')
  assert.ok(f.store.one("SELECT read_at FROM notifications WHERE id='n-30'")!.read_at)
  assert.match(ui.row(/Update 30/).textContent ?? '', /Read state unavailable/)
  assert.equal(ui.get('Mark all read').disabled, true)
  assert.equal(ui.get('Load older notifications').disabled, true)
  assert.equal(ui.get('Refresh inbox').hidden, false)
  assert.equal(ui.focusedText(), 'Refresh inbox')
  assert.match(ui.message(), /could not be refreshed/)
  ui.control.hold = null
  ui.button('Refresh inbox')
  await ui.wait(() => ui.find(/^Inbox · /)?.textContent === 'Inbox · 43 unread')
  assert.match(ui.row(/Update 30/).textContent ?? '', /Saga · Read/)
})

test('Activity helpers plan only chosen replies and keep the first copy of each row', () => {
  const issue = { state: 'resolved' } as MediaIssue
  assert.deepEqual(ownStatusChoices(issue), ['resolved', 'closed', 'open'])
  assert.deepEqual(ownStatusChoices({ state: 'closed' } as MediaIssue), ['closed', 'open'])
  assert.deepEqual(ownStatusChoices({ state: 'in-progress' } as MediaIssue), [
    'in-progress',
    'closed',
  ])
  assert.equal(
    replyPlan(issue, '   ', 'resolved').blocked,
    'Write a reply or choose a status change.',
  )
  assert.deepEqual(replyPlan(issue, ' Thanks ', 'open'), {
    body: { message: 'Thanks', state: 'open' },
    blocked: null,
    label: 'Send reply and reopen report',
  })
  assert.match(replyPlan(issue, 'x'.repeat(4001), 'resolved').blocked!, /up to 4000/)
  assert.equal(positionLabel(3725), '1:02:05')
  assert.equal(positionLabel(-5), '0:00')
  const list = new PagedList<{ id: string }>()
  assert.deepEqual(list.add({ items: [{ id: 'a' }, { id: 'b' }], more: true, nextCursor: 'c1' }), [
    { id: 'a' },
    { id: 'b' },
  ])
  assert.equal(list.cursor, 'c1')
  assert.deepEqual(list.add({ items: [{ id: 'b' }, { id: 'c' }], more: false, nextCursor: null }), [
    { id: 'c' },
  ])
  assert.equal(list.cursor, null)
  assert.deepEqual(
    list.items.map((i) => i.id),
    ['a', 'b', 'c'],
  )
  const manual = {
    titleName: 'Saga',
    episodeName: 'Two',
    season: 1,
    episode: 2,
    source: 'manual',
    position: 0,
    completed: true,
    updatedAt: SAME,
  } as ViewingSession
  assert.match(historyLabel(manual), /^Saga · S1 E2 · Two · Changed by hand · Marked watched · /)
})
