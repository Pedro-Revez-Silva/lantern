/**
 * Samsung recording viewer lifetimes, end to end: the real TvApp, production
 * handleRequest, SQLite and a recording captured by the real DVR worker.
 * Only the network timing (held/tampered replies, the 15 s renewal timer),
 * AVPlay and the DOM are fakes. The fake AVPlay decodes nothing: picture,
 * PLAYING/PAUSED and prepare timing are fixture state. A captured fragment
 * fetched through the exact URL handed to AVPlay is decoded by FFmpeg.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { createHash } from 'node:crypto'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { TvApp } from '../clients/tizen/main.ts'
import type { AvPlay, Track } from '../clients/tizen/avplay.ts'
import type { KeyManager } from '../clients/tizen/credentials.ts'
import { handleRequest } from '../src/server/http.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import { digest, type Store } from '../src/server/store.ts'
import { capturedFixture, frameNumbers } from './helpers/dvr-edits.ts'
import {
  RECORDING_VIEWER_INVALID,
  RECORDING_VIEWER_LOST,
  RECORDING_VIEWER_UNSUPPORTED,
  trustedRecordingMaster,
} from '../src/lib/recording-viewers.ts'

type Sent = {
  method: string
  path: string
  search: string
  profile: string | null
  at: number
  status?: number
}
type Hold = (path: string, method: string) => Promise<void> | undefined
type Tamper = (path: string, method: string, body: unknown) => unknown

/** History/source tables a viewer lifetime must never write. Progress is checked separately. */
const HISTORY = [
  'dvr_recordings',
  'dvr_tracks',
  'dvr_fragments',
  'dvr_events',
  'titles',
  'episodes',
  'files',
  'progress',
  'viewing_sessions',
  'interests',
]

async function fixture(t: TestContext) {
  const f = await capturedFixture(t, { seconds: 8 })
  // A normal Viewer: not a manager and not allowed to record.
  f.store.run('UPDATE profiles SET can_record=0 WHERE id=?', f.child.id)
  f.store.run(
    'UPDATE profiles SET preferences=? WHERE id=?',
    JSON.stringify({
      audioLanguage: 'pt-PT',
      subtitleLanguage: 'pt-PT',
      recordingQualityCap: 480,
    }),
    f.child.id,
  )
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

  // Network timing: only the shared viewer helper's 15 s renewal is driven by the test.
  const beats = new Map<object, () => void>()
  globalThis.setInterval = ((fn: () => void, ms?: number, ...args: unknown[]) => {
    if (ms === 15000 && /src\/lib\/recording-viewers\.ts/.test(new Error().stack ?? '')) {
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
    audio: 1,
    text: -1,
    media: '',
    opens: [] as string[],
    seeks: [] as number[],
    cookie: '',
    plays: 0,
    prepare: null as null | ((done: () => void) => void),
    listener: {} as Parameters<AvPlay['setListener']>[0],
    tracks: [
      { type: 'AUDIO', index: 1, extra_info: '{"language":"en"}' },
      { type: 'AUDIO', index: 2, extra_info: '{"language":"pt-PT"}' },
      { type: 'TEXT', index: 5, extra_info: '{"track_lang":"pt-PT"}' },
    ] as Track[],
    hold: null as Hold | null,
    tamper: null as Tamper | null,
    sent: [] as Sent[],
  }
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.origin !== 'http://lantern.local') return saved.fetch(input, init)
    const method = init?.method ?? 'GET'
    const headers = new Headers(init?.headers)
    const sent: Sent = {
      method,
      path: url.pathname,
      search: url.search,
      profile: headers.get('X-Lantern-Profile'),
      at: Date.now(),
    }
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
      state.audio = 1
      state.text = -1
    },
    close: () => {
      state.native = 'NONE'
    },
    stop: () => {
      state.native = 'IDLE'
    },
    play: () => {
      state.plays++
      state.native = 'PLAYING'
    },
    pause: () => {
      state.native = 'PAUSED'
    },
    getState: () => state.native,
    getDuration: () => 8000,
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
      // Firmware may still report readiness after close; the player must ignore it.
      const ready = () => {
        state.native = 'READY'
        done()
      }
      if (state.prepare) state.prepare(ready)
      else ready()
    },
    seekTo: (ms) => {
      state.seeks.push(ms)
    },
    setSilentSubtitle: () => {},
    getTotalTrackInfo: () => state.tracks,
    getCurrentStreamInfo: () =>
      state.tracks.filter((track) =>
        track.type === 'AUDIO'
          ? track.index === state.audio
          : track.type === 'TEXT' && track.index === state.text,
      ),
    setSelectTrack: (type, index) => {
      if (type === 'AUDIO') state.audio = index
      else state.text = index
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
  const app = new TvApp('http://lantern.local')
  const doc = win.document
  const text = () => doc.body.textContent ?? ''
  const heading = () => doc.querySelector('h1')?.textContent ?? ''
  const wait = async (check: () => boolean, what = 'state') => {
    const deadline = Date.now() + 15000
    while (!check()) {
      if (Date.now() > deadline) assert.fail(`TV did not reach ${what}: ${text()}`)
      await new Promise((done) => setTimeout(done, 10))
    }
  }
  const find = (label: string | RegExp) =>
    Array.from(doc.querySelectorAll('button')).find((node) =>
      typeof label === 'string' ? node.textContent === label : label.test(node.textContent ?? ''),
    ) as unknown as HTMLButtonElement | undefined
  const button = (label: string | RegExp) => {
    const node = find(label)
    assert.ok(node, `Missing button: ${label} in ${text()}`)
    assert.equal(node.disabled, false, String(label))
    node.click()
  }
  const back = () => doc.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
  const choose = async (name: string) => {
    await wait(() => heading() === 'Who’s watching?', 'profile picker')
    button(name)
    await wait(() => heading() === 'Your library.' && !!find('Recordings'), 'library')
  }
  const title = recordingTitle(f)
  const details = async () => {
    button('Recordings')
    await wait(() => !!find(new RegExp(`^${title} · `)), 'recordings list')
    button(new RegExp(`^${title} · `))
    await wait(() => heading() === title && !!find(/^(Play|Resume) recording$/), 'details')
  }
  const playing = () => state.native === 'PLAYING' && doc.body.classList.contains('playing')
  const viewerCalls = () => state.sent.filter((s) => /\/viewer(\/|$)/.test(s.path))
  const opensOf = () => viewerCalls().filter((s) => s.method === 'POST' && /\/viewer$/.test(s.path))
  const heartbeatsOf = () => viewerCalls().filter((s) => /\/heartbeat$/.test(s.path))
  const closesOf = () => viewerCalls().filter((s) => s.method === 'DELETE')
  const mediaGets = () => state.sent.filter((s) => /\/(master\.m3u8|track|asset)/.test(s.path))
  const viewerOf = (url: string) => new URL(url, 'http://lantern.local').searchParams.get('viewer')
  /** Fetch a resource the way AVPlay would: the exact URL, the TV's device cookie, no profile header. */
  const media = (url: string) =>
    handleRequest(
      f.store,
      new Request(new URL(url, 'http://lantern.local'), { headers: { Cookie: state.cookie } }),
    )
  const history = () =>
    digest(
      JSON.stringify(HISTORY.map((name) => f.store.all(`SELECT * FROM ${name} ORDER BY rowid`))),
    )
  const progress = (profile = f.child.id) =>
    f.store.one(
      'SELECT position,completed FROM dvr_progress WHERE recording_id=? AND profile_id=?',
      f.recording,
      profile,
    ) as { position: number; completed: number } | undefined
  const archive = async () => {
    const out: string[] = []
    const walk = async (dir: string) => {
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) await walk(path)
        else
          out.push(
            `${path}:${createHash('sha256')
              .update(await readFile(path))
              .digest('hex')}`,
          )
      }
    }
    await walk(join(f.root, 'archive'))
    return out.sort()
  }
  return {
    ...f,
    win,
    state,
    beats,
    beat: () => [...beats.values()].forEach((fn) => fn()),
    app,
    text,
    heading,
    wait,
    find,
    button,
    back,
    choose,
    details,
    playing,
    viewerCalls,
    opensOf,
    heartbeatsOf,
    closesOf,
    mediaGets,
    viewerOf,
    media,
    history,
    progress,
    archive,
    async start(name = 'Child') {
      await app.start()
      await approvePairing(
        f.store,
        f.device,
        f.owner,
        f.store.one('SELECT code FROM tv_pairing')!.code,
        'public-guide-fixture',
      )
      await choose(name)
    },
    async dispose() {
      await app.dispose()
      await win.happyDOM.abort()
      for (const name of ['window', 'document'] as const) {
        if (saved[name]) Object.defineProperty(globalThis, name, saved[name]!)
        else Reflect.deleteProperty(globalThis, name)
      }
      globalThis.fetch = saved.fetch
      globalThis.setInterval = saved.setInterval
      globalThis.clearInterval = saved.clearInterval
    },
  }
}
// Structural: the derived fixture replaces `state` with the fake player's state.
const recordingTitle = (f: { store: Store; recording: string }) =>
  (f.store.one('SELECT title FROM dvr_recordings WHERE id=?', f.recording) as { title: string })
    .title
function gate() {
  let open!: () => void
  const promise = new Promise<void>((done) => {
    open = done
  })
  return { promise, open }
}

test('viewer loss writes no progress and cannot replace Back or newer recording playback', async (t) => {
  for (const restart of [false, true]) {
    const f = await fixture(t),
      save = gate()
    try {
      await f.start('Child')
      await f.details()
      f.button(/^(Play|Resume) recording$/)
      await f.wait(f.playing)
      const viewer = f.viewerOf(f.state.media)!
      let held = false
      f.state.hold = (path, method) => {
        if (!held && method === 'POST' && path === `/api/recordings/${f.recording}/progress`) {
          held = true
          return save.promise
        }
        return undefined
      }
      f.state.tamper = (path) =>
        path.endsWith('/heartbeat')
          ? Response.json({ error: 'Viewer unavailable.' }, { status: 410 })
          : undefined
      f.beat()
      await f.wait(() => f.closesOf().some((s) => s.path.endsWith(viewer)))
      // Known viewer loss writes no final progress save (src/lib/playback-progress.ts):
      // the loss path has no late save answer left to race Back or a newer playback.
      assert.equal(held, false, 'a known viewer loss writes no progress save')
      f.state.tamper = null
      f.back()
      await f.wait(() => f.heading() === recordingTitle(f))
      if (restart) {
        f.button(/^(Play|Resume) recording$/)
        await f.wait(f.playing)
      }
      save.open()
      await new Promise((done) => setTimeout(done, 300))
      if (restart) {
        assert.equal(f.playing(), true, 'old viewer-loss answer must not hide newer playback')
        assert.notEqual(f.heading(), 'Recording stopped')
        const beats = f.heartbeatsOf().length
        f.beat()
        await f.wait(
          () => f.heartbeatsOf().filter((s) => s.status !== undefined).length === beats + 1,
        )
        assert.equal(f.heartbeatsOf().at(-1)!.status, 200)
      } else {
        assert.equal(f.heading(), recordingTitle(f), 'Back must win over the late loss page')
        assert.equal(f.beats.size, 0)
      }
    } finally {
      save.open()
      f.state.hold = null
      await f.dispose()
    }
  }
})

test('Back during recording Retry refuses its late reload; staying retries normally', async (t) => {
  for (const back of [true, false]) {
    const f = await fixture(t),
      reload = gate()
    try {
      await f.start('Child')
      await f.details()
      f.button(/^(Play|Resume) recording$/)
      await f.wait(f.playing)
      f.state.tamper = (path) =>
        path.endsWith('/heartbeat')
          ? Response.json({ error: 'Viewer unavailable.' }, { status: 410 })
          : undefined
      f.beat()
      await f.wait(() => f.heading() === 'Recording stopped')
      f.state.tamper = null
      const opens = f.opensOf().length
      let held = false
      f.state.hold = (path, method) => {
        if (!held && method === 'GET' && path === `/api/recordings/${f.recording}`) {
          held = true
          return reload.promise
        }
        return undefined
      }
      f.button('Retry')
      await f.wait(() => held)
      if (back) {
        f.back()
        await f.wait(() => f.heading() === recordingTitle(f))
      }
      reload.open()
      await new Promise((done) => setTimeout(done, 300))
      if (back) {
        assert.equal(f.opensOf().length, opens, 'late Retry must not open another viewer')
        assert.equal(f.heading(), recordingTitle(f))
        assert.equal(f.beats.size, 0)
      } else {
        await f.wait(f.playing)
        assert.equal(f.opensOf().length, opens + 1)
      }
    } finally {
      reload.open()
      f.state.hold = null
      await f.dispose()
    }
  }
})

test('Samsung Viewer opens a checked viewer before media, renews while playing and paused, and closes on Back, ended and profile switch', async (t) => {
  const f = await fixture(t)
  try {
    const sourceBefore = await f.archive()
    const historyBefore = f.history()
    // An earlier saved position to resume from.
    f.store.run(
      'INSERT INTO dvr_progress VALUES (?,?,?,?,?,?)',
      f.recording,
      f.child.id,
      3,
      8,
      0,
      Date.now(),
    )
    await f.start('Child')
    await f.details()
    assert.ok(f.find('Resume recording'))
    f.button('Resume recording')
    await f.wait(f.playing, 'playing')

    // The viewer started before any media request, with the captured Viewer profile.
    const [open] = f.opensOf()
    assert.ok(open, 'a viewer was started')
    assert.equal(open.profile, f.child.id)
    assert.equal(open.search, '', 'viewer routes take no query')
    const firstMedia = f.mediaGets()[0]
    assert.ok(
      firstMedia.at >= open.at && f.state.sent.indexOf(firstMedia) > f.state.sent.indexOf(open),
    )
    const viewer = f.viewerOf(f.state.media)!
    assert.match(viewer, /^[a-f0-9]{32}$/)
    // The exact trusted URL plus the saved recording cap, the cap preflight used the same viewer.
    assert.equal(
      f.state.media,
      `http://lantern.local${trustedRecordingMaster(f.recording, f.child.id, viewer)}&cap=480`,
    )
    assert.equal(f.state.opens.length, 1)
    assert.equal(firstMedia.search, new URL(f.state.media).search, 'cap preflight used the viewer')
    assert.equal(f.mediaGets().length, 1, 'only the cap preflight; AVPlay is the fake')
    // Resume position and track preferences are preserved.
    assert.deepEqual(f.state.seeks, [3000])
    assert.equal(f.state.audio, 2)
    assert.equal(f.state.text, 5)

    // The URL AVPlay received works through the real server and serves decodable captured media.
    const master = await (await f.media(f.state.media)).text()
    const track = master.split('\n').find((line) => line.startsWith('/api/'))!
    assert.equal(f.viewerOf(track), viewer)
    assert.equal(new URL(track, 'http://x').searchParams.get('cap'), '480')
    const list = await (await f.media(track)).text()
    const fragment = list.split('\n').find((line) => line.startsWith('/api/'))!
    assert.equal(f.viewerOf(fragment), viewer)
    const bytes = Buffer.from(await (await f.media(fragment)).arrayBuffer())
    const file = join(f.root, 'tizen-viewer-fragment.ts')
    await writeFile(file, bytes)
    const frames = await frameNumbers(file)
    assert.ok(frames.length >= 24, `decoded ${frames.length} frames`)
    assert.deepEqual(
      frames,
      Array.from({ length: frames.length }, (_, i) => i),
      'consecutive captured frames from the first',
    )

    // Renewal while playing and paused; a heartbeat writes no history or progress.
    assert.equal(f.beats.size, 1)
    const progressBefore = f.progress()
    const historyMid = f.history()
    const answered = (n: number) => () =>
      f.heartbeatsOf().filter((s) => s.status === 200).length === n
    f.beat()
    await f.wait(answered(1), 'renewal while playing')
    await new Promise((done) => setTimeout(done, 10))
    f.state.native = 'PAUSED'
    f.beat()
    await f.wait(answered(2), 'renewal while paused')
    await new Promise((done) => setTimeout(done, 30))
    assert.equal(f.history(), historyMid)
    assert.deepEqual(f.progress(), progressBefore)
    assert.ok(f.heartbeatsOf().every((s) => s.profile === f.child.id && s.search === ''))
    assert.ok(f.heartbeatsOf().every((s) => s.path.endsWith(`/viewer/${viewer}/heartbeat`)))
    // No overlapping renewal while one is in flight.
    const slow = gate()
    f.state.hold = (path) => (path.endsWith('/heartbeat') ? slow.promise : undefined)
    f.beat()
    f.beat()
    f.beat()
    await new Promise((done) => setTimeout(done, 30))
    assert.equal(f.heartbeatsOf().length, 3)
    slow.open()
    f.state.hold = null
    await f.wait(answered(3), 'held renewal answered')
    await new Promise((done) => setTimeout(done, 30))
    assert.equal(f.text().includes('Recording stopped'), false)
    f.state.native = 'PLAYING'

    // Back: local teardown, then one close with the original profile. The viewer is gone.
    f.back()
    await f.wait(() => !f.playing(), 'stopped')
    await f.wait(() => f.closesOf().length === 1, 'close')
    assert.equal(f.state.native, 'NONE')
    assert.equal(f.closesOf()[0].profile, f.child.id)
    assert.equal(f.closesOf()[0].path, `/api/recordings/${f.recording}/viewer/${viewer}`)
    assert.equal(f.beats.size, 0, 'renewal stopped')
    await f.wait(() => f.heading() === recordingTitle(f), 'details after Back')
    assert.equal((await f.media(f.state.media)).status, 410, 'a closed viewer never falls back')

    // Reopen gets a fresh viewer.
    f.button(/^(Play|Resume) recording$/)
    await f.wait(f.playing, 'reopened')
    assert.equal(f.opensOf().length, 2)
    const second = f.viewerOf(f.state.media)!
    assert.notEqual(second, viewer)
    assert.equal(f.beats.size, 1, 'one renewal for one playback')

    // Ended: progress completes, the viewer closes, explicit Play again opens a new one.
    const duration = (
      f.store.one(
        'SELECT MAX(s) s FROM (SELECT SUM(f.duration) s FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=? GROUP BY f.track_id)',
        f.recording,
      ) as { s: number }
    ).s
    f.state.listener.oncurrentplaytime?.(duration * 1000)
    f.state.listener.onstreamcompleted?.()
    await f.wait(() => f.closesOf().length === 2, 'close on ended')
    assert.equal(f.closesOf()[1].path.endsWith(second), true)
    assert.equal(f.beats.size, 0)
    await f.wait(() => !!f.find('Play again'), 'finished')
    assert.equal(f.progress()!.completed, 1)
    f.button('Play again')
    await f.wait(() => f.opensOf().length === 3 && f.playing(), 'play again')
    const third = f.viewerOf(f.state.media)!
    assert.notEqual(third, second)

    // Actual profile switch while a renewal is slow: the reply changes nothing, cleanup
    // keeps the original profile and nothing for that viewer is sent under the new one.
    const late = gate()
    f.state.hold = (path) => (path.endsWith('/heartbeat') ? late.promise : undefined)
    f.beat()
    await f.wait(() => f.heartbeatsOf().length === 4)
    f.back()
    await f.wait(() => f.closesOf().length === 3 && f.heading() === recordingTitle(f))
    f.back()
    await f.wait(() => f.heading() === 'Your recordings.')
    f.back()
    await f.wait(() => f.heading() === 'Your library.')
    f.button('Switch profile · Child')
    await f.choose('Guide admin')
    late.open()
    f.state.hold = null
    await new Promise((done) => setTimeout(done, 50))
    assert.equal(f.heading(), 'Your library.')
    assert.ok(
      f.viewerCalls().every((s) => s.profile === f.child.id),
      'no viewer call under another profile',
    )
    assert.equal(f.beats.size, 0)
    const closed = new Set(f.closesOf().map((s) => s.path.split('/').at(-1)))
    assert.deepEqual([...closed].sort(), [viewer, second, third].sort())

    // Source media and history are unchanged; only the explicit progress rows moved.
    assert.deepEqual(await f.archive(), sourceBefore)
    assert.equal(f.history(), historyBefore)
    assert.equal(f.progress(f.owner.id), undefined)
  } finally {
    await f.dispose()
  }
})

test('Samsung refusals, malformed receipts, older servers and late replies stop with explicit Retry and never open untracked media', async (t) => {
  const f = await fixture(t)
  try {
    await f.start('Child')
    const tryPlay = async () => {
      await f.details()
      f.button(/^(Play|Resume) recording$/)
    }
    const stopped = async (message: string) => {
      await f.wait(() => f.heading() === 'Recording stopped', 'stopped page')
      assert.match(f.text(), new RegExp(message.replace(/[.?()]/g, '\\$&')))
      assert.equal(f.win.document.activeElement?.textContent, 'Retry', 'remote focus on Retry')
      assert.ok(f.find('Back to recording'))
      assert.equal(f.state.native, 'NONE')
    }

    // A refused start: no media request and no AVPlay open.
    f.state.tamper = (path, method) =>
      method === 'POST' && path.endsWith('/viewer')
        ? Response.json(
            { error: 'Close another recording player before opening this one.' },
            { status: 429 },
          )
        : undefined
    await tryPlay()
    await stopped('Close another recording player before opening this one.')
    assert.equal(f.mediaGets().length, 0)
    assert.equal(f.state.opens.length, 0)
    // No automatic retry.
    await new Promise((done) => setTimeout(done, 100))
    assert.equal(f.opensOf().length, 1)

    // Malformed or substituted receipts are refused and the issued grant is closed.
    const substitutions: [string, (r: Record<string, unknown>) => Record<string, unknown>][] = [
      ['recording', (r) => ({ ...r, recordingId: 'f'.repeat(32) })],
      ['profile', (r) => ({ ...r, profileId: f.owner.id })],
      ['foreign URL', (r) => ({ ...r, masterUrl: `https://elsewhere.test${r.masterUrl}` })],
      [
        'other viewer URL',
        (r) => ({
          ...r,
          masterUrl: String(r.masterUrl).replace(/viewer=[a-f0-9]+/, `viewer=${'a'.repeat(32)}`),
        }),
      ],
      [
        'dropped viewer',
        (r) => ({ ...r, masterUrl: String(r.masterUrl).replace(/&viewer=[a-f0-9]+/, '') }),
      ],
      ['heartbeat', (r) => ({ ...r, heartbeatSeconds: 60 })],
      ['protocol', (r) => ({ ...r, protocol: 2 })],
      ['expiry', (r) => ({ ...r, expiresAt: 'soon' })],
    ]
    for (const [name, change] of substitutions) {
      const issued: string[] = []
      f.state.tamper = (path, method, body) => {
        if (method !== 'POST' || !path.endsWith('/viewer')) return undefined
        issued.push((body as { id: string }).id)
        return change(body as Record<string, unknown>)
      }
      const closes = f.closesOf().length
      f.button('Back to recording')
      await f.wait(() => f.heading() === recordingTitle(f))
      f.button(/^(Play|Resume) recording$/)
      await stopped(RECORDING_VIEWER_INVALID)
      assert.equal(f.mediaGets().length, 0, name)
      assert.equal(f.state.opens.length, 0, name)
      await f.wait(() => f.closesOf().length === closes + 1, `close ${name}`)
      assert.equal(f.closesOf().at(-1)!.path.split('/').at(-1), issued[0], name)
      assert.equal(f.closesOf().at(-1)!.profile, f.child.id, name)
    }
    f.state.tamper = null

    // A refused renewal stops and clears the picture, keeps the position, and waits for Retry.
    f.button('Retry')
    await f.wait(f.playing, 'retry plays')
    const first = f.viewerOf(f.state.media)!
    f.state.listener.oncurrentplaytime?.(4000)
    f.state.tamper = (path) =>
      path.endsWith('/heartbeat')
        ? Response.json(
            { error: 'This recording viewer expired. Open the recording again.' },
            { status: 410 },
          )
        : undefined
    f.beat()
    await f.wait(() => f.closesOf().some((s) => s.path.endsWith(first)), 'close after loss')
    await stopped(RECORDING_VIEWER_LOST)
    assert.equal(f.beats.size, 0)
    f.state.tamper = null
    const opens = f.opensOf().length
    await new Promise((done) => setTimeout(done, 100))
    assert.equal(f.opensOf().length, opens, 'no automatic restart')
    f.state.seeks = []
    f.button('Retry')
    await f.wait(f.playing, 'explicit retry')
    assert.equal(f.opensOf().length, opens + 1)
    assert.notEqual(f.viewerOf(f.state.media), first)
    assert.deepEqual(f.state.seeks, [4000], 'resumes where it stopped')
    assert.match(f.state.media, /&cap=480$/, 'the cap is kept on Retry')

    // A slow start overtaken by Back: the late grant is closed and never opened.
    f.back()
    await f.wait(() => f.heading() === recordingTitle(f))
    const slow = gate()
    f.state.hold = (path, method) =>
      method === 'POST' && path.endsWith('/viewer') ? slow.promise : undefined
    const openedBefore = f.state.opens.length,
      closesBefore = f.closesOf().length
    f.button(/^(Play|Resume) recording$/)
    await f.wait(() => f.heading() === 'Opening recording…')
    f.back()
    await f.wait(() => f.heading() === recordingTitle(f))
    slow.open()
    f.state.hold = null
    await f.wait(() => f.closesOf().length === closesBefore + 1, 'late grant closed')
    await new Promise((done) => setTimeout(done, 50))
    assert.equal(f.state.opens.length, openedBefore, 'late grant never opened media')
    assert.equal(f.heading(), recordingTitle(f))
    assert.equal(f.beats.size, 0)

    // A native prepare that completes after Back never starts playback.
    let ready: (() => void) | null = null
    f.state.prepare = (done) => {
      ready = done
    }
    const plays = f.state.plays
    f.button(/^(Play|Resume) recording$/)
    await f.wait(() => ready !== null, 'preparing')
    const preparing = f.viewerOf(f.state.media)!
    f.back()
    await f.wait(
      () => f.closesOf().some((s) => s.path.endsWith(preparing)),
      'close while preparing',
    )
    ;(ready as unknown as () => void)()
    await new Promise((done) => setTimeout(done, 50))
    assert.equal(f.state.plays, plays, 'never started')
    assert.notEqual(f.state.native, 'PLAYING')
    f.state.prepare = null
    await f.wait(() => f.heading() === recordingTitle(f))

    // An older server without the advertisement keeps the previous untracked path.
    const viewersBefore = f.viewerCalls().length
    f.state.tamper = (path, method, body) => {
      if (method === 'GET' && /^\/api\/recordings\/[^/]+$/.test(path)) {
        const { viewerProtocol: _, ...older } = body as Record<string, unknown>
        return older
      }
      return undefined
    }
    f.button(/^(Play|Resume) recording$/)
    await f.wait(f.playing, 'legacy playback')
    assert.equal(
      f.state.media,
      `http://lantern.local/api/recordings/${f.recording}/master.m3u8?profile=${f.child.id}&cap=480`,
    )
    assert.equal(f.viewerCalls().length, viewersBefore, 'no viewer was negotiated')
    assert.equal(f.beats.size, 0)
    assert.doesNotMatch(f.text(), /viewer/i)
    f.back()
    await f.wait(() => f.heading() === recordingTitle(f))

    // Only an omitted advertisement is legacy; explicit null must not downgrade.
    for (const advertised of [2, null]) {
      f.state.tamper = (path, method, body) =>
        method === 'GET' && /^\/api\/recordings\/[^/]+$/.test(path)
          ? { ...(body as object), viewerProtocol: advertised }
          : undefined
      const opened: number = f.state.opens.length
      f.button(/^(Play|Resume) recording$/)
      await f.wait(() => f.heading() === 'Recording stopped' || f.state.opens.length > opened)
      assert.equal(f.heading(), 'Recording stopped')
      assert.match(f.text(), new RegExp(RECORDING_VIEWER_UNSUPPORTED.slice(0, 40)))
      assert.equal(f.find('Retry'), undefined, 'no Retry for an unsupported protocol')
      assert.equal(f.state.opens.length, opened)
      assert.equal(f.viewerCalls().length, viewersBefore)
      if (advertised === 2) {
        f.button('Back to recording')
        await f.wait(() => f.heading() === recordingTitle(f))
      }
    }
    f.state.tamper = null

    // Uncapped (no preflight to fall back on): a slow start overtaken by Back is closed, not opened.
    f.button('Back to recording')
    await f.wait(() => f.heading() === recordingTitle(f))
    f.back()
    await f.wait(() => f.heading() === 'Your recordings.')
    f.back()
    await f.wait(() => f.heading() === 'Your library.')
    f.button('Playback settings')
    await f.wait(() => !!f.win.document.querySelector('select[aria-label="Recording quality"]'))
    const quality = f.win.document.querySelector(
      'select[aria-label="Recording quality"]',
    ) as unknown as HTMLSelectElement
    quality.value = ''
    quality.dispatchEvent(new f.win.Event('change') as unknown as Event)
    f.button('Save playback settings')
    await f.wait(() => /Playback settings saved/.test(f.text()), 'settings saved')
    f.button('Library')
    await f.wait(() => f.heading() === 'Your library.')
    await f.details()
    const uncapped = gate()
    f.state.hold = (path, method) =>
      method === 'POST' && path.endsWith('/viewer') ? uncapped.promise : undefined
    const opensUncapped = f.state.opens.length,
      closesUncapped = f.closesOf().length
    f.button(/^(Play|Resume) recording$/)
    await f.wait(() => f.heading() === 'Opening recording…')
    f.back()
    await f.wait(() => f.heading() === recordingTitle(f))
    uncapped.open()
    f.state.hold = null
    await f.wait(() => f.closesOf().length === closesUncapped + 1, 'uncapped late grant closed')
    await new Promise((done) => setTimeout(done, 50))
    assert.equal(f.state.opens.length, opensUncapped, 'uncapped late grant never opened media')
    assert.equal(f.beats.size, 0)
    // The same uncapped path plays normally with the trusted URL and no cap.
    f.button(/^(Play|Resume) recording$/)
    await f.wait(f.playing, 'uncapped playback')
    assert.equal(
      f.state.media,
      `http://lantern.local${trustedRecordingMaster(f.recording, f.child.id, f.viewerOf(f.state.media)!)}`,
    )
  } finally {
    await f.dispose()
  }
})
