import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { TvApp } from '../clients/tizen/main.ts'
import type { AvPlay, Track } from '../clients/tizen/avplay.ts'
import type { KeyManager } from '../clients/tizen/credentials.ts'
import { nativeVideoSize } from '../clients/tizen/capabilities.ts'
import { Store, id, digest } from '../src/server/store.ts'
import {
  createAccount,
  attachAccount,
  selectProfile,
  profiles,
  active,
} from '../src/server/domain.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import { handleRequest } from '../src/server/http.ts'
import { versionVideo } from './helpers/media-versions.ts'

/**
 * Packaged Samsung client in happy-dom against the production handler and
 * SQLite. AVPlay is a recording fake: its "not supported" error and stream
 * information are injected, so this proves the client contract, not that any
 * Samsung firmware reports or decodes these streams this way.
 */
async function setup(
  options: { tamper?: (path: string, body: Record<string, unknown>) => void } = {},
) {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await mkdtemp(resolve('.data/test-tmp/playback-capabilities-tizen-'))
  const store = new Store(':memory:', { mediaRoot: root, playbackCacheRoot: join(root, 'cache') })
  const win = new Window({ url: 'file:///lantern/index.html' })
  const saved = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    fetch: globalThis.fetch,
  }
  const password = 'public-tv-capability-fixture',
    account = await createAccount(store, 'tv-caps-owner', password, 'Household')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const owner = profiles(store, device)[0]
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar) VALUES ('partner',?,'Partner','sage')",
    account,
  )
  await selectProfile(store, device, owner.id)
  store.run("INSERT INTO titles (id,name,age_rating,year) VALUES ('film','Fixture film',12,2026)")
  const a = await versionVideo(join(root, 'film', 'a.mp4'), { seconds: 24, size: '640x360' })
  store.run(
    "INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES ('film-a','film',?,'video/mp4',24,'360p')",
    a,
  )
  win.document.body.innerHTML =
    '<main id="app"></main><div id="controls"></div><p id="message"></p><div id="captions"></div><div id="position"></div>'
  Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: win.document })
  const sent: { path: string; method: string; body: Record<string, unknown> | null }[] = []
  let gate: Promise<void> | null = null
  globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers)
    headers.set('Origin', 'null')
    const url = new URL(String(input))
    const entry = {
      path: url.pathname + url.search,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    }
    sent.push(entry)
    const response = await handleRequest(store, new Request(String(input), { ...init, headers }))
    if (gate && url.pathname.endsWith('/capabilities')) await gate
    if (!options.tamper || !response.ok || !response.headers.get('content-type')?.includes('json'))
      return response
    const body = await response.json()
    options.tamper(url.pathname, body)
    return Response.json(body, { status: response.status })
  }
  let nativeState = 'NONE',
    media = '',
    cookie = '',
    manifest = '',
    opens = 0
  let streamInfo: Track[] = []
  let listener: Parameters<AvPlay['setListener']>[0] = {}
  const native: AvPlay = {
    open: (url) => {
      media = url
      opens++
      nativeState = 'IDLE'
    },
    close: () => {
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
    getDuration: () => 24000,
    getCurrentTime: () => 0,
    setDisplayRect: () => {},
    setDisplayMethod: () => {},
    setStreamingProperty: (name, value) => {
      if (name === 'COOKIE') cookie = value
    },
    setListener: (value) => {
      listener = value
    },
    prepareAsync: (success, failure) => {
      // Reads the real manifest AVPlay would receive; nothing is decoded.
      void handleRequest(store, new Request(media, { headers: { Cookie: cookie } }))
        .then(async (response) => {
          const body = await response.text()
          if (body.startsWith('#EXTM3U')) manifest = body
          else if (!/^video\//.test(response.headers.get('content-type') ?? ''))
            return failure('media failed')
          if (!response.ok) return failure('media failed')
          nativeState = 'READY'
          success()
        })
        .catch(failure)
    },
    seekTo: () => {},
    setSilentSubtitle: () => {},
    getTotalTrackInfo: () => [],
    getCurrentStreamInfo: () => streamInfo,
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
    const end = Date.now() + 15000
    while (!check()) {
      if (Date.now() > end) assert.fail(`TV view did not reach ${what}: ` + text())
      await new Promise((r) => setTimeout(r, 20))
    }
  }
  const buttons = () =>
    Array.from(win.document.querySelectorAll('button')).map((el) => el.textContent ?? '')
  const button = (label: string | RegExp) => {
    const value = Array.from(win.document.querySelectorAll('button')).find((el) =>
      typeof label === 'string' ? el.textContent === label : label.test(el.textContent ?? ''),
    )
    assert.ok(value, `Missing button: ${label} in ${buttons().join(' | ')}`)
    value.click()
  }
  const back = () =>
    win.document.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009, bubbles: true }))
  const app = new TvApp('http://lantern.local')
  await app.start()
  const pair = store.one('SELECT code FROM tv_pairing')!
  await approvePairing(store, device, active(store, device), pair.code, password)
  await wait(() => win.document.querySelector('h1')?.textContent === 'Who’s watching?', 'picker')
  button('Household')
  await wait(() => !!win.document.querySelector('.card'), 'library')
  Array.from(win.document.querySelectorAll('button'))
    .find((el) => el.classList.contains('card') && el.textContent?.includes('Fixture film'))!
    .click()
  await wait(() => buttons().includes('Play'), 'details')
  const checks = () => sent.filter((r) => r.method === 'POST' && /\/capabilities$/.test(r.path))
  const starts = () => sent.filter((r) => r.method === 'POST' && /\/playback$/.test(r.path))
  const stops = () => sent.filter((r) => r.method === 'POST' && /\/stop$/.test(r.path))
  const variants = () => manifest.match(/#EXT-X-STREAM-INF/g)?.length ?? 0
  const playing = () => nativeState === 'PLAYING' && !!win.document.querySelector('.device-check')
  const deviceCheck = () => win.document.querySelector('.device-check')
  const progressRows = () =>
    store.all('SELECT * FROM progress').length +
    (store.one("SELECT name FROM sqlite_master WHERE name='media_version_progress'")
      ? store.all('SELECT * FROM media_version_progress').length
      : 0)
  const cleanup = async () => {
    await app.dispose()
    store.close()
    await win.happyDOM.abort()
    if (saved.window) Object.defineProperty(globalThis, 'window', saved.window)
    else Reflect.deleteProperty(globalThis, 'window')
    if (saved.document) Object.defineProperty(globalThis, 'document', saved.document)
    else Reflect.deleteProperty(globalThis, 'document')
    globalThis.fetch = saved.fetch
    await rm(root, { recursive: true, force: true })
  }
  return {
    store,
    app,
    text,
    wait,
    button,
    buttons,
    back,
    checks,
    starts,
    stops,
    variants,
    playing,
    deviceCheck,
    progressRows,
    setStream: (value: Track[]) => {
      streamInfo = value
    },
    setGate: (value: Promise<void> | null) => {
      gate = value
    },
    error: (code: string) => listener.onerror?.(code),
    decoderError: (width: number, height: number, patch: Record<string, unknown> = {}) => {
      listener.onerror?.('PLAYER_ERROR_NOT_SUPPORTED_FORMAT')
      listener.onerrormsg?.(
        'PLAYER_ERROR_NOT_SUPPORTED_FORMAT',
        JSON.stringify({
          error_code: 'PLAYER_ERROR_NOT_SUPPORTED_FORMAT',
          codec: 'h264',
          resolution: `${width}${height}`,
          fps: '12',
          detail_info: 'decoder error',
          ...patch,
        }),
      )
    },
    opens: () => opens,
    state: () => nativeState,
    cleanup,
  }
}
const video = (width: number, height: number): Track => ({
  type: 'VIDEO',
  index: 0,
  extra_info: JSON.stringify({ fourCC: 'H264', Width: String(width), Height: String(height) }),
})

test('Samsung Auto: AVPlay refusals observed in this visit bound later Auto opens; never guessed before', async () => {
  const t = await setup()
  try {
    // Fresh visit: AVPlay has no pre-open query, so nothing is checked or removed.
    t.button('Play')
    await t.wait(t.playing, 'first Auto playback')
    assert.equal(t.checks().length, 1)
    assert.equal(t.checks()[0].body!.source, 'not-checked')
    assert.equal(t.checks()[0].body!.reason, 'avplay-no-query')
    assert.equal(t.variants(), 3)
    assert.match(
      t.deviceCheck()!.textContent!,
      /Samsung AVPlay offers no decoder query before playback/,
    )
    assert.equal(t.deviceCheck()!.getAttribute('role'), null)

    // An unrelated error is not decoder evidence.
    t.setStream([video(640, 360)])
    t.error('PLAYER_ERROR_CONNECTION_FAILED')
    await t.wait(() => /The TV could not play this stream/.test(t.text()), 'connection error')
    assert.equal(t.state(), 'NONE')
    t.back()
    await t.wait(
      () => t.buttons().includes('Play') || t.buttons().includes('Resume'),
      'details again',
    )
    t.button(/^(Play|Resume)$/)
    await t.wait(() => t.checks().length === 2 && t.playing(), 'second Auto playback')
    assert.equal(t.checks()[1].body!.source, 'not-checked')

    // A generic file-type refusal is not decoder evidence, even at a known size.
    t.setStream([video(640, 360)])
    t.error('PLAYER_ERROR_NOT_SUPPORTED_FILE')
    await t.wait(() => /The TV could not play this stream/.test(t.text()), 'unattributed notice')
    t.back()
    await t.wait(() => t.buttons().some((b) => /^(Play|Resume)$/.test(b)), 'details 3')
    t.button(/^(Play|Resume)$/)
    await t.wait(() => t.checks().length === 3 && t.playing(), 'third Auto playback')
    assert.equal(t.checks()[2].body!.source, 'not-checked')

    // Attributed refusal at exactly the 360p rung's encoded size.
    t.setStream([video(640, 360)])
    t.decoderError(640, 360)
    await t.wait(
      () => /decoder-format error for this file at 360p/.test(t.text()),
      'recorded refusal',
    )
    t.back()
    await t.wait(() => t.buttons().some((b) => /^(Play|Resume)$/.test(b)), 'details 4')
    t.button(/^(Play|Resume)$/)
    await t.wait(() => t.checks().length === 4 && t.playing(), 'bounded Auto playback')
    const evidence = t.checks()[3].body!
    assert.equal(evidence.source, 'avplay-observed')
    assert.deepEqual(
      (evidence.levels as { id: string; decode: string }[]).map((l) => `${l.id}:${l.decode}`),
      ['144:unknown', '240:unknown', '360:unsupported'],
    )
    // AVPlay receives the server-filtered manifest only.
    assert.equal(t.variants(), 2)
    assert.equal(t.deviceCheck()!.getAttribute('role'), 'status')
    assert.match(
      t.deviceCheck()!.textContent!,
      /Auto stays at or below 240p: AVPlay reported a decoder-format error for this file earlier in this visit at 360p/,
    )
    // Original stays the viewer's explicit choice and is labelled unchecked.
    t.button('Use Original file')
    await t.wait(
      () => t.playing() && /Original is not checked against this TV/.test(t.text()),
      'Original',
    )
    assert.equal(t.starts().at(-1)!.body!.mode, 'direct')
    assert.equal(t.checks().length, 4, 'Original sends no capability check')

    // This profile's observations never reach another profile on the same TV.
    t.back()
    await t.wait(() => t.buttons().some((b) => /^(Play|Resume)$/.test(b)), 'details 5')
    t.back()
    await t.wait(() => t.buttons().some((b) => b.startsWith('Switch profile')), 'library')
    t.button(/^Switch profile/)
    await t.wait(() => t.buttons().includes('Partner'), 'picker')
    t.button('Partner')
    await t.wait(() => t.buttons().some((b) => b.includes('Fixture film')), 'partner library')
    t.button(/Fixture film/)
    await t.wait(() => t.buttons().includes('Play'), 'partner details')
    t.button('Play')
    await t.wait(() => t.checks().length === 5 && t.playing(), 'partner Auto')
    assert.equal(t.checks()[4].body!.source, 'not-checked')
    assert.equal(t.variants(), 3)
    assert.equal(
      t.store.all("SELECT * FROM progress WHERE profile_id='partner'").length,
      0,
      'nothing was written for the other profile by negotiation',
    )
  } finally {
    await t.cleanup()
  }
})

test('Samsung Auto: a fully refused ladder never opens AVPlay; recovery is explicit', async () => {
  const t = await setup()
  try {
    for (const [width, height] of [
      [256, 144],
      [426, 240],
      [640, 360],
    ]) {
      t.button(/^(Play|Resume)$/)
      await t.wait(t.playing, `Auto before ${height}p refusal`)
      t.setStream([video(width, height)])
      t.decoderError(width, height)
      await t.wait(
        () => new RegExp(`decoder-format error for this file at ${height}p`).test(t.text()),
        `${height}p refusal`,
      )
      t.back()
      await t.wait(() => t.buttons().some((b) => /^(Play|Resume)$/.test(b)), 'details')
    }
    const opens = t.opens(),
      rows = t.progressRows(),
      stops = t.stops().length
    t.button(/^(Play|Resume)$/)
    await t.wait(() => t.buttons().includes('Back to title'), 'refusal page')
    assert.match(t.text(), /Auto unavailable on this TV/)
    assert.match(
      t.text(),
      /AVPlay reported decoder-format errors for this file earlier in this visit at any Auto quality/,
    )
    assert.equal(t.opens(), opens, 'AVPlay never opened')
    assert.equal(t.progressRows(), rows, 'no viewing write from the refusal')
    assert.equal(t.stops().length, stops, 'the server ended the session itself')
    // Manual recovery: retry without this visit's observations.
    t.button('Retry Auto without this visit’s TV observations')
    await t.wait(t.playing, 'Auto after clearing observations')
    assert.equal(t.checks().at(-1)!.body!.source, 'not-checked')
    assert.equal(t.variants(), 3)
  } finally {
    await t.cleanup()
  }
})

test('Samsung decoder errors stay with the same file/output and partial observations can be reset', async () => {
  const t = await setup()
  try {
    const open = async () => {
      t.button(/^(Play|Resume)$/)
      await t.wait(t.playing, 'Auto playback')
    }
    const details = async () => {
      t.back()
      await t.wait(() => t.buttons().some((b) => /^(Play|Resume)$/.test(b)), 'details')
    }
    await open()
    t.setStream([video(640, 360)])
    // A FORMAT event alone, and detailed events with a mismatched codec,
    // picture size, frame rate or diagnosis, never teach a quality refusal.
    t.error('PLAYER_ERROR_NOT_SUPPORTED_FORMAT')
    await t.wait(() => t.state() === 'NONE', 'unqualified format error')
    for (const patch of [
      { codec: 'aac' },
      { resolution: '426240' },
      { fps: '24' },
      { detail_info: 'demux error' },
      { error_code: 'PLAYER_ERROR_NOT_SUPPORTED_FILE' },
    ]) {
      await details()
      await open()
      assert.equal(t.checks().at(-1)!.body!.source, 'not-checked')
      t.decoderError(640, 360, patch)
      await t.wait(() => t.state() === 'NONE', 'non-decoder detail')
    }
    await details()
    await open()
    assert.equal(t.variants(), 3)
    t.decoderError(640, 360)
    await t.wait(
      () => /decoder-format error for this file at 360p/.test(t.text()),
      'attributed detail',
    )
    await details()
    await open()
    assert.equal(t.variants(), 2)
    t.button('Clear this visit’s TV decoder observations')
    await t.wait(
      () => /Reopen Auto to restore its usual qualities/.test(t.text()),
      'observations cleared',
    )
    assert.match(t.text(), /Reopen Auto to restore its usual qualities/)
    assert.equal(t.variants(), 2, 'reset does not silently widen a playing session')
    await details()
    await open()
    assert.equal(t.variants(), 3)
    assert.equal(t.checks().at(-1)!.body!.source, 'not-checked')
    t.decoderError(640, 360)
    await t.wait(() => t.state() === 'NONE', 'refusal again')
    await details()
    // A second catalogue file with the same physical bytes and rung facts
    // receives no refusal learned for the first file.
    const file = t.store.one("SELECT path FROM files WHERE id='film-a'")!
    t.store.run(
      "INSERT INTO titles (id,name,age_rating,year) VALUES ('other','Other fixture',12,2026)",
    )
    t.store.run(
      "INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES ('other-file','other',?,'video/mp4',24,'360p')",
      file.path,
    )
    t.back()
    await t.wait(() => t.buttons().some((b) => b.includes('Other fixture')), 'other card')
    t.button(/Other fixture/)
    await t.wait(() => t.buttons().includes('Play'), 'other details')
    await open()
    assert.equal(t.checks().at(-1)!.body!.source, 'not-checked')
    assert.equal(t.variants(), 3)
  } finally {
    await t.cleanup()
  }
})

test('Samsung Auto: Back during the device check discards it; older and mismatched servers are explicit', async () => {
  const t = await setup()
  try {
    let release!: () => void
    t.setGate(new Promise<void>((r) => (release = r)))
    t.button('Play')
    await t.wait(() => t.checks().length === 1, 'pending check')
    t.back()
    await t.wait(() => t.buttons().includes('Play'), 'details after Back')
    release()
    t.setGate(null)
    const id = /playback\/([a-f0-9]{32})\//.exec(t.checks()[0].path)![1]
    await t.wait(() => t.stops().some((r) => r.path.includes(id)), 'late session stopped')
    assert.equal(t.opens(), 0, 'AVPlay never opened for the abandoned check')
    assert.equal(t.progressRows(), 0)
  } finally {
    await t.cleanup()
  }
  const legacy = await setup({
    tamper: (path, body) => {
      if (path.endsWith('/playback')) delete body.capabilities
      // A server without capabilities also predates source ownership.
      if (path.endsWith('/playback')) delete body.mediaOwnership
    },
  })
  try {
    legacy.button('Play')
    await legacy.wait(legacy.playing, 'legacy playback')
    assert.equal(legacy.checks().length, 0)
    assert.equal(legacy.deviceCheck()!.getAttribute('role'), 'status')
    assert.match(
      legacy.deviceCheck()!.textContent!,
      /This Lantern server did not check device decoding/,
    )
  } finally {
    await legacy.cleanup()
  }
  const tampered = await setup({
    tamper: (path, body) => {
      if (path.endsWith('/capabilities')) (body as { fileId: string }).fileId = 'other-file'
    },
  })
  try {
    tampered.button('Play')
    await tampered.wait(
      () => /device check did not match this playback/.test(tampered.text()),
      'mismatch',
    )
    assert.equal(tampered.opens(), 0)
    const id = /playback\/([a-f0-9]{32})\//.exec(tampered.checks()[0].path)![1]
    await tampered.wait(() => tampered.stops().some((r) => r.path.includes(id)), 'mismatch stopped')
  } finally {
    await tampered.cleanup()
  }
})

test('AVPlay stream size parsing attributes only one exact, well-formed VIDEO entry', () => {
  assert.deepEqual(nativeVideoSize([video(1920, 1080)]), { width: 1920, height: 1080 })
  assert.equal(nativeVideoSize([video(1920, 1080), video(1280, 720)]), null)
  assert.equal(
    nativeVideoSize([{ type: 'VIDEO', index: 0, extra_info: '{"Height":"1080"}' }]),
    null,
  )
  assert.equal(nativeVideoSize([{ type: 'VIDEO', index: 0, extra_info: 'not json' }]), null)
  assert.equal(
    nativeVideoSize([{ type: 'AUDIO', index: 1, extra_info: '{"Width":1,"Height":1}' }]),
    null,
  )
})
