// Samsung/Tizen airing-policy flows for exact-title recurring rules through the
// production HTTP routes, real SQLite and the local IPTV/XMLTV fixture. Only the
// TV boundary (DOM, fetch transport, remote keys) is simulated.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Window } from 'happy-dom'
import { TvApp } from '../clients/tizen/main.ts'
import { Store } from '../src/server/store.ts'
import { handleRequest } from '../src/server/http.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import { refreshTv, tvGuide, classifyChannel } from '../src/server/tv.ts'
import {
  editDvrRule,
  dvrRuleDetails,
  ensureDvrRuleSchema,
  settleDvrRules,
} from '../src/server/dvr-rules.ts'
import { tvFixture, guideXml, listing } from './helpers/tv.ts'

const hour = 3600000
const six = '<rating system="age"><value>6+</value></rating>'
const fresh = `${six}<new/><episode-num system="xmltv_ns">0.4.</episode-num>`
const repeat = `${six}<previously-shown/>`
const deferred = () => {
  let release!: () => void
  const promise = new Promise<void>((done) => (release = done))
  return { promise, release }
}

async function ruleFixture(t: TestContext, programmes: string) {
  const f = await tvFixture(t, true)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  f.state.playlistId = 'guide-family'
  f.state.guide = guideXml(programmes)
  t.after(() => settleDvrRules(f.store))
  await refreshTv(f.store, true)
  const channel = (await tvGuide(f.store, f.owner)).channels[0]
  classifyChannel(f.store, f.owner, channel.id, 6)
  ensureDvrRuleSchema(f.store)
  return { ...f, channel }
}

/** Mounts the packaged TV client over a happy-dom window and the real HTTP handler. */
async function tvHarness(t: TestContext, target: () => Store) {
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
    /** Test seam at the network boundary: awaited before the server sees the request. */
    hold: null as null | ((path: string, method: string) => Promise<void> | undefined),
    requests: [] as string[],
    bodies: [] as { method: string; path: string; body: Record<string, unknown> | null }[],
  }
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.origin !== 'http://lantern.local') return saved.fetch(input, init)
    const method = init?.method ?? 'GET'
    control.requests.push(`${method} ${url.pathname}`)
    control.bodies.push({
      method,
      path: url.pathname,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    })
    await control.hold?.(url.pathname, method)
    const headers = new Headers(init?.headers)
    headers.set('Origin', 'null')
    return handleRequest(target(), new Request(String(input), { ...init, headers }))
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
  /** The heading node; every page render replaces it. */
  const heading = () => doc.querySelector('h1')
  const message = () => doc.getElementById('message')?.textContent ?? ''
  const buttons = () => Array.from(doc.querySelectorAll('button')).map((b) => b.textContent ?? '')
  const wait = async (check: () => boolean, what = 'expected state') => {
    const end = Date.now() + 10000
    while (!check()) {
      if (Date.now() > end) assert.fail(`TV rule view did not reach ${what}: ${text()}`)
      await new Promise((done) => setTimeout(done, 15))
    }
  }
  const find = (label: string) =>
    Array.from(doc.querySelectorAll('button')).find((b) => b.textContent === label)
  const button = (label: string) => {
    const found = find(label)
    assert.ok(found, `Missing TV button: ${label} in ${buttons().join(' | ')}`)
    found.click()
  }
  const startsWith = (prefix: string) => {
    const found = Array.from(doc.querySelectorAll('button')).find((b) =>
      b.textContent?.startsWith(prefix),
    )
    assert.ok(found, `Missing TV button starting with: ${prefix} in ${buttons().join(' | ')}`)
    found.click()
  }
  const input = (label: string) =>
    doc.querySelector(`input[aria-label="${label}"]`) as unknown as HTMLInputElement | null
  const setInput = (label: string, value: string) => {
    const found = input(label)
    assert.ok(found, `Missing TV input: ${label}`)
    found.value = value
  }
  const back = () => doc.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
  const focused = () => doc.activeElement?.textContent ?? ''
  const openChannel = async () => {
    await wait(() => !!doc.querySelector('.grid button'), 'channel grid')
    ;(doc.querySelector('.grid button') as unknown as HTMLButtonElement).click()
  }
  /** Lets pending continuations run so a stale page would have had its chance to render. */
  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise((done) => setTimeout(done, 10))
  }
  return {
    app,
    control,
    text,
    h1,
    heading,
    message,
    buttons,
    wait,
    find,
    button,
    startsWith,
    input,
    setInput,
    back,
    focused,
    settle,
    openChannel,
  }
}

test('Samsung rule creation explains and saves the airing policy, keeps drafts and remote focus', async (t) => {
  const base = Math.ceil(Date.now() / 1000) * 1000
  const [a, b] = [base + hour, base + 3 * hour]
  const f = await ruleFixture(
    t,
    listing(a, a + 1800000, 'Weekly quiz', fresh) + listing(b, b + 1800000, 'Weekly quiz', repeat),
  )
  const store = f.store
  const ui = await tvHarness(t, () => store)
  await ui.app.start()
  await approvePairing(
    store,
    f.device,
    f.owner,
    store.one('SELECT code FROM tv_pairing')!.code,
    'public-guide-fixture',
  )
  await ui.wait(() => ui.h1() === 'Who’s watching?', 'profile picker')
  ui.button('Guide admin')
  await ui.wait(() => ui.h1() === 'Your library.', 'library')
  ui.button('Live TV')
  await ui.openChannel()
  await ui.wait(() => !!ui.find('Record every Weekly quiz'), 'guide rule action')
  // Programme details show concise, source-attributed guide labels.
  assert.match(ui.text(), /Weekly quiz · S1 E5 · Guide: new/)
  assert.match(ui.text(), /Weekly quiz · Guide: repeat/)
  ui.button('Record every Weekly quiz')
  await ui.wait(() => ui.h1() === 'Record every Weekly quiz?', 'rule confirmation')
  // All matching airings is the default and is explained before anything is saved.
  assert.ok(ui.find('Airings · All matching airings'))
  assert.match(ui.text(), /Repeats with this title are recorded/)
  assert.match(ui.text(), /including repeats/)
  ui.setInput('Minutes before', '5')
  ui.setInput('Rule priority (0–100)', '70')
  ui.button('Airings · All matching airings')
  await ui.wait(() => ui.h1() === 'Which airings should this rule record?', 'airing choice')
  assert.equal(ui.focused(), 'All matching airings', 'the default is first and focused')
  assert.match(ui.text(), /explicitly labels as new/)
  assert.match(ui.text(), /does not label at all are skipped/)
  assert.match(
    ui.text(),
    /does not verify episodes, match renamed episodes or promise a complete series/,
  )
  // Remote Back keeps the draft and the current choice.
  ui.back()
  await ui.wait(() => ui.h1() === 'Record every Weekly quiz?', 'Back from choice')
  assert.equal(ui.input('Minutes before')!.value, '5')
  assert.equal(ui.focused(), 'Airings · All matching airings')
  ui.button('Airings · All matching airings')
  await ui.wait(() => ui.h1() === 'Which airings should this rule record?')
  ui.button('Only guide-labelled new broadcasts')
  await ui.wait(() => !!ui.find('Airings · Only guide-labelled new broadcasts'), 'chosen')
  assert.equal(ui.focused(), 'Airings · Only guide-labelled new broadcasts')
  assert.equal(ui.input('Minutes before')!.value, '5')
  assert.equal(ui.input('Rule priority (0–100)')!.value, '70')
  assert.match(ui.text(), /unknown, conflicting and repeat airings/)
  assert.doesNotMatch(ui.text(), /Repeats with this title are recorded/)
  ui.button('Create rule')
  ui.button('Create rule')
  await ui.wait(() => /Rule created\. 1 recording scheduled now\./.test(ui.message()), 'created')
  assert.equal(ui.control.requests.filter((r) => r === 'POST /api/dvr-rules').length, 1)
  const sent = ui.control.bodies.find((r) => r.method === 'POST' && r.path === '/api/dvr-rules')!
  assert.equal(sent.body!.airingPolicy, 'guide-new-only')
  assert.equal(sent.body!.paddingBeforeSeconds, 300)
  assert.match(ui.text(), /Airings · Only guide-labelled new broadcasts/)
  assert.match(ui.text(), /only when the guide labels them as new/)
  assert.match(ui.text(), /The guide labels this airing as a repeat\./)
  const rule = store.one('SELECT * FROM dvr_rules')!
  assert.equal(rule.airing_policy, 'guide-new-only')
  assert.equal(store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 1)

  // A priority-only edit omits the policy, so the saved choice is kept.
  ui.button('Edit rule')
  await ui.wait(() => ui.h1() === 'Edit recording rule')
  ui.setInput('Rule priority (0–100)', '60')
  ui.button('Review changes')
  await ui.wait(() => ui.h1() === 'Save rule changes?')
  assert.doesNotMatch(ui.text(), /Airings ·/)
  ui.button('Save changes')
  await ui.wait(() => /^Rule saved\./.test(ui.message()))
  const priorityEdit = ui.control.bodies
    .filter((r) => r.method === 'POST' && r.path === `/api/dvr-rules/${rule.id}`)
    .at(-1)!
  assert.deepEqual(Object.keys(priorityEdit.body!).sort(), ['expectedRevision', 'priority'])
  assert.equal(store.one('SELECT airing_policy FROM dvr_rules')!.airing_policy, 'guide-new-only')

  // Changing the policy is reviewed and only affects schedules from now on.
  ui.button('Edit rule')
  await ui.wait(() => ui.h1() === 'Edit recording rule')
  ui.setInput('Minutes after', '4')
  ui.button('Airings · Only guide-labelled new broadcasts')
  await ui.wait(() => ui.h1() === 'Which airings should this rule record?')
  ui.button('All matching airings')
  await ui.wait(() => !!ui.find('Airings · All matching airings'))
  assert.equal(ui.input('Minutes after')!.value, '4', 'edit draft kept across the choice')
  ui.button('Review changes')
  await ui.wait(() => ui.h1() === 'Save rule changes?')
  assert.match(ui.text(), /Airings · Only guide-labelled new broadcasts → All matching airings/)
  assert.match(ui.text(), /Existing schedules also keep the airings choice they were created with/)
  // A change made elsewhere makes this stale save fail instead of overwriting it.
  const latest = dvrRuleDetails(store, f.owner, rule.id)
  await editDvrRule(store, f.owner, rule.id, {
    paddingBeforeSeconds: 0,
    expectedRevision: latest.revision,
  })
  ui.button('Save changes')
  await ui.wait(() => /This rule changed/.test(ui.message()), 'stale save refused')
  assert.equal(store.one('SELECT airing_policy FROM dvr_rules')!.airing_policy, 'guide-new-only')
  // Reload and save the reviewed change.
  ui.button('Cancel')
  await ui.wait(() => !!ui.find('Refresh'))
  const stale = ui.heading()
  ui.button('Refresh')
  await ui.wait(() => ui.heading() !== stale && !!ui.find('Edit rule'), 'reloaded rule')
  ui.button('Edit rule')
  await ui.wait(() => ui.h1() === 'Edit recording rule')
  ui.button('Airings · Only guide-labelled new broadcasts')
  await ui.wait(() => ui.h1() === 'Which airings should this rule record?')
  ui.button('All matching airings')
  await ui.wait(() => !!ui.find('Airings · All matching airings'))
  ui.button('Review changes')
  await ui.wait(() => ui.h1() === 'Save rule changes?')
  ui.button('Save changes')
  await ui.wait(() => /^Rule saved\./.test(ui.message()))
  assert.match(ui.text(), /Airings · All matching airings/)
  const saved = ui.control.bodies
    .filter((r) => r.method === 'POST' && r.path === `/api/dvr-rules/${rule.id}`)
    .at(-1)!
  assert.deepEqual(saved.body, {
    airingPolicy: 'all-airings',
    expectedRevision: latest.revision + 1,
  })
  assert.equal(store.one('SELECT airing_policy FROM dvr_rules')!.airing_policy, 'all-airings')
  // The repeat is now scheduled as a new all-airings schedule; the first keeps its snapshot.
  assert.equal(store.one("SELECT COUNT(*) n FROM dvr_recordings WHERE state='scheduled'")!.n, 2)
  assert.equal(store.one('SELECT COUNT(*) n FROM dvr_recording_guide_policy')!.n, 1)
})

test('Samsung late rule replies stay on the page the viewer chose and limited owners cannot change airings', async (t) => {
  const base = Math.ceil(Date.now() / 1000) * 1000
  const a = base + hour
  const f = await ruleFixture(t, listing(a, a + 1800000, 'Family quiz', fresh))
  const store = f.store
  const ui = await tvHarness(t, () => store)
  await ui.app.start()
  await approvePairing(
    store,
    f.device,
    f.owner,
    store.one('SELECT code FROM tv_pairing')!.code,
    'public-guide-fixture',
  )
  await ui.wait(() => ui.h1() === 'Who’s watching?')
  ui.button('Child')
  await ui.wait(() => ui.h1() === 'Your library.')
  ui.button('Live TV')
  await ui.openChannel()
  await ui.wait(() => !!ui.find('Record every Family quiz'))
  ui.button('Record every Family quiz')
  await ui.wait(() => ui.h1() === 'Record every Family quiz?')
  ui.button('Airings · All matching airings')
  await ui.wait(() => ui.h1() === 'Which airings should this rule record?')
  ui.button('Only guide-labelled new broadcasts')
  await ui.wait(() => !!ui.find('Airings · Only guide-labelled new broadcasts'))
  // The save is held; remote Back leaves before the reply arrives.
  const saving = deferred()
  let reached = false
  ui.control.hold = (path, method) => {
    if (method !== 'POST' || path !== '/api/dvr-rules') return
    reached = true
    return saving.promise
  }
  ui.button('Create rule')
  await ui.wait(() => reached, 'held create')
  ui.back()
  await ui.wait(() => !!ui.find('Watch channel'), 'Back during create')
  ui.control.hold = null
  saving.release()
  await ui.wait(() => !!store.one('SELECT id FROM dvr_rules'), 'late create')
  await ui.settle()
  assert.ok(ui.find('Watch channel'), 'the late reply did not replace the chosen page')
  assert.doesNotMatch(ui.message(), /Rule created/)
  // The unknown outcome is resolved by reloading: the exact policy was saved.
  const rule = store.one('SELECT * FROM dvr_rules')!
  assert.equal(rule.profile_id, f.child.id)
  assert.equal(rule.airing_policy, 'guide-new-only')
  ui.back()
  await ui.wait(() => ui.h1() === 'Live TV.')
  ui.button('Recordings')
  await ui.wait(() => !!ui.find('Recording rules'))
  ui.button('Recording rules')
  await ui.wait(() => !!ui.find('Refresh rules'))
  ui.startsWith('Family quiz ·')
  await ui.wait(() => !!ui.find('Edit rule'))
  assert.match(ui.text(), /Airings · Only guide-labelled new broadcasts/)
  // A content-limited owner may change priority only; there is no airing control.
  ui.button('Edit rule')
  await ui.wait(() => ui.h1() === 'Edit recording rule')
  assert.equal(ui.find('Airings · Only guide-labelled new broadcasts'), undefined)
  assert.equal(ui.input('Minutes before'), null)
})
