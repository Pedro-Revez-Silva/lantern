/**
 * Samsung recording media hide/recovery (docs/recording-lifecycle.md) through
 * the packaged TvApp, the production handleRequest and on-disk SQLite. Only the
 * transport is instrumented (held or lost replies). The DOM is happy-dom and
 * the remote is simulated; nothing is decoded or played. Not device acceptance.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { TvApp } from '../clients/tizen/main.ts'
import {
  LIFECYCLE_BACK_BLOCKED,
  LIFECYCLE_POLICY_ELSEWHERE,
  readTvLifecycleStatus,
} from '../clients/tizen/recording-lifecycle.ts'
import { fakeKeyManager } from './helpers/tizen-management.ts'
import { handleRequest } from '../src/server/http.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import { active } from '../src/server/domain.ts'
import { lifecycleFixture } from './helpers/recording-lifecycle.ts'

const PATH = '/api/manage/recording-lifecycle'
type Fixture = Awaited<ReturnType<typeof lifecycleFixture>>

async function tv(t: TestContext, f: Fixture, profile: string) {
  const win = new Window({ url: 'file:///lantern/index.html' })
  const saved = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    fetch: globalThis.fetch,
  }
  win.document.body.innerHTML =
    '<main id="app"></main><div id="controls"></div><p id="message"></p><div id="captions"></div><div id="position"></div>'
  // Management writes are recorded before sending, under a separate key alias.
  ;(win as any).tizen = { keymanager: fakeKeyManager().api }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: win.document })
  const control = {
    lose: false,
    hold: null as null | Promise<void>,
    sent: [] as { path: string; method: string; body: Record<string, unknown> | null }[],
  }
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    control.sent.push({
      path: url.pathname + url.search,
      method,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    })
    const confirm = method === 'POST' && /\/confirm$/.test(url.pathname)
    if (confirm && control.hold) await control.hold
    const headers = new Headers(init?.headers)
    headers.set('Origin', 'null')
    const response = await handleRequest(f.store, new Request(url, { ...init, headers }))
    if (confirm && control.lose) {
      control.lose = false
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
  const press = (label: string) => {
    const found = find(label)
    assert.ok(found, `Missing TV button: ${label} in ${buttons().join(' | ')}`)
    found.focus()
    found.click()
  }
  const focused = () => (doc.activeElement as unknown as HTMLElement | null)?.textContent ?? ''
  const back = () => doc.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
  const writes = () => control.sent.filter((s) => s.method === 'POST' && s.path.startsWith(PATH))
  await app.start()
  await approvePairing(
    f.store,
    f.device,
    active(f.store, f.device),
    f.store.one('SELECT code FROM tv_pairing')!.code,
    'public-guide-fixture',
  )
  await wait(() => h1() === 'Who’s watching?', 'profile picker')
  press(profile)
  await wait(() => !!doc.querySelector('.card') || buttons().includes('Recordings'), 'home')
  const openRecording = async (name: string) => {
    press('Recordings')
    await wait(() => buttons().includes(`${name} · complete`), 'recordings')
    press(`${name} · complete`)
    await wait(() => h1() === name && buttons().includes('Refresh'), name)
  }
  return {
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
    openRecording,
  }
}

test('Samsung: safe-first reviewed hide, lost confirm keeps the exact retry across Back and Leave, then recovery', async (t) => {
  const f = await lifecycleFixture(t)
  await f.enable()
  const ui = await tv(t, f, 'Guide admin')
  await ui.openRecording('Generated B')
  ui.press('Recording media availability')
  await ui.wait(() => ui.text().includes('Media: available.'), 'status')
  assert.ok(ui.text().includes(LIFECYCLE_POLICY_ELSEWHERE))
  ui.press('Review hiding this media')
  await ui.wait(() => ui.h1() === 'Review hiding recording media', 'review')
  assert.equal(ui.focused(), 'Keep media available')
  const order = ui.buttons().filter((b) => /Keep media|acknowledged|Hide media/i.test(b))
  assert.deepEqual(order, [
    'Keep media available',
    'Not acknowledged · Everyone loses playback of this media until a separate recovery review',
    'Hide media',
  ])
  assert.ok(ui.text().includes('Recording · Generated B'))
  ui.press('Hide media')
  await ui.wait(() => /Acknowledge/.test(ui.message()), 'acknowledgement required')
  assert.equal(ui.writes().length, 1, 'only the preview was sent')
  ui.press(
    'Not acknowledged · Everyone loses playback of this media until a separate recovery review',
  )
  ui.control.lose = true
  ui.press('Hide media')
  await ui.wait(() => ui.buttons().includes('Send this exact request again'), 'unknown')
  assert.equal(ui.focused(), 'Send this exact request again')
  assert.equal(!!ui.find('Keep media available'), false, 'no Keep media available control')
  const exact = ui.writes().at(-1)!
  ui.back()
  await ui.wait(() => ui.message() === LIFECYCLE_BACK_BLOCKED, 'Back blocked')
  assert.equal(ui.h1(), 'Unconfirmed change')
  ui.press('Leave (outcome stays unconfirmed)')
  await ui.wait(() => ui.h1() === 'Generated B', 'details')
  ui.press('Recording media availability')
  await ui.wait(() => ui.buttons().includes('Send this exact request again'), 'resumed unknown')
  ui.press('Send this exact request again')
  await ui.wait(() => ui.text().includes('already applied'), 'replayed receipt')
  assert.deepEqual(ui.writes().at(-1), exact)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM recording_lifecycle_operations')!.n, 1)
  assert.ok(ui.text().includes('Media: hidden by a reviewed operation'))
  // Recovery: the safe choice keeps it hidden.
  ui.press('Review recovering this media')
  await ui.wait(() => ui.h1() === 'Review recovering recording media', 'recovery review')
  assert.equal(ui.focused(), 'Keep media hidden')
  ui.press('Not acknowledged · This media becomes playable again for everyone allowed to see it')
  ui.press('Recover media')
  await ui.wait(() => ui.text().includes('made available again'), 'recovered')
  assert.equal((await f.status('B')).state, 'available')
})

test('Samsung: a late reply after Back never replaces the newer page', async (t) => {
  const f = await lifecycleFixture(t)
  await f.enable()
  const ui = await tv(t, f, 'Guide admin')
  await ui.openRecording('Generated K')
  ui.press('Recording media availability')
  await ui.wait(() => ui.buttons().includes('Review hiding this media'), 'status')
  ui.press('Review hiding this media')
  await ui.wait(() => ui.h1() === 'Review hiding recording media', 'review')
  ui.press(
    'Not acknowledged · Everyone loses playback of this media until a separate recovery review',
  )
  let release!: () => void
  ui.control.hold = new Promise<void>((r) => {
    release = r
  })
  ui.press('Hide media')
  await ui.wait(() => ui.find('Hide media')?.disabled === true, 'locked while sending')
  ui.back()
  await ui.wait(() => ui.h1() === 'Recording media availability', 'went back')
  await ui.wait(() => ui.buttons().includes('Back to recording'), 'status page')
  ui.press('Back to recording')
  await ui.wait(() => ui.h1() === 'Generated K', 'details')
  ui.control.hold = null
  release()
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(ui.h1(), 'Generated K', 'the late receipt did not replace the details page')
  assert.equal((await f.status('K')).state, 'hidden')
})

test('Samsung: a limited, non-administrator profile has no management entry', async (t) => {
  const f = await lifecycleFixture(t)
  await f.enable()
  const child = await tv(t, f, 'Child')
  await child.wait(() => child.buttons().includes('Recordings'), 'child home')
  child.press('Recordings')
  await child.wait(() => child.buttons().some((b) => b.startsWith('Generated')), 'child list')
  const name = child.buttons().find((b) => b.startsWith('Generated B'))!
  child.press(name)
  await child.wait(() => child.buttons().includes('Refresh'), 'child details')
  assert.equal(
    !!child.find('Recording media availability'),
    false,
    'no Recording media availability control',
  )
})

test('Samsung rejects unknown policy states and malformed status fields before showing off', () => {
  // The complete status shape the production router returns; the strict
  // reader never treats a missing or explicit-null field as absent.
  const base = {
    policy: {
      state: 'off',
      revision: 0,
      changedAt: null,
      reason: null,
      localCutover: 'none',
      strictAdmission: false,
    },
    configured: true,
    enableExplanation: 'Turning on…',
    disableExplanation: 'Turning off…',
  }
  for (const state of ['off', 'draining', 'active', 'paused'])
    assert.equal(
      readTvLifecycleStatus({ ...base, policy: { ...base.policy, state } }).policy.state,
      state,
    )
  for (const policy of [
    { ...base.policy, state: 'resuming' },
    { ...base.policy, state: null },
    { ...base.policy, revision: 0.5 },
    { ...base.policy, revision: Number.MAX_SAFE_INTEGER + 1 },
    { ...base.policy, strictAdmission: 'false' },
    { ...base.policy, localCutover: 'unknown' },
    (({ changedAt: _, ...rest }) => rest)(base.policy),
  ])
    assert.throws(() => readTvLifecycleStatus({ ...base, policy }), /could not read/)
  for (const status of [
    { ...base, configured: null },
    (({ configured: _, ...rest }) => rest)(base),
  ])
    assert.throws(() => readTvLifecycleStatus(status), /could not read/)
})

test('Samsung explains why a hidden finished recording has no Play button', async (t) => {
  const f = await lifecycleFixture(t)
  await f.enable()
  await f.hide('K')
  const ui = await tv(t, f, 'Guide admin')
  await ui.openRecording('Generated K')
  assert.match(ui.text(), /Recording media is unavailable/)
  assert.equal(ui.buttons().includes('Play recording'), false)
  assert.equal(ui.buttons().includes('Resume recording'), false)
})
