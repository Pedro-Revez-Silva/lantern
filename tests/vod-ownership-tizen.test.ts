/**
 * Samsung VOD source ownership (docs/playback-ownership.md) with the packaged
 * TvApp against the production handler and SQLite, as a normal Viewer. Fakes:
 * AVPlay (it fetches the exact master it is given and decodes nothing), held
 * or tampered replies and the 15 s renewal timer. The exact segment AVPlay's
 * URL serves is decoded with FFmpeg; this is not firmware or AVPlay acceptance.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { rmSync } from 'node:fs'
import { TvApp } from '../clients/tizen/main.ts'
import type { AvPlay } from '../clients/tizen/avplay.ts'
import type { KeyManager } from '../clients/tizen/credentials.ts'
import { Store, id, digest } from '../src/server/store.ts'
import { createAccount, attachAccount, selectProfile, active } from '../src/server/domain.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import { saveVersionProgress } from '../src/server/media-versions.ts'
import { vodOwnershipState } from '../src/server/vod-ownership.ts'
import { versionedHandler } from './helpers/media-versions.ts'
import { frames, pgsVideo } from './helpers/pgs-fixture.ts'
import {
  VOD_OWNERSHIP_INVALID,
  VOD_OWNERSHIP_LOST,
  VOD_OWNERSHIP_UNSUPPORTED,
} from '../src/lib/vod-ownership.ts'

type Sent = {
  path: string
  method: string
  profile: string | null
  body: string | null
  at: number
}
type Tamper = (path: string, body: Record<string, unknown>) => Record<string, unknown> | number

let source: Promise<string> | undefined
async function setup() {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await mkdtemp(resolve('.data/test-tmp/vod-ownership-tizen-'))
  source ??= (async () => {
    const dir = await mkdtemp(resolve('.data/test-tmp/vod-ownership-tizen-source-'))
    process.once('exit', () => {
      rmSync(dir, { recursive: true, force: true })
    })
    return pgsVideo(join(dir, 'film.mkv'), { seconds: 16, offset: 0 })
  })()
  await mkdir(join(root, 'media', 'film'), { recursive: true })
  const path = join(root, 'media', 'film', 'film.mkv')
  await copyFile(await source, path)
  const store = new Store(':memory:', {
    mediaRoot: join(root, 'media'),
    playbackCacheRoot: join(root, 'cache'),
  })
  const win = new Window({ url: 'file:///lantern/index.html' })
  const saved = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    fetch: globalThis.fetch,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  }
  await createAccount(store, 'vod-tv-admin', 'public-vod-tv-admin', 'Administrator')
  const password = 'public-vod-tv-fixture',
    account = await createAccount(store, 'vod-tv', password, 'Household')
  const viewer = store.one('SELECT id FROM profiles WHERE account_id=?', account)!.id as string
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  await selectProfile(store, device, viewer)
  store.run("INSERT INTO titles (id,name,age_rating,year) VALUES ('film','Owned film',12,2026)")
  store.run(
    "INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES ('film-file','film',?,'video/x-matroska',16,'360p')",
    path,
  )
  saveVersionProgress(store, active(store, device), 'film', {
    itemId: 'film',
    fileId: 'film-file',
    position: 9,
    duration: 16,
    completed: false,
  })
  win.document.body.innerHTML =
    '<main id="app"></main><div id="controls"></div><p id="message"></p><div id="captions"></div><div id="position"></div>'
  Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: win.document })

  // Only the shared ownership helper's 15 s renewal is driven by the test.
  const beats = new Map<object, () => void>()
  globalThis.setInterval = ((fn: () => void, ms?: number, ...args: unknown[]) => {
    if (ms === 15000 && /src\/lib\/vod-ownership\.ts/.test(new Error().stack ?? '')) {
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

  const handle = versionedHandler(store)
  const state = {
    sent: [] as Sent[],
    answered: [] as string[],
    tamper: null as Tamper | null,
    hold: null as ((path: string) => Promise<void> | undefined) | null,
    clock: 0,
    /** The server-confirmed duration of the last tracked session. */
    duration: 0,
  }
  const tick = () => ++state.clock
  globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers)
    headers.set('Origin', 'null')
    const url = new URL(String(input))
    state.sent.push({
      path: url.pathname,
      method: init?.method ?? 'GET',
      profile: headers.get('X-Lantern-Profile'),
      body: typeof init?.body === 'string' ? init.body : null,
      at: tick(),
    })
    const response = await handle(new Request(String(input), { ...init, headers }))
    await state.hold?.(url.pathname)
    state.answered.push(url.pathname)
    if (url.pathname.endsWith('/ownership') && response.ok)
      state.duration = (await response.clone().json()).duration
    if (state.tamper && response.headers.get('content-type')?.includes('json')) {
      const result = state.tamper(url.pathname, await response.json())
      if (typeof result === 'number')
        return Response.json({ error: 'Tampered refusal.' }, { status: result })
      return Response.json(result, { status: response.status })
    }
    return response
  }
  let nativeState = 'NONE',
    time = 0,
    media = '',
    cookie = ''
  const opens: { url: string; at: number; answered: string[] }[] = [],
    closes: number[] = []
  let listener: Parameters<AvPlay['setListener']>[0] = {}
  const native: AvPlay = {
    open: (url) => {
      media = url
      opens.push({ url, at: tick(), answered: [...state.answered] })
      nativeState = 'IDLE'
    },
    close: () => {
      closes.push(tick())
      nativeState = 'NONE'
    },
    stop: () => {
      nativeState = 'IDLE'
    },
    pause: () => {
      nativeState = 'PAUSED'
    },
    play: () => {
      nativeState = 'PLAYING'
    },
    getState: () => nativeState,
    getDuration: () => 16000,
    getCurrentTime: () => time,
    setDisplayRect: () => {},
    setDisplayMethod: () => {},
    setStreamingProperty: (name, value) => {
      if (name === 'COOKIE') cookie = value
    },
    setListener: (value) => {
      listener = value
    },
    prepareAsync: (success, failure) => {
      void handle(new Request(media, { headers: { Cookie: cookie } }))
        .then(async (response) => {
          if (!response.ok || !(await response.text()).startsWith('#EXTM3U')) {
            failure('media authentication failed')
            return
          }
          nativeState = 'READY'
          success()
        })
        .catch(failure)
    },
    seekTo: (ms) => {
      time = ms
    },
    setSilentSubtitle: () => {},
    getTotalTrackInfo: () => [],
    getCurrentStreamInfo: () => [],
    setSelectTrack: () => {},
  }
  ;(win as unknown as globalThis.Window).webapis = { avplay: native }
  const secrets = new Map<string, string>()
  const keymanager: KeyManager = {
    getData: ({ name }) => {
      if (!secrets.has(name)) throw { name: 'NotFoundError' }
      return secrets.get(name)!
    },
    removeData: ({ name }) => {
      if (!secrets.delete(name)) throw { name: 'NotFoundError' }
    },
    saveData: (name, value, _password, done) => {
      secrets.set(name, value)
      done()
    },
  }
  ;(win as unknown as globalThis.Window).tizen = { keymanager }
  const text = () => win.document.body.textContent ?? ''
  const wait = async (check: () => boolean, what = '') => {
    const end = Date.now() + 20000
    while (!check()) {
      if (Date.now() > end) assert.fail(`TV view did not reach ${what}: ${text()}`)
      await new Promise((r) => setTimeout(r, 20))
    }
  }
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const buttons = () =>
    Array.from(win.document.querySelectorAll('button')) as unknown as HTMLButtonElement[]
  const button = (label: string) => {
    const value = buttons().find((el) => el.textContent === label)
    assert.ok(value, `Missing button: ${label} in ${buttons().map((b) => b.textContent)}`)
    value.click()
  }
  const of = (suffix: string) =>
    state.sent.filter((s) => s.method === 'POST' && s.path.endsWith(suffix))
  const starts = () => of('/playback').filter((s) => s.path.startsWith('/api/media-versions/'))
  const progress = () =>
    store.one(
      "SELECT position FROM media_version_progress WHERE profile_id=? AND file_id='film-file'",
      viewer,
    )?.position as number | undefined
  const playing = () => nativeState === 'PLAYING' || nativeState === 'READY'
  const at = (seconds: number) => {
    time = seconds * 1000
    listener.oncurrentplaytime?.(time)
  }
  const beat = async () => {
    for (const fn of [...beats.values()]) fn()
    await pause(60)
  }
  /** Decodes the chunk AVPlay would load at `seconds` from the exact URL it was given. */
  const decodeOpened = async (seconds: number) => {
    const auth = { headers: { Cookie: cookie } }
    const master = await (await handle(new Request(media, auth))).text()
    const level = new URL(
      master.split('\n').find((l) => l.startsWith('level/'))!,
      media,
    )
    const playlist = await (await handle(new Request(level, auth))).text()
    const index = Math.floor(seconds / 8)
    const entry = playlist.split('\n').filter((l) => l.includes('segment/'))[index]
    const response = await handle(new Request(new URL(entry, level), auth))
    assert.equal(response.status, 200)
    const height = Number(/segment\/(\d+)\//.exec(entry)![1])
    const geometry = { 144: [256, 144], 240: [426, 240], 360: [640, 360] }[height]!
    return (
      await frames(Buffer.from(await response.arrayBuffer()), geometry[0], geometry[1], [
        Math.round((seconds - index * 8) * 24),
      ])
    ).length
  }
  const app = new TvApp('http://lantern.local')
  let disposed = false
  const open = async () => {
    await app.start()
    const pair = store.one('SELECT code FROM tv_pairing')!
    // The household owner pairs the TV; playback then runs as a normal Viewer
    // (no manager rights, an age limit and no requests).
    await approvePairing(store, device, active(store, device), pair.code, password)
    store.run('UPDATE profiles SET is_manager=0,age_limit=16,can_request=0 WHERE id=?', viewer)
    await wait(() => win.document.querySelector('h1')?.textContent === 'Who’s watching?', 'picker')
    button('Household')
    await wait(() => !!win.document.querySelector('.card'), 'library')
    Array.from(win.document.querySelectorAll('button'))
      .find((el) => el.classList.contains('card') && el.textContent?.includes('Owned film'))!
      .click()
    await wait(() => buttons().some((b) => b.textContent === 'Resume'), 'details')
  }
  const dispose = async () => {
    if (disposed) return
    disposed = true
    await app.dispose()
  }
  const cleanup = async () => {
    await dispose()
    store.close()
    await win.happyDOM.abort()
    for (const name of ['window', 'document'] as const) {
      if (saved[name]) Object.defineProperty(globalThis, name, saved[name]!)
      else Reflect.deleteProperty(globalThis, name)
    }
    globalThis.fetch = saved.fetch
    globalThis.setInterval = saved.setInterval
    globalThis.clearInterval = saved.clearInterval
    await rm(root, { recursive: true, force: true })
  }
  return {
    viewer,
    store,
    state,
    beats,
    opens,
    closes,
    text,
    wait,
    pause,
    buttons,
    button,
    of,
    starts,
    progress,
    playing,
    at,
    beat,
    decodeOpened,
    native: () => nativeState,
    end: () => listener.onstreamcompleted?.(),
    open,
    dispose,
    cleanup,
  }
}

test('Samsung: ownership is confirmed before AVPlay opens, renews while paused, and closes after teardown', async () => {
  const t = await setup()
  try {
    await t.open()
    t.button('Resume')
    await t.wait(t.playing, 'playing')
    assert.equal(t.opens.length, 1)
    const session = /playback\/([a-f0-9]{32})\//.exec(t.opens[0].url)![1]
    assert.ok(
      t.opens[0].answered.includes(`/api/playback/${session}/ownership`),
      'AVPlay received no URL before the ownership answer',
    )
    const [own] = t.of('/ownership')
    assert.deepEqual([own.body, own.profile], ['{}', t.viewer])
    assert.equal(vodOwnershipState(t.store).tracked, 1)
    assert.ok((await t.decodeOpened(9)) > 0, 'the exact URL serves decodable frames')
    // The on-screen play/pause control (its action runs asynchronously).
    assert.equal(t.native(), 'PLAYING')
    t.button('Play / pause')
    await t.wait(() => t.native() === 'PAUSED', 'paused')
    const before = t.progress()
    await t.beat()
    await t.beat()
    const beats = t.of('/heartbeat')
    assert.equal(beats.length, 2)
    assert.ok(beats.every((b) => b.profile === t.viewer && b.body === '{}'))
    assert.equal(t.progress(), before, 'a heartbeat is not a progress save')
    t.button('Back')
    await t.wait(() => t.of('/stop').length === 1, 'stop after Back')
    const [stop] = t.of('/stop')
    assert.equal(stop.profile, t.viewer)
    assert.ok(stop.at > t.closes.at(-1)!, 'the stop follows local AVPlay teardown')
    assert.equal(t.beats.size, 0, 'renewal ended with the player')
    await t.wait(() => vodOwnershipState(t.store).owners === 0, 'server release')
  } finally {
    await t.cleanup()
  }
})

test('Samsung: a refused renewal stops and clears once; Retry reopens at the verified position; ended closes', async () => {
  const t = await setup()
  try {
    await t.open()
    t.button('Resume')
    await t.wait(t.playing, 'playing')
    t.at(12)
    const savedBefore = t.progress(),
      savesBefore = t.of('/progress').length
    t.state.tamper = (path, body) => (path.endsWith('/heartbeat') ? 410 : body)
    await t.beat()
    await t.wait(() => t.text().includes(VOD_OWNERSHIP_LOST), 'loss page')
    assert.equal(t.native(), 'NONE', 'the picture is cleared')
    assert.equal(t.of('/stop').length, 1)
    // Known ownership loss writes no final progress save (src/lib/playback-progress.ts);
    // the verified position is kept on this TV for Retry (asserted below).
    assert.equal(t.of('/progress').length, savesBefore, 'loss writes no progress save')
    assert.equal(t.progress(), savedBefore)
    const opened = t.opens.length,
      started = t.starts().length
    await t.beat()
    await t.pause(100)
    assert.equal(t.of('/heartbeat').length, 1, 'no automatic write retry')
    assert.deepEqual([t.opens.length, t.starts().length], [opened, started], 'nothing reopens')
    t.state.tamper = null
    t.button('Retry')
    await t.wait(() => t.opens.length === opened + 1 && t.playing(), 'retried')
    const retried = JSON.parse(t.starts().at(-1)!.body!)
    assert.ok(Math.abs(retried.startTime - 12) < 0.5, 'Retry keeps the verified position')
    assert.equal(t.of('/ownership').length, 2)
    // Completion closes the attempt's lease and stops the session.
    t.at(t.state.duration)
    t.end()
    await t.wait(() => t.of('/stop').length === 2, 'stop at the end')
    assert.equal(t.beats.size, 0)
    await t.wait(() => vodOwnershipState(t.store).owners === 0, 'server release')
  } finally {
    await t.cleanup()
  }
})

test('Samsung: null, unknown or forged ownership never opens AVPlay; an older server keeps the legacy path', async () => {
  for (const [label, tamper, message] of [
    [
      'null offer',
      (path: string, body: Record<string, unknown>) =>
        path.endsWith('/playback') ? { ...body, mediaOwnership: null } : body,
      VOD_OWNERSHIP_UNSUPPORTED,
    ],
    [
      'unknown protocol',
      (path: string, body: Record<string, unknown>) =>
        path.endsWith('/playback')
          ? { ...body, mediaOwnership: { protocol: 2, state: 'offered', heartbeatSeconds: 15 } }
          : body,
      VOD_OWNERSHIP_UNSUPPORTED,
    ],
    [
      'substituted URL',
      (path: string, body: Record<string, unknown>) =>
        path.endsWith('/ownership')
          ? { ...body, url: String(body.url).replace('master.m3u8', 'original') }
          : body,
      VOD_OWNERSHIP_INVALID,
    ],
    [
      'changed start',
      (path: string, body: Record<string, unknown>) =>
        path.endsWith('/ownership') ? { ...body, startTime: 3 } : body,
      VOD_OWNERSHIP_INVALID,
    ],
  ] as const) {
    const t = await setup()
    try {
      await t.open()
      t.state.tamper = tamper as Tamper
      t.button('Resume')
      await t.wait(() => t.text().includes(message), `${label}: refusal`)
      assert.equal(t.opens.length, 0, `${label}: AVPlay never opened`)
      await t.wait(() => t.of('/stop').length === 1, `${label}: stopped`)
      assert.equal(t.beats.size, 0)
      assert.equal(t.progress(), 9, `${label}: no zero or old-attempt progress`)
      if (label.endsWith('offer') || label === 'unknown protocol')
        assert.equal(t.of('/ownership').length, 0, `${label}: never confirmed or played untracked`)
      assert.ok(t.buttons().some((b) => b.textContent === 'Retry'))
      assert.ok(t.buttons().some((b) => b.textContent === 'Back to title'))
    } finally {
      await t.cleanup()
    }
  }
  const older = await setup()
  try {
    await older.open()
    older.state.tamper = (path, body) => {
      if (path.endsWith('/playback') || path.endsWith('/capabilities')) {
        const { mediaOwnership: _omitted, ...rest } = body
        return rest
      }
      return body
    }
    older.button('Resume')
    await older.wait(older.playing, 'legacy playing')
    assert.equal(older.of('/ownership').length, 0)
    assert.equal(older.beats.size, 0)
  } finally {
    await older.cleanup()
  }
})

test('Samsung: disposal during a pending confirmation stops the late session and never opens it', async () => {
  const t = await setup()
  try {
    await t.open()
    let release!: () => void
    const held = new Promise<void>((done) => {
      release = done
    })
    t.state.hold = (path) => (path.endsWith('/ownership') ? held : undefined)
    t.button('Resume')
    await t.wait(() => t.of('/ownership').length === 1, 'ownership in flight')
    const disposing = t.dispose()
    release()
    await disposing
    await t.pause(100)
    assert.equal(t.opens.length, 0, 'the late answer never reached AVPlay')
    await t.wait(() => t.of('/stop').length === 1, 'late session stopped')
    assert.equal(t.of('/stop')[0].profile, t.viewer)
    assert.equal(t.beats.size, 0)
    assert.equal(t.progress(), 9)
    await t.wait(() => vodOwnershipState(t.store).owners === 0, 'server release')
  } finally {
    await t.cleanup()
  }
})
