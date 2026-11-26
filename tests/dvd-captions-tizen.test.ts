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
import { encodeSup, frames } from './helpers/pgs-fixture.ts'
import { DVD_COLOR, DVD_PALETTE, dvdVideo, image } from './helpers/dvd-fixture.ts'
import { WEB_DVD_TRACKS, webDvdPixel } from './helpers/dvd-clients.ts'

/**
 * Samsung DVD (dvd_subtitle) burn-in flow with a fake AVPlay against the real server.
 * AVPlay's exact URLs are fetched and decoded here; this does not establish
 * firmware decoding or AVPlay error behavior.
 */
test('TV DVD burn-in names its format, is acknowledged before AVPlay opens, decodes from AVPlay’s URLs and resets with guards', async () => {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await mkdtemp(resolve('.data/test-tmp/dvd-captions-tizen-'))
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
    const password = 'public-tv-dvd-fixture',
      account = await createAccount(store, 'dvd-tv', password, 'Household')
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
    store.run("INSERT INTO titles (id,name,age_rating,year) VALUES ('film','DVD film',12,2026)")
    // 16:9 NTSC: streams 3 DVD (forced units), 4 DVD (none forced), 5 PGS, 6 SubRip.
    const a = await dvdVideo(join(root, 'media', 'film', 'dvd.mkv'), {
      seconds: 16,
      sar: '32:27',
      text: true,
      tracks: WEB_DVD_TRACKS,
      pgs: encodeSup(
        [
          {
            at: 1,
            state: 'epoch',
            palette: [[1, 63, 240, 102, 255]],
            define: [{ id: 1, width: 40, height: 20, color: 1 }],
            show: [{ id: 1, x: 10, y: 400 }],
          },
        ],
        { width: 720, height: 480 },
      ),
    })
    const box = image(100, 40, () => 1)
    const b = await dvdVideo(join(root, 'media', 'film', 'other.mkv'), {
      seconds: 8,
      tracks: [
        {
          size: { width: 720, height: 480 },
          palette: DVD_PALETTE,
          packets: [
            {
              at: 1,
              images: [box],
              controls: [
                {
                  date: 0,
                  commands: [
                    { type: 'color', values: [0, DVD_COLOR.white, 0, 0] },
                    { type: 'alpha', values: [0, 15, 0, 0] },
                    { type: 'area', x1: 10, x2: 109, y1: 10, y2: 49 },
                    { type: 'image', image: 0 },
                    { type: 'start' },
                  ],
                },
              ],
            },
          ],
        },
      ],
    })
    store.run(
      "INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES ('film-dvd','film',?,'video/x-matroska',16,'480p'),('film-other','film',?,'video/x-matroska',8,'480p')",
      a,
      b,
    )
    saveVersionProgress(store, active(store, device), 'film', {
      itemId: 'film',
      fileId: 'film-dvd',
      position: 5,
      duration: 17.5,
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
      older = false,
      /** Alters a playback reply (a server echoing another track). */
      rewrite: ((data: Record<string, unknown>) => void) | null = null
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
      rewrite?.(data)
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
      // 720x480 at 32:27 displays 853x480: the offered rungs' exact sizes.
      const geometry = { 144: [254, 144], 240: [426, 240], 360: [638, 360], 480: [852, 480] }[
        height
      ]!
      const [pixel] = await frames(
        Buffer.from(await response.arrayBuffer()),
        geometry[0],
        geometry[1],
        [Math.round((seconds - index * 8) * 24)],
      )
      return (x: number, y: number) => pixel((x * geometry[0]) / 720, (y * geometry[1]) / 480)
    }
    const progress = () =>
      store.one(
        "SELECT position FROM media_version_progress WHERE profile_id=? AND file_id='film-dvd'",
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
      .find((el) => el.classList.contains('card') && el.textContent?.includes('DVD film'))!
      .click()
    await wait(() => buttons().some((b) => b.textContent === 'Resume'), 'details')
    button('Resume')
    await wait(playing, 'playing')
    let body = playbackRequests().at(-1)!.body!
    assert.equal(body.startTime, 5)
    assert.equal('burnInSubtitleTrack' in body, false, 'nothing automatic')
    assert.equal(select(DISPLAY), null)
    const labels = Object.fromEntries(
      Array.from(select('Subtitles')!.options).map((o) => [o.value, [o.textContent, o.disabled]]),
    )
    assert.deepEqual(labels['embedded-3'], ['English · DVD · Burn into video (Auto)', false])
    assert.deepEqual(labels['embedded-4'], ['PT · dvd_subtitle · Burn into video (Auto)', false])
    assert.equal(labels['embedded-5'][1], true)
    assert.match(String(labels['embedded-5'][0]), /non-square pixels/)

    at(5)
    choose('Subtitles', 'embedded-3')
    body = await reopened(2, 'All')
    assert.deepEqual([body.burnInSubtitleTrack, body.startTime, body.mode], [3, 5, 'auto'])
    assert.equal('burnInSubtitleMode' in body, false)
    assert.ok(media.includes(`/api/playback/${sessions.at(-1)!.id}/`))
    let frame = await segmentAt(5)
    assert.ok(webDvdPixel(frame, 'red'), 'unit 1 from AVPlay’s exact URL')
    assert.ok(
      buttons().find((b) => b.textContent === 'Use Original file')!.disabled,
      'Original is disabled while DVD captions are burned in',
    )

    at(10)
    choose(DISPLAY, 'forced-only')
    body = await reopened(3, 'Forced')
    assert.deepEqual(
      [body.fileId, body.burnInSubtitleTrack, body.burnInSubtitleMode, body.startTime],
      ['film-dvd', 3, 'forced-only', 10],
    )
    frame = await segmentAt(10)
    assert.ok(webDvdPixel(frame, 'green', 500, 130))
    frame = await segmentAt(5)
    assert.ok(webDvdPixel(frame, 'none'), 'the unforced unit is not drawn')

    at(11)
    choose('Audio', '2')
    body = await reopened(4, 'audio')
    assert.deepEqual(
      [body.audioTrack, body.burnInSubtitleTrack, body.burnInSubtitleMode, body.startTime],
      [2, 3, 'forced-only', 11],
    )

    // Track 4 starts at All; it has no FSTA_DSP, so Forced is refused before AVPlay opens.
    at(6)
    choose('Subtitles', 'embedded-4')
    body = await reopened(5, 'track 4')
    assert.deepEqual([body.burnInSubtitleTrack, 'burnInSubtitleMode' in body], [4, false])
    frame = await segmentAt(6)
    assert.ok(webDvdPixel(frame, 'blue', 300, 220))
    const sessionsBefore = sessions.length,
      opens = opened.length
    choose(DISPLAY, 'forced-only')
    await wait(() => buttons().some((b) => b.textContent === 'Show all captions'), 'refusal')
    assert.match(
      win.document.querySelector('#message')!.textContent!,
      /marks none of its captions as forced/,
    )
    assert.equal(sessions.length, sessionsBefore, 'no session for the refusal')
    assert.equal(opened.length, opens, 'AVPlay opened nothing')
    button('Show all captions')
    await wait(playing, 'All recovered')
    body = playbackRequests().at(-1)!.body!
    assert.deepEqual(
      [body.burnInSubtitleTrack, 'burnInSubtitleMode' in body, body.startTime],
      [4, false, 6],
    )

    // A reply echoing another track is stopped before AVPlay opens it.
    rewrite = (data) => {
      if (data.burnInSubtitleTrack === 3) data.burnInSubtitleTrack = 4
    }
    const before = opened.length
    choose('Subtitles', 'embedded-3')
    await wait(() => buttons().some((b) => b.textContent === 'Turn off captions'), 'echo refusal')
    const mismatched = sessions.at(-1)!
    await wait(() => sent.some((r) => r.path === `/api/playback/${mismatched.id}/stop`), 'stopped')
    assert.equal(opened.length, before, 'AVPlay never opened the mismatched session')
    rewrite = null
    button('Turn off captions')
    await wait(() => playing() && sessions.at(-1)!.burnIn === null, 'off')
    body = playbackRequests().at(-1)!.body!
    assert.equal('burnInSubtitleTrack' in body, false)
    assert.equal(body.startTime, 6)

    // Back while a DVD reopen is pending: the late session is stopped, never opened.
    choose('Subtitles', 'embedded-3')
    await wait(() => playing() && sessions.at(-1)!.burnIn === 3, 'DVD again')
    at(7)
    gate = new Promise<void>((resolveGate) => {
      release = resolveGate
    })
    choose(DISPLAY, 'forced-only')
    await wait(() => sessions.at(-1)!.mode === 'forced-only', 'pending Forced session')
    const late = sessions.at(-1)!
    win.document.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
    await wait(() => win.document.querySelector('h1')?.textContent === 'DVD film', 'details')
    release!()
    gate = null
    await wait(() => sent.some((r) => r.path === `/api/playback/${late.id}/stop`), 'late stop')
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(
      opened.some((url) => url.includes(late.id)),
      false,
    )
    assert.equal(progress(), 7, 'Back saved the verified position')

    // A version change discards the file-local DVD index.
    button('Resume')
    await wait(playing, 'resumed')
    choose('Subtitles', 'embedded-3')
    await wait(() => playing() && sessions.at(-1)!.burnIn === 3, 'DVD before switch')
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
