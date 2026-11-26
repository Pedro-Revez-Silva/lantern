// Samsung/Tizen personal media-problem reports created from native title
// details, through the production HTTP routes and real SQLite. Only the TV
// boundary is simulated: the DOM, the fetch transport and remote keys. Titles,
// episodes and profiles are synthetic native rows; no metadata, downloader,
// provider or AI service is contacted. The file fixture is never decoded.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Window } from 'happy-dom'
import { TvApp } from '../clients/tizen/main.ts'
import { reportPlan, reportTargets } from '../clients/tizen/activity.ts'
import { Store, id, digest } from '../src/server/store.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  active,
  attachAccount,
  createAccount,
  profiles,
  selectProfile,
} from '../src/server/domain.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import type { Title } from '../src/lib/types.ts'

const password = 'public-tv-reporting-fixture'
const deferred = () => {
  let release!: () => void
  const promise = new Promise<void>((done) => {
    release = done
  })
  return { promise, release }
}

/**
 * Household (administrator owner), a Viewer and a 12+ Child. A film without a
 * file, a series with one file-backed and one unavailable episode plus an
 * unloaded season, and an 18+ film.
 */
async function reportingFixture(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'tizen-reporting-'))
  const store = new Store(join(root, 'lantern.db'), {
    demo: false,
    mediaRoot: root,
    playbackCacheRoot: join(root, 'cache'),
  })
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const account = await createAccount(store, 'reporting-owner', password, 'Household')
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
    "INSERT INTO titles (id,name,kind,age_rating,year) VALUES ('film','Film','movie',12,2026),('saga','Saga','series',12,2024),('adult','Adult film','movie',18,2025)",
  )
  store.run(
    "INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES ('saga',1,'Season 1',2,1),('saga',2,'Season 2',8,0)",
  )
  store.run(
    "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('s1e1','saga',1,1,'One'),('s1e2','saga',1,2,'Two')",
  )
  // File presence is real; decoding is outside this report-editor test.
  await writeFile(join(root, 'synthetic-s1e1.mp4'), 'Synthetic report file fixture')
  // Only S1 E1 has a file; S1 E2 and the film have none.
  store.run(
    "INSERT INTO files (id,title_id,episode_id,path,mime,duration,present) VALUES ('f-one','saga','s1e1',?,'video/mp4',1200,1)",
    join(root, 'synthetic-s1e1.mp4'),
  )
  store.run(
    "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('other-ep','adult',1,1,'X')",
  )
  await selectProfile(store, device, owner.id)
  return { store, root, account, device, raw, owner }
}
type Fixture = Awaited<ReturnType<typeof reportingFixture>>

const issues = (store: Store) =>
  store.all('SELECT * FROM issues ORDER BY created_at,rowid') as {
    id: string
    profile_id: string
    title_id: string
    episode_id: string | null
    category: string
    description: string
    state: string
  }[]
const adminNotices = (store: Store) =>
  store.one("SELECT COUNT(*) n FROM notifications WHERE kind='issue'")!.n as number

/** Delayed HTTP body: changes the profile, status or age while the production handler reads it. */
async function delayedReport(f: Fixture, payload: unknown, change: () => unknown) {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start: (value) => {
      controller = value
    },
  })
  const request = new Request('http://lantern.local/api/issues', {
    method: 'POST',
    headers: {
      Origin: 'http://lantern.local',
      'X-Lantern-Request': '1',
      'Content-Type': 'application/json',
      Cookie: `lantern_device=${f.raw}`,
      'X-Lantern-Profile': 'viewer',
    },
    body,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' })
  await selectProfile(f.store, f.device, 'viewer')
  const pending = handleRequest(f.store, request)
  for (let i = 0; i < 50 && !request.body?.locked; i++) await new Promise((r) => setImmediate(r))
  assert.equal(request.body?.locked, true, 'production handler has begun consuming the body')
  await change()
  controller.enqueue(new TextEncoder().encode(JSON.stringify(payload)))
  controller.close()
  return pending
}

const report = { titleId: 'film', category: 'missing', description: 'The film never appears.' }

test('creating a report through a delayed HTTP body still works for an unchanged profile', async (t) => {
  const f = await reportingFixture(t)
  const result = await delayedReport(f, report, () => {})
  assert.equal(result.status, 201)
  const saved = await result.json()
  assert.equal(saved.own, true)
  assert.equal(saved.reportedBy, 'Viewer')
  assert.equal(issues(f.store).length, 1)
  assert.equal(adminNotices(f.store), 1, 'the household administrator is told')
})

for (const change of ['profile', 'disabled', 'age'] as const) {
  test(`creating a report rechecks the ${change} after reading a delayed HTTP body`, async (t) => {
    const f = await reportingFixture(t)
    const result = await delayedReport(f, report, async () => {
      if (change === 'profile') await selectProfile(f.store, f.device, 'child')
      if (change === 'disabled') f.store.run("UPDATE profiles SET disabled=1 WHERE id='viewer'")
      if (change === 'age') f.store.run("UPDATE profiles SET age_limit=7 WHERE id='viewer'")
    })
    assert.equal(result.status, change === 'profile' ? 409 : change === 'disabled' ? 403 : 404)
    assert.deepEqual(issues(f.store), [], 'no report is created')
    assert.equal(adminNotices(f.store), 0, 'no administrator notification is created')
  })
}

test('report creation keeps the episode ownership check and the daily limit', async (t) => {
  const f = await reportingFixture(t)
  await selectProfile(f.store, f.device, 'viewer')
  const post = (payload: unknown) =>
    handleRequest(
      f.store,
      new Request('http://lantern.local/api/issues', {
        method: 'POST',
        headers: {
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
          Cookie: `lantern_device=${f.raw}`,
          'X-Lantern-Profile': 'viewer',
        },
        body: JSON.stringify(payload),
      }),
    )
  const foreign = await post({ ...report, titleId: 'saga', episodeId: 'other-ep' })
  assert.equal(foreign.status, 400)
  assert.equal((await post({ ...report, description: '  hey  ' })).status, 400)
  for (let i = 0; i < 40; i++)
    f.store.run(
      "INSERT INTO issues (id,profile_id,title_id,category,description) VALUES (?,'viewer','film','other','Fixture limit row')",
      `limit-${i}`,
    )
  const limited = await post(report)
  assert.equal(limited.status, 429)
  assert.equal(issues(f.store).length, 40)
  assert.equal(adminNotices(f.store), 0)
})

/** Mounts the packaged TV client over happy-dom and the real HTTP handler, pairs, then chooses Viewer. */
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
      if (Date.now() > end) assert.fail(`TV report view did not reach ${what}: ${text()}`)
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
  const draft = () => doc.querySelector('textarea') as unknown as HTMLTextAreaElement
  /** Remote keyboard typing into the focused description field. */
  const type = (value: string) => {
    const field = draft()
    assert.ok(focused() === field, `the description field has focus, currently: ${focusedText()}`)
    field.value = value
    field.setSelectionRange(value.length, value.length)
    field.dispatchEvent(new win.Event('input', { bubbles: true }) as never)
  }
  const requests = (pathname: string, method = 'GET') =>
    control.sent.filter((r) => r.method === method && r.pathname === `/api/${pathname}`)
  const chooseProfile = async (name: string) => {
    await wait(() => h1() === 'Who’s watching?', 'profile picker')
    button(name)
    await wait(() => h1() === 'Your library.' && !!find('Activity'), 'library')
  }
  const library = async () => {
    await wait(() => !!doc.querySelector('.grid .card'), 'library titles')
  }
  /** Opens a title card from the library and waits for its details. */
  const openTitle = async (name: string) => {
    await library()
    const card = (Array.from(doc.querySelectorAll('.card')) as unknown as HTMLElement[]).find(
      (c) => c.querySelector('strong')?.textContent === name,
    )
    assert.ok(card, `Missing library card ${name}`)
    card.click()
    await wait(() => h1() === name && !!find('Report a problem'), `${name} details`)
  }
  /** From title details: Report a problem, and wait for the editor. */
  const openEditor = async (name: string) => {
    button('Report a problem')
    await wait(() => h1() === `Report a problem with ${name}`, 'report editor')
  }
  const switchProfile = async (name: string) => {
    await wait(() => h1() === 'Your library.', 'library')
    button(/^Switch profile · /)
    await chooseProfile(name)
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
    back,
    focused,
    focusedText,
    ok,
    downTo,
    settle,
    draft,
    type,
    requests,
    chooseProfile,
    library,
    openTitle,
    openEditor,
    switchProfile,
  }
}

test('Samsung reports a missing film from its details and opens the saved conversation', async (t) => {
  const f = await reportingFixture(t)
  const ui = await tvHarness(t, f)
  await ui.openTitle('Film')
  // Nothing is playable, but the title itself can still be reported.
  assert.ok(!ui.find(/^(Play|Resume)$/))
  await ui.openEditor('Film')
  const loads = ui.requests('titles/film')
  assert.equal(loads.at(-1)!.profile, 'viewer', 'the editor reloads the title for Viewer')
  assert.match(ui.text(), /private to this profile and server administrators/)
  assert.match(ui.text(), /does not promise a fix, and it does not request or download anything/)
  assert.ok(!ui.find(/series in general/), 'a film has no episode choice')
  assert.equal(ui.focusedText(), 'Playback · Selected')
  assert.deepEqual(
    Array.from(ui.doc.querySelectorAll('[aria-label="Problem type"] button')).map(
      (b) => b.textContent,
    ),
    [
      'Playback · Selected',
      'Audio',
      'Subtitles',
      'Video quality',
      'Missing media',
      'Something else',
    ],
  )
  ui.downTo(/^Missing media$/)
  ui.ok()
  assert.equal(ui.focusedText(), 'Missing media · Selected', 'focus stays on the choice')
  assert.equal(ui.get('Playback').getAttribute('aria-pressed'), 'false')
  assert.equal(ui.get('Send report').disabled, true)
  ui.downTo(/^$/)
  ui.type('  The film is listed but there is no file.  ')
  await ui.settle()
  assert.equal(ui.requests('issues', 'POST').length, 0, 'typing sends nothing')
  assert.match(ui.text(), /Reporting: Missing media · Film/)
  ui.down()
  assert.equal(ui.focusedText(), 'Send report')
  ui.ok()
  await ui.wait(() => ui.h1() === 'Report · Film', 'saved report')
  const posts = ui.requests('issues', 'POST')
  assert.equal(posts.length, 1)
  assert.equal(posts[0].profile, 'viewer')
  assert.deepEqual(posts[0].body, {
    titleId: 'film',
    category: 'missing',
    description: 'The film is listed but there is no file.',
  })
  assert.equal(posts[0].status, 201)
  const [row] = issues(f.store)
  assert.equal(row.profile_id, 'viewer')
  assert.equal(row.title_id, 'film')
  assert.equal(row.episode_id, null)
  assert.equal(row.category, 'missing')
  assert.equal(row.description, 'The film is listed but there is no file.')
  assert.equal(adminNotices(f.store), 1)
  assert.match(ui.text(), /Report saved for Viewer\. It is private to this profile/)
  assert.match(ui.text(), /Missing media · Status: Open/)
  assert.match(ui.text(), /Reported by Viewer/)
  assert.match(ui.text(), /No replies yet\./)
  assert.ok(ui.find('Send reply'), 'the saved report is the existing conversation page')
  assert.equal(ui.message(), '')
  ui.back()
  await ui.wait(() => ui.h1() === 'My reports.' && !!ui.find(/^Film · Missing media · Open/))
  assert.match(ui.text(), /Report a new problem from a title’s details/)
})

test('Samsung series reports cover the series in general, a file-backed episode and an unavailable episode', async (t) => {
  const f = await reportingFixture(t)
  const ui = await tvHarness(t, f)
  const make = async (episode: RegExp, category: RegExp, description: string) => {
    await ui.openTitle('Saga')
    await ui.openEditor('Saga')
    ui.downTo(category)
    ui.ok()
    ui.downTo(episode)
    ui.ok()
    assert.match(ui.focusedText(), / · Selected$/)
    ui.downTo(/^$/) // the description field has no button text
    ui.type(description)
    ui.downTo(/^Send report$/)
    ui.ok()
    await ui.wait(() => ui.h1() === 'Report · Saga', 'saved series report')
  }
  await ui.openTitle('Saga')
  await ui.openEditor('Saga')
  assert.deepEqual(
    Array.from(ui.doc.querySelectorAll('[aria-label="Episode"] button')).map((b) => b.textContent),
    ['The series in general · Selected', 'S1 E1 · One', 'S1 E2 · Two · Unavailable'],
  )
  assert.match(ui.text(), /Episodes from seasons that are not loaded are not listed/)
  ui.back()
  await ui.wait(() => ui.h1() === 'Saga' && !!ui.find('Report a problem'), 'back to details')
  ui.button('Back to library')
  await make(/^The series in general/, /^Subtitles$/, 'Subtitles are missing everywhere.')
  assert.match(ui.text(), /^((?!Episode:).)*$/s, 'a general report names no episode')
  ui.button('Title details · Saga')
  await ui.wait(() => ui.h1() === 'Saga' && !!ui.find('Report a problem'))
  ui.button('Back to library')
  await make(/^S1 E1 · One$/, /^Audio$/, 'Audio is out of sync in One.')
  assert.match(ui.text(), /Saga · Episode: One/)
  ui.button('Title details · Saga')
  await ui.wait(() => ui.h1() === 'Saga' && !!ui.find('Report a problem'))
  ui.button('Back to library')
  await make(/^S1 E2 · Two · Unavailable$/, /^Missing media$/, 'Episode two never arrived.')
  assert.match(ui.text(), /Saga · Episode: Two/)
  assert.deepEqual(
    ui.requests('issues', 'POST').map((r) => r.body),
    [
      { titleId: 'saga', category: 'subtitles', description: 'Subtitles are missing everywhere.' },
      {
        titleId: 'saga',
        category: 'audio',
        description: 'Audio is out of sync in One.',
        episodeId: 's1e1',
      },
      {
        titleId: 'saga',
        category: 'missing',
        description: 'Episode two never arrived.',
        episodeId: 's1e2',
      },
    ],
  )
  assert.deepEqual(
    issues(f.store).map((r) => [r.profile_id, r.episode_id, r.category]),
    [
      ['viewer', null, 'subtitles'],
      ['viewer', 's1e1', 'audio'],
      ['viewer', 's1e2', 'missing'],
    ],
  )
  assert.ok(ui.requests('issues', 'POST').every((r) => r.profile === 'viewer'))
})

test('Samsung report editor blocks invalid descriptions and Back or Cancel before sending writes nothing', async (t) => {
  const f = await reportingFixture(t)
  const ui = await tvHarness(t, f)
  await ui.openTitle('Film')
  await ui.openEditor('Film')
  ui.downTo(/^Something else$/)
  ui.ok()
  ui.down()
  ui.type('   abc   ')
  assert.equal(ui.get('Send report').disabled, true)
  assert.match(ui.text(), /Describe the problem in at least 5 characters\./)
  ui.get('Send report').click()
  ui.draft().value = 'x'.repeat(4001)
  ui.draft().dispatchEvent(new (ui.doc.defaultView as unknown as Window).Event('input') as never)
  assert.match(ui.text(), /Use a description up to 4000 characters\./)
  assert.equal(ui.get('Send report').disabled, true)
  ui.type('A good description that is never sent.')
  assert.equal(ui.get('Send report').disabled, false)
  // Back from the text field leaves the editor without sending.
  ui.back()
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Report a problem'), 'details after Back')
  await ui.openEditor('Film')
  assert.equal(ui.draft().value, '', 'drafts are not kept after leaving')
  assert.equal(ui.focusedText(), 'Playback · Selected')
  ui.button('Cancel')
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Report a problem'), 'details after Cancel')
  await ui.settle()
  assert.equal(ui.requests('issues', 'POST').length, 0)
  assert.deepEqual(issues(f.store), [])
  assert.equal(adminNotices(f.store), 0)
})

test('Samsung report editor sends once per double press and keeps the draft after a server refusal', async (t) => {
  const f = await reportingFixture(t)
  const ui = await tvHarness(t, f)
  for (let i = 0; i < 40; i++)
    f.store.run(
      "INSERT INTO issues (id,profile_id,title_id,category,description) VALUES (?,'viewer','film','other','Fixture limit row')",
      `limit-${i}`,
    )
  await ui.openTitle('Saga')
  await ui.openEditor('Saga')
  ui.button('Video quality')
  ui.button('S1 E2 · Two · Unavailable')
  ui.draft().focus()
  ui.type('Blocky picture in episode two.')
  const gate = deferred()
  let entered = 0
  ui.control.hold = (path, method) => {
    if (path !== '/api/issues' || method !== 'POST') return undefined
    entered++
    return gate.promise
  }
  const send = ui.get('Send report')
  send.click()
  send.click()
  await ui.wait(() => entered === 1)
  assert.equal(send.disabled, true)
  assert.equal(send.getAttribute('aria-busy'), 'true')
  assert.equal(send.textContent, 'Sending report…')
  assert.equal(ui.draft().disabled, true)
  assert.equal(ui.get('Cancel').disabled, true)
  assert.equal(ui.get('Audio').disabled, true)
  assert.equal(ui.get('S1 E1 · One').disabled, true)
  ui.get('Audio').click()
  send.click()
  gate.release()
  ui.control.hold = null
  await ui.wait(() => /daily report limit/.test(ui.message()), 'limit refusal')
  assert.equal(ui.requests('issues', 'POST').length, 1, 'a double press posts once')
  assert.equal(ui.requests('issues', 'POST')[0].status, 429)
  assert.equal(ui.h1(), 'Report a problem with Saga', 'the editor stays open')
  assert.equal(ui.draft().value, 'Blocky picture in episode two.')
  assert.equal(ui.draft().disabled, false)
  assert.equal(ui.get('Video quality · Selected').getAttribute('aria-pressed'), 'true')
  assert.equal(ui.get('S1 E2 · Two · Unavailable · Selected').disabled, false)
  assert.equal(ui.focusedText(), 'Send report', 'focus returns to Send report')
  assert.equal(issues(f.store).length, 40)
  assert.equal(adminNotices(f.store), 0)
  // The limit window passes; the same draft can be sent again.
  f.store.run("UPDATE issues SET created_at=datetime('now','-2 days')")
  ui.ok()
  await ui.wait(() => ui.h1() === 'Report · Saga', 'saved after retry')
  assert.equal(ui.requests('issues', 'POST').length, 2)
  const saved = issues(f.store).at(-1)!
  assert.deepEqual(
    [saved.episode_id, saved.category, saved.description],
    ['s1e2', 'quality', 'Blocky picture in episode two.'],
  )
  assert.equal(adminNotices(f.store), 1)
})

test('Samsung report editor ignores a late load and a late refusal after Back', async (t) => {
  const f = await reportingFixture(t)
  const ui = await tvHarness(t, f)
  await ui.openTitle('Film')
  const loads = ui.requests('titles/film').length
  const gate = deferred()
  let held = false
  ui.control.after = (path) => {
    if (path !== '/api/titles/film' || held) return undefined
    held = true
    return gate.promise
  }
  ui.button('Report a problem')
  await ui.wait(() => held && ui.h1() === 'Loading report form…')
  ui.back()
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Report a problem'), 'details after Back')
  gate.release()
  ui.control.after = null
  await ui.settle()
  assert.equal(ui.h1(), 'Film', 'a late editor load never replaces the details page')
  assert.equal(ui.requests('titles/film').length, loads + 2)
  // A late failed load is not shown on a newer page either.
  let failing = false
  const late = deferred()
  ui.control.hold = (path) => {
    if (path !== '/api/titles/film' || failing) return undefined
    failing = true
    return late.promise.then(() => {
      throw new Error('Fixture connection lost')
    })
  }
  ui.button('Report a problem')
  await ui.wait(() => failing && ui.h1() === 'Loading report form…')
  ui.back()
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Report a problem'), 'details after Back')
  late.release()
  ui.control.hold = null
  await ui.settle()
  assert.equal(ui.message(), '')
  assert.equal(ui.h1(), 'Film')
  // A refused save that answers after Back does not reach the details page.
  await ui.openEditor('Film')
  ui.draft().focus()
  ui.type('This will be refused late.')
  for (let i = 0; i < 40; i++)
    f.store.run(
      "INSERT INTO issues (id,profile_id,title_id,category,description) VALUES (?,'viewer','film','other','Fixture limit row')",
      `late-limit-${i}`,
    )
  const refusal = deferred()
  ui.control.after = (path, method) =>
    path === '/api/issues' && method === 'POST' ? refusal.promise : undefined
  ui.button('Send report')
  await ui.wait(() => ui.requests('issues', 'POST')[0]?.status === 429)
  ui.back()
  await ui.wait(
    () => ui.h1() === 'Film' && !!ui.find('Report a problem'),
    'details after refused save',
  )
  refusal.release()
  ui.control.after = null
  await ui.settle()
  assert.ok(!/Report a problem with Film/.test(ui.h1()))
  assert.equal(ui.message(), '', 'the old daily-limit refusal is not shown on the new page')
  assert.equal(issues(f.store).length, 40)
  assert.equal(adminNotices(f.store), 0)
})

test('Samsung late report saves finish for the original profile without redrawing a new page or profile', async (t) => {
  const f = await reportingFixture(t)
  const ui = await tvHarness(t, f)
  await ui.openTitle('Film')
  await ui.openEditor('Film')
  ui.draft().focus()
  ui.type('Saved while the viewer moved on.')
  const gate = deferred()
  ui.control.after = (path, method) =>
    path === '/api/issues' && method === 'POST' ? gate.promise : undefined
  ui.button('Send report')
  await ui.wait(() => ui.requests('issues', 'POST')[0]?.status === 201)
  // Back while sending: the server already saved the report for Viewer.
  ui.back()
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Report a problem'), 'details after Back')
  gate.release()
  ui.control.after = null
  await ui.settle()
  assert.equal(ui.h1(), 'Film', 'the late save does not redraw the newer page')
  assert.doesNotMatch(ui.text(), /Report saved/)
  assert.deepEqual(
    issues(f.store).map((r) => [r.profile_id, r.description]),
    [['viewer', 'Saved while the viewer moved on.']],
  )
  // A late success after switching to Household is not drawn for Household.
  await ui.openEditor('Film')
  ui.draft().focus()
  ui.type('Second report, answered after the switch.')
  const second = deferred()
  ui.control.after = (path, method) =>
    path === '/api/issues' && method === 'POST' ? second.promise : undefined
  ui.button('Send report')
  await ui.wait(() => ui.requests('issues', 'POST')[1]?.status === 201)
  ui.back()
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Back to library'))
  ui.button('Back to library')
  await ui.switchProfile('Household')
  second.release()
  ui.control.after = null
  await ui.settle()
  assert.equal(ui.h1(), 'Your library.')
  assert.doesNotMatch(ui.text(), /Report saved|Report · Film/)
  assert.deepEqual(
    issues(f.store).map((r) => r.profile_id),
    ['viewer', 'viewer'],
  )
  // A save that reaches the server only after the switch is refused: nothing is created.
  await ui.openTitle('Film')
  await ui.openEditor('Film')
  ui.draft().focus()
  ui.type('Household report held before the server.')
  const held = deferred()
  let entered = false
  ui.control.hold = (path, method) => {
    if (path !== '/api/issues' || method !== 'POST') return undefined
    entered = true
    return held.promise
  }
  ui.button('Send report')
  await ui.wait(() => entered)
  ui.back()
  await ui.wait(() => ui.h1() === 'Film' && !!ui.find('Back to library'))
  ui.button('Back to library')
  await ui.switchProfile('Viewer')
  held.release()
  ui.control.hold = null
  await ui.wait(() => ui.requests('issues', 'POST')[2]?.status === 409)
  await ui.settle()
  const last = ui.requests('issues', 'POST')[2]
  assert.equal(last.profile, f.owner.id, 'the request carries the starting profile')
  assert.equal(ui.h1(), 'Your library.')
  assert.equal(ui.message(), '', 'the stale refusal is not shown to Viewer')
  assert.equal(issues(f.store).length, 2)
  assert.equal(adminNotices(f.store), 2)
})

test('report planning matches the server schema', () => {
  const film = { id: 'film', kind: 'movie', episodes: [] } as unknown as Title
  const saga = {
    id: 'saga',
    kind: 'series',
    episodes: [
      { id: 's1e1', season: 1, number: 1, name: 'One', fileId: 'f' },
      { id: 's1e2', season: 1, number: 2, name: 'Two', fileId: null },
    ],
  } as unknown as Title
  assert.deepEqual(reportTargets(film), [{ episodeId: null, label: 'This film' }])
  assert.deepEqual(
    reportTargets(saga).map((target) => target.label),
    ['The series in general', 'S1 E1 · One', 'S1 E2 · Two · Unavailable'],
  )
  assert.deepEqual(reportPlan(saga, 'audio', 's1e2', '  Hello there '), {
    body: { titleId: 'saga', category: 'audio', description: 'Hello there', episodeId: 's1e2' },
    blocked: null,
    label: 'Send report',
  })
  assert.equal(
    reportPlan(saga, 'audio', 'gone', 'Hello there').blocked,
    'Choose an episode from this series.',
  )
  assert.equal(reportPlan(film, 'other', 's1e1', 'Hello there').body.episodeId, undefined)
  assert.match(reportPlan(film, 'other', null, ' four ').blocked!, /at least 5/)
  assert.equal(reportPlan(film, 'other', null, ` ${'x'.repeat(4000)} `).blocked, null)
  assert.match(reportPlan(film, 'other', null, 'x'.repeat(4001)).blocked!, /up to 4000/)
})
