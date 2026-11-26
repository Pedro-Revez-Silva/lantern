/**
 * The packaged Samsung app against the production handler for PGS captions on
 * reviewed episode ranges (docs/range-pgs-captions.md). Fake AVPlay checks the
 * API/client flow only; every URL it opens is fetched here, and each frame of
 * its first two chunks is decoded and compared with FFmpeg's own full-source
 * PGS decode. Physical TV decoding is separate hardware acceptance.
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
import { RANGE_PGS_FORCED_EMPTY } from '../src/server/range-pgs.ts'
import { combinedFixture } from './helpers/combined-episodes.ts'
import {
  INTEGER,
  INTEGER_CROP,
  INTEGER_TRACK,
  INTEGER_TRACK_2,
  SAMPLES,
  TICK,
  captioned,
  chunkFrames,
  compareFrames,
  rangeSource,
  referenceFrames,
  registerRanges,
  type Crop,
  type Sampler,
} from './helpers/range-pgs.ts'

test(
  'Samsung range PGS: offered from the server, echo-checked before AVPlay, decoded exact URLs, carried and reset',
  { timeout: 180000 },
  async (t) => {
    const f = await combinedFixture(t)
    const source = await rangeSource(join(f.media, 'Show'), INTEGER, [
      INTEGER_TRACK,
      INTEGER_TRACK_2,
    ])
    const { receipt } = await registerRanges(f, source)
    const segment = (episodeId: string) =>
      receipt.segments.find((s) => s.episodeId === episodeId)!.segmentId
    const reference = {
      all: referenceFrames(source.path, source.pgs[0], false, TICK),
      forced: referenceFrames(source.path, source.pgs[0], true, TICK),
      track2: referenceFrames(source.path, source.pgs[1], false, TICK),
    }
    const win = new Window({ url: 'file:///lantern/index.html' })
    const saved = {
      window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
      document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
      fetch: globalThis.fetch,
    }
    let app: TvApp | undefined
    let release: (() => void) | undefined
    try {
      win.document.body.innerHTML =
        '<main id="app"></main><div id="controls"></div><p id="message"></p><div id="captions"></div><div id="position"></div>'
      Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
      Object.defineProperty(globalThis, 'document', { configurable: true, value: win.document })
      const sent: { path: string; method: string; body: Record<string, unknown> | null }[] = []
      const sessions: { id: string; mediaTimeOffset: number }[] = []
      const control = {
        gate: null as Promise<void> | null,
        rewrite: null as ((data: Record<string, unknown>) => void) | null,
      }
      globalThis.fetch = async (input, init) => {
        const headers = new Headers(init?.headers)
        headers.set('Origin', 'null')
        const url = new URL(String(input))
        sent.push({
          path: url.pathname + url.search,
          method: init?.method ?? 'GET',
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
        })
        const response = await handleRequest(
          f.store,
          new Request(String(input), { ...init, headers }),
        )
        if (!/\/playback$/.test(url.pathname) || init?.method !== 'POST' || !response.ok)
          return response
        const data = await response.json()
        sessions.push(data)
        if (control.gate) await control.gate
        control.rewrite?.(data)
        return Response.json(data)
      }
      const playbacks = () => sent.filter((r) => r.method === 'POST' && /\/playback$/.test(r.path))
      const stopped = (id: string) =>
        sent.some((r) => r.method === 'POST' && r.path === `/api/playback/${id}/stop`)
      let nativeState = 'NONE',
        time = 0,
        media = '',
        cookie = ''
      const opened: string[] = []
      let decoded: ReturnType<typeof chunkFrames>[] = []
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
          // The exact URL AVPlay was given: its top level and first two chunks.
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
            const level = new URL(
              text
                .split('\n')
                .filter((l) => l.startsWith('level/'))
                .at(-1)!,
              media,
            )
            const entries = (await (await get(level.href)).text())
              .split('\n')
              .filter((l) => l.startsWith('../segment/'))
            decoded = []
            for (const entry of entries.slice(0, 2)) {
              const response = await get(new URL(entry, level).href)
              if (!response.ok) return failure(`chunk ${response.status}`)
              const file = join(f.root, `tv-${opened.length}-${decoded.length}.ts`)
              await writeFile(file, Buffer.from(await response.arrayBuffer()))
              decoded.push(chunkFrames(file, 320, 180))
            }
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
      const text = () => win.document.body.textContent ?? ''
      const wait = async (check: () => boolean, what = '') => {
        const end = Date.now() + 30000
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
      const last = () => sessions.at(-1)!
      /** The latest session's media is the one AVPlay plays. */
      const playing = () =>
        nativeState === 'PLAYING' &&
        !!select('Subtitles') &&
        media.includes(`/api/playback/${last().id}/`)
      const at = (seconds: number) => {
        time = seconds * 1000 + last().mediaTimeOffset * 1000
        listener.oncurrentplaytime?.(time)
      }
      const back = () =>
        win.document.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
      const heading = () => win.document.querySelector('h1')?.textContent
      const frames = (index: number) => [21, 117][index]
      const check = (ref: Map<number, Sampler>, crop: Crop | null, what: string) =>
        decoded.flatMap((chunk, i) => {
          assert.equal(chunk[0].index, frames(i), `${what}: chunk ${i} starts at its first frame`)
          return compareFrames(chunk, 320, 180, ref, crop, `${what} chunk ${i}`)
        })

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
      button('S1 E1 · Pilot')
      await wait(playing, 'Off range A')
      let request = playbacks().at(-1)!
      assert.deepEqual(
        [request.body!.segmentId, 'burnInSubtitleTrack' in request.body!],
        [segment('show-e1'), false],
      )
      const options = Array.from(select('Subtitles')!.querySelectorAll('option'))
      for (const index of source.pgs) {
        const option = options.find((o) => o.value === `embedded-${index}`)!
        assert.equal(option.disabled, false, 'offered from the server capability')
        assert.match(option.textContent!, /Burn into video \(Auto\)/)
      }
      // Off frames draw nothing.
      for (const chunk of decoded)
        for (const frame of chunk)
          for (const [x, y] of SAMPLES) assert.ok(!captioned(frame.at(x, y)), `Off ${frame.index}`)

      // All on track 3 at the current place.
      at(5)
      choose('Subtitles', 'embedded-3')
      await wait(() => playbacks().length === 2 && playing(), 'All range A')
      request = playbacks().at(-1)!
      assert.deepEqual(
        [request.body!.segmentId, request.body!.burnInSubtitleTrack, request.body!.mode],
        [segment('show-e1'), 3, 'auto'],
      )
      assert.ok(Math.abs(Number(request.body!.startTime) - 5) < 0.001)
      assert.equal('burnInSubtitleMode' in request.body!, false)
      assert.ok(check(reference.all, INTEGER_CROP, 'TV all').length > 0)
      assert.equal(buttons().includes('Use Original file'), false)

      // Forced only, then an audio change: both keep range, track, mode and place.
      at(6)
      choose('Burned-in captions', 'forced-only')
      await wait(() => playbacks().length === 3 && playing(), 'Forced range A')
      request = playbacks().at(-1)!
      assert.deepEqual(
        [
          request.body!.burnInSubtitleTrack,
          request.body!.burnInSubtitleMode,
          request.body!.segmentId,
        ],
        [3, 'forced-only', segment('show-e1')],
      )
      assert.ok(check(reference.forced, null, 'TV forced').length > 0)
      at(7)
      choose('Audio', String(source.audio[1]))
      await wait(() => playbacks().length === 4 && playing(), 'audio reopen')
      request = playbacks().at(-1)!
      assert.deepEqual(
        [
          request.body!.audioTrack,
          request.body!.burnInSubtitleTrack,
          request.body!.burnInSubtitleMode,
        ],
        [source.audio[1], 3, 'forced-only'],
      )
      assert.ok(Math.abs(Number(request.body!.startTime) - 7) < 0.001)

      // An older server that ignores the track: stopped, never opened, explicit way back.
      control.rewrite = (data) => {
        delete data.burnInSubtitleTrack
        delete data.burnInSubtitleMode
      }
      const openedBefore = opened.length
      choose('Burned-in captions', 'all')
      await wait(() => /cannot burn these captions/.test(text()), 'older refusal')
      const older = last()
      await wait(() => stopped(older.id), 'older session stopped')
      assert.equal(opened.length, openedBefore, 'AVPlay never opened the refused session')
      control.rewrite = (data) => {
        delete data.progressGrant
      }
      // A refused All offers only Off (there is nothing to fall back to within the track).
      assert.equal(buttons().includes('Show all captions'), false)
      button('Turn off captions')
      await wait(() => /did not open this exact episode range/.test(text()), 'grantless refusal')
      const grantless = last()
      await wait(() => stopped(grantless.id), 'grantless stopped')
      assert.equal(opened.length, openedBefore)
      control.rewrite = null

      // Back, then episode 2: captions reset; Forced on a track whose marks lie
      // only outside this episode is refused with an explicit way back.
      back()
      await wait(() => buttons().some((b) => b.startsWith('S1 E2 · Second')), 'details')
      button('S1 E2 · Second')
      await wait(playing, 'Off range B')
      request = playbacks().at(-1)!
      assert.deepEqual(
        [request.body!.segmentId, 'burnInSubtitleTrack' in request.body!],
        [segment('show-e2'), false],
      )
      choose('Subtitles', 'embedded-4')
      await wait(
        () => playing() && playbacks().at(-1)!.body!.burnInSubtitleTrack === 4,
        'track 4 All',
      )
      choose('Burned-in captions', 'forced-only')
      await wait(() => text().includes(RANGE_PGS_FORCED_EMPTY), 'empty Forced refusal')
      assert.ok(buttons().includes('Turn off captions'))
      button('Show all captions')
      await wait(
        () =>
          playing() &&
          playbacks().at(-1)!.body!.burnInSubtitleTrack === 4 &&
          !('burnInSubtitleMode' in playbacks().at(-1)!.body!),
        'back to All',
      )
      // Back while a reopen is pending: the late session is stopped, never opened.
      control.gate = new Promise<void>((r) => (release = r))
      const created = sessions.length
      choose('Subtitles', 'off')
      await wait(() => sessions.length === created + 1, 'pending session')
      const late = last()
      back()
      await wait(() => buttons().some((b) => b.startsWith('S1 E1 · Pilot')), 'details after Back')
      release!()
      control.gate = null
      await wait(() => stopped(late.id), 'late session stopped')
      assert.equal(
        opened.some((url) => url.includes(late.id)),
        false,
        'a late result after Back is never opened',
      )
    } finally {
      release?.()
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
