/**
 * Samsung TvApp with an explicitly selected MPEG-TS programme. AVPlay is a
 * recording fake that never decodes: the test fetches the exact URLs the app
 * handed AVPlay from the production handler and decodes them with FFmpeg.
 * This proves server output and app flow, not firmware decoding.
 */
import { test, before, after, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { join } from 'node:path'
import { TvApp } from '../clients/tizen/main.ts'
import type { AvPlay, Track } from '../clients/tizen/avplay.ts'
import type { KeyManager } from '../clients/tizen/credentials.ts'
import { handleRequest } from '../src/server/http.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import { refreshTv, tvSettings } from '../src/server/tv.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { tvFixture } from './helpers/tv.ts'
import { A, multiplex, lumas, mediaRoot, cleanup } from './helpers/mpts.ts'

let root: string, mpts: Buffer
before(async () => {
  root = await mediaRoot('tv-program-selection-tizen')
  mpts = await multiplex(root, 40)
})
after(() => cleanup(root))

async function app(t: TestContext, mode?: 'copy') {
  const f = await tvFixture(t)
  f.store.options.iptvGuide = undefined
  f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
  f.store.options.iptvCacheBytes = 512 * 1048576
  if (mode) f.store.options.iptvVideoMode = mode
  f.state.root = '/raw.ts'
  f.state.raw = mpts
  await refreshTv(f.store, true)
  const revision = tvSettings(f.store, f.owner).channels[0].programmeSource!.revision!
  const select = (sourceRevision: string) => {
    f.store.options.iptvProgramSelections = JSON.stringify([
      { channelId: f.channel.id, sourceRevision, programmeId: A.programme },
    ])
  }
  select(revision)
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
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.origin !== 'http://lantern.local') return saved.fetch(input, init)
    const headers = new Headers(init?.headers)
    headers.set('Origin', 'null')
    return handleRequest(f.store, new Request(url, { ...init, headers }))
  }
  const state = {
    native: 'NONE',
    opens: [] as string[],
    tracks: [{ type: 'AUDIO', index: 1, extra_info: '{"language":"en"}' }] as Track[],
  }
  const api: AvPlay = {
    open: (url) => {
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
    setListener: () => {},
    prepareAsync: (done) => {
      state.native = 'READY'
      done()
    },
    seekTo: () => {},
    setSilentSubtitle: () => {},
    getTotalTrackInfo: () => state.tracks,
    getCurrentStreamInfo: () => state.tracks,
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
  const tv = new TvApp('http://lantern.local')
  const wait = async (check: () => boolean | Promise<boolean>, what: string, timeout = 40000) => {
    const deadline = Date.now() + timeout
    while (!(await check())) {
      if (Date.now() > deadline) assert.fail(`${what}: ${win.document.body.textContent}`)
      await new Promise((done) => setTimeout(done, 20))
    }
  }
  const buttons = () => Array.from(win.document.querySelectorAll('button'))
  const button = (label: string) => {
    const node = buttons().find((n) => n.textContent === label)
    assert.ok(node, `Missing button: ${label}`)
    node.click()
  }
  const message = () => win.document.getElementById('message')!.textContent ?? ''
  const fetchMedia = (url: string) =>
    handleRequest(
      f.store,
      new Request(new URL(url, 'http://lantern.local'), {
        headers: { Authorization: `LanternDevice ${(tv as unknown as { token: string }).token}` },
      }),
    )
  t.after(async () => {
    await tv.dispose()
    await win.happyDOM.abort()
    for (const name of ['window', 'document'] as const) {
      if (saved[name]) Object.defineProperty(globalThis, name, saved[name]!)
      else Reflect.deleteProperty(globalThis, name)
    }
    globalThis.fetch = saved.fetch
  })
  await tv.start()
  await approvePairing(
    f.store,
    f.device,
    f.owner,
    f.store.one('SELECT code FROM tv_pairing')!.code,
    'public-guide-fixture',
  )
  await wait(() => win.document.querySelector('h1')?.textContent === 'Who’s watching?', 'profiles')
  button('Guide admin')
  await wait(() => win.document.querySelector('h1')?.textContent === 'Your library.', 'library')
  const tune = async () => {
    button('Live TV')
    await wait(() => !!win.document.querySelector('.grid button'), 'channels')
    ;(win.document.querySelector('.grid button') as unknown as HTMLButtonElement).click()
    await wait(() => buttons().some((b) => b.textContent === 'Watch channel'), 'details')
    button('Watch channel')
  }
  return {
    ...f,
    server: f.state,
    win,
    state,
    wait,
    button,
    buttons,
    message,
    fetchMedia,
    tv,
    tune,
    select,
    revision,
  }
}
const lines = (text: string) => text.split('\n').filter((l) => l.startsWith('/api/'))

test(
  'Samsung: tune and the saved quality cap use only the selected programme’s output',
  { timeout: 150000 },
  async (t) => {
    const a = await app(t)
    // The saved live quality cap applies to the selected programme's ladder.
    ;(
      a.tv as unknown as { preferences: { liveQualityCap?: number | null } }
    ).preferences.liveQualityCap = 180
    await a.tune()
    await a.wait(() => a.state.native === 'PLAYING', 'live playing')
    const url = a.state.opens[0]
    assert.match(url, /cap=180/)
    const master = await (await a.fetchMedia(url)).text()
    assert.match(master, /RESOLUTION=240x180/)
    assert.ok(!master.includes('RESOLUTION=320x240'), 'cap keeps only the lower rung')
    assert.ok(!master.includes('640x360'), 'nothing from programme 3')
    assert.equal(master.match(/TYPE=AUDIO/g)?.length, 1)
    assert.match(master, /LANGUAGE="en"/)
    const variant = lines(master)[0]
    let playlist = ''
    await a.wait(async () => {
      playlist = await (await a.fetchMedia(variant)).text()
      return lines(playlist).length >= 1
    }, 'segment')
    const segment = await a.fetchMedia(lines(playlist)[0])
    assert.equal(segment.status, 200)
    const y = await lumas(a.root, Buffer.from(await segment.arrayBuffer()))
    assert.ok(y.length && y.every((v) => v >= 36 && v <= 142), String(y.slice(0, 3)))
    assert.equal(liveManager(a.store).stats().channels[0].programme, A.programme)
    // Leaving releases the lease.
    await a.tv.dispose()
    await a.wait(() => liveManager(a.store).sessions.size === 0, 'released')
    await a.wait(() => liveManager(a.store).slots.size === 0, 'slot released', 10000)
  },
)

test(
  'Samsung: a stale selection shows the server’s truthful error without opening AVPlay; retry after review plays',
  { timeout: 150000 },
  async (t) => {
    const a = await app(t)
    a.select('a'.repeat(32))
    await a.tune()
    await a.wait(() => /programme selection no longer matches/.test(a.message()), 'stale error')
    assert.equal(a.state.opens.length, 0, 'AVPlay was never opened')
    assert.ok(!a.message().includes(a.origin) && !a.message().includes('token'))
    assert.equal(a.server.rawRequests, 0, 'the provider was never contacted')
    assert.equal(a.state.native, 'NONE')
    // The administrator corrects the revision; the viewer retries from the guide.
    a.select(a.revision)
    a.win.document.dispatchEvent(new a.win.KeyboardEvent('keydown', { keyCode: 10009 }))
    await a.wait(() => !!a.win.document.querySelector('.grid button'), 'back to channels')
    ;(a.win.document.querySelector('.grid button') as unknown as HTMLButtonElement).click()
    await a.wait(() => a.buttons().some((b) => b.textContent === 'Watch channel'), 'details')
    a.button('Watch channel')
    await a.wait(() => a.state.native === 'PLAYING', 'retried')
    const master = await (await a.fetchMedia(a.state.opens[0])).text()
    assert.match(master, /RESOLUTION=320x240/)
    assert.ok(!master.includes('640x360'))
  },
)

test(
  'Samsung copy mode: a cap below the selected source shows Quality unavailable, then source quality plays',
  { timeout: 150000 },
  async (t) => {
    const a = await app(t, 'copy')
    ;(
      a.tv as unknown as { preferences: { liveQualityCap?: number | null } }
    ).preferences.liveQualityCap = 180
    await a.tune()
    await a.wait(
      () => a.win.document.querySelector('h1')?.textContent === 'Quality unavailable',
      'quality unavailable',
    )
    assert.equal(a.state.opens.length, 0)
    await a.wait(() => liveManager(a.store).sessions.size === 0, 'probe lease released')
    a.button('Watch at source quality this time')
    await a.wait(() => a.state.native === 'PLAYING', 'source quality')
    const master = await (await a.fetchMedia(a.state.opens[0])).text()
    assert.match(master, /RESOLUTION=320x240/)
    assert.equal(master.match(/#EXT-X-STREAM-INF/g)?.length, 1)
  },
)
