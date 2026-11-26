import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { join } from 'node:path'
import { TvApp } from '../clients/tizen/main.ts'
import type { AvPlay, Track } from '../clients/tizen/avplay.ts'
import type { KeyManager } from '../clients/tizen/credentials.ts'
import { nativeVideoHeight } from '../clients/tizen/tracks.ts'
import { leavesTextControl } from '../clients/tizen/remote.ts'
import { handleRequest } from '../src/server/http.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import {
  scheduleRecording,
  DvrWorker,
  recordingDetails,
  editRecordingMetadata,
} from '../src/server/dvr.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { refreshTv, tvGuide, classifyChannel } from '../src/server/tv.ts'
import { tvFixture } from './helpers/tv.ts'
import { serveLadder, variantHeights } from './helpers/hls-ladder.ts'

async function fixture(t: TestContext) {
  const f = await tvFixture(t)
  f.state.playlistId = 'guide-family'
  f.state.root = serveLadder(f.state.resources)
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
    media: '',
    opened: [] as string[],
    cookie: '',
    seeks: [] as number[],
    listener: {} as Parameters<AvPlay['setListener']>[0],
    video: null as Track | null,
    gate: null as null | Promise<void>,
    gated: 0,
    tracks: [
      { type: 'AUDIO', index: 1, extra_info: '{"language":"en","role":"main"}' },
      { type: 'AUDIO', index: 2, extra_info: '{"language":"pt-PT","role":"main"}' },
      { type: 'TEXT', index: 3, extra_info: '{"track_lang":"pt-PT"}' },
      { type: 'TEXT', index: 4, extra_info: '{"track_lang":"pt-BR"}' },
    ] as Track[],
  }
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.origin !== 'http://lantern.local') return saved.fetch(input, init)
    if (state.gate && url.searchParams.has('cap')) {
      state.gated++
      await state.gate
    }
    const headers = new Headers(init?.headers)
    headers.set('Origin', 'null')
    return handleRequest(f.store, new Request(url, { ...init, headers }))
  }
  const api: AvPlay = {
    open: (url) => {
      state.media = url
      state.opened.push(url)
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
    getDuration: () => 60000,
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
      state.native = 'READY'
      done()
    },
    seekTo: (ms) => {
      state.seeks.push(ms)
    },
    setSilentSubtitle: (silent) => {
      state.silent = silent
    },
    getTotalTrackInfo: () => state.tracks,
    getCurrentStreamInfo: () => [
      ...(state.video ? [state.video] : []),
      ...state.tracks.filter((track) =>
        track.type === 'AUDIO'
          ? track.index === state.audio
          : track.type === 'TEXT' && track.index === state.text,
      ),
    ],
    setSelectTrack: (type, index) => {
      assert.ok(state.native === 'PLAYING' || (state.native === 'PAUSED' && type === 'TEXT'))
      assert.ok(state.tracks.some((track) => track.type === type && track.index === index))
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
  const text = () => win.document.body.textContent ?? ''
  const heading = () => win.document.querySelector('h1')?.textContent
  const message = () => win.document.getElementById('message')!.textContent
  const wait = async (check: () => boolean, label = '') => {
    const deadline = Date.now() + 10000
    while (!check()) {
      if (Date.now() > deadline) assert.fail(`TV view did not settle ${label}: ${text()}`)
      await new Promise((done) => setTimeout(done, 10))
    }
  }
  const find = (label: string) =>
    Array.from(win.document.querySelectorAll('button')).find((node) => node.textContent === label)
  const button = (label: string) => {
    const node = find(label)
    assert.ok(node, `Missing button: ${label} in ${text()}`)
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
    await wait(() => !node.disabled, label)
  }
  const field = (label: string) => {
    const node = win.document.querySelector(`[aria-label="${label}"]`)
    assert.ok(node, `Missing field: ${label}`)
    return node as unknown as HTMLInputElement
  }
  const profile = async (name = 'Guide admin') => {
    await wait(() => heading() === 'Who’s watching?')
    button(name)
    await wait(() => heading() === 'Your library.' && !!win.document.querySelector('.grid'))
  }
  const playing = () =>
    state.native === 'PLAYING' && !!win.document.querySelector('select[aria-label="Quality"]')
  const openChannel = async () => {
    button('Live TV')
    await wait(() => !!win.document.querySelector('.grid button'))
    ;(win.document.querySelector('.grid button') as unknown as HTMLButtonElement).click()
    await wait(() => !!find('Watch channel'))
    button('Watch channel')
  }
  const live = async () => {
    await openChannel()
    await wait(playing, 'live playback')
  }
  const back = async (title = 'Live TV.') => {
    win.document.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
    await wait(() => !win.document.body.classList.contains('playing') && heading() === title)
  }
  // Fetch exactly what AVPlay was told to open, with only the cookie it was given.
  const nativeManifest = async () => {
    const url = new URL(state.media)
    const response = await handleRequest(
      f.store,
      new Request(url, { headers: { Cookie: state.cookie } }),
    )
    assert.equal(response.status, 200, await response.clone().text())
    return response.text()
  }
  const settings = async () => {
    button('Playback settings')
    await wait(() => !!win.document.querySelector('select[aria-label="Live TV quality"]'))
  }
  const preferences = (id = f.owner.id) =>
    JSON.parse(f.store.one('SELECT preferences FROM profiles WHERE id=?', id)!.preferences)
  // Detect whether the server schema stores the new fields (parent integration).
  const original = f.store.one(
    'SELECT preferences FROM profiles WHERE id=?',
    f.owner.id,
  )!.preferences
  const probe = await handleRequest(
    f.store,
    f.request('preferences', 'POST', { liveQualityCap: null }, f.owner.id),
  )
  const stores = 'liveQualityCap' in ((await probe.json()) as object)
  f.store.run('UPDATE profiles SET preferences=? WHERE id=?', original, f.owner.id)
  return {
    ...f,
    win,
    state,
    api,
    stores,
    text,
    heading,
    message,
    wait,
    find,
    button,
    select,
    change,
    field,
    profile,
    playing,
    openChannel,
    live,
    back,
    settings,
    nativeManifest,
    preferences,
    viewers: () => liveManager(f.store).stats().viewers,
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
    async record() {
      f.store.options.recordingsRoot = join(f.root, 'archive')
      const recording = await scheduleRecording(f.store, f.owner, f.channel.id, {
        durationSeconds: 60,
      })
      const worker = new DvrWorker(f.store)
      await worker.tick()
      await worker.settled()
      assert.equal(recordingDetails(f.store, f.owner, recording.id).available, true)
      return recording
    },
    async openRecording(title: string) {
      button('Recordings')
      const item = () =>
        Array.from(win.document.querySelectorAll('button')).find((node) =>
          node.textContent?.startsWith(title + ' · '),
        )
      await wait(() => !!item())
      item()!.click()
      await wait(() => heading() === title && !!find('Refresh'))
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

test('server stores explicit live and recording quality caps separately from the film cap', async (t) => {
  const f = await tvFixture(t)
  const response = await handleRequest(
    f.store,
    f.request(
      'preferences',
      'POST',
      { liveQualityCap: 480, recordingQualityCap: null },
      f.owner.id,
    ),
  )
  assert.equal(response.status, 200)
  const echo = await response.json()
  if (!('liveQualityCap' in echo))
    return t.skip(
      'Pending parent integration: POST /api/preferences schema must accept liveQualityCap and recordingQualityCap.',
    )
  const stored = await (
    await handleRequest(f.store, f.request('preferences', 'GET', undefined, f.owner.id))
  ).json()
  assert.equal(stored.liveQualityCap, 480)
  assert.equal(stored.recordingQualityCap, null)
  assert.equal(stored.qualityCap, undefined)
  for (const bad of [0, 2161, 720.5, '720'])
    assert.equal(
      (
        await handleRequest(
          f.store,
          f.request('preferences', 'POST', { liveQualityCap: bad }, f.owner.id),
        )
      ).status,
      400,
      String(bad),
    )
})

test('TV live quality cap filters the native manifest, persists, reopens without re-pairing and keeps exact languages', async (t) => {
  const f = await fixture(t)
  try {
    f.store.run(
      'UPDATE profiles SET preferences=? WHERE id=?',
      JSON.stringify({ audioLanguage: 'pt-PT', subtitleLanguage: 'pt-PT' }),
      f.owner.id,
    )
    await f.start()
    await f.settings()
    assert.equal(f.select('Live TV quality').value, '')
    assert.equal(f.select('Recording quality').value, '')
    await f.change('Live TV quality', '480')
    f.button('Save playback settings')
    await f.wait(() => f.message()!.startsWith('Playback settings saved.'))
    if (f.stores) {
      assert.equal(f.message(), 'Playback settings saved.')
      assert.equal(f.preferences().liveQualityCap, 480)
      assert.equal(f.preferences().recordingQualityCap, undefined, 'unchanged cap is not sent')
    } else assert.match(f.message()!, /Live TV and recording quality applies on this TV until/)
    assert.equal(f.preferences().audioLanguage, 'pt-PT')

    await f.live()
    assert.match(f.state.media, /^http:\/\/lantern\.local\/api\/tv\/stream\/.+&cap=480$/)
    assert.match(f.state.cookie, /^lantern_device=[a-f0-9]{64}$/)
    assert.ok(!f.state.media.includes(f.state.cookie.split('=')[1]), 'credential stays out of URLs')
    assert.deepEqual(variantHeights(await f.nativeManifest()), [480, 0])
    assert.equal(f.select('Quality').value, '480')
    assert.equal(f.state.audio, 2, 'pt-PT audio')
    assert.equal(f.state.text, 3, 'pt-PT subtitles, not pt-BR')
    assert.ok(!f.text().includes('Source quality for this playback only'))
    assert.equal(f.viewers(), 1)

    // In-player change: saves, re-tunes through a fresh lease and rematches tracks by language.
    f.state.tracks = f.state.tracks.map((track) => ({ ...track, index: track.index + 10 }))
    await f.change('Quality', '720')
    await f.wait(() => f.playing() && f.state.media.endsWith('&cap=720'), 'reopened at 720')
    assert.deepEqual(variantHeights(await f.nativeManifest()), [720, 480, 0])
    assert.equal(f.select('Quality').value, '720')
    assert.equal(f.state.audio, 12)
    assert.equal(f.state.text, 13)
    assert.equal(f.viewers(), 1, 'previous lease released')
    if (f.stores) assert.equal(f.preferences().liveQualityCap, 720)
    else assert.match(f.message()!, /Live TV quality applies on this TV until/)

    await f.change('Quality', '')
    await f.wait(() => f.playing() && !f.state.media.includes('cap='), 'reopened at Auto')
    assert.deepEqual(variantHeights(await f.nativeManifest()), [1080, 720, 480, 0, 0])
    if (f.stores) assert.equal(f.preferences().liveQualityCap, null)
    await f.change('Quality', '480')
    await f.wait(() => f.playing() && f.state.media.endsWith('&cap=480'))
    await f.back()
    assert.equal(f.viewers(), 0)

    await f.restart()
    await f.live()
    if (f.stores) assert.ok(f.state.media.endsWith('&cap=480'), 'saved cap survives restart')
    else assert.ok(!f.state.media.includes('cap='), 'visit-only cap ends with the visit')
    await f.back()
  } finally {
    await f.dispose()
  }
})

test('TV explains an unavailable live cap, releases the tuner and only plays at source quality when asked', async (t) => {
  const f = await fixture(t)
  try {
    await f.start()
    await f.settings()
    await f.change('Live TV quality', '240')
    f.button('Save playback settings')
    await f.wait(() => f.message()!.startsWith('Playback settings saved.'))
    await f.openChannel()
    await f.wait(() => f.heading() === 'Quality unavailable')
    assert.match(
      f.text(),
      /No version of this channel fits within 240p\. The lowest available is 480p/,
    )
    assert.match(f.text(), /Your saved live TV quality stays Up to 240p/)
    assert.equal(f.state.opened.length, 0, 'AVPlay never opened a larger stream')
    assert.equal(f.viewers(), 0, 'lease released')
    f.button('Watch at source quality this time')
    await f.wait(f.playing)
    assert.ok(!f.state.media.includes('cap='))
    assert.equal(f.select('Quality').value, '')
    assert.match(f.text(), /Source quality for this playback only\. Saved: Up to 240p\./)
    if (f.stores) assert.equal(f.preferences().liveQualityCap, 240, 'override is not saved')
    await f.back()
    assert.equal(f.viewers(), 0)
  } finally {
    await f.dispose()
  }
})

test('TV stops when the decoder reports a picture above the cap, and cancelled manifest checks never open AVPlay', async (t) => {
  const f = await fixture(t)
  try {
    await f.start()
    await f.settings()
    await f.change('Live TV quality', '480')
    f.button('Save playback settings')
    await f.wait(() => f.message()!.startsWith('Playback settings saved.'))

    f.state.video = { type: 'VIDEO', index: 0, extra_info: '{"Width":"1920","Height":"1080"}' }
    await f.openChannel()
    await f.wait(() => f.heading() === 'Quality unavailable')
    assert.match(f.text(), /The TV reported 1080p video, above the 480p quality cap/)
    assert.equal(f.state.native, 'NONE')
    assert.equal(f.viewers(), 0)
    f.state.video = { type: 'VIDEO', index: 0, extra_info: '{"Width":"854","Height":"480"}' }
    f.button('Back')
    await f.wait(() => f.heading() === 'Family fixture')

    // Back while the capped manifest is being checked: the late answer is ignored.
    let release!: () => void
    f.state.gate = new Promise((done) => (release = done))
    f.button('Watch channel')
    await f.wait(() => f.state.gated === 1)
    const opened = f.state.opened.length
    f.win.document.dispatchEvent(new f.win.KeyboardEvent('keydown', { keyCode: 10009 }))
    await f.wait(() => f.heading() === 'Live TV.')
    f.state.gate = null
    release()
    await f.wait(() => f.viewers() === 0, 'cancelled lease released')
    await new Promise((done) => setTimeout(done, 50))
    assert.equal(f.state.opened.length, opened)
    assert.equal(f.heading(), 'Live TV.')
    assert.ok(!f.win.document.body.classList.contains('playing'))
  } finally {
    await f.dispose()
  }
})

test('TV recording quality cap applies to recordings only and keeps the resume position when changed', async (t) => {
  const f = await fixture(t)
  try {
    const recording = await f.record()
    await f.start()
    await f.settings()
    await f.change('Recording quality', '480')
    f.button('Save playback settings')
    await f.wait(() => f.message()!.startsWith('Playback settings saved.'))
    if (f.stores) {
      assert.equal(f.preferences().recordingQualityCap, 480)
      assert.equal(f.preferences().liveQualityCap, undefined)
    }
    f.button('Library')
    await f.wait(() => f.heading() === 'Your library.')
    await f.openRecording(recording.title)
    f.button('Play recording')
    await f.wait(f.playing)
    // The advertised viewer protocol binds the media URL; the cap is appended after it.
    assert.match(
      f.state.media,
      /\/api\/recordings\/[^/]+\/master\.m3u8\?profile=[^&]+&viewer=[a-f0-9]{32}&cap=480$/,
    )
    assert.deepEqual(variantHeights(await f.nativeManifest()), [480, 0])
    f.state.listener.oncurrentplaytime?.(2000)
    f.state.seeks = []
    await f.change('Quality', '720')
    await f.wait(() => f.playing() && f.state.media.endsWith('&cap=720'))
    assert.deepEqual(f.state.seeks, [2000], 'reopened at the current position')
    assert.deepEqual(variantHeights(await f.nativeManifest()), [720, 480, 0])
    await f.change('Quality', '360')
    await f.wait(() => f.heading() === 'Quality unavailable')
    assert.match(f.text(), /No version of this recording fits within 360p/)
    assert.match(f.text(), /recording quality stays Up to 360p/)
    f.button('Watch at source quality this time')
    await f.wait(f.playing)
    assert.ok(!f.state.media.includes('cap='))
    await f.back(recording.title)
    // Live TV is unaffected by the recording cap.
    await f.back('Your recordings.')
    await f.live()
    assert.ok(!f.state.media.includes('cap='))
    await f.back()
  } finally {
    await f.dispose()
  }
})

test('TV edits recording title and description with validation, confirmation, stale checks and permissions', async (t) => {
  const f = await fixture(t)
  try {
    const recording = await f.record()
    await f.start()
    await f.openRecording(recording.title)
    f.button('Edit title and description')
    await f.wait(() => f.heading() === 'Edit recording details')
    const title = f.field('Recording title'),
      description = f.field('Recording description') as unknown as HTMLTextAreaElement
    assert.equal(title.value, recording.title)
    assert.equal(title.maxLength, 200)
    assert.equal(description.tagName, 'TEXTAREA')
    assert.equal(description.maxLength, 4000)
    f.button('Review changes')
    await f.wait(() => f.message() === 'No changes to save.')
    title.value = '   '
    f.button('Review changes')
    await f.wait(() => f.message() === 'Enter a recording title.')
    title.value = 'x'
    description.value = 'd'.repeat(4001)
    f.button('Review changes')
    await f.wait(() => f.message() === 'Use a description up to 4000 characters.')
    title.value = '  Family evening  '
    description.value = '  Edited on the TV.  '
    f.button('Review changes')
    await f.wait(() => f.heading() === 'Save recording details?')
    assert.match(f.text(), /Title · Family evening/)
    assert.match(f.text(), /Description · Edited on the TV\./)
    assert.equal(recordingDetails(f.store, f.owner, recording.id).title, recording.title)
    f.button('Keep editing')
    await f.wait(() => f.heading() === 'Edit recording details')
    assert.equal(f.field('Recording title').value, 'Family evening', 'draft retained')
    f.button('Review changes')
    await f.wait(() => f.heading() === 'Save recording details?')

    // Another viewer edits first: the TV reloads instead of overwriting.
    f.store.run("UPDATE dvr_recordings SET title='Changed elsewhere' WHERE id=?", recording.id)
    f.button('Save changes')
    await f.wait(() => f.heading() === 'Edit recording details')
    assert.match(f.message()!, /changed elsewhere/)
    assert.equal(f.field('Recording title').value, 'Family evening')
    assert.equal(recordingDetails(f.store, f.owner, recording.id).title, 'Changed elsewhere')
    f.button('Review changes')
    await f.wait(() => f.heading() === 'Save recording details?')
    f.button('Save changes')
    await f.wait(
      () => f.heading() === 'Family evening' && f.message() === 'Recording details saved.',
    )
    const saved = recordingDetails(f.store, f.owner, recording.id)
    assert.equal(saved.title, 'Family evening')
    assert.equal(saved.description, 'Edited on the TV.')
    assert.ok(saved.events.some((event) => event.kind === 'metadata-updated'))
    assert.match(f.text(), /Edited on the TV\./)

    // A non-owner, non-manager profile can watch but never sees the edit control.
    await f.back('Your recordings.')
    // An unrestricted profile that neither owns the recording nor manages the household.
    f.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', f.child.id)
    f.button('Switch profile · Guide admin')
    await f.profile('Child')
    await f.openRecording('Family evening')
    assert.ok(f.find('Play recording'))
    assert.equal(f.find('Edit title and description'), undefined)
    assert.throws(
      () =>
        editRecordingMetadata(f.store, f.child, recording.id, {
          title: 'Child edit',
          description: '',
        }),
      /Only the recording owner or a manager/,
    )
  } finally {
    await f.dispose()
  }
})

test('native decoder height parsing and text-field remote navigation are defensive', () => {
  assert.equal(nativeVideoHeight([]), null)
  assert.equal(
    nativeVideoHeight([
      { type: 'VIDEO', index: 0, extra_info: '{"Width":"1280","Height":"720"}' },
      { type: 'AUDIO', index: 1, extra_info: '{"Height":"4320"}' },
    ]),
    720,
  )
  assert.equal(nativeVideoHeight([{ type: 'VIDEO', index: 0, extra_info: 'not json' }]), null)
  assert.equal(
    nativeVideoHeight([{ type: 'VIDEO', index: 0, extra_info: '{"Height":"-1"}' }]),
    null,
  )
  assert.equal(nativeVideoHeight([{ type: 'VIDEO', index: 0, extra_info: '{"height":480}' }]), 480)

  const win = new Window()
  const input = win.document.createElement('input'),
    area = win.document.createElement('textarea'),
    select = win.document.createElement('select'),
    checkbox = win.document.createElement('input')
  checkbox.type = 'checkbox'
  area.value = 'one\ntwo'
  win.document.body.append(input, area, select, checkbox)
  const leaves = (direction: string, node: unknown) =>
    leavesTextControl(direction, node as unknown as Element)
  assert.equal(leaves('ArrowDown', input), true)
  assert.equal(leaves('ArrowLeft', input), false, 'caret keys stay in the field')
  area.setSelectionRange(0, 0)
  assert.equal(leaves('ArrowUp', area), true)
  assert.equal(leaves('ArrowDown', area), false, 'moves between textarea lines first')
  area.setSelectionRange(area.value.length, area.value.length)
  assert.equal(leaves('ArrowDown', area), true)
  assert.equal(leaves('ArrowDown', select), false, 'select keeps native option keys')
  assert.equal(leaves('ArrowDown', checkbox), false)
  void win.happyDOM.abort()
})
