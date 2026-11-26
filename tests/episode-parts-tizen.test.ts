/**
 * The packaged Samsung app against the production handler for a reviewed
 * joined episode (docs/episode-parts.md). Fake AVPlay checks only the client
 * flow; every cut of the exact URL it is given is fetched and decoded server
 * side to prove which pictures it plays. Physical TV decoding is separate
 * hardware acceptance.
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
import { PARTS_MODE_REASON, PARTS_UNSUPPORTED_CLIENT } from '../src/lib/episode-parts.ts'
import { frameIds, partsFixture, partsVideo } from './helpers/episode-parts.ts'

test(
  'Samsung opens the ONE joined episode with its contract, plays all 96 pictures, saves total progress and refuses forged or malformed sources',
  { timeout: 300000 },
  async (t) => {
    const f = await partsFixture(t)
    const a = await partsVideo(join(f.shows, 'a', 'Gamma S01E03.mp4'), {
      frames: 36,
      rate: '12',
      base: 0,
    })
    const b = await partsVideo(join(f.shows, 'b', 'Gamma S01E03.mp4'), {
      frames: 60,
      rate: '12',
      base: 2000,
    })
    await f.rescan()
    const rows = [a, b].map((v) => f.episodeOf(v.path))
    const reg = await f.register(
      rows[0].title_id,
      rows[0].episode_id,
      rows.map((r) => r.id),
      { audio: [{ members: [1, 1] }] },
    )
    const win = new Window({ url: 'file:///lantern/index.html' })
    const saved = {
      window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
      document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
      fetch: globalThis.fetch,
    }
    let app: TvApp | undefined
    // Test-controlled response rewriting (forged echo / malformed offer).
    let rewrite: ((path: string, method: string, body: any) => any) | null = null
    let hold: Promise<void> | null = null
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
        const record = {
          path: url.pathname + url.search,
          method: init?.method ?? 'GET',
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
        }
        sent.push(record)
        if (hold && /\/ownership$/.test(url.pathname)) await hold
        const response = await handleRequest(
          f.store,
          new Request(String(input), { ...init, headers }),
        )
        if (
          rewrite &&
          response.ok &&
          (response.headers.get('Content-Type') ?? '').includes('json')
        ) {
          const changed = rewrite(url.pathname, record.method, await response.clone().json())
          if (changed !== undefined) return Response.json(changed)
        }
        return response
      }
      const playbacks = () => sent.filter((r) => r.method === 'POST' && /\/playback$/.test(r.path))
      const saves = () => sent.filter((r) => r.method === 'POST' && /\/progress$/.test(r.path))
      let nativeState = 'NONE',
        time = 0,
        media = '',
        cookie = '',
        opened = 0
      const pictures: number[] = []
      let listener: Parameters<AvPlay['setListener']>[0] = {}
      const native: AvPlay = {
        open: (url) => {
          media = url
          opened++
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
        getDuration: () => 8000,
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
          // Every cut of the exact URL AVPlay was given, decoded server side.
          void (async () => {
            const get = (url: string) =>
              handleRequest(
                f.store,
                new Request(new URL(url, media).href, { headers: { Cookie: cookie } }),
              )
            const master = await (await get(media)).text()
            if (!master.startsWith('#EXTM3U')) return failure('media authentication failed')
            const level = master.split('\n').find((l) => l.startsWith('level/'))!
            const playlist = await (await get(new URL(level, media).href)).text()
            pictures.length = 0
            for (const chunk of playlist
              .split('\n')
              .filter((l) => l.startsWith('../segment/'))
              .reverse()) {
              const bytes = Buffer.from(
                await (await get(new URL(chunk, new URL(level, media)).href)).arrayBuffer(),
              )
              const file = join(f.root, `tv-${Date.now()}-${pictures.length}.ts`)
              await writeFile(file, bytes)
              pictures.unshift(...(await frameIds(file)))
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
      const wait = async (check: () => boolean, what = '') => {
        const end = Date.now() + 60000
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
      const playing = () =>
        nativeState === 'PLAYING' && !!win.document.querySelector('select[aria-label="Subtitles"]')
      const back = () =>
        win.document.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
      const heading = () => win.document.querySelector('h1')?.textContent
      const text = () => win.document.body.textContent ?? ''

      app = new TvApp('http://lantern.local')
      await app.start()
      const pair = f.store.one('SELECT code FROM tv_pairing')!
      await approvePairing(
        f.store,
        f.device,
        active(f.store, f.device),
        pair.code,
        'public-binding-fixture',
      )
      await wait(() => heading() === 'Who’s watching?', 'picker')
      button('Owner')
      await wait(() => !!win.document.querySelector('.card'), 'library')
      Array.from(win.document.querySelectorAll('button'))
        .find((el) => el.classList.contains('card') && el.textContent?.includes('Gamma'))!
        .click()
      await wait(() => buttons().some((x) => x.startsWith('S1 E3')), 'series details')
      const episodeButton = buttons().find((x) => x.startsWith('S1 E3'))!
      button(episodeButton)
      await wait(playing, 'playing the joined episode')
      const start = playbacks().at(-1)!
      assert.equal(start.path, `/api/media-versions/${rows[0].title_id}/playback`)
      assert.deepEqual(
        [start.body!.partsId, start.body!.partsContract, start.body!.fileId, start.body!.mode],
        [reg.receipt.partsId, 1, rows[0].id, 'auto'],
      )
      assert.deepEqual(pictures, [
        ...Array.from({ length: 36 }, (_, i) => i),
        ...Array.from({ length: 60 }, (_, i) => 2000 + i),
      ])
      assert.ok(text().includes(PARTS_MODE_REASON))
      assert.equal(buttons().includes('Use Original file'), false)
      // Total-episode time past the join; Back saves it against the grant.
      time = 5500
      listener.oncurrentplaytime?.(time)
      back()
      await wait(() => saves().length > 0 && nativeState === 'NONE', 'saved on Back')
      const save = saves().at(-1)!.body!
      assert.deepEqual(
        [save.partsId, save.itemId, save.duration, save.position],
        [reg.receipt.partsId, rows[0].episode_id, 8, 5.5],
      )
      assert.match(String(save.grant), /^[a-f0-9]{48}$/)
      await wait(
        () =>
          f.store.one(
            'SELECT position FROM episode_part_progress WHERE set_id=?',
            reg.receipt.partsId,
          )?.position === 5.5,
        'server position',
      )
      // Reopening resumes on the total episode clock.
      await wait(() => buttons().some((x) => x.startsWith('S1 E3')), 'details again')
      button(buttons().find((x) => x.startsWith('S1 E3'))!)
      await wait(playing, 'resumed')
      assert.equal(playbacks().at(-1)!.body!.startTime, 5.5)
      assert.equal(time, 5500, 'AVPlay seeks to the total-episode position')
      back()
      await wait(() => nativeState === 'NONE', 'closed')
      // A forged echo never reaches AVPlay.
      const before = opened
      rewrite = (path, method, body) =>
        method === 'POST' && path.endsWith('/playback')
          ? { ...body, partsId: undefined, sourceKind: undefined }
          : undefined
      await wait(() => buttons().some((x) => x.startsWith('S1 E3')), 'details for forged')
      button(buttons().find((x) => x.startsWith('S1 E3'))!)
      await wait(() => /did not open this exact joined episode/.test(text()), 'forged refused')
      await wait(
        () => sent.some((r) => r.method === 'POST' && /\/stop$/.test(r.path)),
        'stopped forged',
      )
      assert.equal(opened, before)
      // A malformed offer (unknown contract) is never opened as one member file.
      rewrite = (path, method, body) =>
        method === 'GET' && path.startsWith('/api/media-versions/')
          ? {
              ...body,
              versions: body.versions.map((v: any) => ({
                ...v,
                parts: { ...v.parts, contract: 2 },
              })),
            }
          : undefined
      const startsBefore = playbacks().length
      back()
      await wait(() => buttons().some((x) => x.startsWith('S1 E3')), 'details for malformed')
      button(buttons().find((x) => x.startsWith('S1 E3'))!)
      await wait(() => text().includes(PARTS_UNSUPPORTED_CLIENT), 'malformed offer refused')
      assert.equal(playbacks().length, startsBefore, 'nothing started')
      rewrite = null
      // Back while ownership is still being confirmed: stopped, never opened.
      let release!: () => void
      hold = new Promise<void>((done) => (release = done))
      back()
      await wait(() => buttons().some((x) => x.startsWith('S1 E3')), 'details for late reply')
      const openedBefore = opened
      button(buttons().find((x) => x.startsWith('S1 E3'))!)
      await wait(
        () => sent.some((r) => /\/ownership$/.test(r.path) && r === sent.at(-1)),
        'ownership pending',
      )
      back()
      release()
      hold = null
      await wait(
        () => sent.filter((r) => /\/stop$/.test(r.path)).length >= 2,
        'late session stopped',
      )
      await new Promise((r) => setTimeout(r, 200))
      assert.equal(opened, openedBefore, 'a late reply after Back opens nothing')
      console.log(JSON.stringify({ episodePartsTizen: true, decodedPictures: pictures.length }))
    } finally {
      await app?.dispose()
      for (const name of ['window', 'document'] as const) {
        const d = saved[name]
        if (d) Object.defineProperty(globalThis, name, d)
        else Reflect.deleteProperty(globalThis, name)
      }
      globalThis.fetch = saved.fetch
      await win.happyDOM.abort()
    }
  },
)
