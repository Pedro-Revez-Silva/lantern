/**
 * The packaged Samsung app against the production handler for reviewed
 * two-episode ranges. Fake AVPlay checks the API/client flow only; the media
 * URLs it opens are fetched and decoded here (server side) to prove which
 * frames they carry. Physical TV decoding is separate hardware acceptance.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Window } from 'happy-dom'
import { TvApp } from '../clients/tizen/main.ts'
import type { AvPlay } from '../clients/tizen/avplay.ts'
import type { KeyManager } from '../clients/tizen/credentials.ts'
import { handleRequest } from '../src/server/http.ts'
import { active } from '../src/server/domain.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import { SEGMENT_EVIDENCE_NOTICE, SEGMENT_MODE_REASON } from '../src/lib/combined-episodes.ts'
import { combinedFixture, decodeFrames, register, seg } from './helpers/combined-episodes.ts'

test(
  'Samsung plays both reviewed ranges with their own identity, clock, captions and positions',
  { timeout: 120000 },
  async (t) => {
    const f = await combinedFixture(t)
    const { receipt } = await register(f)
    const a = seg(receipt, 'show-e1'),
      b = seg(receipt, 'show-e2')
    const plain = f.store.one("SELECT id FROM files WHERE episode_id='show-e3'")!.id as string
    const win = new Window({ url: 'file:///lantern/index.html' })
    const saved = {
      window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
      document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
      fetch: globalThis.fetch,
    }
    let app: TvApp | undefined
    let releaseSave: (() => void) | undefined
    try {
      win.document.body.innerHTML =
        '<main id="app"></main><div id="controls"></div><p id="message"></p><div id="captions"></div><div id="position"></div>'
      Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
      Object.defineProperty(globalThis, 'document', { configurable: true, value: win.document })
      const sent: { path: string; method: string; body: Record<string, unknown> | null }[] = []
      let saveGate: Promise<void> | null = null,
        saveEntered: (() => void) | null = null
      globalThis.fetch = async (input, init) => {
        const headers = new Headers(init?.headers)
        headers.set('Origin', 'null')
        const url = new URL(String(input))
        const record = {
          path: url.pathname + url.search,
          method: init?.method ?? 'GET',
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
        }
        sent.push(record)
        if (saveGate && /\/progress$/.test(url.pathname) && init?.method === 'POST') {
          saveEntered?.()
          await saveGate
        }
        const response = await handleRequest(
          f.store,
          new Request(String(input), { ...init, headers }),
        )
        if (/\/playback$/.test(url.pathname) && response.ok)
          sessions.set(record, (await response.clone().json()).id)
        return response
      }
      const playbacks = () => sent.filter((r) => r.method === 'POST' && /\/playback$/.test(r.path))
      const sessions = new Map<object, string>()
      const sessionOf = (request: object) => sessions.get(request)
      const saves = () => sent.filter((r) => r.method === 'POST' && /\/progress$/.test(r.path))
      let nativeState = 'NONE',
        time = 0,
        media = '',
        cookie = '',
        firstFrame = -1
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
        getDuration: () => 13250,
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
          // Fetch the exact URL AVPlay was given, its first level and first chunk.
          void (async () => {
            const get = (url: string) =>
              handleRequest(
                f.store,
                new Request(new URL(url, media).href, { headers: { Cookie: cookie } }),
              )
            const master = await get(media)
            const text = await master.text()
            if (!master.ok || !text.startsWith('#EXTM3U'))
              return failure('media authentication failed')
            const level = text.split('\n').find((l) => l.startsWith('level/'))!
            const playlist = await (await get(new URL(level, media).href)).text()
            const chunk = playlist.split('\n').find((l) => l.startsWith('../segment/'))!
            const bytes = Buffer.from(
              await (await get(new URL(chunk, new URL(level, media)).href)).arrayBuffer(),
            )
            const file = join(f.root, `tv-${Date.now()}.ts`)
            await writeFile(file, bytes)
            firstFrame = decodeFrames(file)[0]?.index ?? -1
            nativeState = 'READY'
            success()
          })().catch(failure)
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
          await new Promise((r) => setTimeout(r, 20))
        }
      }
      const buttons = () =>
        Array.from(win.document.querySelectorAll('button')).map((el) => el.textContent ?? '')
      const button = (text: string | RegExp) => {
        const value = Array.from(win.document.querySelectorAll('button')).find((el) =>
          typeof text === 'string' ? el.textContent === text : text.test(el.textContent ?? ''),
        )
        assert.ok(value, `Missing button: ${text} in ${buttons().join(' | ')}`)
        ;(value as unknown as HTMLButtonElement).click()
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
      const playing = () => nativeState === 'PLAYING' && !!select('Subtitles')
      const back = () =>
        win.document.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
      const heading = () => win.document.querySelector('h1')?.textContent

      app = new TvApp('http://lantern.local')
      await app.start()
      const pair = f.store.one('SELECT code FROM tv_pairing')!
      await approvePairing(
        f.store,
        f.device,
        active(f.store, f.device),
        pair.code,
        'public-combined-fixture',
      )
      await wait(() => heading() === 'Who’s watching?', 'picker')
      button('Owner')
      await wait(() => !!win.document.querySelector('.card'), 'library')
      Array.from(win.document.querySelectorAll('button'))
        .find((el) => el.classList.contains('card') && el.textContent?.includes('Show'))!
        .click()
      await wait(() => buttons().some((b) => b.startsWith('S1 E1 · Pilot')), 'series details')
      // Both ranges are available episodes; the unregistered episode is not.
      assert.ok(buttons().includes('S1 E1 · Pilot'))
      assert.ok(buttons().includes('S1 E2 · Second'))
      assert.ok(buttons().includes('S1 E4 · Fourth · Unavailable'))

      button('S1 E1 · Pilot')
      await wait(playing, 'playing range A')
      let opened = playbacks().at(-1)!
      assert.equal(opened.path, '/api/media-versions/show/playback')
      assert.deepEqual(
        [opened.body!.episodeId, opened.body!.fileId, opened.body!.segmentId, opened.body!.mode],
        ['show-e1', receipt.fileId, a, 'auto'],
      )
      assert.equal(firstFrame, 21, 'the URL AVPlay opened starts at the first reviewed frame')
      // No Original for a range; the reason is visible. Evidence is explicitly unavailable.
      assert.equal(buttons().includes('Use Original file'), false)
      assert.ok(win.document.body.textContent?.includes(SEGMENT_MODE_REASON))
      assert.ok(win.document.body.textContent?.includes(SEGMENT_EVIDENCE_NOTICE))
      const subtitles = Array.from(select('Subtitles')!.querySelectorAll('option')).map(
        (o) => o.value,
      )
      const english = f.store.one(
        "SELECT id FROM subtitles WHERE file_id=? AND language='en'",
        receipt.fileId,
      )!.id
      assert.ok(subtitles.includes(english))
      assert.equal(
        sent.some((r) => r.path.startsWith('/api/subtitles/')),
        false,
      )
      // Sidecar cues arrive clipped and relative; the TV schedules them on the episode clock.
      choose('Subtitles', english)
      await wait(
        () => sent.some((r) => r.path.includes(`/sidecar/${english}.vtt`)),
        'clipped sidecar',
      )
      await new Promise((r) => setTimeout(r, 50))
      listener.oncurrentplaytime?.(3500 + 1024 / 48)
      await wait(
        () => win.document.getElementById('captions')!.textContent === 'SIDE-A-INSIDE',
        'relative cue',
      )
      listener.oncurrentplaytime?.(13100 + 1024 / 48)
      assert.equal(win.document.getElementById('captions')!.textContent, 'SIDE-A-TO-GAP')
      // Audio reopen keeps this exact range and its relative position.
      time = 6500 + 1024 / 48
      listener.oncurrentplaytime?.(time)
      const second = Array.from(select('Audio')!.querySelectorAll('option')).find(
        (o) => o.value === '2',
      )!
      choose('Audio', second.value)
      await wait(() => playbacks().length === 2 && playing(), 'audio reopen')
      opened = playbacks().at(-1)!
      assert.deepEqual([opened.body!.segmentId, opened.body!.audioTrack], [a, 2])
      assert.ok(Math.abs(Number(opened.body!.startTime) - 6.5) < 0.001)
      // Back saves A against A with its grant and its own duration.
      time = 7000 + 1024 / 48
      listener.oncurrentplaytime?.(time)
      back()
      await wait(
        () => nativeState === 'NONE' && buttons().some((b) => b.startsWith('S1 E2')),
        'details after back',
      )
      const savedA = saves().at(-1)!.body!
      assert.deepEqual([savedA.segmentId, savedA.itemId, savedA.duration], [a, 'show-e1', 13.25])
      assert.ok(Math.abs(Number(savedA.position) - 7) < 0.001)
      assert.match(String(savedA.grant), /^[a-f0-9]{48}$/)
      assert.ok(
        Math.abs(
          f.store.one('SELECT position FROM episode_segment_progress WHERE segment_id=?', a)!
            .position - 7,
        ) < 0.001,
      )

      // Range B opens on its own timeline from zero; nothing from A carries over.
      time = 0
      button('S1 E2 · Second')
      await wait(playing, 'playing range B')
      opened = playbacks().at(-1)!
      assert.deepEqual([opened.body!.segmentId, opened.body!.startTime], [b, 0])
      assert.equal('audioTrack' in opened.body!, false)
      assert.equal(firstFrame, 210)
      // A slow save during Back cannot restart obsolete playback.
      const before = playbacks().length
      const entered = new Promise<void>((r) => {
        saveEntered = r
      })
      saveGate = new Promise<void>((r) => {
        releaseSave = r
      })
      time = 2000 + 1024 / 48
      listener.oncurrentplaytime?.(time)
      choose('Audio', select('Audio')!.value)
      await entered
      back()
      await wait(() => buttons().some((b) => b.startsWith('S1 E1')), 'newer navigation')
      releaseSave!()
      saveGate = null
      saveEntered = null
      await new Promise((r) => setTimeout(r, 100))
      assert.equal(nativeState, 'NONE')
      assert.equal(playbacks().length, before)

      // End of range B: completion saved at its relative end, then the next native episode.
      button('S1 E2 · Second')
      await wait(playing, 'range B again')
      time = 10083 + 1024 / 48
      listener.oncurrentplaytime?.(time)
      listener.onstreamcompleted?.()
      await wait(
        () =>
          (f.store.one('SELECT completed FROM episode_segment_progress WHERE segment_id=?', b)
            ?.completed ?? 0) === 1,
        'B completed',
      )
      await wait(
        () => playbacks().at(-1)!.body!.episodeId === 'show-e3' && playing(),
        'next episode',
      )
      opened = playbacks().at(-1)!
      assert.deepEqual([opened.body!.fileId, 'segmentId' in opened.body!], [plain, false])
      back()
      await wait(
        () => nativeState === 'NONE' && buttons().some((b) => b.startsWith('S1 E1 · Pilot')),
        'details after the next episode',
      )
      await wait(
        () => sent.some((r) => r.path === `/api/playback/${String(sessionOf(opened))}/stop`),
        'next episode stopped',
      )
      // Local positions are per profile and version key: two ranges never collide.
      const positions = (app as unknown as { versionPositions: Map<string, unknown> })
        .versionPositions
      const owner = f.ownerId
      assert.ok(positions.has(`${owner}:segment:${a}`))
      assert.ok(positions.has(`${owner}:segment:${b}`))
      assert.equal(positions.has(`${owner}:file:${receipt.fileId}`), false)
      assert.equal(f.count(`media_version_progress WHERE file_id='${receipt.fileId}'`), 0)
    } finally {
      releaseSave?.()
      await app?.dispose()
      await win.happyDOM.abort()
      for (const name of ['window', 'document'] as const) {
        if (saved[name]) Object.defineProperty(globalThis, name, saved[name]!)
        else Reflect.deleteProperty(globalThis, name)
      }
      globalThis.fetch = saved.fetch
    }
  },
)
