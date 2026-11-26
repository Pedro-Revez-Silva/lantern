/**
 * Clients on ranges imported from a reviewed combined download
 * (docs/combined-download-review.md). The unchanged Samsung app source
 * (clients/tizen) runs against the production handler with fake AVPlay: the
 * exact URL it opens is fetched and its first chunk decoded server side, and
 * it saves per-range positions. The Android client is held to the committed
 * JVM contract fixtures it is tested against: live replies for a download
 * range have the same structure and contract values as those fixtures.
 * Physical TV/phone decoding and APK/TV builds are separate acceptance.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Window } from 'happy-dom'
import { TvApp } from '../clients/tizen/main.ts'
import type { AvPlay } from '../clients/tizen/avplay.ts'
import type { KeyManager } from '../clients/tizen/credentials.ts'
import { handleRequest } from '../src/server/http.ts'
import { active } from '../src/server/domain.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import { SEGMENT_MODE_REASON } from '../src/lib/combined-episodes.ts'
import { MULTI_PARTS, MULTI_RANGES, decodeFrames } from './helpers/combined-episodes.ts'
import { TITLE, downloadFixture } from './helpers/combined-downloads.ts'

const targets = [
  { episode: 'pack-e1', label: 'S1 E1 · One', range: MULTI_RANGES.A, first: 18, frames: 72 },
  { episode: 'pack-e2', label: 'S1 E2 · Two', range: MULTI_RANGES.B, first: 117, frames: 94 },
  { episode: 'pack-e3', label: 'S1 E3 · Three', range: MULTI_RANGES.C, first: 211, frames: 111 },
  { episode: 'pack-e4', label: 'S1 E4 · Four', range: MULTI_RANGES.D, first: 346, frames: 74 },
]
async function imported(t: Parameters<typeof downloadFixture>[0]) {
  const f = await downloadFixture(t, { parts: MULTI_PARTS })
  const receipt = await f.confirm(
    await f.review(targets.map((x) => ({ episodeId: x.episode, ...x.range }))),
  )
  return { f, receipt }
}

test(
  'Samsung plays each imported download range with its own identity, first frame and position',
  { timeout: 180000 },
  async (t) => {
    const { f, receipt } = await imported(t)
    const segmentOf = (episode: string) =>
      receipt.segments.find((s) => s.episodeId === episode)!.segmentId
    const win = new Window({ url: 'file:///lantern/index.html' })
    const saved = {
      window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
      document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
      fetch: globalThis.fetch,
    }
    let app: TvApp | undefined
    try {
      win.document.body.innerHTML =
        '<main id="app"></main><div id="controls"></div><p id="message"></p><div id="captions"></div><div id="position"></div>'
      Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
      Object.defineProperty(globalThis, 'document', { configurable: true, value: win.document })
      const sent: { path: string; method: string; body: Record<string, unknown> | null }[] = []
      globalThis.fetch = async (input, init) => {
        const headers = new Headers(init?.headers)
        headers.set('Origin', 'null')
        const url = new URL(String(input))
        // The server's own loopback connector calls are real network requests.
        if (url.origin !== 'http://lantern.local') return saved.fetch(input, init)
        const record = {
          path: url.pathname + url.search,
          method: init?.method ?? 'GET',
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
        }
        sent.push(record)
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
        'fixture-upgrade-pass',
      )
      await wait(() => heading() === 'Who’s watching?', 'picker')
      button('Owner')
      await wait(() => !!win.document.querySelector('.card'), 'library')
      Array.from(win.document.querySelectorAll('button'))
        .find((el) => el.classList.contains('card') && el.textContent?.includes('Pack Show'))!
        .click()
      await wait(() => buttons().some((b) => b.startsWith('S1 E1 · One')), 'series details')
      // Every imported range is an available episode.
      for (const label of targets.map((x) => x.label))
        assert.ok(buttons().includes(label), `${label} in ${buttons().join(' | ')}`)
      button('S1 E1 · One')
      for (const [i, target] of targets.entries()) {
        if (i) button(target.label)
        await wait(playing, `playing ${target.label}`)
        const opened = playbacks().at(-1)!
        assert.equal(opened.path, '/api/media-versions/pack/playback')
        assert.deepEqual(
          [opened.body!.episodeId, opened.body!.fileId, opened.body!.segmentId, opened.body!.mode],
          [target.episode, receipt.fileId, segmentOf(target.episode), 'auto'],
        )
        assert.equal(opened.body!.startTime ?? 0, 0, 'each range starts at its own zero')
        assert.equal(firstFrame, target.first, `${target.label} opens at its first reviewed frame`)
        assert.ok(win.document.body.textContent?.includes(SEGMENT_MODE_REASON))
        assert.equal(buttons().includes('Use Original file'), false)
        time = (i + 1) * 1000 + 1024 / 48
        listener.oncurrentplaytime?.(time)
        back()
        await wait(
          () => nativeState === 'NONE' && buttons().some((b) => b.startsWith('S1 E4')),
          `details after ${target.label}`,
        )
        const saved = saves().at(-1)!.body!
        assert.deepEqual(
          [saved.segmentId, saved.itemId],
          [segmentOf(target.episode), target.episode],
        )
        assert.ok(Math.abs(Number(saved.duration) - target.frames / 12) < 1e-6)
        assert.ok(Math.abs(Number(saved.position) - (i + 1)) < 0.001)
      }
      // Every range has its own server position and local version key; the file has none.
      assert.deepEqual(
        f.store
          .all(
            'SELECT segment_id,position FROM episode_segment_progress WHERE profile_id=?',
            f.ownerId,
          )
          .map((r) => [r.segment_id, Math.round(r.position * 1000) / 1000])
          .sort((x, y) => x[1] - y[1]),
        targets.map((x, i) => [segmentOf(x.episode), i + 1]),
      )
      const positions = (app as unknown as { versionPositions: Map<string, unknown> })
        .versionPositions
      for (const x of targets)
        assert.ok(positions.has(`${f.ownerId}:segment:${segmentOf(x.episode)}`))
      assert.equal(positions.has(`${f.ownerId}:file:${receipt.fileId}`), false)
      assert.equal(f.count(`media_version_progress WHERE file_id='${receipt.fileId}'`), 0)
    } finally {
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

/** Recursive structure: object keys and value kinds; arrays by their first element. */
function shape(value: unknown): unknown {
  if (value === null) return 'null'
  if (Array.isArray(value)) return value.length ? [shape(value[0])] : []
  if (typeof value === 'object')
    return Object.fromEntries(
      Object.keys(value as object)
        .sort()
        .map((k) => [k, shape((value as Record<string, unknown>)[k])]),
    )
  return typeof value
}
/** Differences where both sides are present and non-null (optional nulls may differ). */
function differences(a: unknown, b: unknown, path = ''): string[] {
  if (a === 'null' || b === 'null') return []
  if (Array.isArray(a) && Array.isArray(b))
    return a.length && b.length ? differences(a[0], b[0], `${path}[]`) : []
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    return [...keys].flatMap((k) =>
      k in (a as object) && k in (b as object)
        ? differences(
            (a as Record<string, unknown>)[k],
            (b as Record<string, unknown>)[k],
            `${path}.${k}`,
          )
        : [`${path}.${k} only in ${k in (a as object) ? 'download' : 'fixture'}`],
    )
  }
  return a === b ? [] : [`${path}: ${String(a)} vs ${String(b)}`]
}

test('Android contract: download range replies match the committed JVM fixtures', async (t) => {
  const { f, receipt } = await imported(t)
  const fixture = async (name: string) =>
    JSON.parse(
      await readFile(
        new URL(`../clients/android/app/src/test/resources/contract/${name}.json`, import.meta.url),
        'utf8',
      ),
    )
  const segment = receipt.segments.find((s) => s.episodeId === 'pack-e2')!
  const session = await f.json<Record<string, unknown>>(
    'POST',
    `media-versions/${TITLE}/playback`,
    {
      episodeId: 'pack-e2',
      fileId: receipt.fileId,
      segmentId: segment.segmentId,
      mode: 'auto',
      cap: null,
      startTime: 2,
    },
  )
  const owned = await f.json<Record<string, unknown>>(
    'POST',
    `playback/${session.id}/ownership`,
    {},
  )
  await f.json('POST', `playback/${session.id}/stop`, {})
  const versions = await f.json<Record<string, unknown>>(
    'GET',
    `media-versions/${TITLE}?episode=pack-e1`,
  )
  for (const [name, live] of [
    ['session-range', session],
    ['session-range-owned', owned],
    ['versions-range', versions],
  ] as const) {
    const expected = await fixture(name)
    assert.deepEqual(differences(shape(live), shape(expected)), [], name)
  }
  // The contract values the Android range checks rely on.
  const s = session as Record<string, unknown>
  assert.deepEqual(
    [s.timeline, s.allowedModes, s.segmentId, s.versionKey, s.startTime],
    ['episode-relative', ['auto'], segment.segmentId, `segment:${segment.segmentId}`, 0],
  )
  const version = (versions as { versions: Record<string, unknown>[] }).versions[0]
  assert.deepEqual(
    [version.sourceKind, version.allowedModes, version.sizeBytes, version.subtitles],
    ['segment', ['auto'], null, []],
  )
})
