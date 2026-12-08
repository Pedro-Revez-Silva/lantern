/**
 * Samsung pause/rewind over a reordered (B-frame) provider-HLS buffer
 * (docs/provider-bframes.md). The real TvApp runs against production
 * handleRequest and a loopback synthetic rolling provider. AVPlay is a
 * recording fake that never decodes: every URL it is handed is fetched from
 * the real server and decoded here. How physical AVPlay anchors reordered TS
 * time is not established by this test.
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
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  encodeRamp,
  rollingProvider,
  frameIds,
  aacPackets,
  type Encoded,
} from './helpers/provider-hls-timeshift.ts'
import { inspectTs } from '../src/server/provider-hls-timeshift.ts'
let media: Encoded
before(async () => {
  media = await encodeRamp({ seconds: 300, bframes: 2, frameIds: true })
})

async function app(t: TestContext) {
  const f = await tvFixture(t)
  // A direct media root (no master, so no saved quality cap applies).
  const provider = await rollingProvider(t, { media, speed: 3, paced: true })
  f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
  f.store.options.iptvCacheBytes = 1024 * 1048576
  f.store.options.iptvTimeshiftMinutes = '1'
  f.store.options.iptvAllowedOrigins = [provider.origin]
  f.state.playlist = `#EXTM3U\n#EXTINF:-1 tvg-id="guide-family" group-title="Family",Family fixture\n${provider.root()}`
  await refreshTv(f.store, true)
  const channel = String(f.store.one('SELECT id FROM tv_channels WHERE present=1 AND sample=0')!.id)
  classifyChannel(f.store, f.owner, channel, 6)
  f.store.run(
    'UPDATE profiles SET preferences=? WHERE id=?',
    JSON.stringify({ subtitleLanguage: 'off', audioLanguage: 'original' }),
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
  const calls: string[] = [],
    playbacks: string[] = [],
    views: Record<string, number>[] = []
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.origin !== 'http://lantern.local') return saved.fetch(input, init)
    if (url.pathname.startsWith('/api/tv/playback/'))
      playbacks.push(`${init?.method ?? 'GET'} ${url.search}`)
    const headers = new Headers(init?.headers)
    headers.set('Origin', 'null')
    const response = await handleRequest(f.store, new Request(url, { ...init, headers }))
    if (url.pathname.startsWith('/api/tv/timeshift/')) {
      calls.push(`${init?.method ?? 'GET'} ${init?.body ?? ''}`.trim())
      if (init?.method === 'POST' && response.ok) views.push(await response.clone().json())
    }
    return response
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
    playbacks,
    views,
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
  'Samsung reordered pause/rewind: advertised clock, presentation-aligned snapshots, exact continuation and decoded pictures/AAC',
  { timeout: 200000 },
  async (t) => {
    const a = await app(t)
    const dir = await mkdtemp(join(resolve('.data/test-tmp'), 'provider-bframes-tizen-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const lines = (text: string) => text.split('\n').filter((l) => l.startsWith('/api/'))
    const get = async (url: string) => {
      const r = await a.fetchMedia(url.startsWith('/') ? `http://lantern.local${url}` : url)
      assert.equal(r.status, 200, `${url.slice(0, 80)} -> ${r.status}`)
      return r
    }
    let files = 0
    /** Fetch the snapshot AVPlay was given and the segment at player offset `seconds`. */
    const shown = async (url: string, seconds: number) => {
      const playlist = await (await get(url)).text()
      assert.match(playlist, /#EXT-X-PLAYLIST-TYPE:VOD[\s\S]*#EXT-X-ENDLIST/)
      let at = 0,
        duration = 0,
        found: { link: string; seq: number } | null = null,
        last = ''
      for (const line of playlist.split('\n')) {
        if (line.startsWith('#EXTINF:')) duration = Number.parseFloat(line.slice(8))
        else if (line.startsWith('/api/')) {
          if (!found && at <= seconds + 1e-6 && seconds < at + duration)
            found = { link: line, seq: Number(/seg0-(\d+)\.ts/.exec(line)![1]) }
          at += duration
          last = line
        }
      }
      assert.ok(found)
      const bytes = Buffer.from(await (await get(found.link)).arrayBuffer())
      const file = join(dir, `${files++}.ts`)
      await writeFile(file, bytes)
      return { ...found, bytes, file, last, facts: inspectTs(bytes) }
    }
    const archive = () => liveManager(a.store).slots.values().next().value?.archive
    a.button('Live TV')
    await a.wait(() => !!a.win.document.querySelector('.grid button'), 'channels')
    ;(a.win.document.querySelector('.grid button') as unknown as HTMLButtonElement).click()
    await a.wait(() => a.buttons().some((b) => b.textContent === 'Watch channel'), 'details')
    a.button('Watch channel')
    await a.wait(() => a.state.native === 'PLAYING', 'live playing')
    assert.deepEqual(a.playbacks, ['POST ?clock=1'], 'the lease advertises the snapshot clock')
    const liveUrl = a.state.opens[0]
    assert.equal((await a.fetchMedia(liveUrl)).status, 200)
    await a.wait(() => !!archive(), 'sampler')
    await a.wait(() => {
      const bounds = archive()?.bounds()
      return !!bounds && bounds.live - bounds.oldest >= 20
    }, '20 s of buffer')
    const capability = () =>
      (
        a.tv as unknown as {
          playing: { shift?: { capability: { available: boolean } | null } } | null
        }
      ).playing?.shift?.capability
    await a.wait(() => !!capability()?.available, 'capability at a heartbeat', 20000)
    assert.equal(archive()!.presentationDelay, 0.08)

    // Pause from live, then resume: AVPlay opens the snapshot at the held
    // point's playlist offset (no offset is assumed for AVPlay's anchoring).
    a.key(remote.pause)
    await a.wait(() => a.calls.includes('POST {"behind":6}') && a.held() != null, 'held point')
    a.key(remote.play)
    await a.wait(() => a.state.opens.length === 2 && a.state.native === 'PLAYING', 'snapshot')
    const view = a.views.at(-1)!
    assert.equal(view.presentationDelay, 0.08)
    const offset = view.position - view.start
    assert.equal(a.state.seeks.at(-1), Math.round(offset * 1000))
    const opened = await shown(a.state.opens[1], offset)
    // The picture at that offset is the source's own keyframe picture, and
    // its audio starts with it (presentation-aligned, within one AAC frame).
    const first = a.provider.state.segmentRequests[0]
    assert.equal((await frameIds(opened.file))[0], 25 * (first + opened.seq))
    const lead = opened.facts.audio.first - opened.facts.video.first
    assert.ok(lead >= 0 && lead < 1920 + 2, `audio lead ${lead}`)
    assert.ok(
      a.state.selections.every((s) => s === 'AUDIO:1'),
      'the single AAC track stays selected',
    )

    // The snapshot's end continues from exactly its own end, whatever AVPlay reports.
    const lastBytes = Buffer.from(await (await get(opened.last)).arrayBuffer())
    const lastFile = join(dir, `${files++}.ts`)
    await writeFile(lastFile, lastBytes)
    await a.wait(() => (archive()?.bounds()?.live ?? 0) > view.end + 10, 'media after the end')
    a.state.time = view.end - view.start - 0.5
    a.state.listener.oncurrentplaytime?.(a.state.time * 1000)
    const opens = a.state.opens.length
    a.state.listener.onstreamcompleted?.()
    await a.wait(
      () => a.state.opens.length === opens + 1 && a.state.native === 'PLAYING',
      'continuation',
    )
    assert.equal(a.calls.filter((c) => c.startsWith('POST')).at(-1), `POST {"at":${view.end}}`)
    const next = a.views.at(-1)!
    assert.equal(next.position, view.end)
    assert.equal(a.state.seeks.at(-1), Math.round((next.position - next.start) * 1000))
    const continued = await shown(a.state.opens.at(-1)!, next.position - next.start)
    const [endIds, nextIds, endAudio, nextAudio] = await Promise.all([
      frameIds(lastFile),
      frameIds(continued.file),
      aacPackets(lastFile),
      aacPackets(continued.file),
    ])
    assert.equal(nextIds[0], endIds.at(-1)! + 1, 'the next picture, none repeated or skipped')
    assert.equal(nextAudio[0].pts - endAudio.at(-1)!.pts, 1920, 'the next AAC frame, none skipped')

    // Back releases the lease and the sampler with every held byte.
    const owned = archive()!
    a.key(remote.back)
    await a.wait(() => liveManager(a.store).sessions.size === 0, 'lease released')
    await a.wait(() => liveManager(a.store).slots.size === 0, 'slot closed')
    assert.equal(owned.diagnostics.reserved, 0)
    assert.equal(owned.lookahead, 0)
    assert.equal(liveManager(a.store).cache!.reservedBytes, 0)
  },
)
