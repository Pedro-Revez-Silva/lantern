/**
 * Samsung catch-up (docs/provider-catchup.md): the real TvApp against the
 * production handler, file-backed SQLite and the loopback provider. AVPlay and
 * the DOM are fakes that decode nothing; the exact URLs handed to AVPlay are
 * fetched with the TV's own credential and decoded by FFmpeg here. Only the
 * shared catch-up 15 s renewal timer is driven by the test.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { TvApp } from '../clients/tizen/main.ts'
import type { AvPlay } from '../clients/tizen/avplay.ts'
import type { KeyManager } from '../clients/tizen/credentials.ts'
import { handleRequest } from '../src/server/http.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { CATCHUP_INVALID_LEASE, CATCHUP_LOST } from '../src/lib/tv-catchup.ts'
import { catchupFixture, videoIds, range } from './helpers/provider-catchup.ts'
import { listing } from './helpers/tv.ts'

type Sent = { method: string; path: string; profile: string | null; status?: number }
async function harness(t: TestContext, programmes?: (now: number) => string) {
  const f = await catchupFixture(t, { programmes })
  f.archive('Family past', [2, 3, 4, 5])
  await f.enable(1)
  const win = new Window({ url: 'file:///lantern/index.html' })
  const saved = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    fetch: globalThis.fetch,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  }
  win.document.body.innerHTML =
    '<main id="app"></main><div id="controls"></div><p id="message"></p><div id="captions"></div><div id="position"></div>'
  Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: win.document })
  const beats = new Map<object, () => void>()
  globalThis.setInterval = ((fn: () => void, ms?: number, ...args: unknown[]) => {
    if (ms === 15000 && /src\/lib\/tv-catchup\.ts/.test(new Error().stack ?? '')) {
      const handle = {}
      beats.set(handle, fn)
      return handle
    }
    return saved.setInterval(fn, ms, ...args)
  }) as typeof setInterval
  globalThis.clearInterval = ((handle: unknown) => {
    if (handle && beats.delete(handle as object)) return
    saved.clearInterval(handle as ReturnType<typeof setInterval>)
  }) as typeof clearInterval
  const state = {
    native: 'NONE',
    media: '',
    opens: [] as string[],
    cookie: '',
    listener: {} as Parameters<AvPlay['setListener']>[0],
    hold: null as null | ((path: string, method: string) => Promise<void> | undefined),
    tamper: null as null | ((path: string, method: string, body: unknown) => unknown),
    sent: [] as Sent[],
  }
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.origin !== 'http://lantern.local') return saved.fetch(input, init)
    const method = init?.method ?? 'GET'
    const headers = new Headers(init?.headers)
    const sent: Sent = { method, path: url.pathname, profile: headers.get('X-Lantern-Profile') }
    state.sent.push(sent)
    await state.hold?.(url.pathname, method)
    headers.set('Origin', 'null')
    const response = await handleRequest(f.store, new Request(url, { ...init, headers }))
    sent.status = response.status
    if (!state.tamper || !response.headers.get('content-type')?.includes('json')) return response
    const body = await response.json()
    const next = state.tamper(url.pathname, method, body)
    if (next instanceof Response) {
      sent.status = next.status
      return next
    }
    return Response.json(next === undefined ? body : next, { status: response.status })
  }
  const api: AvPlay = {
    open: (url) => {
      state.media = url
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
    getDuration: () => 4000,
    getCurrentTime: () => 0,
    setDisplayRect: () => {},
    setDisplayMethod: () => {},
    setStreamingProperty: (name, value) => {
      if (name === 'COOKIE') state.cookie = value
    },
    setListener: (listener) => {
      state.listener = listener
    },
    prepareAsync: (done) => {
      state.native = 'READY'
      done()
    },
    seekTo: () => {},
    setSilentSubtitle: () => {},
    getTotalTrackInfo: () => [{ type: 'AUDIO', index: 1, extra_info: '{"language":"en"}' }],
    getCurrentStreamInfo: () => [{ type: 'AUDIO', index: 1, extra_info: '{"language":"en"}' }],
    setSelectTrack: () => {},
  }
  const secrets = new Map<string, string>()
  const keymanager: KeyManager = {
    getData: ({ name }) => {
      if (!secrets.has(name)) throw new Error('Missing')
      return secrets.get(name)!
    },
    removeData: ({ name }) => {
      secrets.delete(name)
    },
    saveData: (name, value, _password, done) => {
      secrets.set(name, value)
      done()
    },
  }
  ;(win as unknown as globalThis.Window).webapis = { avplay: api }
  ;(win as unknown as globalThis.Window).tizen = { keymanager }
  const app = new TvApp('http://lantern.local')
  const doc = win.document
  const text = () => doc.body.textContent ?? ''
  const heading = () => doc.querySelector('h1')?.textContent ?? ''
  const wait = async (check: () => boolean, what = 'state') => {
    const deadline = Date.now() + 15000
    while (!check()) {
      if (Date.now() > deadline) assert.fail(`TV did not reach ${what}: ${text().slice(0, 600)}`)
      await new Promise((done) => setTimeout(done, 10))
    }
  }
  const find = (label: string | RegExp) =>
    Array.from(doc.querySelectorAll('button')).find((node) =>
      typeof label === 'string' ? node.textContent === label : label.test(node.textContent ?? ''),
    ) as unknown as HTMLButtonElement | undefined
  const button = (label: string | RegExp) => {
    const node = find(label)
    assert.ok(node, `Missing button: ${label} in ${text().slice(0, 500)}`)
    assert.equal(node.disabled, false, String(label))
    node.click()
  }
  const media = (url: string) =>
    handleRequest(
      f.store,
      new Request(new URL(url, 'http://lantern.local'), { headers: { Cookie: state.cookie } }),
    )
  const calls = (method: string, pattern: RegExp) =>
    state.sent.filter((s) => s.method === method && pattern.test(s.path))
  t.after(async () => {
    await app.dispose()
    await win.happyDOM.abort()
    for (const name of ['window', 'document'] as const) {
      if (saved[name]) Object.defineProperty(globalThis, name, saved[name]!)
      else Reflect.deleteProperty(globalThis, name)
    }
    globalThis.fetch = saved.fetch
    globalThis.setInterval = saved.setInterval
    globalThis.clearInterval = saved.clearInterval
  })
  return {
    ...f,
    win,
    doc,
    state,
    app,
    text,
    heading,
    wait,
    find,
    button,
    media,
    calls,
    beat: () => [...beats.values()].forEach((fn) => fn()),
    back: () => doc.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 })),
    playing: () => state.native === 'PLAYING' && doc.body.classList.contains('playing'),
    async start(name: string) {
      await app.start()
      await approvePairing(
        f.store,
        f.device,
        f.owner,
        f.store.one('SELECT code FROM tv_pairing')!.code,
        'public-guide-fixture',
      )
      await wait(() => heading() === 'Who’s watching?', 'profile picker')
      button(name)
      await wait(() => heading() === 'Your library.' && !!find('Live TV'), 'library')
    },
  }
}

test('Samsung: past programmes, decoded archive, renewal while paused, end, loss, late start, hide, echo and old server', async (t) => {
  const h = await harness(t)
  const before = h.protectedRows()
  await h.start('Child')
  const openChannel = async () => {
    h.button('Live TV')
    await h.wait(() => !!h.find(/· Family fixture/), 'channel list')
    h.button(/· Family fixture/)
    await h.wait(
      () => h.heading() === 'Family fixture' && !!h.find('Earlier programmes'),
      'channel with catch-up',
    )
  }
  await openChannel()
  h.button('Earlier programmes')
  await h.wait(() => h.heading() === 'Earlier on Family fixture', 'catch-up list')
  // The child sees the rated airing; every other airing is masked and disabled.
  const family = h.find(/· Family past$/)!
  assert.equal(family.disabled, false)
  const restricted = Array.from(h.doc.querySelectorAll('button')).filter((b) =>
    / · Restricted programme$/.test(b.textContent ?? ''),
  )
  assert.ok(restricted.length >= 5)
  assert.ok(restricted.every((b) => (b as unknown as HTMLButtonElement).disabled))
  for (const hidden of ['Adult past', 'Unrated past', 'Custom label past', 'Overlap'])
    assert.ok(!h.text().includes(hidden))
  assert.doesNotMatch(h.doc.body.innerHTML, /127\.0\.0\.1|secret|\/archive\//)
  // Play: a verified lease, then AVPlay gets exactly the lease URL; its media decodes as the past airing.
  h.button(/· Family past$/)
  await h.wait(h.playing, 'playing')
  const lease = /\/api\/tv\/catchup\/stream\/([a-f0-9]{32})\?profile=/.exec(h.state.media)
  assert.ok(lease, h.state.media)
  assert.equal(new URL(h.state.media).search, `?profile=${h.child.id}`)
  const playlist = await (await h.media(h.state.media)).text()
  const urls = h.lines(playlist)
  const bytes = Buffer.concat(
    await Promise.all(urls.map(async (u) => Buffer.from(await (await h.media(u)).arrayBuffer()))),
  )
  assert.deepEqual(videoIds(bytes), range(50, 100))
  assert.ok(h.find('Return to live') && h.find('Rewind 10s') && h.find('Forward 10s'))
  // Renewal continues while paused; it never writes progress.
  h.state.native = 'PAUSED'
  h.beat()
  await h.wait(
    () => h.calls('POST', /\/api\/tv\/catchup\/session\//).length === 1,
    'paused renewal',
  )
  await h.wait(() => h.state.sent.at(-1)!.status === 200, 'renewed')
  h.state.native = 'PLAYING'
  // Natural end: its own lease closes once; replay and Back are explicit; no live.
  const livePosts = () => h.calls('POST', /\/api\/tv\/playback\//).length
  h.state.listener.onstreamcompleted?.()
  await h.wait(
    () => h.text().includes('This programme finished.') && !!h.find('Play again'),
    'ended',
  )
  await h.wait(
    () => h.calls('DELETE', new RegExp(`/api/tv/catchup/session/${lease[1]}$`)).length === 1,
    'closed once',
  )
  assert.equal(h.state.native, 'NONE')
  assert.equal(livePosts(), 0)
  h.button('Play again')
  await h.wait(() => h.playing() && h.state.opens.length === 2, 'replay')
  // Rights lost: the next renewal stops AVPlay and offers Retry/Back only.
  h.store.run('UPDATE profiles SET age_limit=4 WHERE id=?', h.child.id)
  h.beat()
  await h.wait(() => h.heading() === 'Catch-up stopped', 'stopped')
  assert.equal(h.state.native, 'NONE')
  assert.ok(h.text().includes(CATCHUP_LOST))
  assert.ok(h.find('Retry') && h.find('Back to programmes'))
  assert.equal(livePosts(), 0)
  h.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', h.child.id)
  // Back keeps the list and focus on the same airing.
  h.button('Back to programmes')
  await h.wait(() => h.heading() === 'Earlier on Family fixture', 'list again')
  assert.match((h.doc.activeElement as unknown as HTMLElement)?.textContent ?? '', /· Family past$/)
  // A start answered after Back is closed and never opened.
  let release!: () => void
  h.state.hold = (path, method) =>
    method === 'POST' && path === '/api/tv/catchup/playback'
      ? new Promise<void>((r) => (release = r))
      : undefined
  const opens = h.state.opens.length
  h.button(/· Family past$/)
  await h.wait(() => h.heading() === 'Opening programme…', 'opening')
  h.back()
  await h.wait(() => h.heading() === 'Earlier on Family fixture', 'back during opening')
  h.state.hold = null
  release()
  await h.wait(
    () => h.calls('DELETE', /\/api\/tv\/catchup\/session\//).length >= 3,
    'late lease closed',
  )
  assert.equal(h.state.opens.length, opens, 'never opened')
  // Hiding the app stops catch-up and asks before playing again.
  h.button(/· Family past$/)
  await h.wait(h.playing, 'playing again')
  Object.defineProperty(h.doc, 'hidden', { configurable: true, value: true })
  h.doc.dispatchEvent(new h.win.Event('visibilitychange'))
  await h.wait(
    () => h.heading() === 'Catch-up stopped' && h.text().includes('when Lantern was hidden'),
    'hidden',
  )
  Object.defineProperty(h.doc, 'hidden', { configurable: true, value: false })
  assert.equal(h.state.native, 'NONE')
  // A changed echo is refused and its lease closed before AVPlay.
  h.state.tamper = (path, method, body) =>
    path === '/api/tv/catchup/playback' && method === 'POST'
      ? { ...(body as object), programmeId: 'other' }
      : undefined
  const openCount = h.state.opens.length
  h.button('Retry')
  await h.wait(
    () => h.heading() === 'Catch-up stopped' && h.text().includes(CATCHUP_INVALID_LEASE),
    'echo refused',
  )
  assert.equal(h.state.opens.length, openCount)
  h.state.tamper = null
  await h.wait(() => liveManager(h.store).sessions.size === 0, 'every lease closed')
  // An older server: no archive controls on the channel page.
  h.state.tamper = (path) =>
    path.startsWith('/api/tv/catchup/')
      ? Response.json({ error: 'Unknown endpoint.' }, { status: 404 })
      : undefined
  h.back()
  await h.wait(
    () => h.heading() === 'Earlier on Family fixture' || h.heading() === 'Family fixture',
    'navigating back',
  )
  if (h.heading() === 'Earlier on Family fixture') h.button('Back to channel')
  await h.wait(() => h.heading() === 'Family fixture', 'channel page')
  await new Promise((r) => setTimeout(r, 200))
  assert.ok(!h.find('Earlier programmes'))
  h.state.tamper = null
  assert.equal(h.protectedRows(), before, 'no viewing writes')
})

for (const status of [200, 409])
  test(`Samsung: a late ${status} paging answer cannot replace newer playback`, async (t) => {
    const h = await harness(t, (now) => {
      const at = (s: number) => now + s * 1000
      let xml = listing(at(-60), at(3600), 'Family now')
      for (let i = 0; i < 24; i++) {
        const start = at(-120 * (i + 1) - 60)
        xml += listing(start, start + 120000, i === 0 ? 'Family past' : `Past ${i}`)
      }
      return xml
    })
    await h.start('Child')
    h.button('Live TV')
    await h.wait(() => !!h.find(/· Family fixture/), 'channel list')
    h.button(/· Family fixture/)
    await h.wait(() => !!h.find('Earlier programmes'), 'channel')
    h.button('Earlier programmes')
    await h.wait(() => !!h.find('Older programmes'), 'paged list')
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    t.after(() => release())
    h.state.hold = (path, method) =>
      method === 'GET' && path === `/api/tv/catchup/${h.channel}` ? held : undefined
    h.button('Older programmes')
    await new Promise((r) => setTimeout(r, 30))
    h.button(/· Family past$/)
    await h.wait(h.playing, 'newer programme playing')
    const media = h.state.media,
      heading = h.heading(),
      closes = h.calls('DELETE', /\/api\/tv\/catchup\/session\//).length
    if (status === 409)
      h.state.tamper = (path, method) =>
        method === 'GET' && path === `/api/tv/catchup/${h.channel}`
          ? Response.json({ error: 'The past programme list changed.' }, { status: 409 })
          : undefined
    h.state.hold = null
    release()
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(h.playing(), true)
    assert.equal(h.state.media, media)
    assert.equal(h.heading(), heading)
    assert.equal(h.calls('DELETE', /\/api\/tv\/catchup\/session\//).length, closes)
  })
