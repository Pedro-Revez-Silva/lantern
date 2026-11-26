// Samsung/Tizen recurring-rule flows through the production HTTP routes, real
// SQLite and the local IPTV/XMLTV fixture. Only the TV boundary (DOM, fetch
// transport, remote keys) is simulated; no AVPlay playback is needed here.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Window } from 'happy-dom'
import { TvApp } from '../clients/tizen/main.ts'
import { Store, id } from '../src/server/store.ts'
import { handleRequest } from '../src/server/http.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import { profileDto } from '../src/server/domain.ts'
import { refreshTv, tvGuide, classifyChannel, recordingConfigurationKey } from '../src/server/tv.ts'
import { settleDvr } from '../src/server/dvr.ts'
import { settleLiveStreams } from '../src/server/tv-sessions.ts'
import {
  createDvrRule,
  editDvrRule,
  deleteDvrRule,
  dvrRuleDetails,
  ensureDvrRuleSchema,
  evaluateDvrRules,
  settleDvrRules,
} from '../src/server/dvr-rules.ts'
import type { Profile } from '../src/lib/types.ts'
import { tvFixture, guideXml, listing } from './helpers/tv.ts'

const hour = 3600000
const adult = '<rating system="age"><value>18+</value></rating>'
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

async function ruleFixture(t: TestContext, programmes: string) {
  const f = await tvFixture(t, true)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  f.state.playlistId = 'guide-family'
  f.state.guide = guideXml(programmes)
  await refreshTv(f.store, true)
  const channel = (await tvGuide(f.store, f.owner)).channels[0]
  classifyChannel(f.store, f.owner, channel.id, 6)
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
  }
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.origin !== 'http://lantern.local') return saved.fetch(input, init)
    const method = init?.method ?? 'GET'
    control.requests.push(`${method} ${url.pathname}`)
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

test('Samsung forecast explains invalid groups and stale source bindings without claiming schedule overflow', async (t) => {
  const base = Math.ceil(Date.now() / 1000) * 1000
  const f = await ruleFixture(t, listing(base + hour, base + 1.5 * hour, 'Budgeted show'))
  const policy = (group: string) =>
    JSON.stringify([{ id: group, name: 'Fixture provider', origins: [f.origin], tuners: 1 }])
  f.store.options.iptvTunerGroups = policy('provider-a')
  const programme = f.store.one(
    'SELECT id FROM tv_programmes WHERE channel_id=? AND title=?',
    f.channel.id,
    'Budgeted show',
  )
  assert.ok(programme)
  const scheduled = await handleRequest(
    f.store,
    f.request(`recordings/${f.channel.id}/schedule`, 'POST', { programmeId: programme.id }),
  )
  assert.equal(scheduled.status, 201)
  const ui = await tvHarness(t, () => f.store)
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
  ui.button('Recordings')
  await ui.wait(() => !!ui.find('Recording conflicts and priorities'), 'recordings')
  f.store.options.iptvTunerGroups = '['
  ui.button('Recording conflicts and priorities')
  await ui.wait(() => !!ui.find('Refresh schedule'), 'invalid-group forecast')
  assert.match(ui.text(), /Provider tuner groups are misconfigured/)
  assert.ok(!/Too many global|exceeds the forecast limit/.test(ui.text()))
  f.store.options.iptvTunerGroups = policy('provider-b')
  ui.button('Refresh schedule')
  await ui.wait(
    () => /current channel source is not loaded/.test(ui.text()),
    'stale-source forecast',
  )
  assert.ok(!/Too many global|exceeds the forecast limit/.test(ui.text()))
  f.store.options.iptvTunerGroups = policy('provider-a')
  ui.button('Refresh schedule')
  await ui.wait(() => /Tuner expected to be available/.test(ui.text()), 'restored grouped forecast')
  assert.match(ui.text(), /Provider tuner-group budgets also apply/)
})

test('Samsung guide creates an exact-title rule with priority, prevents duplicates and edits only future schedules across restart, Back and deletion', async (t) => {
  const base = Math.ceil(Date.now() / 1000) * 1000
  const [a, b] = [base + hour, base + 25 * hour]
  const programmes =
    listing(a, a + 1800000, 'Weekly quiz') +
    listing(b, b + 1800000, 'Weekly quiz') +
    listing(base + 3 * hour, base + 3.5 * hour, 'Weekly quiz: Special')
  const f = await ruleFixture(t, programmes)
  let store = f.store
  ensureDvrRuleSchema(store)
  const ui = await tvHarness(t, () => store)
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
  ui.button('Live TV')
  await ui.openChannel()
  await ui.wait(() => !!ui.find('Record every Weekly quiz'), 'guide rule action')
  // One rule action per exact title, separate from the differently titled special.
  assert.equal(ui.buttons().filter((b) => b === 'Record every Weekly quiz').length, 1)
  assert.ok(ui.find('Record every Weekly quiz: Special'))
  ui.button('Record every Weekly quiz')
  await ui.wait(() => ui.h1() === 'Record every Weekly quiz?', 'rule confirmation')
  assert.match(ui.text(), /exactly “Weekly quiz”/)
  assert.match(ui.text(), /Repeats with this title are recorded/)
  assert.match(ui.text(), /no series or episode identifiers/)
  assert.equal(ui.input('Rule priority (0–100)')!.value, '50')
  ui.setInput('Minutes before', '2')
  ui.setInput('Minutes after', '3')
  ui.setInput('Rule priority (0–100)', '101')
  ui.button('Create rule')
  await ui.wait(() => /whole rule priority from 0 to 100/.test(ui.message()), 'priority error')
  assert.equal(store.one('SELECT COUNT(*) n FROM dvr_rules')!.n, 0)
  ui.setInput('Rule priority (0–100)', '80')
  // A double press sends one request: the button stays disabled while saving.
  ui.button('Create rule')
  ui.button('Create rule')
  await ui.wait(() => /Rule created\. 2 recordings scheduled now\./.test(ui.message()), 'created')
  assert.equal(ui.h1(), 'Weekly quiz')
  assert.match(ui.text(), /Priority 80/)
  assert.equal(ui.control.requests.filter((r) => r === 'POST /api/dvr-rules').length, 1)
  const rule = store.one('SELECT * FROM dvr_rules')!
  assert.equal(rule.priority, 80)
  const scheduled = () =>
    store.all(
      "SELECT r.* FROM dvr_recordings r JOIN dvr_rule_matches m ON m.recording_id=r.id WHERE m.rule_id=? AND m.state='scheduled' ORDER BY r.starts_at",
      rule.id,
    )
  assert.deepEqual(
    scheduled().map((r) => [r.title, r.priority, r.padding_before, r.padding_after, r.starts_at]),
    [
      ['Weekly quiz', 80, 120, 180, a - 120000],
      ['Weekly quiz', 80, 120, 180, b - 120000],
    ],
  )

  // Duplicate prevention from the guide: same owner, channel and exact title.
  ui.back()
  await ui.wait(() => ui.h1() === 'Recording rules' && !!ui.find('Refresh rules'), 'rule list')
  ui.back()
  await ui.wait(() => ui.h1() === 'Your recordings.', 'recordings')
  ui.button('Live TV')
  await ui.openChannel()
  await ui.wait(() => !!ui.find('Record every Weekly quiz'))
  ui.button('Record every Weekly quiz')
  await ui.wait(() => ui.h1() === 'Record every Weekly quiz?')
  ui.button('Create rule')
  await ui.wait(() => /already have a rule for this title/.test(ui.message()), 'duplicate refusal')
  assert.equal(store.one('SELECT COUNT(*) n FROM dvr_rules')!.n, 1)
  assert.equal(store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 2)

  // A viewer tunes one existing schedule manually.
  const [first, second] = scheduled()
  const tuned = await handleRequest(
    store,
    f.request(`recordings/${second.id}/priority`, 'POST', { priority: 95, expectedPriority: 80 }),
  )
  assert.equal(tuned.status, 200, await tuned.clone().text())

  // Edit the rule priority on the TV: future-only, existing schedules untouched.
  ui.button('Cancel')
  await ui.wait(() => !!ui.find('Watch channel'))
  ui.back()
  await ui.wait(() => ui.h1() === 'Live TV.')
  ui.button('Recordings')
  await ui.wait(() => !!ui.find('Recording rules'))
  ui.button('Recording rules')
  await ui.wait(() => ui.h1() === 'Recording rules' && !!ui.find('Refresh rules'), 'rule list')
  assert.ok(
    ui.buttons().includes(`Weekly quiz · ${f.channel.name} · Active · Priority 80`),
    ui.buttons().join(' | '),
  )
  ui.startsWith('Weekly quiz ·')
  await ui.wait(() => ui.h1() === 'Weekly quiz' && !!ui.find('Edit rule'), 'rule details')
  assert.equal(ui.focused(), 'Check guide now')
  ui.button('Edit rule')
  await ui.wait(() => ui.h1() === 'Edit recording rule')
  assert.match(ui.text(), /apply only to programmes this rule schedules from now on/)
  assert.equal(ui.input('Minutes before')!.value, '2')
  ui.button('Review changes')
  await ui.wait(() => ui.message() === 'No changes to save.')
  ui.setInput('Rule priority (0–100)', '20')
  ui.button('Review changes')
  await ui.wait(() => ui.h1() === 'Save rule changes?')
  assert.match(ui.text(), /Priority · 80 → 20/)
  assert.match(ui.text(), /2 recordings already scheduled keep their current window and priority/)
  assert.equal(ui.focused(), 'Save changes')
  ui.button('Save changes')
  await ui.wait(() => /^Rule saved\./.test(ui.message()), 'saved')
  assert.equal(store.one('SELECT priority FROM dvr_rules')!.priority, 20)
  assert.deepEqual(
    store
      .all('SELECT id,priority FROM dvr_recordings ORDER BY starts_at')
      .map((r) => [r.id, r.priority]),
    [
      [first.id, 80],
      [second.id, 95],
    ],
  )
  assert.ok(
    dvrRuleDetails(store, f.owner, rule.id).events.some(
      (e) => e.kind === 'priority' && /Existing recordings keep their own priority/.test(e.message),
    ),
  )
  // A newly listed airing is scheduled with the new rule priority.
  const c = base + 49 * hour
  f.state.guide = guideXml(programmes + listing(c, c + 1800000, 'Weekly quiz'))
  await refreshTv(store, true)
  ui.button('Check guide now')
  await ui.wait(() => ui.message() === 'Guide checked.', 'checked')
  assert.deepEqual(
    scheduled().map((r) => r.priority),
    [80, 95, 20],
  )

  // Server restart: the persistent rule keeps its priority and does not duplicate.
  const options = { ...store.options }
  store.close()
  await settleDvrRules(store)
  await settleDvr(store)
  await settleLiveStreams(store)
  const restarted = new Store(f.path, options)
  t.after(async () => {
    restarted.close()
    await settleDvrRules(restarted)
    await settleDvr(restarted)
    await settleLiveStreams(restarted)
  })
  store = restarted
  const stale = ui.heading()
  ui.button('Refresh')
  await ui.wait(
    () => ui.heading() !== stale && ui.h1() === 'Weekly quiz' && /Priority 20/.test(ui.text()),
    'restarted',
  )
  ui.button('Check guide now')
  await ui.wait(() => ui.message() === 'Guide checked.')
  assert.equal(store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 3)
  assert.deepEqual(
    scheduled().map((r) => r.priority),
    [80, 95, 20],
  )

  // Remote Back while a save is in flight: the write lands, Back's page stays.
  ui.button('Edit rule')
  await ui.wait(() => ui.h1() === 'Edit recording rule')
  ui.setInput('Rule priority (0–100)', '30')
  ui.button('Review changes')
  await ui.wait(() => ui.h1() === 'Save rule changes?')
  const saving = deferred()
  let reached = false
  ui.control.hold = (path, method) => {
    if (method !== 'POST' || path !== `/api/dvr-rules/${rule.id}`) return
    reached = true
    return saving.promise
  }
  ui.button('Save changes')
  await ui.wait(() => reached, 'held save')
  ui.back()
  await ui.wait(() => ui.h1() === 'Edit recording rule', 'Back during save')
  ui.control.hold = null
  saving.release()
  await ui.wait(() => store.one('SELECT priority FROM dvr_rules')!.priority === 30, 'late save')
  await ui.settle()
  assert.equal(ui.h1(), 'Edit recording rule')
  assert.doesNotMatch(ui.message(), /Rule saved/)
  // The stale draft is rejected rather than silently overwriting the newer revision.
  ui.setInput('Rule priority (0–100)', '35')
  ui.button('Review changes')
  await ui.wait(() => ui.h1() === 'Save rule changes?')
  ui.button('Save changes')
  await ui.wait(() => /This rule changed/.test(ui.message()), 'stale edit refused')
  assert.equal(store.one('SELECT priority FROM dvr_rules')!.priority, 30)

  // Remote Back while details are loading: the list wins over the late response.
  ui.button('Cancel')
  await ui.wait(() => ui.h1() === 'Weekly quiz')
  ui.back()
  await ui.wait(() => ui.h1() === 'Recording rules' && !!ui.find('Refresh rules'))
  const loading = deferred()
  let loadingReached = false
  ui.control.hold = (path, method) => {
    if (method !== 'GET' || path !== `/api/dvr-rules/${rule.id}`) return
    loadingReached = true
    return loading.promise
  }
  ui.startsWith('Weekly quiz ·')
  await ui.wait(() => loadingReached && ui.h1() === 'Loading recording rule…', 'held load')
  ui.back()
  await ui.wait(() => ui.h1() === 'Recording rules' && !!ui.find('Refresh rules'), 'Back on load')
  ui.control.hold = null
  loading.release()
  await ui.settle()
  assert.equal(ui.h1(), 'Recording rules')

  // Disable keeps every schedule by default; Keep is the focused choice.
  ui.startsWith('Weekly quiz ·')
  await ui.wait(() => ui.h1() === 'Weekly quiz' && !!ui.find('Disable rule'))
  ui.button('Disable rule')
  await ui.wait(() => ui.h1() === 'Disable this rule?')
  assert.equal(ui.focused(), 'Keep recordings and disable')
  assert.match(ui.text(), /Recordings, captured media and history are kept/)
  ui.button('Keep recordings and disable')
  await ui.wait(() => ui.message() === 'Rule disabled.')
  assert.equal(store.one('SELECT enabled FROM dvr_rules')!.enabled, 0)
  assert.equal(store.one("SELECT COUNT(*) n FROM dvr_recordings WHERE state='scheduled'")!.n, 3)
  ui.button('Enable rule')
  await ui.wait(() => ui.h1() === 'Enable this rule?')
  ui.button('Enable rule')
  await ui.wait(() => ui.message() === 'Rule enabled.')
  assert.equal(store.one('SELECT enabled FROM dvr_rules')!.enabled, 1)
  assert.equal(store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 3)

  // Delete with explicit cancellation; a capture already running is preserved.
  const running = scheduled()[0]
  store.run(
    "UPDATE dvr_recordings SET state='recording',lease_owner='fixture-capture',lease_until=? WHERE id=?",
    Date.now() + hour,
    running.id,
  )
  ui.button('Delete rule')
  await ui.wait(() => ui.h1() === 'Delete this rule?')
  assert.equal(ui.focused(), 'Keep recordings and delete')
  ui.button('Also stop unstarted recordings…')
  await ui.wait(() => ui.h1() === 'Stop unstarted recordings?')
  assert.equal(ui.focused(), 'Go back')
  assert.match(ui.text(), /Recordings already capturing, captured media and viewing history/)
  ui.back()
  await ui.wait(() => ui.h1() === 'Delete this rule?', 'Back from stop confirmation')
  assert.equal(store.one('SELECT COUNT(*) n FROM dvr_rules')!.n, 1)
  ui.button('Also stop unstarted recordings…')
  await ui.wait(() => ui.h1() === 'Stop unstarted recordings?')
  ui.button('Delete and stop unstarted recordings')
  await ui.wait(
    () => /^Rule deleted\. 2 unstarted recordings stopped/.test(ui.message()),
    'deleted with cancellation',
  )
  assert.equal(ui.h1(), 'Recording rules')
  assert.equal(store.one('SELECT COUNT(*) n FROM dvr_rules')!.n, 0)
  assert.deepEqual(
    store.all('SELECT id,state FROM dvr_recordings ORDER BY starts_at').map((r) => r.state),
    ['recording', 'cancelled', 'cancelled'],
  )
  assert.equal(
    store.one('SELECT state FROM dvr_recordings WHERE id=?', running.id)!.state,
    'recording',
  )
})

test('Samsung rule controls honour child, limited-manager and restricted boundaries with strict validation', async (t) => {
  const base = Math.ceil(Date.now() / 1000) * 1000
  const f = await ruleFixture(
    t,
    listing(base + hour, base + 1.5 * hour, 'Family quiz') +
      listing(base + 25 * hour, base + 25.5 * hour, 'Family quiz') +
      listing(base + 2 * hour, base + 2.5 * hour, 'Late film') +
      listing(base + 26 * hour, base + 26.5 * hour, 'Late film', adult),
  )
  const teenId = id()
  f.store.run(
    'INSERT INTO profiles (id,account_id,name,avatar,age_limit,is_manager) VALUES (?,?,?,?,?,1)',
    teenId,
    f.owner.accountId,
    'Teen manager',
    'green',
    12,
  )
  const teen = loadProfile(f.store, teenId)
  // The unlimited owner records every Late film, including the adult airing.
  const created = await handleRequest(
    f.store,
    f.request('dvr-rules', 'POST', { channelId: f.channel.id, title: 'Late film', priority: 70 }),
  )
  assert.equal(created.status, 201, await created.clone().text())
  const late = await created.json()
  assert.equal(late.priority, 70)
  assert.equal(late.canPrioritize, true)
  assert.deepEqual(
    f.store.all('SELECT priority FROM dvr_recordings ORDER BY starts_at').map((r) => r.priority),
    [70, 70],
  )

  // Strict validation for direct calls as well as HTTP bodies.
  for (const priority of [101, -1, 2.5, '50', null])
    await assert.rejects(
      createDvrRule(f.store, f.owner, {
        channelId: f.channel.id,
        title: 'Family quiz',
        priority: priority as number,
      }),
      /rule priority from 0 to 100/,
    )
  await assert.rejects(
    editDvrRule(f.store, f.owner, late.id, { priority: '10' as unknown as number }),
    /rule priority from 0 to 100/,
  )
  await assert.rejects(
    editDvrRule(f.store, f.owner, late.id, { expectedRevision: late.revision + 1, priority: 10 }),
    /This rule changed/,
  )
  await assert.rejects(
    deleteDvrRule(f.store, f.owner, late.id, { cancelScheduled: 'yes' as unknown as boolean }),
    /Check the fields/,
  )
  await assert.rejects(
    deleteDvrRule(f.store, f.owner, late.id, { expectedRevision: late.revision + 1 }),
    /This rule changed/,
  )
  await assert.rejects(
    createDvrRule(f.store, f.owner, {
      channelId: f.channel.id,
      title: 'Family quiz',
      unexpected: true,
    } as never),
    /Check the fields/,
  )
  for (const bad of [{ priority: 'high' }, { priority: 5, extra: 1 }, { priority: 100.5 }]) {
    const response = await handleRequest(f.store, f.request(`dvr-rules/${late.id}`, 'POST', bad))
    assert.equal(response.status, 400)
  }
  assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_rules')!.n, 1)
  assert.equal(dvrRuleDetails(f.store, f.owner, late.id).priority, 70)

  const ui = await tvHarness(t, () => f.store)
  await ui.app.start()
  await approvePairing(
    f.store,
    f.device,
    f.owner,
    f.store.one('SELECT code FROM tv_pairing')!.code,
    'public-guide-fixture',
  )
  await ui.wait(() => ui.h1() === 'Who’s watching?')
  ui.button('Child')
  await ui.wait(() => ui.h1() === 'Your library.')
  ui.button('Recordings')
  await ui.wait(() => !!ui.find('Recording rules'))
  ui.button('Recording rules')
  await ui.wait(() => !!ui.find('Refresh rules'), 'child rule list')
  assert.match(ui.text(), /No recording rules yet\./)
  assert.doesNotMatch(ui.text(), /Late film/)
  assert.equal(ui.find('Only my rules'), undefined)
  assert.throws(() => dvrRuleDetails(f.store, f.child, late.id), /unavailable/)
  await assert.rejects(editDvrRule(f.store, f.child, late.id, { priority: 1 }), /unavailable/)

  // The limited child creates a rule from a permitted guide programme.
  ui.back()
  await ui.wait(() => ui.h1() === 'Your recordings.')
  ui.button('Live TV')
  await ui.openChannel()
  await ui.wait(() => !!ui.find('Record every Family quiz'))
  ui.button('Record every Family quiz')
  await ui.wait(() => ui.h1() === 'Record every Family quiz?')
  ui.setInput('Rule priority (0–100)', '40')
  ui.button('Create rule')
  await ui.wait(() => /Rule created\. 2 recordings scheduled now\./.test(ui.message()))
  const family = f.store.one('SELECT * FROM dvr_rules WHERE profile_id=?', f.child.id)!
  assert.equal(family.priority, 40)
  assert.deepEqual(
    f.store
      .all('SELECT priority FROM dvr_recordings WHERE profile_id=?', f.child.id)
      .map((r) => r.priority),
    [40, 40],
  )
  // A content-limited owner may change priority but not the title or padding.
  ui.button('Edit rule')
  await ui.wait(() => ui.h1() === 'Edit recording rule')
  assert.equal(ui.input('Exact programme title'), null)
  assert.equal(ui.input('Minutes before'), null)
  ui.setInput('Rule priority (0–100)', '45')
  ui.button('Review changes')
  await ui.wait(() => ui.h1() === 'Save rule changes?')
  ui.button('Save changes')
  await ui.wait(() => /^Rule saved\./.test(ui.message()))
  assert.equal(f.store.one('SELECT priority FROM dvr_rules WHERE id=?', family.id)!.priority, 45)
  assert.deepEqual(
    f.store
      .all('SELECT priority FROM dvr_recordings WHERE profile_id=?', f.child.id)
      .map((r) => r.priority),
    [40, 40],
  )
  await assert.rejects(
    editDvrRule(f.store, loadProfile(f.store, f.child.id), family.id, { title: 'Late film' }),
    /Only an unrestricted owner or manager/,
  )

  // A limited household manager sees the adult rule masked and cannot edit it.
  ui.back()
  await ui.wait(() => ui.h1() === 'Recording rules')
  ui.back()
  await ui.wait(() => ui.h1() === 'Your recordings.')
  ui.startsWith('Switch profile')
  await ui.wait(() => ui.h1() === 'Who’s watching?')
  ui.button('Teen manager')
  await ui.wait(() => ui.h1() === 'Your library.')
  ui.button('Recordings')
  await ui.wait(() => !!ui.find('Recording rules'))
  ui.button('Recording rules')
  await ui.wait(() => !!ui.find('Refresh rules'))
  assert.ok(ui.find('Only my rules'))
  assert.ok(ui.buttons().some((b) => b.startsWith('Restricted rule ·')))
  assert.ok(ui.buttons().some((b) => b.startsWith('Family quiz ·') && b.endsWith('· Child')))
  assert.doesNotMatch(ui.text(), /Late film/)
  ui.startsWith('Restricted rule ·')
  await ui.wait(() => ui.h1() === 'Restricted rule')
  assert.doesNotMatch(ui.text(), /Late film/)
  assert.doesNotMatch(ui.text(), /Matched programmes/)
  assert.match(ui.text(), /outside this profile’s content limits/)
  assert.equal(ui.find('Edit rule'), undefined)
  assert.ok(ui.find('Disable rule'))
  await assert.rejects(
    editDvrRule(f.store, teen, late.id, { priority: 10 }),
    /Only an unrestricted owner or manager can change this rule’s priority/,
  )
  ui.button('Disable rule')
  await ui.wait(() => ui.h1() === 'Disable this rule?')
  ui.button('Keep recordings and disable')
  await ui.wait(() => ui.message() === 'Rule disabled.')
  assert.equal(ui.h1(), 'Restricted rule')
  assert.equal(f.store.one('SELECT enabled FROM dvr_rules WHERE id=?', late.id)!.enabled, 0)
  assert.deepEqual(
    f.store
      .all('SELECT state,priority FROM dvr_recordings WHERE profile_id=?', f.owner.id)
      .map((r) => [r.state, r.priority]),
    [
      ['scheduled', 70],
      ['scheduled', 70],
    ],
  )
  // Delete keeps recordings by default too.
  ui.button('Delete rule')
  await ui.wait(() => ui.h1() === 'Delete this rule?')
  ui.button('Keep recordings and delete')
  await ui.wait(() => /^Rule deleted\. Recordings and history are kept\./.test(ui.message()))
  assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_rules WHERE id=?', late.id)!.n, 0)
  assert.equal(
    f.store.one(
      "SELECT COUNT(*) n FROM dvr_recordings WHERE profile_id=? AND state='scheduled'",
      f.owner.id,
    )!.n,
    2,
  )
})

test('older rule tables gain priority 50 through an idempotent lazy migration that survives restarts', async (t) => {
  const base = Math.ceil(Date.now() / 1000) * 1000
  const f = await ruleFixture(t, listing(base + hour, base + 1.5 * hour, 'Old rule show'))
  assert.ok(!f.store.one("SELECT name FROM sqlite_master WHERE name='dvr_rules'"))
  // The schema before rule priorities existed.
  f.store.db.exec(`CREATE TABLE dvr_rules (
    id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),channel_id TEXT NOT NULL REFERENCES tv_channels(id),
    title TEXT NOT NULL,title_key TEXT NOT NULL,source_key TEXT NOT NULL,
    padding_before INTEGER NOT NULL DEFAULT 0,padding_after INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,status TEXT NOT NULL DEFAULT 'active',message TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
    evaluated_at INTEGER NOT NULL DEFAULT 0,
    UNIQUE(profile_id,channel_id,title_key)
  )`)
  f.store.run(
    "INSERT INTO dvr_rules (id,profile_id,channel_id,title,title_key,source_key,created_at,updated_at) VALUES ('old-rule',?,?,'Old rule show','old rule show',?,1,1)",
    f.owner.id,
    f.channel.id,
    recordingConfigurationKey(f.store, f.channel.id),
  )
  const options = { ...f.store.options }
  f.store.close()
  await settleDvr(f.store)
  await settleLiveStreams(f.store)
  const open = () => {
    const store = new Store(f.path, options)
    t.after(async () => {
      store.close()
      await settleDvrRules(store)
      await settleDvr(store)
      await settleLiveStreams(store)
    })
    return store
  }
  const first = open()
  ensureDvrRuleSchema(first)
  ensureDvrRuleSchema(first)
  assert.equal(
    first.all('PRAGMA table_info(dvr_rules)').filter((c) => c.name === 'priority').length,
    1,
  )
  const owner = loadProfile(first, f.owner.id)
  const details = dvrRuleDetails(first, owner, 'old-rule')
  assert.equal(details.priority, 50)
  assert.equal(details.revision, 1)
  const summary = await evaluateDvrRules(first)
  assert.equal(summary.scheduled, 1)
  assert.equal(first.one('SELECT priority FROM dvr_recordings')!.priority, 50)
  const options2 = { ...first.options }
  first.close()
  await settleDvrRules(first)
  await settleDvr(first)
  const second = new Store(f.path, options2)
  t.after(async () => {
    second.close()
    await settleDvrRules(second)
    await settleDvr(second)
    await settleLiveStreams(second)
  })
  ensureDvrRuleSchema(second)
  assert.equal(second.one("SELECT priority FROM dvr_rules WHERE id='old-rule'")!.priority, 50)
  assert.equal((await evaluateDvrRules(second)).scheduled, 0)
  assert.equal(second.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 1)
})
