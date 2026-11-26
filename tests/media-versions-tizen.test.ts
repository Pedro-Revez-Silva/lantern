import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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
import { saveVersionProgress, setMediaVersionLabel } from '../src/server/media-versions.ts'
import { versionVideo, versionedHandler } from './helpers/media-versions.ts'
import { sha256, writeOwner } from './helpers/subtitle-evidence.ts'

test('TV client plays the remembered version, isolates its tracks and switches only after explicit confirmation', async () => {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await mkdtemp(resolve('.data/test-tmp/media-versions-tizen-'))
  const store = new Store(':memory:', { mediaRoot: root, playbackCacheRoot: join(root, 'cache') })
  const win = new Window({ url: 'file:///lantern/index.html' })
  const saved = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    fetch: globalThis.fetch,
  }
  let app: TvApp | undefined
  let releaseSave: (() => void) | undefined
  let evidenceGate: Promise<void> | null = null
  let releaseEvidence: (() => void) | undefined
  try {
    const password = 'public-tv-version-fixture',
      account = await createAccount(store, 'version-owner', password, 'Household')
    const raw = id() + id(),
      device = digest(raw)
    store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
    attachAccount(store, device, account)
    const owner = profiles(store, device)[0]
    await selectProfile(store, device, owner.id)
    store.run("INSERT INTO titles (id,name,age_rating,year) VALUES ('film','Fixture film',12,2026)")
    const a = await versionVideo(join(root, 'film', 'a.mp4'), { seconds: 60 })
    const b = await versionVideo(join(root, 'film', 'b.mp4'), {
      seconds: 70,
      size: '320x180',
      audio: ['eng', 'por'],
    })
    store.run(
      "INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES ('film-a','film',?,'video/mp4',60,'90p'),('film-b','film',?,'video/mp4',70,'180p')",
      a,
      b,
    )
    for (const [subId, fileId, language, label] of [
      ['sub-a', 'film-a', 'en', 'English · A'],
      ['sub-b', 'film-b', 'pt-PT', 'Português · B'],
    ]) {
      const path = join(root, `${subId}.vtt`)
      await writeFile(path, 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nSidecar\n')
      store.run(
        'INSERT INTO subtitles (id,file_id,path,language,label) VALUES (?,?,?,?,?)',
        subId,
        fileId,
        path,
        language,
        label,
      )
    }
    store.options.subtitleEvidence = { catalogue: join(root, 'ownership.sqlite') }
    writeOwner(store.options.subtitleEvidence.catalogue, [
      {
        path: a,
        language: 'en',
        output: join(root, 'sub-a.vtt'),
        sha: await sha256(join(root, 'sub-a.vtt')),
      },
      {
        path: b,
        language: 'pt-PT',
        output: join(root, 'sub-b.vtt'),
        sha: await sha256(join(root, 'sub-b.vtt')),
        data: {
          content: { status: 'translated_text_unverified' },
          timing: { method: 'ffsubsync_vad' },
        },
      },
    ])
    const ownerProfile = active(store, device)
    setMediaVersionLabel(store, ownerProfile, 'film', 'film-a', {
      label: null,
      edition: 'theatrical',
      expectedRevision: 0,
    })
    setMediaVersionLabel(store, ownerProfile, 'film', 'film-b', {
      label: 'Director’s cut',
      edition: 'directors-cut',
      expectedRevision: 0,
    })
    saveVersionProgress(store, ownerProfile, 'film', {
      itemId: 'film',
      fileId: 'film-b',
      position: 30,
      duration: 70,
      completed: false,
    })

    win.document.body.innerHTML =
      '<main id="app"></main><div id="controls"></div><p id="message"></p><div id="captions"></div><div id="position"></div>'
    Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
    Object.defineProperty(globalThis, 'document', { configurable: true, value: win.document })
    const handle = versionedHandler(store)
    const sent: { path: string; method: string; body: Record<string, unknown> | null }[] = []
    let saveGate: Promise<void> | null = null,
      saveEntered: (() => void) | null = null,
      stopsCompleted = 0
    globalThis.fetch = async (input, init) => {
      const headers = new Headers(init?.headers)
      headers.set('Origin', 'null')
      const url = new URL(String(input))
      sent.push({
        path: url.pathname + url.search,
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      })
      if (saveGate && /\/progress$/.test(url.pathname) && init?.method === 'POST') {
        saveEntered?.()
        await saveGate
      }
      const result = await handle(new Request(String(input), { ...init, headers }))
      if (url.pathname.startsWith('/api/subtitle-evidence/') && evidenceGate) await evidenceGate
      if (/\/stop$/.test(url.pathname)) stopsCompleted++
      return result
    }
    const playbackRequests = () =>
      sent.filter((r) => r.method === 'POST' && /\/playback$/.test(r.path))
    let nativeState = 'NONE',
      time = 0,
      media = '',
      cookie = '',
      seekedTo = -1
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
      getDuration: () => 70000,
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
        seekedTo = ms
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
      const end = Date.now() + 15000
      while (!check()) {
        if (Date.now() > end)
          assert.fail(`TV view did not reach ${what}: ` + win.document.body.textContent)
        await new Promise((resolveWait) => setTimeout(resolveWait, 20))
      }
    }
    const buttons = () =>
      Array.from(win.document.querySelectorAll('button')).map((el) => el.textContent ?? '')
    const button = (text: string | RegExp) => {
      const value = Array.from(win.document.querySelectorAll('button')).find((el) =>
        typeof text === 'string' ? el.textContent === text : text.test(el.textContent ?? ''),
      )
      assert.ok(value, `Missing button: ${text} in ${buttons().join(' | ')}`)
      value.click()
    }
    const select = (label: string) =>
      win.document.querySelector(
        `select[aria-label="${label}"]`,
      ) as unknown as HTMLSelectElement | null
    const options = (label: string) =>
      Array.from(select(label)?.querySelectorAll('option') ?? []).map((o) => o.textContent ?? '')
    const choose = (label: string, value: string) => {
      const el = select(label)!
      el.value = value
      el.dispatchEvent(new win.Event('change') as unknown as Event)
    }
    const playing = () => nativeState === 'PLAYING' && !!select('Subtitles')

    app = new TvApp('http://lantern.local')
    await app.start()
    const pair = store.one('SELECT code FROM tv_pairing')!
    await approvePairing(store, device, active(store, device), pair.code, password)
    await wait(() => win.document.querySelector('h1')?.textContent === 'Who’s watching?', 'picker')
    button('Household')
    await wait(() => !!win.document.querySelector('.card'), 'library')
    Array.from(win.document.querySelectorAll('button'))
      .find((el) => el.classList.contains('card') && el.textContent?.includes('Fixture film'))!
      .click()
    await wait(() => buttons().includes('Choose version'), 'details with versions')
    assert.ok(buttons().includes('Resume'))

    // Ordinary Resume opens the remembered version at its own position.
    button('Resume')
    await wait(playing, 'playing B')
    let opened = playbackRequests().at(-1)!
    assert.equal(opened.path, '/api/media-versions/film/playback')
    assert.equal(opened.body!.fileId, 'film-b')
    assert.equal(opened.body!.episodeId, null)
    assert.equal(opened.body!.startTime, 30)
    assert.equal(seekedTo, 30000)
    await wait(
      () => options('Subtitles').includes('Português · B · Translation not checked'),
      'B subtitle evidence',
    )
    assert.equal(options('Subtitles').includes('English · A'), false)
    assert.equal(options('Version').length, 2)
    assert.equal(select('Version')!.value, 'film-b')

    // Choose a second audio track on B; it must not follow us to A.
    const portuguese = Array.from(select('Audio')!.querySelectorAll('option')).find((o) =>
      /POR|pt/i.test(o.textContent ?? ''),
    )!
    nativeState = 'PLAYING'
    choose('Audio', portuguese.value)
    await wait(
      () =>
        playbackRequests().length === 2 && playing() && select('Audio')?.value === portuguese.value,
      'B with second audio',
    )
    opened = playbackRequests().at(-1)!
    assert.equal(opened.body!.fileId, 'film-b')
    assert.equal(opened.body!.audioTrack, Number(portuguese.value))

    time = 45000
    listener.oncurrentplaytime?.(time)
    choose('Version', 'film-a')
    await wait(
      () => win.document.querySelector('h1')?.textContent === 'Switch to Theatrical?',
      'switch confirmation',
    )
    assert.equal(nativeState, 'NONE')
    assert.match(win.document.body.textContent ?? '', /never carries a position/)
    assert.match(win.document.body.textContent ?? '', /\(0:45\) stays saved/)
    // A has no position of its own, so no resume is offered.
    assert.equal(
      buttons().some((t) => t.startsWith('Resume')),
      false,
    )
    assert.ok(buttons().includes('Keep watching Director’s cut'))
    const savedB = store.one(
      "SELECT position FROM media_version_progress WHERE profile_id=? AND file_id='film-b'",
      owner.id,
    )
    assert.equal(savedB?.position, 45)
    button('Start Theatrical from the beginning')
    await wait(playing, 'playing A')
    opened = playbackRequests().at(-1)!
    assert.equal(opened.body!.fileId, 'film-a')
    assert.equal(opened.body!.startTime, 0)
    assert.equal('audioTrack' in opened.body!, false)
    await wait(
      () => options('Subtitles').includes('English · A · Sampled check'),
      'A subtitle evidence',
    )
    assert.equal(options('Subtitles').includes('Português · B'), false)
    choose('Subtitles', 'sub-a')
    await wait(
      () =>
        !!win.document
          .querySelector('[role="note"]')
          ?.textContent?.includes('Not every line was checked'),
      'selected subtitle evidence note',
    )
    assert.equal(select('Subtitles')?.value, 'sub-a')
    await wait(() => select('Subtitles')?.disabled === false, 'subtitle change completed')
    choose('Subtitles', 'off')
    await wait(
      () => win.document.querySelector('[role="note"]')?.hasAttribute('hidden') === true,
      'no evidence for off',
    )

    time = 12000
    listener.oncurrentplaytime?.(time)
    choose('Version', 'film-b')
    await wait(
      () => win.document.querySelector('h1')?.textContent === 'Switch to Director’s cut?',
      'switch back',
    )
    // B's own saved position is offered explicitly.
    assert.ok(buttons().includes('Resume Director’s cut at 0:45'))
    button('Keep watching Theatrical')
    await wait(playing, 'back on A')
    opened = playbackRequests().at(-1)!
    assert.equal(opened.body!.fileId, 'film-a')
    assert.equal(opened.body!.startTime, 12)

    // Remote Back saves A against A.
    time = 15000
    listener.oncurrentplaytime?.(time)
    win.document.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
    await wait(
      () =>
        win.document.querySelector('h1')?.textContent === 'Fixture film' && nativeState === 'NONE',
      'details after back',
    )
    const versions = store.all(
      'SELECT file_id,position FROM media_version_progress WHERE profile_id=? ORDER BY file_id',
      owner.id,
    )
    assert.deepEqual(
      versions.map((v) => [v.file_id, v.position]),
      [
        ['film-a', 15],
        ['film-b', 45],
      ],
    )
    assert.equal(
      store.one("SELECT position FROM progress WHERE profile_id=? AND item_id='film'", owner.id)!
        .position,
      15,
    )
    // Separate viewing sessions per opened version; nothing was overwritten.
    assert.ok(
      store.one('SELECT COUNT(*) n FROM viewing_sessions WHERE profile_id=?', owner.id)!.n >= 3,
    )
    await wait(() => buttons().includes('Choose version'), 'choose version again')
    button('Choose version')
    await wait(() => buttons().some((t) => t.startsWith('Director’s cut · 180p')), 'version picker')
    assert.ok(buttons().some((t) => /^Theatrical · 90p .*Resume at 0:15 · Last watched$/.test(t)))
    button(/^Director’s cut · 180p .*Resume at 0:45$/)
    await wait(playing, 'picker opened B')
    opened = playbackRequests().at(-1)!
    assert.equal(opened.body!.fileId, 'film-b')
    assert.equal(opened.body!.startTime, 45)
    // Back wins over obsolete version dialogs and audio reopens while stop's
    // real progress request is delayed. Neither action may restart old media.
    const backDuringSave = async (action: () => void) => {
      const before = playbackRequests().length,
        stopped = stopsCompleted
      const entered = new Promise<void>((resolve) => {
        saveEntered = resolve
      })
      saveGate = new Promise<void>((resolve) => {
        releaseSave = resolve
      })
      action()
      await entered
      win.document.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
      await wait(
        () => win.document.querySelector('h1')?.textContent === 'Fixture film',
        'newer navigation during a slow save',
      )
      releaseSave!()
      saveGate = null
      saveEntered = null
      await wait(() => stopsCompleted > stopped, 'old stop request completed')
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.equal(win.document.querySelector('h1')?.textContent, 'Fixture film')
      assert.equal(nativeState, 'NONE')
      assert.equal(playbackRequests().length, before)
    }
    await backDuringSave(() => choose('Version', 'film-a'))
    await wait(() => buttons().includes('Resume'), 'details ready after canceled switch')
    evidenceGate = new Promise<void>((resolve) => {
      releaseEvidence = resolve
    })
    button('Resume')
    await wait(playing, 'resume after canceled switch')
    await backDuringSave(() => choose('Audio', select('Audio')!.value))
    releaseEvidence!()
    evidenceGate = null
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(
      select('Subtitles'),
      null,
      'late evidence cannot recreate player controls after Back',
    )
    assert.equal(win.document.querySelector('[role="note"]'), null)
  } finally {
    releaseSave?.()
    releaseEvidence?.()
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
