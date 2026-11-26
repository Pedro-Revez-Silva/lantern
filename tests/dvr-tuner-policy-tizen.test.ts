/**
 * Samsung tuner policy controls and live interruption through the packaged
 * TvApp, the production handleRequest, real SQLite and the loopback IPTV
 * fixture. AVPlay is a recording fake (no decoder), the DOM is happy-dom and
 * the remote is simulated: this is not physical-device acceptance.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { TvApp } from '../clients/tizen/main.ts'
import type { AvPlay } from '../clients/tizen/avplay.ts'
import { handleRequest } from '../src/server/http.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { TUNER_PREEMPTED_MESSAGE } from '../src/lib/dvr-tuner-policy.ts'
import { tvFixture } from './helpers/tv.ts'

async function app(t: TestContext) {
  const f = await tvFixture(t)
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
    lose: null as RegExp | null,
    hold: null as null | Promise<void>,
    requests: [] as string[],
  }
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.origin !== 'http://lantern.local') return saved.fetch(input, init)
    const method = init?.method ?? 'GET'
    control.requests.push(`${method} ${url.pathname} ${init?.body ?? ''}`.trim())
    if (control.hold && url.pathname.includes('tuner-policy')) await control.hold
    const headers = new Headers(init?.headers)
    headers.set('Origin', 'null')
    const response = await handleRequest(f.store, new Request(url, { ...init, headers }))
    if (control.lose?.test(url.pathname)) {
      control.lose = null
      throw new TypeError('Failed to fetch')
    }
    return response
  }
  const state = {
    native: 'NONE',
    opens: [] as string[],
    listener: {} as Parameters<AvPlay['setListener']>[0],
  }
  const api = {
    open: (url: string) => {
      state.opens.push(url)
      state.native = 'IDLE'
    },
    close: () => {
      state.native = 'NONE'
    },
    stop: () => {
      state.native = 'IDLE'
    },
    play: () => {
      state.native = 'PLAYING'
    },
    pause: () => {
      state.native = 'PAUSED'
    },
    getState: () => state.native,
    getDuration: () => 0,
    getCurrentTime: () => 0,
    setDisplayRect: () => {},
    setDisplayMethod: () => {},
    setStreamingProperty: () => {},
    setListener: (listener: Parameters<AvPlay['setListener']>[0]) => {
      state.listener = listener
    },
    prepareAsync: (done: () => void) => {
      state.native = 'READY'
      done()
    },
    seekTo: () => {},
    setSilentSubtitle: () => {},
    getTotalTrackInfo: () => [],
    getCurrentStreamInfo: () => [],
    setSelectTrack: () => {},
  } as unknown as AvPlay
  ;(win as unknown as globalThis.Window).webapis = { avplay: api }
  const tv = new TvApp('http://lantern.local')
  t.after(async () => {
    control.hold = null
    await tv.dispose()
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
  const wait = async (check: () => boolean, what: string, timeout = 15000) => {
    const end = Date.now() + timeout
    while (!check()) {
      if (Date.now() > end) assert.fail(`TV did not reach ${what}: ${text()}`)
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
  const back = () => doc.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
  await tv.start()
  await approvePairing(
    f.store,
    f.device,
    f.owner,
    f.store.one('SELECT code FROM tv_pairing')!.code,
    'public-guide-fixture',
  )
  await wait(() => h1() === 'Who’s watching?', 'profile picker')
  button('Guide admin')
  await wait(() => h1() === 'Your library.', 'library')
  return { f, tv, doc, state, control, text, h1, message, buttons, wait, find, button, back }
}
const policy = (a: Awaited<ReturnType<typeof app>>) => ({
  ...a.f.store.one('SELECT state,mode,lead_seconds,revision FROM dvr_tuner_policy'),
})

test('Samsung native admins review, confirm, retry exactly and turn off the tuner policy with the remote', async (t) => {
  const a = await app(t)
  void (a.tv as unknown as { recordingPlan(): Promise<void> }).recordingPlan()
  await a.wait(() => !!a.find('Tuner policy'), 'recording schedule')
  assert.match(a.text(), /share tuners first come, first served; no tuner is reserved/)
  a.button('Tuner policy')
  await a.wait(() => a.h1() === 'Tuner policy' && !!a.find('Review tuner policy'), 'policy page')
  assert.match(a.text(), /Share tuners without reservations: the original behaviour/)
  assert.match(a.text(), /Budgets count channels, not network connections/)
  // Toggles change in place so the remote keeps focus.
  const preempt = a.button('Not chosen · Recordings may stop live TV')
  assert.equal(preempt.textContent, 'Chosen · Recordings may stop live TV')
  assert.ok(a.find('Not chosen · Keep tuners for upcoming recordings'))
  const lead = a.doc.querySelector(
    'input[aria-label="Seconds before a recording starts"]',
  ) as unknown as HTMLInputElement
  lead.value = '301'
  lead.dispatchEvent(new a.doc.defaultView!.Event('input') as unknown as Event)
  a.button('Review tuner policy')
  await a.wait(() => /Choose a lead time from 0 to 300/.test(a.message()), 'bounded lead')
  lead.value = '90'
  lead.dispatchEvent(new a.doc.defaultView!.Event('input') as unknown as Event)
  // Back during a slow review discards its late reply.
  let release!: () => void
  a.control.hold = new Promise<void>((r) => (release = r))
  a.button('Review tuner policy')
  await new Promise((r) => setTimeout(r, 30))
  a.back()
  await a.wait(() => a.h1() === 'Recording schedule', 'back to schedule')
  a.control.hold = null
  release()
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(a.h1(), 'Recording schedule', 'a late review never replaces the page')
  a.button('Tuner policy')
  await a.wait(() => !!a.find('Chosen · Recordings may stop live TV'), 'draft kept')
  assert.equal(
    (
      a.doc.querySelector(
        'input[aria-label="Seconds before a recording starts"]',
      ) as unknown as HTMLInputElement
    ).value,
    '90',
  )
  a.button('Review tuner policy')
  await a.wait(() => a.h1() === 'Turn on the tuner policy', 'review page')
  // Keep-first: the safe choice comes first and takes focus.
  assert.equal(a.doc.activeElement?.textContent, 'Keep current policy')
  assert.match(a.text(), /every household on this server/)
  assert.match(a.text(), /loses its pause and rewind buffer/)
  assert.match(a.text(), /not a guarantee/)
  a.button('Turn on tuner policy')
  await a.wait(() => /Acknowledge how this changes live TV first/.test(a.message()), 'ack required')
  assert.equal(a.f.store.one('SELECT 1 FROM dvr_tuner_policy'), undefined)
  a.button(
    'Not acknowledged · I understand this changes live TV for every household and can stop live channels',
  )
  a.control.lose = /\/confirm$/
  a.button('Turn on tuner policy')
  await a.wait(() => !!a.find('Confirm this review again'), 'unknown outcome')
  assert.equal(policy(a).state, 'on')
  assert.equal(a.find('Keep current policy'), undefined)
  a.button('Confirm this review again')
  await a.wait(
    () => /already confirmed\. The current policy is shown/.test(a.message()),
    'replayed',
  )
  assert.match(a.text(), /On: Recordings may stop live TV, 90 seconds ahead, confirmed by you/)
  const confirms = a.control.requests.filter((r) => r.includes('/confirm'))
  assert.equal(confirms.length, 2)
  assert.equal(confirms[0], confirms[1], 'the exact review is retried')
  // Turn off with a lost reply, then the exact retry.
  a.control.lose = /\/disable$/
  a.button('Turn off tuner policy')
  await a.wait(() => !!a.find('Turn off again'), 'unknown disable')
  assert.equal(policy(a).state, 'off')
  a.button('Turn off again')
  await a.wait(() => /shared without reservations/.test(a.message()), 'turned off')
  const disables = a.control.requests.filter((r) => r.includes('/disable'))
  assert.equal(disables[0], disables[1])
  assert.deepEqual(policy(a), { state: 'off', mode: 'share', lead_seconds: 90, revision: 2 })
})

test('Samsung live TV stops privately when a recording needs the tuner and waits for an explicit Retry', async (t) => {
  const a = await app(t)
  a.button('Live TV')
  await a.wait(() => !!a.doc.querySelector('.grid button'), 'channels')
  ;(a.doc.querySelector('.grid button') as unknown as HTMLButtonElement).click()
  await a.wait(() => !!a.find('Watch channel'), 'details')
  a.button('Watch channel')
  await a.wait(() => a.state.native === 'PLAYING', 'live playing')
  const manager = liveManager(a.f.store)
  const playbacks = () =>
    a.control.requests.filter((r) => r.startsWith('POST /api/tv/playback/')).length
  // The capture's eviction (same server release); AVPlay then fails its stream.
  manager.release([...manager.sessions.keys()][0], 'recording')
  a.state.listener.onerror?.('PLAYER_ERROR_CONNECTION_FAILED')
  await a.wait(() => a.h1() === 'Live TV stopped', 'interruption page')
  assert.match(a.text(), new RegExp(TUNER_PREEMPTED_MESSAGE.slice(0, 40)))
  assert.equal(a.state.native, 'NONE', 'AVPlay closed')
  assert.equal(a.doc.activeElement?.textContent, 'Retry')
  await new Promise((r) => setTimeout(r, 500))
  assert.equal(playbacks(), 1, 'no automatic reclaim')
  a.button('Retry')
  await a.wait(() => a.state.native === 'PLAYING' && playbacks() === 2, 'explicit retry plays')
  // The heartbeat finds the same private reason without any player error.
  manager.release([...manager.sessions.keys()][0], 'recording')
  await a.wait(() => a.h1() === 'Live TV stopped', 'heartbeat interruption', 15000)
  assert.equal(playbacks(), 2)
  a.button('Back to channels')
  await a.wait(() => !!a.doc.querySelector('.grid button'), 'channels again')
})
