/**
 * Samsung permanent protection pages (docs/media-protections-ui.md) through the
 * packaged TvApp, the production handleRequest and SQLite. Only the transport
 * is instrumented (held, lost or refused replies). The DOM is happy-dom and the
 * remote is simulated; nothing is decoded or played. Not physical-device acceptance.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { TvApp } from '../clients/tizen/main.ts'
import { KEEP_BACK_BLOCKED, KEEP_RELOAD_FAILED } from '../clients/tizen/media-keep.ts'
import { handleRequest } from '../src/server/http.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import { active } from '../src/server/domain.ts'
import { id, type Store } from '../src/server/store.ts'
import { keepMedia } from '../src/server/media-keep.ts'
import { PASSWORD, keepUiFixture } from './helpers/media-keep-ui.ts'
import { conversionFixture, convert } from './helpers/combined-conversion.ts'

type Sent = { path: string; method: string; body: Record<string, unknown> | null }
async function tv(
  t: TestContext,
  f: { store: Store; device: string },
  password: string,
  profile: string,
) {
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
    /** Next keep-endpoint outcomes, consumed in order. */
    plan: [] as ('lose' | 'refuse' | 'fail-read')[],
    hold: null as null | { path: RegExp; gate: Promise<void> },
    sent: [] as Sent[],
  }
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    control.sent.push({
      path: url.pathname + url.search,
      method,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    })
    if (control.hold?.path.test(url.pathname + ' ' + method)) await control.hold.gate
    const keep = url.pathname.startsWith('/api/manage/media-keep')
    const next = keep ? control.plan[0] : undefined
    if (next === 'refuse' && method === 'POST') {
      control.plan.shift()
      return new Response(
        JSON.stringify({ error: 'Media protection changed. Reload before saving.' }),
        {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        },
      )
    }
    if (next === 'fail-read' && method === 'GET') {
      control.plan.shift()
      return new Response(JSON.stringify({ error: 'Temporarily unavailable.' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    const headers = new Headers(init?.headers)
    headers.set('Origin', 'null')
    const response = await handleRequest(f.store, new Request(url, { ...init, headers }))
    if (next === 'lose' && method === 'POST') {
      control.plan.shift()
      throw new TypeError('Failed to fetch')
    }
    return response
  }
  const app = new TvApp('http://lantern.local')
  t.after(async () => {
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
  const all = () => Array.from(doc.querySelectorAll('button'))
  const buttons = () => all().map((b) => b.textContent ?? '')
  const wait = async (check: () => boolean, what: string, timeout = 15000) => {
    const end = Date.now() + timeout
    while (!check()) {
      if (Date.now() > end) assert.fail(`TV did not reach ${what}: ${text()}`)
      await new Promise((done) => setTimeout(done, 15))
    }
  }
  const find = (label: string) => all().find((b) => b.textContent === label)
  /** Remote OK on a control: it takes focus, then activates. */
  const press = (label: string) => {
    const found = find(label)
    assert.ok(found, `Missing TV button: ${label} in ${buttons().join(' | ')}`)
    found.focus()
    found.click()
    return found
  }
  const focused = () => (doc.activeElement as unknown as HTMLElement | null)?.textContent ?? ''
  const back = () => doc.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
  const writes = () =>
    control.sent.filter((s) => s.method === 'POST' && s.path.startsWith('/api/manage/media-keep'))
  const reads = () =>
    control.sent.filter((s) => s.method === 'GET' && s.path.startsWith('/api/manage/media-keep'))
  const settled = () => !text().includes('Checking permanent protection')
  await app.start()
  await approvePairing(
    f.store,
    f.device,
    active(f.store, f.device),
    f.store.one('SELECT code FROM tv_pairing')!.code,
    password,
  )
  await wait(() => h1() === 'Who’s watching?', 'profile picker')
  press(profile)
  await wait(() => !!doc.querySelector('.card'), 'library')
  const openTitle = async (name: string) => {
    all()
      .find((el) => el.classList.contains('card') && el.textContent?.includes(name))!
      .click()
    await wait(() => h1() === name && buttons().includes('Report a problem'), `${name} details`)
  }
  return {
    app,
    doc,
    control,
    text,
    h1,
    message,
    buttons,
    wait,
    find,
    press,
    focused,
    back,
    writes,
    reads,
    settled,
    openTitle,
  }
}
const HEX32 = /^[a-f0-9]{32}$/

test('Samsung reaches title, paged known episodes and file scopes; keeps are single positive writes', async (t) => {
  const f = await keepUiFixture(t)
  const ui = await tv(t, f, PASSWORD, 'Owner')
  await ui.openTitle('Keep show')
  const before = await f.guarded()
  ui.press('Permanent protection')
  await ui.wait(() => ui.h1() === 'Permanent protection · Keep show', 'keep menu')
  // Bounded remote pages: eight episodes, then More episodes.
  const episodes = () => ui.buttons().filter((b) => b.startsWith('Episode · '))
  assert.equal(episodes().length, 8)
  assert.ok(ui.buttons().includes('More episodes'))
  assert.equal(ui.doc.querySelectorAll('select').length, 0, 'no native popups')
  ui.press('Title · Keep show')
  await ui.wait(() => ui.text().includes('Not permanently kept'), 'title status')
  assert.equal(ui.focused(), 'Keep permanently')
  assert.deepEqual(
    ui.reads().map((r) => r.path),
    ['/api/manage/media-keep?kind=title&id=show'],
  )
  ui.press('Keep permanently')
  await ui.wait(() => ui.text().includes('a keep is set on this title directly by you'), 'kept')
  assert.equal(ui.writes().length, 1)
  const body = ui.writes()[0].body!
  assert.deepEqual(body.scope, { kind: 'title', id: 'show' })
  assert.match(String(body.requestId), HEX32)
  assert.equal(body.expectedRevision, 0)
  assert.ok(ui.text().includes('Only the protection record changed'))
  assert.equal(ui.focused(), 'Review removing this keep')
  assert.equal(ui.find('Keep permanently'), undefined, 'never a toggle')
  ui.back()
  await ui.wait(() => ui.h1() === 'Permanent protection · Keep show', 'menu again')
  ui.press('More episodes')
  await ui.wait(() => ui.buttons().includes('Episode · S1 E9 · Chapter 9'), 'second page')
  assert.equal(episodes().length, 2)
  ui.press('Earlier episodes')
  await ui.wait(() => ui.buttons().includes('Episode · S1 E1 · Chapter 1'), 'first page')
  ui.press('Episode · S1 E1 · Chapter 1')
  await ui.wait(() => ui.buttons().includes('File · Version 1'), 'episode item with its file')
  ui.press('Episode · S1 E1 · Chapter 1')
  await ui.wait(() => ui.text().includes('Protected by another keep'), 'episode inherited')
  assert.ok(!/title/i.test(ui.doc.querySelector('p')!.textContent!), 'not enumerated')
  ui.press('Keep permanently')
  await ui.wait(() => ui.text().includes('a keep is set on this episode directly'), 'episode kept')
  ui.back()
  await ui.wait(() => ui.buttons().includes('File · Version 1'), 'item page')
  ui.press('File · Version 1')
  await ui.wait(() => ui.text().includes('Protected by another keep'), 'file inherited')
  ui.press('Keep permanently')
  await ui.wait(() => ui.text().includes('a keep is set on this file directly'), 'file kept')
  assert.deepEqual(
    ui.writes().map((w) => w.body!.scope),
    [
      { kind: 'title', id: 'show' },
      { kind: 'episode', id: 'show-e1' },
      { kind: 'file', id: 'show-e1-file' },
    ],
  )
  assert.equal(new Set(ui.writes().map((w) => w.body!.requestId)).size, 3)
  assert.deepEqual(await f.guarded(), before)
})

test('Samsung removal review: safe choice first and focused, acknowledgement, Back keeps protection', async (t) => {
  const f = await keepUiFixture(t)
  for (const scope of [
    { kind: 'title', id: 'show' },
    { kind: 'episode', id: 'show-e1' },
  ] as const)
    keepMedia(f.store, f.fresh, { scope, expectedRevision: 0, requestId: id() })
  const ui = await tv(t, f, PASSWORD, 'Owner')
  await ui.openTitle('Keep show')
  ui.press('Permanent protection')
  await ui.wait(() => ui.buttons().includes('Episode · S1 E1 · Chapter 1'), 'menu')
  ui.press('Episode · S1 E1 · Chapter 1')
  await ui.wait(
    () =>
      ui.h1() === 'Permanent protection · Keep show' && ui.buttons().includes('Back to episodes'),
    'item',
  )
  ui.press('Episode · S1 E1 · Chapter 1')
  await ui.wait(() => ui.text().includes('a keep is set on this episode directly'), 'kept')
  ui.press('Review removing this keep')
  await ui.wait(() => ui.h1() === 'Review removing a permanent keep', 'review')
  assert.equal(ui.writes().length, 1)
  assert.equal(ui.focused(), 'Keep current protection')
  assert.ok(ui.text().includes('does not remove media or viewing history'))
  ui.press('Remove this keep')
  await ui.wait(() => ui.message().includes('Acknowledge'), 'acknowledgement required')
  assert.equal(ui.writes().length, 1)
  ui.back()
  await ui.wait(
    () => ui.h1() === 'Episode · S1 E1 · Chapter 1' && !!ui.find('Review removing this keep'),
    'Back keeps it',
  )
  assert.ok(ui.text().includes('a keep is set on this episode directly'))
  assert.equal(ui.focused(), 'Review removing this keep')
  ui.press('Review removing this keep')
  await ui.wait(() => ui.h1() === 'Review removing a permanent keep', 'review again')
  ui.press(
    'Not acknowledged · Removing this keep may let a future, separately reviewed cleanup act on this episode',
  )
  assert.ok(
    ui.find(
      'Acknowledged · Removing this keep may let a future, separately reviewed cleanup act on this episode',
    ),
  )
  ui.press('Remove this keep')
  await ui.wait(() => ui.text().includes('Another keep still protects it'), 'removed')
  assert.ok(ui.text().includes('Protected by another keep'))
  assert.equal(ui.focused(), 'Keep permanently', 'focus moves when Remove disappears')
  assert.equal(ui.writes().filter((w) => /\/confirm$/.test(w.path)).length, 1)
  assert.deepEqual(
    f.keeps().map((k) => [k.scope, k.kept]),
    [
      ['episode', 0],
      ['title', 1],
    ],
  )
})

test('Samsung unknown outcomes keep the exact request; Back cannot discard them', async (t) => {
  const f = await keepUiFixture(t)
  const ui = await tv(t, f, PASSWORD, 'Owner')
  await ui.openTitle('Keep film')
  ui.press('Permanent protection')
  await ui.wait(() => ui.buttons().includes('Title · Keep film'), 'menu')
  ui.press('Title · Keep film')
  await ui.wait(() => ui.text().includes('Not permanently kept'), 'status')
  ui.control.plan.push('lose')
  ui.press('Keep permanently')
  await ui.wait(() => ui.text().includes('did not confirm whether this keep was saved'), 'unknown')
  assert.equal(f.changes(), 1, 'the lost reply applied')
  assert.equal(ui.focused(), 'Send the same keep again')
  assert.equal(ui.find('Keep permanently'), undefined)
  ui.back()
  await ui.wait(() => ui.message() === KEEP_BACK_BLOCKED, 'Back blocked')
  assert.ok(ui.find('Send the same keep again'))
  ui.control.plan.push('refuse')
  ui.press('Send the same keep again')
  await ui.wait(() => ui.text().includes('That retry was refused'), 'refused retry')
  assert.ok(ui.text().includes('did not confirm whether this keep was saved'))
  assert.equal(ui.focused(), 'Reload protection')
  ui.control.plan.push('fail-read')
  ui.press('Reload protection')
  await ui.wait(() => ui.text().includes(KEEP_RELOAD_FAILED), 'failed reload')
  assert.ok(ui.find('Send the same keep again'))
  ui.press('Send the same keep again')
  await ui.wait(() => ui.text().includes('This keep was already saved'), 'replayed')
  assert.equal(ui.writes().length, 3)
  for (const w of ui.writes()) assert.deepEqual(w.body, ui.writes()[0].body)
  assert.equal(f.changes(), 1)
  // A lost confirmation stays on its review until the exact retry or a reload.
  ui.press('Review removing this keep')
  await ui.wait(() => ui.h1() === 'Review removing a permanent keep', 'review')
  ui.press(
    'Not acknowledged · Removing this keep may let a future, separately reviewed cleanup act on this title',
  )
  ui.control.plan.push('lose')
  ui.press('Remove this keep')
  await ui.wait(
    () => ui.text().includes('did not confirm whether this keep was removed'),
    'unknown release',
  )
  assert.equal(ui.focused(), 'Confirm this removal again')
  assert.equal(ui.find('Keep current protection'), undefined)
  ui.back()
  await ui.wait(() => ui.message() === KEEP_BACK_BLOCKED, 'Back blocked on review')
  f.store.run("UPDATE profiles SET disabled=0 WHERE id='deputy'")
  keepMedia(f.store, () => ({ ...f.fresh(), id: 'deputy' }), {
    scope: { kind: 'title', id: 'film' },
    expectedRevision: 2,
    requestId: id(),
  })
  ui.press('Confirm this removal again')
  await ui.wait(() => ui.text().includes('a later change has replaced it'), 'superseded')
  assert.ok(ui.text().includes('a keep is set on this title directly by an administrator'))
  const confirms = ui.writes().filter((w) => /\/confirm$/.test(w.path))
  assert.equal(confirms.length, 2)
  assert.deepEqual(confirms[0], confirms[1])
  assert.equal(f.changes(), 3, 'the old removal was never reapplied')
})

test('Samsung recordings: a trim inherits its source, busy presses are single and late answers are ignored', async (t) => {
  const f = await keepUiFixture(t)
  const ui = await tv(t, f, PASSWORD, 'Owner')
  const openRecording = async (name: string) => {
    ui.press('Recordings')
    await ui.wait(() => ui.buttons().includes(`${name} · complete`), 'recordings')
    ui.press(`${name} · complete`)
    await ui.wait(() => ui.h1() === name && ui.buttons().includes('Permanent protection'), name)
  }
  await openRecording('Evening news (trimmed)')
  ui.press('Permanent protection')
  await ui.wait(() => ui.text().includes('Not permanently kept'), 'copy status')
  assert.ok(ui.text().includes('Keeping a trimmed copy never keeps the recording it came from'))
  ui.press('Keep permanently')
  await ui.wait(() => ui.text().includes('a keep is set on this recording directly'), 'copy kept')
  ui.back()
  await ui.wait(() => ui.h1() === 'Evening news (trimmed)', 'copy details')
  ui.back()
  await ui.wait(() => ui.buttons().includes('Recordings'), 'library')
  await openRecording('Evening news')
  ui.press('Permanent protection')
  await ui.wait(() => ui.text().includes('Not permanently kept'), 'source not protected by copy')
  // Busy: the press locks the page and a second press sends nothing.
  let open = () => {}
  ui.control.hold = {
    path: /\/keep POST$/,
    gate: new Promise<void>((done) => (open = done)),
  }
  const keep = ui.press('Keep permanently')
  await ui.wait(() => ui.writes().length === 2, 'held keep sent')
  keep.click()
  ui.find('Refresh protection')!.click()
  assert.equal(ui.writes().length, 2)
  assert.ok(
    ui.buttons().length > 0 &&
      Array.from(ui.doc.querySelectorAll('button')).every((b) => b.disabled),
  )
  // Back leaves; the late answer may apply the keep but never redraws another page.
  ui.back()
  await ui.wait(
    () => ui.h1() === 'Evening news' && ui.buttons().includes('Permanent protection'),
    'details',
  )
  open()
  ui.control.hold = null
  await ui.wait(() => f.keeps().length === 2, 'late write applied')
  await new Promise((done) => setTimeout(done, 50))
  assert.equal(ui.h1(), 'Evening news')
  assert.ok(!ui.text().includes('Kept permanently'))
  // A held status read after Back is ignored too.
  let read = () => {}
  ui.control.hold = { path: /media-keep GET$/, gate: new Promise<void>((done) => (read = done)) }
  ui.press('Permanent protection')
  await ui.wait(() => ui.text().includes('Checking permanent protection'), 'loading')
  assert.ok(!ui.text().includes('Not permanently kept'), 'loading is not unprotected')
  ui.back()
  await ui.wait(
    () => ui.h1() === 'Evening news' && ui.buttons().includes('Permanent protection'),
    'details again',
  )
  read()
  ui.control.hold = null
  await new Promise((done) => setTimeout(done, 50))
  assert.equal(ui.h1(), 'Evening news')
  ui.press('Permanent protection')
  await ui.wait(
    () => ui.text().includes('a keep is set on this recording directly by you'),
    'server state',
  )
  assert.equal(ui.writes().length, 2, 'nothing was replayed')
})

test('Samsung shows no keep control or request to a viewer profile', async (t) => {
  const f = await keepUiFixture(t)
  const viewer = await tv(t, f, PASSWORD, 'Viewer')
  await viewer.openTitle('Keep film')
  assert.equal(viewer.find('Permanent protection'), undefined)
  await new Promise((done) => setTimeout(done, 50))
  assert.equal(viewer.reads().length + viewer.writes().length, 0)
})

test('Samsung age-limited administrators see only permitted targets', async (t) => {
  const f = await keepUiFixture(t)
  const limited = await tv(t, f, PASSWORD, 'Limited')
  // The age-limited administrator never receives the 12+ film; the 6+ title is offered.
  assert.ok(!limited.text().includes('Keep film'))
  await limited.openTitle('Family film')
  limited.press('Permanent protection')
  await limited.wait(() => limited.buttons().includes('Title · Family film'), 'menu')
  limited.press('Title · Family film')
  await limited.wait(() => limited.text().includes('Not permanently kept'), 'status')
  assert.equal(f.changes(), 0)
})

test('Samsung protects a combined file whole by its catalogue file id from any range', async (t) => {
  const f = await conversionFixture(t)
  await convert(f)
  const ui = await tv(t, f, 'public-combined-fixture', 'Owner')
  await ui.openTitle('Show')
  ui.press('Permanent protection')
  await ui.wait(() => ui.buttons().includes('Episode · S1 E4 · Fourth'), 'menu')
  ui.press('Episode · S1 E4 · Fourth')
  const combined = () => ui.buttons().find((b) => b.startsWith('File · whole combined file'))
  await ui.wait(() => !!combined(), 'combined file choice')
  ui.press(combined()!)
  await ui.wait(() => ui.text().includes('Not permanently kept'), 'status')
  assert.ok(ui.text().includes('including every reviewed episode range'))
  ui.press('Keep permanently')
  await ui.wait(() => ui.text().includes('a keep is set on this file directly'), 'kept')
  assert.deepEqual(ui.writes()[0].body!.scope, { kind: 'file', id: f.fileId })
  ui.back()
  await ui.wait(() => !!combined(), 'item')
  ui.press('Back to episodes')
  await ui.wait(() => ui.buttons().includes('Episode · S1 E1 · Pilot'), 'menu again')
  ui.press('Episode · S1 E1 · Pilot')
  await ui.wait(() => !!combined(), 'e1 files')
  ui.press(combined()!)
  await ui.wait(
    () => ui.text().includes('a keep is set on this file directly'),
    'same file from e1',
  )
  assert.equal(ui.writes().length, 1)
})
