import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { TvApp } from '../clients/tizen/main.ts'
import type { AvPlay } from '../clients/tizen/avplay.ts'
import type { KeyManager } from '../clients/tizen/credentials.ts'
import { Store, id, digest } from '../src/server/store.ts'
import {
  createAccount,
  attachAccount,
  selectProfile,
  profiles,
  active,
} from '../src/server/domain.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import { saveVersionProgress } from '../src/server/media-versions.ts'
import { versionedHandler } from './helpers/media-versions.ts'
import { PGS_TRACK_A, colour, frames, pgsForcedTrack, pgsVideo } from './helpers/pgs-fixture.ts'

/**
 * Samsung Forced-captions-only flow with a fake AVPlay against the real server.
 * AVPlay's exact URLs are fetched and decoded here; this does not establish
 * firmware decoding or AVPlay error behavior.
 */
test('TV Forced captions only is explicit, acknowledged before AVPlay opens, carried and reset with guards', async () => {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await mkdtemp(resolve('.data/test-tmp/pgs-forced-tizen-'))
  const store = new Store(':memory:', {
    mediaRoot: join(root, 'media'),
    playbackCacheRoot: join(root, 'cache'),
  })
  const win = new Window({ url: 'file:///lantern/index.html' })
  const saved = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    fetch: globalThis.fetch,
  }
  let app: TvApp | undefined
  let release: (() => void) | undefined
  try {
    const password = 'public-tv-forced-fixture',
      account = await createAccount(store, 'pgs-forced-tv', password, 'Household')
    const raw = id() + id(),
      device = digest(raw)
    store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
    attachAccount(store, device, account)
    const owner = profiles(store, device)[0]
    await selectProfile(store, device, owner.id)
    store.run(
      'UPDATE profiles SET preferences=? WHERE id=?',
      JSON.stringify({ subtitleLanguage: 'en', audioLanguage: 'en' }),
      owner.id,
    )
    store.run("INSERT INTO titles (id,name,age_rating,year) VALUES ('film','Forced film',12,2026)")
    // Streams: 3 mixed marks, 4 unmarked, 5 SubRip.
    const a = await pgsVideo(join(root, 'media', 'film', 'forced.mkv'), {
      seconds: 24,
      text: true,
      tracks: [pgsForcedTrack('mixed'), pgsForcedTrack('none')],
    })
    const b = await pgsVideo(join(root, 'media', 'film', 'other.mkv'), {
      seconds: 8,
      tracks: [PGS_TRACK_A.slice(0, 2)],
    })
    store.run(
      "INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES ('film-forced','film',?,'video/x-matroska',24,'360p'),('film-other','film',?,'video/x-matroska',8,'360p')",
      a,
      b,
    )
    saveVersionProgress(store, active(store, device), 'film', {
      itemId: 'film',
      fileId: 'film-forced',
      position: 9,
      duration: 25.5,
      completed: false,
    })

    win.document.body.innerHTML =
      '<main id="app"></main><div id="controls"></div><p id="message"></p><div id="captions"></div><div id="position"></div>'
    Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
    Object.defineProperty(globalThis, 'document', { configurable: true, value: win.document })
    const handle = versionedHandler(store)
    const sent: { path: string; method: string; body: Record<string, unknown> | null }[] = []
    const sessions: { id: string; burnIn: number | null; mode: unknown }[] = []
    let gate: Promise<void> | null = null,
      older = false
    globalThis.fetch = async (input, init) => {
      const headers = new Headers(init?.headers)
      headers.set('Origin', 'null')
      const url = new URL(String(input))
      let body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
      sent.push({ path: url.pathname + url.search, method: init?.method ?? 'GET', body })
      const playback = init?.method === 'POST' && /\/playback$/.test(url.pathname)
      if (playback && older && body) {
        // An older lenient server drops the mode (and would draw every caption).
        const { burnInSubtitleMode: _dropped, ...rest } = body
        body = rest
      }
      const result = await handle(
        new Request(String(input), {
          ...init,
          headers,
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      )
      if (older && result.ok && /\/capabilities$/.test(url.pathname)) {
        const answer = await result.json()
        delete answer.burnInSubtitleMode
        // It also predates source ownership (docs/playback-ownership.md).
        delete answer.mediaOwnership
        return Response.json(answer)
      }
      if (!playback || !result.ok) return result
      const data = await result.json()
      if (older) delete data.burnInSubtitleMode
      if (older) delete data.mediaOwnership
      sessions.push({
        id: data.id,
        burnIn: data.burnInSubtitleTrack ?? null,
        mode: data.burnInSubtitleMode,
      })
      if (gate) await gate
      return Response.json(data)
    }
    const playbackRequests = () =>
      sent.filter((r) => r.method === 'POST' && /\/playback$/.test(r.path))
    let nativeState = 'NONE',
      time = 0,
      media = '',
      cookie = ''
    const opened: string[] = []
    let listener: Parameters<AvPlay['setListener']>[0] = {}
    const native: AvPlay = {
      open: (url) => {
        media = url
        opened.push(url)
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
      getDuration: () => 25500,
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
    const wait = async (check: () => boolean, what = '') => {
      const end = Date.now() + 20000
      while (!check()) {
        if (Date.now() > end)
          assert.fail(`TV view did not reach ${what}: ` + win.document.body.textContent)
        await new Promise((resolveWait) => setTimeout(resolveWait, 20))
      }
    }
    const buttons = () =>
      Array.from(win.document.querySelectorAll('button')) as unknown as HTMLButtonElement[]
    const button = (text: string) => {
      const value = buttons().find((el) => el.textContent === text)
      assert.ok(value, `Missing button: ${text} in ${buttons().map((b) => b.textContent)}`)
      value.click()
    }
    const select = (label: string) =>
      win.document.querySelector(
        `select[aria-label="${label}"]`,
      ) as unknown as HTMLSelectElement | null
    const choose = (label: string, value: string) => {
      const el = select(label)!
      el.value = value
      el.dispatchEvent(new win.Event('change') as unknown as Event)
    }
    const at = (seconds: number) => {
      time = seconds * 1000
      listener.oncurrentplaytime?.(time)
    }
    const playing = () =>
      nativeState === 'PLAYING' && !!select('Subtitles') && !select('Subtitles')!.disabled
    const reopened = async (count: number, what: string) => {
      await wait(() => playbackRequests().length === count && playing(), what)
      return playbackRequests().at(-1)!.body!
    }
    const DISPLAY = 'Burned-in captions'
    /** Decodes the chunk AVPlay would load for `seconds` from the exact URL it was given. */
    const segmentAt = async (seconds: number) => {
      const master = await (
        await handle(new Request(media, { headers: { Cookie: cookie } }))
      ).text()
      const level = new URL(
        master.split('\n').find((l) => l.startsWith('level/'))!,
        media,
      )
      const playlist = await (
        await handle(new Request(level, { headers: { Cookie: cookie } }))
      ).text()
      const index = Math.floor(seconds / 8)
      const entry = playlist.split('\n').filter((l) => l.includes('segment/'))[index]
      const response = await handle(
        new Request(new URL(entry, level), { headers: { Cookie: cookie } }),
      )
      assert.equal(response.status, 200)
      const height = Number(/segment\/(\d+)\//.exec(entry)![1])
      const geometry = { 144: [256, 144], 240: [426, 240], 360: [640, 360] }[height]!
      const [pixel] = await frames(
        Buffer.from(await response.arrayBuffer()),
        geometry[0],
        geometry[1],
        [Math.round((seconds - index * 8) * 24)],
      )
      return (x: number, y: number) =>
        colour(pixel((x * geometry[0]) / 640, (y * geometry[1]) / 360))
    }
    const progress = () =>
      store.one(
        "SELECT position FROM media_version_progress WHERE profile_id=? AND file_id='film-forced'",
        owner.id,
      )?.position

    app = new TvApp('http://lantern.local')
    await app.start()
    const pair = store.one('SELECT code FROM tv_pairing')!
    await approvePairing(store, device, active(store, device), pair.code, password)
    await wait(() => win.document.querySelector('h1')?.textContent === 'Who’s watching?', 'picker')
    button('Household')
    await wait(() => !!win.document.querySelector('.card'), 'library')
    Array.from(win.document.querySelectorAll('button'))
      .find((el) => el.classList.contains('card') && el.textContent?.includes('Forced film'))!
      .click()
    await wait(() => buttons().some((b) => b.textContent === 'Resume'), 'details')
    button('Resume')
    await wait(playing, 'playing')
    let body = playbackRequests().at(-1)!.body!
    assert.equal(body.startTime, 9)
    assert.equal(select(DISPLAY), null, 'no display choice without a burned-in track')

    // All on the mixed track keeps the older request shape.
    at(10)
    choose('Subtitles', 'embedded-3')
    body = await reopened(2, 'All')
    assert.deepEqual([body.burnInSubtitleTrack, body.startTime], [3, 10])
    assert.equal('burnInSubtitleMode' in body, false)
    assert.equal(sessions.at(-1)!.mode, 'all')
    assert.equal(select(DISPLAY)!.value, 'all')
    assert.deepEqual(
      Array.from(select(DISPLAY)!.options).map((o) => o.textContent),
      ['All captions', 'Forced captions only'],
    )
    let frame = await segmentAt(13)
    assert.deepEqual([frame(140, 320), frame(130, 115)], ['red', 'green'])

    // Forced: the exact file, track and position; AVPlay opens only the acknowledged session.
    at(11)
    choose(DISPLAY, 'forced-only')
    body = await reopened(3, 'Forced')
    assert.deepEqual(
      [body.fileId, body.burnInSubtitleTrack, body.burnInSubtitleMode, body.startTime, body.mode],
      ['film-forced', 3, 'forced-only', 11, 'auto'],
    )
    assert.equal(sessions.at(-1)!.mode, 'forced-only')
    assert.ok(media.includes(`/api/playback/${sessions.at(-1)!.id}/`))
    assert.equal(select('Subtitles')!.value, 'embedded-3')
    assert.equal(select(DISPLAY)!.value, 'forced-only')
    assert.match(win.document.body.textContent!, /Only captions this track marks as forced/)
    frame = await segmentAt(13)
    assert.deepEqual([frame(140, 320), frame(130, 115)], ['none', 'green'])
    frame = await segmentAt(7)
    assert.deepEqual([frame(140, 320), frame(460, 55)], ['red', 'none'])
    assert.equal(
      buttons().find((b) => b.textContent === 'Use Original file')!.disabled,
      true,
      'Original stays disabled in Forced',
    )

    // Audio and Quality reopens carry Forced.
    at(12)
    choose('Audio', '2')
    body = await reopened(4, 'audio')
    assert.deepEqual(
      [body.audioTrack, body.burnInSubtitleTrack, body.burnInSubtitleMode, body.startTime],
      [2, 3, 'forced-only', 12],
    )
    at(13)
    choose('Quality', '240')
    body = await reopened(5, 'quality')
    assert.deepEqual(
      [body.cap, body.burnInSubtitleTrack, body.burnInSubtitleMode, body.startTime],
      [240, 3, 'forced-only', 13],
    )
    frame = await segmentAt(15)
    assert.deepEqual([frame(140, 320), frame(130, 115)], ['none', 'blue'])

    // A different track starts at All; Forced on an unmarked track is refused visibly.
    at(14)
    choose('Subtitles', 'embedded-4')
    body = await reopened(6, 'track 4')
    assert.deepEqual([body.burnInSubtitleTrack, 'burnInSubtitleMode' in body], [4, false])
    assert.equal(select(DISPLAY)!.value, 'all')
    at(15)
    const sessionsBefore = sessions.length,
      opens = opened.length
    choose(DISPLAY, 'forced-only')
    await wait(() => buttons().some((b) => b.textContent === 'Show all captions'), 'refusal')
    assert.match(
      win.document.querySelector('#message')!.textContent!,
      /marks none of its captions as forced.*Show all captions or turn captions off to keep watching/,
    )
    assert.equal(sessions.length, sessionsBefore, 'no session for the refusal')
    assert.equal(opened.length, opens, 'AVPlay opened nothing')
    assert.notEqual(nativeState, 'PLAYING')
    assert.equal(win.document.activeElement?.textContent, 'Show all captions')
    button('Show all captions')
    await wait(playing, 'All recovered')
    body = playbackRequests().at(-1)!.body!
    assert.deepEqual(
      [body.burnInSubtitleTrack, 'burnInSubtitleMode' in body, body.startTime],
      [4, false, 15],
    )
    assert.equal(select(DISPLAY)!.value, 'all')
    assert.equal(select('Subtitles')!.value, 'embedded-4')

    // Off resets; the next bitmap choice starts at All.
    choose('Subtitles', 'embedded-3')
    await wait(() => playing() && sessions.at(-1)!.burnIn === 3, 'track 3')
    choose(DISPLAY, 'forced-only')
    await wait(() => playing() && sessions.at(-1)!.mode === 'forced-only', 'forced 3')
    at(16)
    choose('Subtitles', 'off')
    await wait(() => playing() && sessions.at(-1)!.burnIn === null, 'off')
    body = playbackRequests().at(-1)!.body!
    assert.equal('burnInSubtitleTrack' in body, false)
    assert.equal('burnInSubtitleMode' in body, false)
    assert.equal(body.startTime, 16)
    assert.equal(select(DISPLAY), null)
    choose('Subtitles', 'embedded-3')
    await wait(() => playing() && sessions.at(-1)!.burnIn === 3, 'track 3 again')
    assert.equal(sessions.at(-1)!.mode, 'all')

    // Busy, then Back while a Forced reopen is pending: the late session is stopped,
    // nothing restarts and the verified position is saved, not the pending one's.
    at(17)
    gate = new Promise<void>((resolveGate) => {
      release = resolveGate
    })
    const displaySelect = select(DISPLAY)!
    choose(DISPLAY, 'forced-only')
    assert.equal(displaySelect.disabled, true, 'the display choice is busy until it settles')
    await wait(() => sessions.at(-1)!.mode === 'forced-only' && !!gate, 'pending Forced session')
    const late = sessions.at(-1)!
    win.document.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
    await wait(() => win.document.querySelector('h1')?.textContent === 'Forced film', 'details')
    release!()
    gate = null
    await wait(() => sent.some((r) => r.path === `/api/playback/${late.id}/stop`), 'late stop')
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(nativeState, 'NONE')
    assert.equal(
      opened.some((url) => url.includes(late.id)),
      false,
      'AVPlay never opened it',
    )
    assert.equal(progress(), 17, 'Back saved the verified position')

    // An older server omits the mode: Forced is refused; All still plays.
    await wait(() => buttons().some((b) => b.textContent === 'Resume'), 'details again')
    button('Resume')
    await wait(playing, 'resumed')
    choose('Subtitles', 'embedded-3')
    await wait(() => playing() && sessions.at(-1)!.burnIn === 3, 'All before older')
    older = true
    at(18)
    choose(DISPLAY, 'forced-only')
    await wait(() => buttons().some((b) => b.textContent === 'Show all captions'), 'older refusal')
    assert.match(
      win.document.querySelector('#message')!.textContent!,
      /did not confirm Forced captions only/,
    )
    const unconfirmed = sessions.at(-1)!
    assert.equal(unconfirmed.mode, undefined)
    await wait(
      () => sent.some((r) => r.path === `/api/playback/${unconfirmed.id}/stop`),
      'unconfirmed stopped',
    )
    assert.equal(
      opened.some((url) => url.includes(unconfirmed.id)),
      false,
    )
    assert.equal(nativeState, 'NONE', 'nothing played instead')
    button('Show all captions')
    await wait(playing, 'older All')
    body = playbackRequests().at(-1)!.body!
    assert.deepEqual(
      [body.burnInSubtitleTrack, 'burnInSubtitleMode' in body, body.startTime],
      [3, false, 18],
    )
    frame = await segmentAt(13)
    assert.equal(frame(140, 320), 'red', 'the older server draws every caption for All')
    older = false

    // A version change discards the file-local track and its display choice.
    choose(DISPLAY, 'forced-only')
    await wait(() => playing() && sessions.at(-1)!.mode === 'forced-only', 'forced before switch')
    choose('Version', 'film-other')
    await wait(
      () => buttons().some((b) => b.textContent === 'Start Version 2 from the beginning'),
      'switch',
    )
    button('Start Version 2 from the beginning')
    await wait(
      () => playing() && playbackRequests().at(-1)!.body!.fileId === 'film-other',
      'version 2',
    )
    body = playbackRequests().at(-1)!.body!
    assert.equal('burnInSubtitleTrack' in body, false)
    assert.equal('burnInSubtitleMode' in body, false)
    assert.equal(select(DISPLAY), null)
  } finally {
    release?.()
    await app?.dispose()
    store.close()
    await win.happyDOM.abort()
    for (const name of ['window', 'document'] as const) {
      if (saved[name]) Object.defineProperty(globalThis, name, saved[name]!)
      else Reflect.deleteProperty(globalThis, name)
    }
    globalThis.fetch = saved.fetch
    await rm(root, { recursive: true, force: true })
  }
})
