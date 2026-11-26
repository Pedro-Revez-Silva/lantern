import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { join } from 'node:path'
import { TvApp } from '../clients/tizen/main.ts'
import type { AvPlay, Track } from '../clients/tizen/avplay.ts'
import type { KeyManager } from '../clients/tizen/credentials.ts'
import { handleRequest } from '../src/server/http.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import { scheduleRecording, DvrWorker, recordingDetails } from '../src/server/dvr.ts'
import { tvFixture } from './helpers/tv.ts'
import { refreshTv, tvGuide, classifyChannel } from '../src/server/tv.ts'
import { video } from './helpers/acquisition.ts'
import type { PlaybackSession } from '../src/lib/types.ts'

async function fixture(t: TestContext) {
  const f = await tvFixture(t)
  f.state.playlistId = 'guide-family'
  await refreshTv(f.store, true)
  f.channel = (await tvGuide(f.store, f.owner)).channels[0]
  classifyChannel(f.store, f.owner, f.channel.id, 6)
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
  const state = {
    native: 'NONE',
    audio: 1,
    text: -1,
    silent: true,
    failSwitch: false,
    failSave: false,
    media: '',
    sessions: [] as PlaybackSession[],
    listener: {} as Parameters<AvPlay['setListener']>[0],
    selections: [] as string[],
    tracks: [
      { type: 'AUDIO', index: 1, extra_info: '{"language":"en","role":"main"}' },
      { type: 'AUDIO', index: 2, extra_info: '{"language":"por"}' },
      { type: 'AUDIO', index: 3, extra_info: '{"language":"pt-PT","role":"main"}' },
      { type: 'AUDIO', index: 4, extra_info: '{"language":"pt-PT","role":"description"}' },
      { type: 'TEXT', index: 5, extra_info: '{"track_lang":"pt-PT"}' },
      { type: 'TEXT', index: 6, extra_info: '{"track_lang":"por"}' },
      { type: 'TEXT', index: 7, extra_info: 'malformed firmware data' },
    ] as Track[],
  }
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.origin !== 'http://lantern.local') return saved.fetch(input, init)
    if (state.failSave && url.pathname === '/api/preferences' && init?.method === 'POST')
      return Response.json({ error: 'Fixture preference save failed.' }, { status: 503 })
    const headers = new Headers(init?.headers)
    headers.set('Origin', 'null')
    const response = await handleRequest(f.store, new Request(url, { ...init, headers }))
    if (
      response.ok &&
      (url.pathname === '/api/playback' ||
        /^\/api\/media-versions\/[^/]+\/playback$/.test(url.pathname)) &&
      init?.method === 'POST'
    )
      state.sessions.push(await response.clone().json())
    return response
  }
  const api: AvPlay = {
    open: (url) => {
      state.media = url
      state.native = 'IDLE'
      state.audio = state.tracks.find((track) => track.type === 'AUDIO')!.index
      state.text = -1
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
    getDuration: () => 4000,
    getCurrentTime: () => 0,
    setDisplayRect: () => {},
    setDisplayMethod: () => {},
    setStreamingProperty: () => {},
    setListener: (listener) => {
      state.listener = listener
    },
    prepareAsync: (done) => {
      state.native = 'READY'
      done()
    },
    seekTo: () => {},
    setSilentSubtitle: (silent) => {
      state.silent = silent
    },
    getTotalTrackInfo: () => state.tracks,
    getCurrentStreamInfo: () =>
      state.tracks.filter((track) =>
        track.type === 'AUDIO'
          ? track.index === state.audio
          : track.type === 'TEXT' && track.index === state.text,
      ),
    setSelectTrack: (type, index) => {
      if (state.failSwitch) throw new Error('Fixture TV rejected this track.')
      assert.ok(state.native === 'PLAYING' || (state.native === 'PAUSED' && type === 'TEXT'))
      assert.ok(state.tracks.some((track) => track.type === type && track.index === index))
      state.selections.push(`${type}:${index}`)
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
  let app = new TvApp('http://lantern.local')
  const wait = async (check: () => boolean) => {
    const deadline = Date.now() + 10000
    while (!check()) {
      if (Date.now() > deadline)
        assert.fail('TV preference view did not settle: ' + win.document.body.textContent)
      await new Promise((done) => setTimeout(done, 10))
    }
  }
  const button = (label: string) => {
    const node = Array.from(win.document.querySelectorAll('button')).find(
      (node) => node.textContent === label,
    )
    assert.ok(node, `Missing button: ${label}`)
    assert.equal(node.disabled, false, label)
    node.click()
  }
  const select = (label: string) => {
    const node = win.document.querySelector(`select[aria-label="${label}"]`)
    assert.ok(node, `Missing select: ${label}`)
    return node as unknown as HTMLSelectElement
  }
  const change = async (label: string, value: string) => {
    const node = select(label)
    node.value = value
    assert.equal(node.value, value, `Unavailable option ${label}: ${value}`)
    node.dispatchEvent(new win.Event('change') as unknown as Event)
    await wait(() => !node.disabled)
  }
  const profile = async (name = 'Guide admin') => {
    await wait(() => win.document.querySelector('h1')?.textContent === 'Who’s watching?')
    button(name)
    await wait(
      () =>
        win.document.querySelector('h1')?.textContent === 'Your library.' &&
        !!win.document.querySelector('.grid'),
    )
  }
  const live = async () => {
    button('Live TV')
    await wait(() => !!win.document.querySelector('.grid button'))
    ;(win.document.querySelector('.grid button') as unknown as HTMLButtonElement).click()
    await wait(
      () =>
        !!Array.from(win.document.querySelectorAll('button')).find(
          (button) => button.textContent === 'Watch channel',
        ),
    )
    button('Watch channel')
    await wait(
      () =>
        state.native === 'PLAYING' &&
        !!win.document.querySelector('select[aria-label="Subtitles"]'),
    )
  }
  const back = async (title = 'Live TV.') => {
    win.document.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
    await wait(
      () =>
        !win.document.body.classList.contains('playing') &&
        win.document.querySelector('h1')?.textContent === title,
    )
  }
  return {
    ...f,
    win,
    state,
    api,
    wait,
    button,
    select,
    change,
    live,
    back,
    profile,
    preferences: (id = f.owner.id) =>
      JSON.parse(f.store.one('SELECT preferences FROM profiles WHERE id=?', id)!.preferences),
    async start() {
      await app.start()
      await approvePairing(
        f.store,
        f.device,
        f.owner,
        f.store.one('SELECT code FROM tv_pairing')!.code,
        'public-guide-fixture',
      )
      await profile()
    },
    async restart() {
      await app.dispose()
      app = new TvApp('http://lantern.local')
      await app.start()
      await profile()
    },
    async dispose() {
      await app.dispose()
      await win.happyDOM.abort()
      for (const name of ['window', 'document'] as const) {
        if (saved[name]) Object.defineProperty(globalThis, name, saved[name]!)
        else Reflect.deleteProperty(globalThis, name)
      }
      globalThis.fetch = saved.fetch
    },
  }
}

test('TV playback settings persist across restart, remap reordered live and recording tracks, and remain private to each profile', async (t) => {
  const f = await fixture(t)
  try {
    f.store.options.recordingsRoot = join(f.root, 'archive')
    const recording = await scheduleRecording(f.store, f.owner, f.channel.id, {
      durationSeconds: 60,
    })
    const worker = new DvrWorker(f.store)
    await worker.tick()
    await worker.settled()
    assert.equal(recordingDetails(f.store, f.owner, recording.id).available, true)
    await f.start()
    f.button('Playback settings')
    await f.wait(() => !!f.win.document.querySelector('select[aria-label="Audio language"]'))
    await f.change('Audio language', 'pt-PT')
    await f.change('Preferred audio role', 'description')
    await f.change('Subtitle language', 'pt-PT')
    await f.change('Film and series quality', '360')
    f.button('Save playback settings')
    await f.wait(
      () => f.win.document.getElementById('message')!.textContent === 'Playback settings saved.',
    )
    assert.deepEqual(f.preferences(), {
      audioLanguage: 'pt-PT',
      audioRole: 'description',
      subtitleLanguage: 'pt-PT',
      qualityCap: 360,
    })
    await f.live()
    assert.equal(f.state.audio, 4)
    assert.equal(f.state.text, 5)
    assert.equal(f.state.silent, false)
    await f.change('Audio', '1')
    assert.equal(f.preferences().audioLanguage, 'en')
    assert.equal(f.preferences().audioRole, 'main')
    f.state.listener.onsubtitlechange?.(20, '<b>Repeat cue</b>')
    f.state.listener.onsubtitlechange?.(2000, '<b>Repeat cue</b>')
    await new Promise((done) => setTimeout(done, 60))
    assert.equal(f.win.document.getElementById('captions')!.textContent, 'Repeat cue')
    await f.change('Subtitles', 'off')
    f.state.listener.onsubtitlechange?.(2000, 'Late hidden cue')
    assert.equal(f.win.document.getElementById('captions')!.textContent, '')
    assert.equal(f.preferences().subtitleLanguage, 'off')
    await f.change('Subtitles', '5')
    assert.equal(f.preferences().subtitleLanguage, 'pt-PT')
    await f.back()
    f.state.tracks = f.state.tracks
      .map((track) => ({ ...track, index: track.index + 100 }))
      .reverse()
    await f.restart()
    await f.live()
    assert.equal(f.state.audio, 101)
    assert.equal(f.state.text, 105)
    assert.equal(f.select('Audio').value, '101')
    assert.equal(f.select('Subtitles').value, '105')
    await f.back()
    f.button('Recordings')
    await f.wait(
      () =>
        !!Array.from(f.win.document.querySelectorAll('button')).find((button) =>
          button.textContent?.startsWith(recording.title + ' · '),
        ),
    )
    Array.from(f.win.document.querySelectorAll('button'))
      .find((button) => button.textContent?.startsWith(recording.title + ' · '))!
      .click()
    await f.wait(
      () =>
        !!Array.from(f.win.document.querySelectorAll('button')).find(
          (button) => button.textContent === 'Play recording',
        ),
    )
    f.button('Play recording')
    await f.wait(
      () =>
        f.state.native === 'PLAYING' &&
        !!f.win.document.querySelector('select[aria-label="Subtitles"]'),
    )
    assert.ok(f.state.media.includes(`/recordings/${recording.id}/master.m3u8`))
    assert.equal(f.state.audio, 101)
    assert.equal(f.state.text, 105)
    await f.back(recording.title)
    await f.back('Your recordings.')
    const ownerPreferences = f.preferences()
    f.button('Switch profile · Guide admin')
    await f.profile('Child')
    f.button('Playback settings')
    await f.wait(() => !!f.win.document.querySelector('select[aria-label="Audio language"]'))
    assert.equal(f.select('Audio language').value, 'original')
    assert.equal(f.select('Subtitle language').value, 'en')
    await f.change('Subtitle language', 'off')
    f.button('Save playback settings')
    await f.wait(() => f.preferences(f.child.id).subtitleLanguage === 'off')
    assert.deepEqual(f.preferences(), ownerPreferences)
    await f.live()
    assert.equal(f.state.silent, true)
    assert.equal(f.select('Subtitles').value, 'off')
  } finally {
    await f.dispose()
  }
})

test('TV track failures keep saved preferences, paused audio stays paused and unlabelled choices only apply to current playback', async (t) => {
  const f = await fixture(t)
  try {
    f.store.run(
      'UPDATE profiles SET preferences=? WHERE id=?',
      JSON.stringify({ audioLanguage: 'en', subtitleLanguage: 'off' }),
      f.owner.id,
    )
    await f.start()
    await f.live()
    const initial = f.preferences()
    f.api.pause()
    await f.change('Audio', '2')
    assert.equal(f.state.native, 'PAUSED')
    assert.match(f.win.document.getElementById('message')!.textContent!, /Resume playback/)
    assert.equal(f.select('Audio').value, '1')
    assert.deepEqual(f.preferences(), initial)
    f.api.play()
    f.state.failSwitch = true
    await f.change('Audio', '2')
    assert.equal(f.state.audio, 1)
    assert.deepEqual(f.preferences(), initial)
    f.state.failSwitch = false
    f.state.failSave = true
    await f.change('Audio', '2')
    assert.equal(f.state.audio, 1)
    assert.equal(f.select('Audio').value, '1')
    assert.deepEqual(f.preferences(), initial)
    await f.change('Subtitles', '5')
    assert.equal(f.state.silent, true)
    assert.equal(f.select('Subtitles').value, 'off')
    f.state.listener.onsubtitlechange?.(1000, 'Should remain hidden')
    assert.equal(f.win.document.getElementById('captions')!.textContent, '')
    f.state.failSave = false
    await f.change('Audio', '2')
    assert.equal(f.preferences().audioLanguage, 'pt')
    await f.change('Subtitles', '7')
    assert.equal(f.state.text, 7)
    assert.equal(f.preferences().subtitleLanguage, 'off')
    assert.match(f.win.document.getElementById('message')!.textContent!, /this playback only/)
    await f.back()
    await f.live()
    assert.equal(f.state.audio, 2)
    assert.equal(f.select('Subtitles').value, 'off')
    assert.equal(f.state.silent, true)
  } finally {
    await f.dispose()
  }
})

test('TV film playback uses the saved language and quality settings and retains edits when the stream is reopened', async (t) => {
  const f = await fixture(t)
  try {
    f.store.options.mediaRoot = f.root
    f.store.options.playbackCacheRoot = join(f.root, 'vod-cache')
    await video(f.root, 'eng', 'film.mp4', '640x360')
    f.store.run(
      "INSERT INTO titles (id,name,age_rating,year) VALUES ('film','Preference film',6,2026)",
    )
    f.store.run(
      "INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES ('film-file','film',?,'video/mp4',0.5,'360p')",
      join(f.root, 'film.mp4'),
    )
    await f.start()
    f.button('Playback settings')
    await f.wait(() => !!f.win.document.querySelector('select[aria-label="Audio language"]'))
    await f.change('Audio language', 'en')
    await f.change('Subtitle language', 'off')
    await f.change('Film and series quality', '240')
    f.button('Save playback settings')
    await f.wait(() => f.preferences().qualityCap === 240)
    f.button('Library')
    await f.wait(() => !!f.win.document.querySelector('.card'))
    ;(f.win.document.querySelector('.card') as unknown as HTMLButtonElement).click()
    await f.wait(
      () =>
        !!Array.from(f.win.document.querySelectorAll('button')).find(
          (button) => button.textContent === 'Play',
        ),
    )
    f.button('Play')
    await f.wait(() => !!f.win.document.querySelector('select[aria-label="Quality"]'))
    const first = f.state.sessions[0]
    assert.equal(first.audio.find((track) => track.index === first.selectedAudio)?.language, 'en')
    assert.ok(first.levels.length > 0 && first.levels.every((level) => level.height <= 240))
    assert.equal(f.select('Quality').value, '240')
    assert.equal(f.select('Subtitles').value, 'off')
    const audioIndex = String(first.selectedAudio)
    await f.change('Audio', audioIndex)
    await f.wait(
      () =>
        f.state.sessions.length === 2 &&
        !!f.win.document.querySelector('select[aria-label="Quality"]'),
    )
    assert.equal(f.preferences().audioLanguage, 'en')
    assert.equal(f.preferences().audioRole, 'main')
    await f.change('Quality', '360')
    await f.wait(
      () =>
        f.state.sessions.length === 3 &&
        !!f.win.document.querySelector('select[aria-label="Quality"]'),
    )
    assert.equal(f.preferences().qualityCap, 360)
    assert.equal(f.select('Quality').value, '360')
    assert.equal(f.select('Audio').value, audioIndex)
    assert.equal(Math.max(...f.state.sessions[2].levels.map((level) => level.height)), 360)
    await f.back('Preference film')
  } finally {
    await f.dispose()
  }
})
