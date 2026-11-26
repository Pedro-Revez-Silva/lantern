// Samsung/Tizen native-episode rules from series details through the packaged
// TvApp, the production handleRequest, real SQLite and the loopback
// IPTV/XMLTV fixture. Only the TV boundary (happy-dom DOM, fetch transport and
// remote keys) is simulated; there is no AVPlay, layout or physical remote.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { TvApp } from '../clients/tizen/main.ts'
import { handleRequest } from '../src/server/http.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import type { Store } from '../src/server/store.ts'
import { identityFixture } from './helpers/dvr-episode-identity.ts'

async function tvHarness(t: TestContext, store: Store) {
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
    hold: null as null | ((path: string, method: string) => Promise<void> | null),
    lose: null as null | ((path: string) => boolean),
    refuse: null as null | ((path: string) => boolean),
    requests: [] as string[],
  }
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.origin !== 'http://lantern.local') return saved.fetch(input, init)
    const method = init?.method ?? 'GET'
    control.requests.push(`${method} ${url.pathname}`)
    const held = control.hold?.(url.pathname, method)
    if (held) await held
    if (control.refuse?.(url.pathname))
      return new Response(JSON.stringify({ error: 'Refused by the fixture.' }), { status: 409 })
    const headers = new Headers(init?.headers)
    headers.set('Origin', 'null')
    const response = await handleRequest(store, new Request(String(input), { ...init, headers }))
    if (control.lose?.(url.pathname)) {
      control.lose = null
      return new Response(JSON.stringify({ error: 'Bad gateway.' }), { status: 502 })
    }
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
  const wait = async (check: () => boolean, what: string) => {
    const end = Date.now() + 10000
    while (!check()) {
      if (Date.now() > end) assert.fail(`TV episode view did not reach ${what}: ${text()}`)
      await new Promise((done) => setTimeout(done, 15))
    }
  }
  const find = (label: string) =>
    Array.from(doc.querySelectorAll('button')).find((b) => b.textContent === label)
  const button = (label: string) => {
    const found = find(label)
    assert.ok(found, `Missing TV button: ${label} in ${buttons().join(' | ')}`)
    found.click()
    return found
  }
  const startsWith = (prefix: string) =>
    Array.from(doc.querySelectorAll('button')).find((b) => b.textContent?.startsWith(prefix))
  const input = (label: string) =>
    doc.querySelector(`input[aria-label="${label}"]`) as unknown as HTMLInputElement | null
  const back = () => doc.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
  const focused = () => doc.activeElement?.textContent ?? ''
  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise((done) => setTimeout(done, 10))
  }
  return {
    app,
    control,
    text,
    h1,
    message,
    wait,
    find,
    button,
    startsWith,
    input,
    back,
    focused,
    settle,
  }
}

test('Samsung creates, reviews and edits native-episode rules from series details with bounded remote choices', async (t) => {
  const f = await identityFixture(t)
  await f.link('One episode', 'native-episode')
  await f.link('Another episode', 'native-other')
  const ui = await tvHarness(t, f.store)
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
  void (ui.app as unknown as { details(id: string): Promise<void> }).details('native-series')
  await ui.wait(() => !!ui.find('Episode recording rules'), 'series details')
  ui.button('Episode recording rules')
  await ui.wait(() => ui.h1() === 'Episode rules · Native series', 'series rules')
  assert.match(ui.text(), /no episode rules for this series/)
  assert.match(ui.text(), /never used to guess an episode/)
  ui.button('New episode rule')
  await ui.wait(() => ui.h1() === 'New episode rule' && !!ui.input('Minutes before'), 'draft')
  // Nothing is chosen for the viewer: reviewing without choices is refused locally.
  ui.button('Review rule')
  await ui.wait(() => /Choose 1 to 16 channels/.test(ui.message()), 'channel prompt')
  ui.input('Minutes before')!.value = '5'
  ui.startsWith('Channels · ')!.click()
  await ui.wait(() => ui.h1() === 'Which channels?', 'channel page')
  const alpha = ui.button('Not chosen · Alpha')
  assert.equal(alpha.textContent, 'Chosen · Alpha', 'toggles in place for the remote')
  ui.back()
  await ui.wait(() => ui.h1() === 'New episode rule' && !!ui.input('Minutes before'), 'draft again')
  assert.equal(ui.focused(), 'Channels · Alpha', 'focus returns to the channels control')
  assert.equal(ui.input('Minutes before')!.value, '5', 'Back keeps the draft')
  ui.button('Review rule')
  await ui.wait(() => /Choose which episodes/.test(ui.message()), 'scope prompt')
  ui.startsWith('Episodes · ')!.click()
  await ui.wait(() => ui.h1() === 'Which episodes?', 'scope page')
  ui.button('Choose episodes…')
  await ui.wait(() => ui.h1() === 'Choose episodes · Season 3', 'season page')
  ui.button('Not chosen · S3 E8 · Native other')
  ui.button('Done')
  await ui.wait(() => !!ui.find('Episodes · 1 chosen episode'), 'scope chosen')
  assert.equal(ui.focused(), 'Episodes · 1 chosen episode')
  ui.button('Review rule')
  await ui.wait(() => ui.h1() === 'Save this episode rule?', 'review page')
  assert.equal(ui.focused(), 'Keep editing', 'the safe choice is focused')
  assert.match(ui.text(), /S3 E8 · Native other/)
  assert.match(ui.text(), /1 covered episode currently has a reviewed guide link/)
  ui.button('Keep editing')
  await ui.wait(() => !!ui.find('Episodes · 1 chosen episode'), 'kept draft')
  assert.equal(ui.input('Minutes before')!.value, '5')
  ui.button('Review rule')
  await ui.wait(() => ui.h1() === 'Save this episode rule?', 'review page again')
  const confirm = ui.find('Confirm rule')!
  confirm.click()
  confirm.click()
  await ui.wait(() => /Stored now: enabled, 1 scheduled/.test(ui.message()), 'saved rule')
  assert.equal(
    ui.control.requests.filter((r) => r.endsWith('/confirm')).length,
    1,
    'a double press sends one confirmation',
  )
  const rule = f.store.one('SELECT * FROM dvr_episode_rules')!
  assert.equal(rule.padding_before, 300)
  assert.equal(
    f.store.one('SELECT episode_id FROM dvr_recording_episode_identity')!.episode_id,
    'native-other',
  )

  // Explicit scope widening with an unknown confirmation outcome, then exact replay.
  ui.button('Review changes')
  await ui.wait(
    () => ui.h1() === 'Change episode rule' && !!ui.find('Episodes · 1 chosen episode'),
    'edit draft',
  )
  ui.startsWith('Episodes · ')!.click()
  await ui.wait(() => ui.h1() === 'Which episodes?', 'scope page')
  ui.button('All episodes, including episodes added later')
  await ui.wait(() => !!ui.find('Episodes · All episodes, including later ones'), 'all scope')
  ui.button('Review rule')
  await ui.wait(() => ui.h1() === 'Save this episode rule?', 'edit review')
  assert.match(ui.text(), /including episodes added later/)
  ui.control.lose = (path) => path.endsWith('/confirm')
  ui.button('Confirm rule')
  await ui.wait(() => ui.h1() === 'Was this rule saved?', 'unknown outcome')
  assert.ok(!ui.find('Keep editing'), 'no misleading keep option after an unknown outcome')
  ui.button('Confirm this review again')
  await ui.wait(() => /This review was already confirmed/.test(ui.message()), 'replayed receipt')
  assert.equal(f.store.one('SELECT scope FROM dvr_episode_rules')!.scope, 'all')
  assert.equal(f.store.one('SELECT revision FROM dvr_episode_rules')!.revision, rule.revision + 1)

  // Late success and late rejection after remote Back are discarded.
  for (const outcome of ['success', 'rejection'] as const) {
    ui.button('Review changes')
    await ui.wait(() => ui.h1() === 'Change episode rule' && !!ui.find('Review rule'), 'draft')
    let release!: () => void
    const gate = new Promise<void>((done) => (release = done))
    ui.control.hold = (path) => (path.endsWith('/rules/previews') ? gate : null)
    if (outcome === 'rejection') ui.control.refuse = (path) => path.endsWith('/rules/previews')
    ui.button('Review rule')
    ui.back()
    await ui.wait(() => /episode rule$/.test(ui.h1()), 'rule page after Back')
    const shown = ui.h1()
    release()
    ui.control.hold = null
    await ui.settle()
    ui.control.refuse = null
    assert.equal(ui.h1(), shown, `late ${outcome} replaced the page`)
    assert.equal(ui.message(), '', `late ${outcome} message shown`)
  }

  // A stale page is refused rather than overwriting a newer change.
  const current = f.store.one('SELECT * FROM dvr_episode_rules')!
  await f.api(`dvr-episodes/rules/${current.id}/disable`, 'POST', {
    expectedRevision: current.revision,
  })
  ui.button('Disable rule')
  await ui.wait(() => ui.h1() === 'Disable this episode rule?', 'disable choice')
  assert.equal(ui.focused(), 'Keep recordings and disable')
  ui.button('Keep recordings and disable')
  await ui.wait(() => /This rule changed/.test(ui.message()), 'stale refusal')
  // The widened scope scheduled the second linked episode; the refused page stopped nothing.
  assert.equal(f.store.one("SELECT COUNT(*) n FROM dvr_recordings WHERE state='scheduled'")!.n, 2)

  // Recordings → Episode rules lists the same rule.
  void (ui.app as unknown as { recordings(): Promise<void> }).recordings()
  await ui.wait(() => !!ui.find('Episode rules'), 'recordings')
  ui.button('Episode rules')
  await ui.wait(() => !!ui.startsWith('Native series · All episodes'), 'episode rule list')
  assert.ok(!/EP01234567|source_key|identity_key/.test(ui.text()))
})
