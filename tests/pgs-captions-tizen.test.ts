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
import { PGS_TRACK_A, colour, frames, pgsVideo } from './helpers/pgs-fixture.ts'

/**
 * Samsung client with a fake AVPlay against the real server. AVPlay's URLs are
 * fetched and decoded here; this does not establish firmware decoding.
 */
test('TV burn-in is explicit, server-rendered for the exact track, and survives reopens with guards', async () => {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await mkdtemp(resolve('.data/test-tmp/pgs-captions-tizen-'))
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
    const password = 'public-tv-pgs-fixture',
      account = await createAccount(store, 'pgs-tv-owner', password, 'Household')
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
    store.run("INSERT INTO titles (id,name,age_rating,year) VALUES ('film','PGS film',12,2026)")
    const a = await pgsVideo(join(root, 'media', 'film', 'pgs.mkv'), { text: true })
    const b = await pgsVideo(join(root, 'media', 'film', 'sar.mkv'), {
      seconds: 8,
      tracks: [PGS_TRACK_A.slice(0, 2)],
      sar: '4/3',
    })
    store.run(
      "INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES ('film-pgs','film',?,'video/x-matroska',30,'360p'),('film-sar','film',?,'video/x-matroska',8,'360p')",
      a,
      b,
    )
    saveVersionProgress(store, active(store, device), 'film', {
      itemId: 'film',
      fileId: 'film-pgs',
      position: 12,
      duration: 31.5,
      completed: false,
    })

    win.document.body.innerHTML =
      '<main id="app"></main><div id="controls"></div><p id="message"></p><div id="captions"></div><div id="position"></div>'
    Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
    Object.defineProperty(globalThis, 'document', { configurable: true, value: win.document })
    const handle = versionedHandler(store)
    const sent: { path: string; method: string; body: Record<string, unknown> | null }[] = []
    const sessions: { id: string; burnIn: number | null }[] = []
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
        const { burnInSubtitleTrack: _dropped, ...rest } = body
        body = rest
      }
      const result = await handle(
        new Request(String(input), {
          ...init,
          headers,
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      )
      if (!playback || !result.ok) return result
      const data = await result.json()
      if (older) delete data.burnInSubtitleTrack
      sessions.push({ id: data.id, burnIn: data.burnInSubtitleTrack ?? null })
      if (gate) await gate
      return Response.json(data)
    }
    const playbackRequests = () =>
      sent.filter((r) => r.method === 'POST' && /\/playback$/.test(r.path))
    let nativeState = 'NONE',
      time = 0,
      media = '',
      cookie = ''
    let listener: Parameters<AvPlay['setListener']>[0] = {}
    const native: AvPlay = {
      open: (url) => {
        media = url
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
      getDuration: () => 31500,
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
    const option = (value: string) =>
      select('Subtitles')?.querySelector(
        `option[value="${value}"]`,
      ) as unknown as HTMLOptionElement | null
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
    /** Fetches the segment AVPlay would load for `seconds` from the exact URL it was given. */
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
    const originalButton = () => buttons().find((b) => b.textContent === 'Use Original file')

    app = new TvApp('http://lantern.local')
    await app.start()
    const pair = store.one('SELECT code FROM tv_pairing')!
    await approvePairing(store, device, active(store, device), pair.code, password)
    await wait(() => win.document.querySelector('h1')?.textContent === 'Who’s watching?', 'picker')
    button('Household')
    await wait(() => !!win.document.querySelector('.card'), 'library')
    Array.from(win.document.querySelectorAll('button'))
      .find((el) => el.classList.contains('card') && el.textContent?.includes('PGS film'))!
      .click()
    await wait(() => buttons().some((b) => b.textContent === 'Resume'), 'details')
    button('Resume')
    await wait(playing, 'playing')
    let body = playbackRequests().at(-1)!.body!
    assert.equal(body.startTime, 12)
    assert.equal('burnInSubtitleTrack' in body, false, 'no automatic bitmap selection')
    assert.equal(select('Subtitles')!.value, 'embedded-5', 'English preference picks text')
    assert.equal(
      option('embedded-3')!.textContent,
      'EN · hdmv_pgs_subtitle · Burn into video (Auto)',
    )
    assert.equal(option('embedded-4')!.disabled, false)
    assert.equal((await segmentAt(12))(140, 320), 'none', 'Off stream has no burned caption')

    // English PGS: reopen in Auto at the current position for exactly stream 3.
    at(18)
    choose('Subtitles', 'embedded-3')
    body = await reopened(2, 'burned A')
    assert.deepEqual([body.burnInSubtitleTrack, body.mode, body.startTime], [3, 'auto', 18])
    assert.equal(sessions.at(-1)!.burnIn, 3)
    assert.equal(select('Subtitles')!.value, 'embedded-3')
    assert.equal((await segmentAt(18))(500, 60), 'green', 'AVPlay URL carries burned track A')
    assert.equal(originalButton()!.disabled, true, 'Original cannot drop burned captions')
    assert.match(win.document.body.textContent!, /drawn into the video by the server/)
    assert.equal(win.document.querySelector('#captions')!.textContent, '', 'no text cues on top')
    assert.equal(
      sent.some((r) => /subtitle\/3\.vtt/.test(r.path)),
      false,
      'no WebVTT fetch for PGS',
    )

    // Audio and quality reopens keep the burned track and the position.
    at(19)
    choose('Audio', '2')
    body = await reopened(3, 'audio reopen')
    assert.deepEqual([body.audioTrack, body.burnInSubtitleTrack, body.startTime], [2, 3, 19])
    at(20)
    choose('Quality', '240')
    body = await reopened(4, 'quality reopen')
    assert.deepEqual([body.cap, body.burnInSubtitleTrack, body.startTime], [240, 3, 20])
    assert.equal((await segmentAt(20))(500, 60), 'green')

    // Track B, then Off at the same media-relative position.
    at(21)
    choose('Subtitles', 'embedded-4')
    body = await reopened(5, 'burned B')
    assert.deepEqual([body.burnInSubtitleTrack, body.startTime], [4, 21])
    assert.equal((await segmentAt(21))(500, 60), 'none', 'track A is gone')
    assert.equal((await segmentAt(23.5))(150, 110), 'yellow', 'track B is burned')
    at(22)
    choose('Subtitles', 'off')
    body = await reopened(6, 'off')
    assert.equal('burnInSubtitleTrack' in body, false)
    assert.equal(body.startTime, 22)
    assert.equal(select('Subtitles')!.value, 'off')
    assert.equal(originalButton()!.disabled, false)

    // Burned again, then the exact text track: burn-in removed, cues loaded.
    choose('Subtitles', 'embedded-3')
    await reopened(7, 'burned again')
    at(23)
    choose('Subtitles', 'embedded-5')
    body = await reopened(8, 'text caption')
    assert.equal('burnInSubtitleTrack' in body, false)
    assert.equal(select('Subtitles')!.value, 'embedded-5')
    await wait(() => sent.some((r) => /subtitle\/5\.vtt/.test(r.path)), 'text cues fetched')

    // Back while a burn-in reopen is in flight: the late session is stopped and
    // nothing restarts on the details page.
    choose('Subtitles', 'embedded-4')
    gate = new Promise<void>((resolveGate) => {
      release = resolveGate
    })
    await wait(() => playbackRequests().length === 9, 'pending reopen')
    win.document.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
    await wait(() => win.document.querySelector('h1')?.textContent === 'PGS film', 'details')
    await wait(() => sessions.length === 9, 'late session created')
    release!()
    gate = null
    await wait(
      () => sent.some((r) => r.path === `/api/playback/${sessions[8].id}/stop`),
      'late session stopped',
    )
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(nativeState, 'NONE')
    assert.equal(win.document.querySelector('h1')?.textContent, 'PGS film')
    assert.equal(
      store.one(
        "SELECT position FROM media_version_progress WHERE profile_id=? AND file_id='film-pgs'",
        owner.id,
      )!.position,
      23,
      'Back saved the position, not zero',
    )

    // An older server that ignores the field is refused visibly; clearing resumes.
    await wait(() => buttons().some((b) => b.textContent === 'Resume'), 'details again')
    button('Resume')
    await wait(playing, 'resumed')
    assert.equal('burnInSubtitleTrack' in playbackRequests().at(-1)!.body!, false)
    older = true
    at(24)
    choose('Subtitles', 'embedded-3')
    await wait(() => buttons().some((b) => b.textContent === 'Turn off captions'), 'refusal')
    assert.match(
      win.document.querySelector('#message')!.textContent!,
      /cannot burn these captions into the video/,
    )
    await wait(
      () => sent.some((r) => r.path === `/api/playback/${sessions.at(-1)!.id}/stop`),
      'captionless session stopped',
    )
    assert.equal(nativeState, 'NONE', 'nothing played captionless')
    older = false
    button('Turn off captions')
    await wait(playing, 'cleared')
    body = playbackRequests().at(-1)!.body!
    assert.equal('burnInSubtitleTrack' in body, false)
    assert.equal(body.startTime, 24)
    assert.equal(select('Subtitles')!.value, 'off')

    // Another version discards the file-local index and shows its own reason.
    choose('Subtitles', 'embedded-3')
    await wait(
      () => select('Subtitles')?.value === 'embedded-3' && playing(),
      'burned before switch',
    )
    choose('Version', 'film-sar')
    await wait(
      () => buttons().some((b) => b.textContent === 'Start Version 2 from the beginning'),
      'switch',
    )
    button('Start Version 2 from the beginning')
    await wait(
      () => playing() && playbackRequests().at(-1)!.body!.fileId === 'film-sar',
      'version 2',
    )
    body = playbackRequests().at(-1)!.body!
    assert.equal('burnInSubtitleTrack' in body, false)
    assert.equal(body.startTime, 0)
    assert.equal(option('embedded-3')!.disabled, true)
    assert.match(option('embedded-3')!.textContent!, /not available for non-square pixels/)
    assert.equal(select('Subtitles')!.value, 'off')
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
