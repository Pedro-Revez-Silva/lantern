/**
 * Samsung live pause/rewind. AVPlay is a recording fake: it never decodes.
 * Where media matters, the test fetches the exact URL the app handed AVPlay
 * from the real server and real FFmpeg pipeline, and checks it is playable.
 */
import { test, before, after, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { TvApp } from '../clients/tizen/main.ts'
import { LiveShift, type ShiftDeps } from '../clients/tizen/timeshift.ts'
import type { AvPlay, Track } from '../clients/tizen/avplay.ts'
import type { KeyManager } from '../clients/tizen/credentials.ts'
import type { TvTimeshift, TvTimeshiftView } from '../src/lib/types.ts'
import { handleRequest } from '../src/server/http.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import { refreshTv } from '../src/server/tv.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { tvFixture } from './helpers/tv.ts'
const run = promisify(execFile)
let source: string, ramp: Buffer
before(async () => {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  source = await mkdtemp(join(base, 'live-timeshift-tizen-'))
  const path = join(source, 'ramp.ts')
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    "color=c=gray:s=320x240:r=25:d=90,format=yuv420p,geq=lum='16+2*floor(T)':cb=128:cr=128",
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=90',
    '-map',
    '0:v',
    '-map',
    '1:a',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-threads',
    '1',
    '-g',
    '50',
    '-c:a',
    'aac',
    '-b:a',
    '64k',
    '-metadata:s:a:0',
    'language=eng',
    '-f',
    'mpegts',
    path,
  ])
  ramp = await readFile(path)
})
after(() => rm(source, { recursive: true, force: true }))

// ---------------------------------------------------------------------------
// State machine with fake deps: expiry, revocation, failures, busy presses.

function machine(capability: TvTimeshift | null) {
  const log: string[] = []
  let position = 0,
    alive = true
  const views: TvTimeshiftView[] = []
  const responses: Record<string, () => unknown> = {}
  const pending: { resolve: () => void; reject: (e: Error) => void }[] = []
  const deps: ShiftDeps = {
    request: async <T>(path: string, method = 'GET', data?: unknown) => {
      log.push(`${method} ${path}${data ? ' ' + JSON.stringify(data) : ''}`)
      const answer = responses[`${method}`]
      return (answer ? answer() : {}) as T
    },
    session: 'lease',
    openView: (view, offset) => {
      log.push(`open view ${view.id} @${offset}`)
      views.push(view)
      return new Promise((resolve, reject) => pending.push({ resolve, reject }))
    },
    openLive: async () => {
      log.push('open live')
    },
    clear: () => log.push('clear'),
    player: {
      pause: () => log.push('pause'),
      play: () => log.push('play'),
      seek: (s) => log.push(`seek ${s}`),
      get position() {
        return position
      },
    },
    current: () => alive,
    message: (text) => log.push(`message ${text}`),
    choices: (text, oldest) => log.push(`choices${oldest ? '+oldest' : ''} ${text}`),
  }
  const shift = new LiveShift(deps, capability)
  return {
    shift,
    log,
    responses,
    pending,
    views,
    setPosition: (s: number) => (position = s),
    end: () => (alive = false),
  }
}
const ready = (window = { oldest: 0, live: 120 }): TvTimeshift => ({
  available: true,
  reason: null,
  message: null,
  maximumSeconds: 300,
  window,
  view: null,
})
const snapshot = (position: number, start = 0, end = 118): TvTimeshiftView => ({
  id: `v${position}`,
  streamUrl: `/api/tv/stream/c?profile=p&session=lease&view=v${position}`,
  start,
  end,
  position,
  clamped: false,
  oldest: start,
  live: end + 2,
  leaseSeconds: 45,
})

test('LiveShift: pause from live freezes immediately, resumes at the held point, and never resumes an expired point', async () => {
  const m = machine(ready())
  m.responses.POST = () => snapshot(114)
  m.responses.GET = () => ready()
  await m.shift.pause()
  assert.deepEqual(m.log.slice(0, 2), ['pause', 'POST tv/timeshift/lease {"behind":6}'])
  assert.equal(m.shift.isPaused, true)
  assert.match(m.shift.label(), /^Paused · 0:06 behind live/)
  // Resume opens the held snapshot at its exact offset.
  const resumed = m.shift.resume()
  await new Promise((r) => setTimeout(r, 0))
  assert.ok(m.log.includes('POST tv/timeshift/lease {"at":114}'))
  assert.ok(m.log.includes('open view v114 @114'))
  // A second press while the open is pending is refused, not queued.
  await m.shift.move(-30)
  assert.ok(m.log.includes('message Please wait…'))
  m.pending.shift()!.resolve()
  await resumed
  assert.equal(m.shift.viewing, true)
  // Back 30 inside the snapshot seeks the player only.
  m.setPosition(114)
  await m.shift.move(-30)
  assert.equal(m.log.at(-1), 'seek 84')
  // Pause, then the window moves past the paused point: expired, not resumed.
  await m.shift.pause()
  m.setPosition(84)
  m.shift.update(ready({ oldest: 90, live: 200 }))
  assert.ok(m.log.includes('clear'))
  assert.match(m.log.at(-1)!, /^choices\+oldest Your paused point is no longer/)
  assert.equal(m.shift.viewing, false)
  assert.ok(!m.log.slice(m.log.indexOf('clear')).includes('play'))
})

test('LiveShift: revocation clears pictures while paused; Back during a pending open discards late success and failure', async () => {
  const m = machine(ready())
  m.responses.POST = () => snapshot(60)
  m.responses.GET = () => ready()
  const opening = m.shift.move(-60)
  await new Promise((r) => setTimeout(r, 0))
  m.pending.shift()!.resolve()
  await opening
  await m.shift.pause()
  m.shift.update({
    ...ready(),
    available: false,
    reason: 'restricted',
    message: 'Limited.',
    window: null,
  })
  assert.deepEqual(m.log.slice(-2), ['clear', 'choices Limited.'])
  // Late success after Back: nothing further happens.
  const late = machine(ready())
  late.responses.POST = () => snapshot(30)
  late.responses.GET = () => ready()
  const p = late.shift.move(-90)
  await new Promise((r) => setTimeout(r, 0))
  late.end()
  late.pending.shift()!.resolve()
  await p
  const after = late.log.length
  late.shift.update(ready({ oldest: 100, live: 300 }))
  await late.shift.resume()
  assert.equal(late.log.length, after, 'a replaced playback ignores updates and keys')
  // Late failure after Back: no message or choices.
  const failing = machine(ready())
  failing.responses.POST = () => snapshot(30)
  failing.responses.GET = () => ready()
  const q = failing.shift.move(-90)
  await new Promise((r) => setTimeout(r, 0))
  failing.end()
  failing.pending.shift()!.reject(new Error('The TV could not prepare this stream.'))
  await q
  assert.ok(!failing.log.some((l) => l.startsWith('message The TV') || l.startsWith('choices')))
  // A failed open while current clears and offers live explicitly.
  const broken = machine(ready())
  broken.responses.POST = () => snapshot(30)
  broken.responses.GET = () => ready()
  const r = broken.shift.move(-90)
  await new Promise((r) => setTimeout(r, 0))
  broken.pending.shift()!.reject(new Error('The TV could not prepare this stream.'))
  await r
  assert.equal(broken.shift.viewing, false)
  assert.match(broken.log.at(-1)!, /^choices The TV could not prepare this stream\. Return to live/)
  // Forward past the live edge returns to live and drops the snapshot.
  const forward = machine(ready())
  forward.responses.POST = () => snapshot(100)
  forward.responses.GET = () => ready()
  const s = forward.shift.move(-20)
  await new Promise((r) => setTimeout(r, 0))
  forward.pending.shift()!.resolve()
  await s
  forward.setPosition(100)
  await forward.shift.move(30)
  assert.deepEqual(forward.log.slice(-3), [
    'DELETE tv/timeshift/lease',
    'message Back to live.',
    'open live',
  ])
  // Unavailable channels keep the pause key out of the feature entirely.
  const off = machine({
    ...ready(),
    available: false,
    reason: 'off',
    message: 'Off.',
    window: null,
  })
  assert.equal(off.shift.active, false)
})

// ---------------------------------------------------------------------------
// TvApp with fake AVPlay against the real server and FFmpeg pipeline.

test('TvApp keeps expiry recovery across heartbeats until a successful explicit reopen', async (t) => {
  const win = new Window({ url: 'file:///lantern/index.html' })
  const previous = new Map(
    ['window', 'document'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  )
  win.document.body.innerHTML =
    '<main id="app"></main><div id="controls"></div><p id="message"></p><div id="captions"></div><div id="position"></div>'
  Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: win.document })
  t.after(async () => {
    await win.happyDOM.abort()
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  })
  const context = {
    closed: false,
    profile: 'fixture-profile',
    position: 0,
    shift: null as LiveShift | null,
  }
  type FixtureApp = {
    profile: { id: string }
    playing: typeof context
    native: { pause(): void; play(): void; close(): void }
    request: () => Promise<TvTimeshiftView>
    reopenNative: () => Promise<void>
    liveShift: (
      playing: typeof context,
      channel: { name: string },
      live: { id: string; streamUrl: string; timeshift: TvTimeshift },
    ) => void
  }
  const app = new TvApp('http://lantern.local') as unknown as FixtureApp
  app.profile = { id: context.profile }
  app.playing = context
  let clears = 0,
    failOpen = false
  app.native = {
    pause() {},
    play() {},
    close() {
      clears++
    },
  }
  app.request = async () => snapshot(10)
  app.reopenNative = async () => {
    if (failOpen) throw Error('Prepare refused.')
  }
  app.liveShift(
    context,
    { name: 'Fixture' },
    { id: 'lease', streamUrl: '/live', timeshift: ready() },
  )
  const shift = context.shift!
  await shift.pause()
  const labels = () => [...win.document.querySelectorAll('button')].map((b) => b.textContent)
  shift.update(ready({ oldest: 20, live: 80 }))
  assert.equal(clears, 1)
  assert.ok(labels().includes('Oldest available'))
  assert.match(win.document.body.textContent, /Your paused point is no longer/)
  shift.update(ready({ oldest: 22, live: 82 }))
  assert.ok(
    labels().includes('Oldest available'),
    'later available heartbeats keep recovery choices',
  )
  app.request = async () => snapshot(24, 22, 82)
  failOpen = true
  await shift.oldest()
  assert.ok(labels().includes('Return to live'), 'failed prepare keeps an explicit recovery action')
  failOpen = false
  await shift.oldest()
  assert.ok(
    !labels().includes('Oldest available'),
    'successful explicit reopen clears old recovery',
  )
  assert.doesNotMatch(win.document.body.textContent, /Your paused point is no longer/)
})

test('restriction invalidates a pending pause and late replies cannot unlock a newer recovery action', async (t) => {
  for (const outcome of ['success', 'failure'] as const)
    await t.test(outcome, async () => {
      const m = machine(ready())
      let resolvePause!: (view: TvTimeshiftView) => void, rejectPause!: (error: Error) => void
      m.responses.POST = () =>
        new Promise<TvTimeshiftView>((resolve, reject) => {
          resolvePause = resolve
          rejectPause = reject
        })
      const pause = m.shift.pause()
      m.shift.update({
        ...ready(),
        available: false,
        reason: 'restricted',
        message: 'Limited.',
        window: null,
      })
      assert.deepEqual(m.log.slice(-2), ['clear', 'choices Limited.'])
      assert.equal(m.shift.isPaused, false)
      assert.equal(m.shift.position, null)
      let releaseLive!: () => void
      m.responses.DELETE = () =>
        new Promise<void>((resolve) => {
          releaseLive = resolve
        })
      const live = m.shift.live()
      assert.equal(
        typeof releaseLive,
        'function',
        'recovery does not wait for the invalid old request',
      )
      if (outcome === 'success') resolvePause(snapshot(60))
      else rejectPause(Error('Old pause reply failed.'))
      await pause
      assert.equal(m.shift.position, null)
      assert.equal(m.shift.isPaused, false)
      assert.equal(m.views.length, 0)
      await m.shift.move(-30)
      assert.equal(m.log.at(-1), 'message Please wait…', 'the old finally must not unlock recovery')
      assert.ok(!m.log.some((line) => line.includes('Old pause reply failed.')))
      releaseLive()
      await live
      assert.equal(m.log.at(-1), 'open live')
      // A restricted heartbeat during ordinary live is not a reason to blank live video.
      const clearCount = m.log.filter((line) => line === 'clear').length
      m.shift.update({
        ...ready(),
        available: false,
        reason: 'restricted',
        message: 'Limited.',
        window: null,
      })
      assert.equal(m.log.filter((line) => line === 'clear').length, clearCount)
    })
})

async function app(t: TestContext) {
  const f = await tvFixture(t)
  f.store.options.iptvGuide = undefined
  f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
  f.store.options.iptvCacheBytes = 1024 * 1048576
  f.store.options.iptvTimeshiftMinutes = '1'
  f.state.root = '/raw.ts'
  f.state.raw = ramp
  await refreshTv(f.store, true)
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
    tracks: [
      { type: 'AUDIO', index: 1, extra_info: '{"language":"en","role":"main"}' },
      { type: 'AUDIO', index: 2, extra_info: '{"language":"pt"}' },
    ] as Track[],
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
  return { ...f, win, state, calls, wait, button, buttons, key, message, fetchMedia, tv, held }
}
const remote = { pause: 19, play: 415, toggle: 10252, rewind: 412, forward: 417, back: 10009 }

test(
  'Samsung remote: pause from live, resume at the held point, rewind and return to live over real snapshots; Back and revocation are guarded',
  { timeout: 150000 },
  async (t) => {
    const a = await app(t)
    a.button('Live TV')
    await a.wait(() => !!a.win.document.querySelector('.grid button'), 'channels')
    ;(a.win.document.querySelector('.grid button') as unknown as HTMLButtonElement).click()
    await a.wait(() => a.buttons().some((b) => b.textContent === 'Watch channel'), 'details')
    a.button('Watch channel')
    await a.wait(() => a.state.native === 'PLAYING', 'live playing')
    const liveUrl = a.state.opens[0]
    assert.ok(!liveUrl.includes('view='))
    // Choose Portuguese audio on live; it must survive every reopen.
    const audio = a.win.document.querySelector(
      'select[aria-label="Audio"]',
    ) as unknown as HTMLSelectElement
    audio.value = '2'
    audio.dispatchEvent(new a.win.Event('change') as unknown as Event)
    await a.wait(() => a.state.audio === 2 && !audio.disabled, 'audio chosen')
    // AVPlay would now fetch the live URL: that starts the shared native pipeline.
    assert.equal((await a.fetchMedia(liveUrl)).status, 200)
    // The remote buttons appear once the server reports a buffer (heartbeat, 10 s).
    await a.wait(
      () =>
        !(
          (
            a.buttons().find((b) => b.textContent === 'Back 30s')
              ?.parentElement as HTMLElement | null
          )?.hidden ?? true
        ),
      'buffer controls',
    )
    await a.wait(async () => {
      const s = liveManager(a.store).sessions.values().next().value!
      return (s.slot.transport?.timeshift?.bounds()?.live ?? 0) >= 16
    }, '16 s of buffer')
    // Pause from live: AVPlay pauses at once; the server holds a point 6 s behind.
    a.key(remote.pause)
    await a.wait(() => a.calls.includes('POST {"behind":6}') && a.held() != null, 'held point')
    assert.equal(a.state.native, 'PAUSED')
    assert.equal(a.state.opens.length, 1, 'no reopen while paused')
    // Resume opens the snapshot at the held point: seekTo before prepare.
    a.key(remote.play)
    await a.wait(
      () => a.state.opens.length === 2 && a.state.native === 'PLAYING',
      'snapshot playing',
    )
    const view = a.state.opens[1]
    assert.match(view, /view=[a-f0-9]{32}/)
    const held = JSON.parse(a.calls.find((c) => c.startsWith('POST {"at"'))!.slice(5)).at
    assert.equal(
      a.state.seeks.at(-1),
      held * 1000,
      'AVPlay seeks to the held clock (snapshot starts at 0)',
    )
    // The exact URL AVPlay got is a real VOD snapshot with decodable media.
    const master = await (await a.fetchMedia(view)).text()
    const variant = master.split('\n').find((l) => l.startsWith('/api/'))!
    const playlist = await (await a.fetchMedia(`http://lantern.local${variant}`)).text()
    assert.match(playlist, /#EXT-X-PLAYLIST-TYPE:VOD[\s\S]*#EXT-X-ENDLIST/)
    const segment = await a.fetchMedia(
      `http://lantern.local${playlist.split('\n').find((l) => l.startsWith('/api/'))}`,
    )
    assert.equal(segment.status, 200)
    const file = join(a.root, 'tizen-segment.ts')
    await writeFile(file, Buffer.from(await segment.arrayBuffer()))
    await run('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-f', 'null', '-'])
    // The reopened player starts on track 1; the saved choice is re-applied once.
    assert.equal(a.state.selections.at(-1), 'AUDIO:2')
    assert.equal(a.state.audio, 2)
    assert.equal(a.win.document.querySelectorAll('select[aria-label="Audio"]').length, 1)
    // Rewind within the snapshot is a player seek, not a reopen.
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
    // Double press while an operation is running is refused.
    a.key(remote.forward)
    a.key(remote.forward)
    await a.wait(() => a.message() === 'Please wait…' || a.state.opens.length >= 3, 'busy guard')
    await a.wait(
      () => a.calls.filter((c) => c === 'DELETE').length >= 1 || a.state.opens.length >= 3,
      'forward',
    )
    // Return to live explicitly.
    await a.wait(() => a.state.native === 'PLAYING', 'playing')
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
    // Back while a snapshot prepare is pending: the late success never plays.
    a.state.holdPrepare = true
    a.key(remote.pause)
    await a.wait(
      () => a.calls.filter((c) => c === 'POST {"behind":6}').length === 2 && a.held() != null,
      'second hold ' + JSON.stringify(a.calls),
    )
    a.key(remote.play)
    await a.wait(() => !!a.state.prepared, 'pending prepare')
    const opens = a.state.opens.length
    a.key(remote.back)
    await a.wait(() => !a.win.document.body.classList.contains('playing'), 'back')
    a.state.prepared!()
    await new Promise((r) => setTimeout(r, 100))
    assert.notEqual(a.state.native, 'PLAYING')
    assert.equal(a.state.opens.length, opens)
    await a.wait(() => liveManager(a.store).sessions.size === 0, 'lease released')
    a.state.holdPrepare = false
    a.state.prepared = null
    // A restriction while paused in a snapshot clears the picture at the next heartbeat.
    await a.wait(() => !!a.win.document.querySelector('.grid button'), 'channels again')
    ;(a.win.document.querySelector('.grid button') as unknown as HTMLButtonElement).click()
    await a.wait(() => a.buttons().some((b) => b.textContent === 'Watch channel'), 'details again')
    a.button('Watch channel')
    await a.wait(() => a.state.native === 'PLAYING', 'retuned')
    await a.fetchMedia(a.state.opens.at(-1)!)
    await a.wait(
      () =>
        !(
          (
            a.buttons().find((b) => b.textContent === 'Back 30s')
              ?.parentElement as HTMLElement | null
          )?.hidden ?? true
        ),
      'controls again',
    )
    await a.wait(async () => {
      const s = liveManager(a.store).sessions.values().next().value
      return (s?.slot.transport?.timeshift?.bounds()?.live ?? 0) >= 10
    }, 'buffer again')
    a.key(remote.rewind)
    await a.wait(() => (a.state.opens.at(-1) ?? '').includes('view='), 'rewound')
    a.key(remote.pause)
    await a.wait(() => a.state.native === 'PAUSED', 'paused in snapshot')
    a.store.run('UPDATE accounts SET age_limit=12 WHERE id=?', a.owner.accountId)
    await a.wait(() => a.state.native === 'NONE', 'cleared by heartbeat', 15000)
    assert.match(a.win.document.body.textContent!, /without content limits/)
    assert.ok(a.buttons().some((b) => b.textContent === 'Return to live'))
    assert.equal(liveManager(a.store).sessions.size, 1, 'the ordinary lease remains')
    // Leaving releases the lease while the server is still open.
    await a.tv.dispose()
    assert.equal(liveManager(a.store).sessions.size, 0)
  },
)
