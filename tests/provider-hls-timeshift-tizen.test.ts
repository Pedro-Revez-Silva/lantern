/**
 * Samsung pause/rewind over a provider-HLS buffer (docs/provider-hls-timeshift.md).
 * The real TvApp runs against production handleRequest and a loopback
 * synthetic rolling provider. AVPlay is a recording fake that never decodes:
 * every URL it is handed is fetched from the real server and decoded here.
 */
import { test, before, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { join } from 'node:path'
import { TvApp } from '../clients/tizen/main.ts'
import type { AvPlay, Track } from '../clients/tizen/avplay.ts'
import type { KeyManager } from '../clients/tizen/credentials.ts'
import { handleRequest } from '../src/server/http.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import { refreshTv, classifyChannel } from '../src/server/tv.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { tvFixture } from './helpers/tv.ts'
import {
  encodeRamp,
  rollingProvider,
  decode,
  second,
  type Encoded,
} from './helpers/provider-hls-timeshift.ts'
let media: Encoded
before(async () => {
  media = await encodeRamp({ seconds: 600 })
})

async function app(t: TestContext) {
  const f = await tvFixture(t)
  const provider = await rollingProvider(t, { media, speed: 3, master: true, paced: true })
  f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
  f.store.options.iptvCacheBytes = 1024 * 1048576
  f.store.options.iptvTimeshiftMinutes = '1'
  f.store.options.iptvAllowedOrigins = [provider.origin]
  f.state.playlist = `#EXTM3U\n#EXTINF:-1 tvg-id="guide-family" group-title="Family",Family fixture\n${provider.root()}`
  await refreshTv(f.store, true)
  const channel = String(f.store.one('SELECT id FROM tv_channels WHERE present=1 AND sample=0')!.id)
  classifyChannel(f.store, f.owner, channel, 6)
  // A saved live cap the provider's sole 240p variant satisfies.
  f.store.run(
    'UPDATE profiles SET preferences=? WHERE id=?',
    JSON.stringify({ subtitleLanguage: 'off', audioLanguage: 'original', liveQualityCap: 240 }),
    f.owner.id,
  )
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
  const calls: string[] = []
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.origin !== 'http://lantern.local') return saved.fetch(input, init)
    if (url.pathname.startsWith('/api/tv/timeshift/'))
      calls.push(`${init?.method ?? 'GET'} ${init?.body ?? ''}`.trim())
    const headers = new Headers(init?.headers)
    headers.set('Origin', 'null')
    return handleRequest(f.store, new Request(url, { ...init, headers }))
  }
  const state = {
    native: 'NONE',
    opens: [] as string[],
    seeks: [] as number[],
    time: 0,
    audio: 1,
    holdPrepare: false,
    prepared: null as null | (() => void),
    selections: [] as string[],
    listener: {} as Parameters<AvPlay['setListener']>[0],
    // The provider's single muxed AAC track, as AVPlay would list it.
    tracks: [{ type: 'AUDIO', index: 1, extra_info: '{"language":"en","role":"main"}' }] as Track[],
  }
  const api: AvPlay = {
    open: (url) => {
      state.opens.push(url)
      state.native = 'IDLE'
      state.audio = 1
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
    getDuration: () => 60000,
    getCurrentTime: () => state.time * 1000,
    setDisplayRect: () => {},
    setDisplayMethod: () => {},
    setStreamingProperty: () => {},
    setListener: (listener) => {
      state.listener = listener
    },
    prepareAsync: (done) => {
      state.native = 'READY'
      if (state.holdPrepare) state.prepared = done
      else done()
    },
    seekTo: (ms) => {
      state.seeks.push(ms)
    },
    setSilentSubtitle: () => {},
    getTotalTrackInfo: () => state.tracks,
    getCurrentStreamInfo: () => state.tracks.filter((t) => t.index === state.audio),
    setSelectTrack: (type, index) => {
      state.selections.push(`${type}:${index}`)
      if (type === 'AUDIO') state.audio = index
    },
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
  const key = (keyCode: number) =>
    win.document.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode }))
  const message = () => win.document.getElementById('message')!.textContent
  /** Fetch what AVPlay was given, as the TV would, from the real server. */
  const fetchMedia = (url: string) =>
    handleRequest(
      f.store,
      new Request(url, {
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
  /** The held/playing pipeline-clock point of the current live playback, if any. */
  const held = () =>
    (tv as unknown as { playing: { shift?: { position: number | null } } | null }).playing?.shift
      ?.position ?? null
  return {
    ...f,
    provider,
    channel,
    win,
    state,
    calls,
    wait,
    button,
    buttons,
    key,
    message,
    fetchMedia,
    tv,
    held,
  }
}
const remote = { pause: 19, play: 415, toggle: 10252, rewind: 412, forward: 417, back: 10009 }

test(
  'Samsung provider pause/rewind: AVPlay opens real decoded snapshots with the saved cap; expiry, revocation and Back are guarded',
  { timeout: 200000 },
  async (t) => {
    const a = await app(t)
    const lines = (text: string) => text.split('\n').filter((l) => l.startsWith('/api/'))
    const get = async (url: string) => {
      const r = await a.fetchMedia(url.startsWith('/') ? `http://lantern.local${url}` : url)
      assert.equal(r.status, 200, `${url.slice(0, 80)} -> ${r.status}`)
      return r
    }
    /** Decode what AVPlay would show for `url` at player time `seconds`. */
    const shown = async (url: string, seconds: number) => {
      const master = await (await get(url)).text()
      assert.equal(lines(master).length, 1)
      assert.match(master, /RESOLUTION=320x240/)
      for (const link of lines(master)) assert.match(link, /cap=240/)
      const playlist = await (await get(lines(master)[0])).text()
      assert.match(playlist, /#EXT-X-PLAYLIST-TYPE:VOD[\s\S]*#EXT-X-ENDLIST/)
      const segments = lines(playlist)
      for (const link of segments) assert.match(link, /cap=240/)
      // Read the requested bytes before invoking real decoders. In this 3x
      // clock fixture the oldest segment can expire during decoding; fetching
      // it a second time would test pruning latency rather than AVPlay's URL.
      const first = Buffer.from(await (await get(segments[0])).arrayBuffer())
      const at =
        Math.floor(seconds) === 0
          ? first
          : Buffer.from(await (await get(segments[Math.floor(seconds)])).arrayBuffer())
      const [initial, decoded] = await Promise.all([decode(first), decode(at)])
      const zero = second(initial.luma)
      assert.deepEqual(decoded.audio[0].tags, { language: 'eng' })
      return { zero, second: second(decoded.luma) }
    }
    const controls = () =>
      !(
        (a.buttons().find((b) => b.textContent === 'Back 30s')?.parentElement as HTMLElement | null)
          ?.hidden ?? true
      )
    const archive = () => liveManager(a.store).slots.values().next().value?.archive
    a.button('Live TV')
    await a.wait(() => !!a.win.document.querySelector('.grid button'), 'channels')
    ;(a.win.document.querySelector('.grid button') as unknown as HTMLButtonElement).click()
    await a.wait(() => a.buttons().some((b) => b.textContent === 'Watch channel'), 'details')
    a.button('Watch channel')
    await a.wait(() => a.state.native === 'PLAYING', 'live playing')
    const liveUrl = a.state.opens[0]
    assert.match(liveUrl, /cap=240/)
    assert.ok(!liveUrl.includes('view='))
    // AVPlay would now fetch the live URL: that explicit GET starts the sampler.
    assert.equal((await a.fetchMedia(liveUrl)).status, 200)
    await a.wait(() => !!archive(), 'sampler')
    await a.wait(controls, 'buffer controls')
    await a.wait(() => {
      const bounds = archive()?.bounds()
      return !!bounds && bounds.live - bounds.oldest >= 14
    }, '14 s of buffer')
    // The app learns availability from its next heartbeat.
    const capability = () =>
      (
        a.tv as unknown as {
          playing: { shift?: { capability: { available: boolean } | null } } | null
        }
      ).playing?.shift?.capability
    await a.wait(() => !!capability()?.available, 'capability at a heartbeat', 20000)

    // Pause from live freezes AVPlay; the held point is 6 s behind (assumed latency).
    a.key(remote.pause)
    await a.wait(() => a.calls.includes('POST {"behind":6}') && a.held() != null, 'held point')
    assert.equal(a.state.native, 'PAUSED')
    assert.equal(a.state.opens.length, 1)
    a.key(remote.play)
    await a.wait(() => a.state.opens.length === 2 && a.state.native === 'PLAYING', 'snapshot')
    const view = a.state.opens[1]
    assert.match(view, /view=[a-f0-9]{32}/)
    assert.match(view, /cap=240/)
    const held = JSON.parse(a.calls.find((c) => c.startsWith('POST {"at"'))!.slice(5)).at
    assert.equal(a.state.seeks.at(-1), held * 1000, 'seekTo before prepare at the held clock')
    const decoded = await shown(view, held)
    assert.equal(decoded.second, (decoded.zero + held) % 100)
    // A cap the sole variant cannot meet is explained by the server, never bypassed.
    const capped = await a.fetchMedia(`${view.replace('cap=240', 'cap=120')}`)
    assert.equal(capped.status, 422)
    assert.match((await capped.json()).error, /lowest available is 240p/)

    // Rewind 30 s within/before the window, then Return to live.
    a.state.time = held
    a.state.listener.oncurrentplaytime?.(held * 1000)
    assert.match(a.win.document.getElementById('position')!.textContent!, /behind live/)
    a.key(remote.rewind)
    await a.wait(
      () =>
        a.state.seeks.at(-1) === Math.round(Math.max(0, held - 30) * 1000) ||
        a.state.opens.length === 3,
      'rewind',
    )
    await a.wait(() => a.state.native === 'PLAYING', 'playing after rewind')
    await new Promise((r) => setTimeout(r, 200))
    const beforeLive = a.state.opens.length
    a.button('Return to live')
    await a.wait(
      () =>
        a.state.opens.length === beforeLive + 1 &&
        a.state.opens.at(-1) === liveUrl &&
        a.state.native === 'PLAYING' &&
        a.held() == null,
      'live reopened',
    )
    await new Promise((r) => setTimeout(r, 100))

    // Paused in a snapshot while the provider moves on: honest expiry choices.
    a.key(remote.rewind)
    await a.wait(() => (a.state.opens.at(-1) ?? '').includes('view='), 'rewound for expiry')
    await a.wait(() => a.state.native === 'PLAYING', 'snapshot for expiry')
    a.key(remote.pause)
    await a.wait(() => a.state.native === 'PAUSED', 'paused in snapshot')
    const point = a.held()!
    await a.wait(
      () => (archive()?.bounds()?.oldest ?? 0) > point + 2,
      'held point to expire',
      60000,
    )
    await a.wait(
      () => a.buttons().some((b) => b.textContent === 'Oldest available'),
      'expiry choices at the next heartbeat',
      20000,
    )
    assert.match(a.win.document.body.textContent!, /no longer in the pause buffer/)
    assert.equal(a.state.native, 'NONE', 'the expired picture is cleared')
    const opened = a.state.opens.length,
      seeks = a.state.seeks.length
    // AVPlay is a fake and does not load media during prepare. Hold only the
    // fixture's accelerated producer clock while independently decoding its
    // chosen URL, so the first segment is not pruned in the artificial gap
    // between fake PLAYING and our first real media request. Moving-window
    // expiry above and authorization checks below remain unchanged.
    a.provider.pause()
    try {
      const firstRemote = a.provider.state.segmentRequests[0]
      await a.wait(
        () => (archive()?.bounds()?.live ?? 0) + firstRemote - 1 >= a.provider.newest(),
        'paused producer fully admitted',
        5000,
      )
      a.button('Oldest available')
      await a.wait(
        () => a.state.opens.length === opened + 1 && a.state.native === 'PLAYING',
        'oldest',
      )
      // The oldest point is the snapshot start: no seek, or a seek to 0.
      assert.ok(a.state.seeks.length === seeks || a.state.seeks.at(-1) === 0)
      const oldest = await shown(a.state.opens.at(-1)!, 0)
      assert.equal(oldest.second, oldest.zero)
    } finally {
      a.provider.resume()
    }

    // A household limit while paused clears the picture at the next heartbeat.
    a.key(remote.pause)
    await a.wait(() => a.state.native === 'PAUSED', 'paused before revocation')
    a.store.run('UPDATE accounts SET age_limit=12 WHERE id=?', a.owner.accountId)
    await a.wait(() => a.state.native === 'NONE', 'cleared by heartbeat', 20000)
    assert.match(a.win.document.body.textContent!, /without content limits/)
    assert.ok(a.buttons().some((b) => b.textContent === 'Return to live'))
    assert.equal(liveManager(a.store).sessions.size, 1, 'the ordinary lease remains')
    a.store.run('UPDATE accounts SET age_limit=NULL WHERE id=?', a.owner.accountId)
    // Back releases the lease: the last eligible viewer leaving closes the sampler.
    const owned = archive()!
    a.key(remote.back)
    await a.wait(() => liveManager(a.store).sessions.size === 0, 'lease released')
    await a.wait(() => liveManager(a.store).slots.size === 0, 'slot closed')
    assert.equal(owned.diagnostics.reserved, 0)
    assert.equal(liveManager(a.store).cache!.reservedBytes, 0)
  },
)
