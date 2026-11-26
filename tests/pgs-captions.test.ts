import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, utimes } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, id, digest } from '../src/server/store.ts'
import { active, attachAccount, createAccount, selectProfile } from '../src/server/domain.ts'
import { playbackResource, playbackStats, startPlayback } from '../src/server/playback.ts'
import { startVersionPlayback } from '../src/server/media-versions.ts'
import { PlaybackCache } from '../src/server/playback-cache.ts'
import { ensureLibrarySchema } from '../src/server/library-sources.ts'
import { indexPgs, chunkCaptions, PGS_LIMITS } from '../src/server/pgs-captions.ts'
import type { PlaybackSession } from '../src/lib/types.ts'
import { versionVideo, versionedHandler } from './helpers/media-versions.ts'
import {
  PGS_TRACK_A,
  PGS_TRACK_B,
  colour,
  encodeSup,
  frameCount,
  frames,
  pgsVideo,
  pipe,
  tone,
  type PgsDisplaySet,
} from './helpers/pgs-fixture.ts'
import { dvbWholeSource } from './helpers/dvb-media.ts'

const run = promisify(execFile)
const sha = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')

// Source-plane centres of the fixture images (640x360 canvas).
const A_FIRST = [140, 320],
  A_SECOND = [500, 60],
  B_TEXT = [320, 215],
  B_SQUARE = [530, 310],
  B_LATER = [150, 110]

test('PGS cropped objects select object-local pixels at the original composition origin', () => {
  const pixels = Uint8Array.from(
    { length: 48 },
    (_, i) => 1 + (((i % 8) + 2 * Math.floor(i / 8)) % 4),
  )
  const crop = { x: 3, y: 2, width: 3, height: 3 }
  const set: PgsDisplaySet = {
    at: 0,
    state: 'epoch',
    palette: [1, 2, 3, 4].map((n) => [n, n * 40, 128, 128, 255]),
    define: [{ id: 1, width: 8, height: 6, color: 1, pixels }],
    show: [{ id: 1, x: 17, y: 19, crop }],
  }
  const plane = { width: 64, height: 48 }
  const bytes = encodeSup([set], plane)
  const track = indexPgs(bytes)
  const rendered = chunkCaptions(track, 0, 1)!
  assert.deepEqual(rendered.overlays, [
    { from: 0, to: 1, x: 16, y: 18, width: 4, height: 4, row: 0 },
  ])
  // Independent row-major expected palette pixels: the selected 3x3 starts
  // at (3,2) in the source image and is drawn at (17,19), not (20,21).
  assert.deepEqual(
    [...rendered.atlas.subarray(0, 16)],
    [16, 16, 16, 16, 16, 160, 40, 80, 16, 80, 120, 160, 16, 160, 40, 80],
  )
  assert.deepEqual(
    [...rendered.atlas.subarray(48)],
    [0, 0, 0, 0, 0, 255, 255, 255, 0, 255, 255, 255, 0, 255, 255, 255],
  )
  const make = (rectangle: typeof crop, x = 17, y = 19) =>
    encodeSup([{ ...set, show: [{ id: 1, x, y, crop: rectangle }] }], plane)
  for (const invalid of [
    { ...crop, width: 0 },
    { ...crop, height: 0 },
    { ...crop, x: 7 },
    { ...crop, y: 5 },
  ])
    assert.throws(() => indexPgs(make(invalid)), /cropped.*empty|cropped.*outside/)
  assert.throws(() => indexPgs(make(crop, 62, 46)), /outside its canvas/)
  const edge = indexPgs(make({ x: 6, y: 4, width: 2, height: 2 }, 62, 46))
  assert.equal(
    chunkCaptions(edge, 0, 1)!.atlas.length,
    16,
    'only the cropped extent must fit the canvas',
  )
  const normalBytes = encodeSup([{ ...set, show: [{ id: 1, x: 17, y: 19 }] }], plane)
  const normal = indexPgs(normalBytes)
  const exactBudget = normal.bytes + bytes.length - normalBytes.length + 64
  assert.throws(() => indexPgs(bytes, exactBudget - 1), /index exceeds its memory budget/)
  assert.equal(
    indexPgs(bytes, exactBudget).bytes,
    exactBudget,
    'crop metadata is reserved before it is allocated',
  )
})

test('a tiny cropped display never bypasses the full decoded-object memory budget', () => {
  const track = indexPgs(
    encodeSup(
      [
        {
          at: 0,
          state: 'epoch',
          palette: [[1, 63, 240, 102, 255]],
          define: [{ id: 1, width: 4096, height: 2160, color: 1 }],
          show: [{ id: 1, x: 0, y: 0, crop: { x: 0, y: 0, width: 2, height: 2 } }],
        },
      ],
      { width: 4096, height: 2160 },
    ),
  )
  assert.throws(() => chunkCaptions(track, 0, 1), /decoded image memory budget/)
})

test('both playback routes burn cropped PGS objects at exact positions across seeks, erases and palette reuse', async (t) => {
  const palette: PgsDisplaySet['palette'] = [
    [1, 63, 240, 102, 255],
    [2, 173, 42, 42, 255],
    [3, 32, 118, 240, 255],
    [4, 219, 138, 16, 255],
  ]
  const pixels = Uint8Array.from(
    { length: 80 * 56 },
    (_, i) => 1 + (i % 80 >= 40 ? 1 : 0) + (Math.floor(i / 80) >= 28 ? 2 : 0),
  )
  const track: PgsDisplaySet[] = [
    {
      at: 2,
      state: 'epoch',
      palette,
      define: [{ id: 1, width: 80, height: 56, color: 1, pixels }],
      show: [{ id: 1, x: 121, y: 159, crop: { x: 13, y: 9, width: 50, height: 33 } }],
    },
    {
      at: 10,
      state: 'normal',
      show: [{ id: 1, x: 400, y: 50, crop: { x: 40, y: 0, width: 40, height: 28 } }],
    },
    { at: 13, state: 'normal', show: [] },
    {
      at: 17,
      state: 'normal',
      show: [{ id: 1, x: 20, y: 20, crop: { x: 0, y: 28, width: 40, height: 28 } }],
    },
    {
      at: 18,
      state: 'normal',
      paletteOnly: true,
      palette: [[3, 78, 230, 214, 255]],
      show: [{ id: 1, x: 20, y: 20, crop: { x: 0, y: 28, width: 40, height: 28 } }],
    },
  ]
  const uncropped = track.map((set) => ({
    ...set,
    show: set.show.map(({ crop: _crop, ...placement }) => placement),
  }))
  const f = await fixture(t, { tracks: [track, uncropped] })
  ensureLibrarySchema(f.store)
  const hash = await sha(f.film)
  const state = () =>
    JSON.stringify([
      f.store.all('SELECT * FROM files ORDER BY id'),
      f.store.all('SELECT * FROM progress ORDER BY profile_id,title_id'),
      f.store.all('SELECT * FROM viewing_sessions ORDER BY id'),
    ])
  const before = state()
  for (const legacy of [false, true]) {
    const session = await f.open({ mode: 'auto', burnInSubtitleTrack: 3 }, undefined, legacy)
    assert.equal(session.burnInSubtitleTrack, 3)
    for (const height of [360, 144]) {
      const width = height === 360 ? 640 : 256,
        scale = height / 360
      const at = (
        frame: (x: number, y: number) => [number, number, number],
        x: number,
        y: number,
      ) => colour(frame(x * scale, y * scale))
      // Render out of order. The later crop still reuses the original raster.
      const [blue, magenta] = await frames(
        await f.segment(session, height, 2),
        width,
        height,
        [36, 60],
      )
      assert.equal(at(blue, 35, 33), 'blue')
      assert.equal(at(magenta, 35, 33), 'magenta')
      assert.equal(at(magenta, 72, 33), 'none')
      const [held, changed, erased] = await frames(
        await f.segment(session, height, 1),
        width,
        height,
        [12, 60, 132],
      )
      for (const [x, y, color] of [
        [132, 164, 'red'],
        [160, 164, 'green'],
        [132, 185, 'blue'],
        [160, 185, 'yellow'],
        [111, 170, 'none'],
        [182, 170, 'none'],
        [140, 203, 'none'],
      ] as const)
        assert.equal(at(held, x, y), color, `${height}p held crop at ${x},${y}`)
      assert.equal(at(changed, 420, 63), 'green')
      assert.equal(at(changed, 450, 63), 'none')
      assert.equal(at(changed, 132, 164), 'none', 'previous crop was cleared')
      assert.equal(at(erased, 420, 63), 'none', 'erase stays empty')
      const [early, first] = await frames(
        await f.segment(session, height, 0),
        width,
        height,
        [12, 72],
      )
      assert.equal(at(early, 132, 164), 'none')
      assert.equal(at(first, 132, 164), 'red')
    }
  }
  const all = await f.open({ mode: 'auto', burnInSubtitleTrack: 4 })
  const [full] = await frames(await f.segment(all, 360, 1), 640, 360, [12])
  assert.equal(
    colour(full(182, 170)),
    'green',
    'the uncropped control really draws excluded source pixels',
  )
  const off = await f.open({ mode: 'auto' })
  const [blank] = await frames(await f.segment(off, 360, 1), 640, 360, [12])
  assert.equal(colour(blank(132, 164)), 'none', 'Off never shares burned pixels')
  assert.equal(await sha(f.film), hash)
  assert.equal(state(), before, 'files, personal progress and viewing history unchanged')
})

async function fixture(
  t: TestContext,
  options: { cacheBytes?: number; concurrency?: number; tracks?: PgsDisplaySet[][] } = {},
) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'pgs-captions-'))
  const media = join(root, 'media')
  await mkdir(media, { recursive: true })
  const store = new Store(':memory:', {
    mediaRoot: media,
    playbackCacheRoot: join(root, 'cache'),
    playbackCacheBytes: options.cacheBytes ?? 256 * 1048576,
    playbackConcurrency: options.concurrency ?? 2,
  })
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const account = await createAccount(store, 'pgs-owner', 'public-pgs-fixture', 'Owner')
  const device = async () => {
    const raw = id() + id(),
      token = digest(raw)
    store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', token, Date.now() + 86400000)
    attachAccount(store, token, account)
    await selectProfile(store, token, ownerId)
    return { raw, token }
  }
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('teen',?,'Teen','blue',12)",
    account,
  )
  const ownerId = store.one('SELECT id FROM profiles WHERE account_id=? AND is_manager=1', account)!
    .id as string
  // Language preferences must never select an expensive bitmap renderer.
  store.run(
    'UPDATE profiles SET preferences=? WHERE id=?',
    JSON.stringify({ subtitleLanguage: 'en', audioLanguage: 'en' }),
    ownerId,
  )
  store.run(
    `INSERT INTO titles (id,name,kind,age_rating,year) VALUES
     ('film','PGS film','movie',12,2026),('show','PGS show','series',12,2026),('other','Other','movie',12,2026)`,
  )
  store.run("INSERT INTO episodes VALUES ('show-1','show',1,1,'One'),('show-2','show',1,2,'Two')")
  const film = await pgsVideo(join(media, 'film', 'pgs.mkv'), {
    text: true,
    tracks: options.tracks,
  })
  const episode = join(media, 'show', 'one.mkv')
  await mkdir(join(media, 'show'), { recursive: true })
  await copyFile(film, episode)
  const alternate = await versionVideo(join(media, 'film', 'text.mp4'), {
    seconds: 10,
    subtitle: 'eng',
  })
  const file = (fileId: string, titleId: string, episodeId: string | null, path: string) =>
    store.run(
      'INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution) VALUES (?,?,?,?,?,?,?)',
      fileId,
      titleId,
      episodeId,
      path,
      'video/x-matroska',
      30,
      '360p',
    )
  file('film-pgs', 'film', null, film)
  file('film-text', 'film', null, alternate)
  file('show-1-pgs', 'show', 'show-1', episode)
  const first = await device()
  const owner = () => active(store, first.token)
  const handle = versionedHandler(store)
  const call = (path: string, method = 'GET', body?: unknown, who = first, signal?: AbortSignal) =>
    handle(
      new Request(`http://lantern.local${path.startsWith('/') ? path : `/api/${path}`}`, {
        method,
        signal,
        headers: {
          Cookie: `lantern_device=${who.raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'X-Lantern-Profile': ownerId,
          'Content-Type': 'application/json',
        },
        ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
      }),
    )
  const open = async (body: Record<string, unknown>, who = first, legacy = false) => {
    const response = legacy
      ? await call('playback', 'POST', { fileId: 'film-pgs', ...body }, who)
      : await call(
          'media-versions/film/playback',
          'POST',
          { episodeId: null, fileId: 'film-pgs', ...body },
          who,
        )
    assert.equal(response.status, 200, await response.clone().text())
    return (await response.json()) as PlaybackSession
  }
  const segment = async (session: PlaybackSession, level: number, index: number, who = first) => {
    const response = await call(
      `playback/${session.id}/segment/${level}/${index}.ts?profile=${ownerId}`,
      'GET',
      undefined,
      who,
    )
    assert.equal(response.status, 200, await response.clone().text())
    return Buffer.from(await response.arrayBuffer())
  }
  const status = async (body: Record<string, unknown>, route: 'versions' | 'legacy') => {
    const response =
      route === 'legacy'
        ? await call('playback', 'POST', { fileId: 'film-pgs', ...body })
        : await call('media-versions/film/playback', 'POST', {
            episodeId: null,
            fileId: 'film-pgs',
            ...body,
          })
    return {
      status: response.status,
      message: ((await response.json()) as { error?: string }).error ?? '',
    }
  }
  const supFiles = async () =>
    (await readdir(join(root, 'cache'))).filter((n) => n.endsWith('.sup')).length
  return {
    store,
    root,
    media,
    film,
    episode,
    ownerId,
    first,
    device,
    owner,
    call,
    open,
    segment,
    status,
    supFiles,
  }
}

test('embedded PGS is explicit burn-in, never text, and both routes render the chosen track with reconstructed cues', async (t) => {
  const { film, open, segment, supFiles } = await fixture(t)
  const before = await sha(film)
  const off = await open({ mode: 'auto' })
  assert.equal(off.burnInSubtitleTrack, null, 'a language preference never selects burn-in')
  const byIndex = new Map(off.subtitles.map((s) => [s.index, s]))
  for (const index of [3, 4]) {
    const track = byIndex.get(index)!
    assert.equal(track.codec, 'hdmv_pgs_subtitle')
    assert.equal(track.supported, false, 'bitmap tracks stay unsupported for text renderers')
    assert.equal(track.url, null, 'no WebVTT URL is invented for bitmap captions')
    assert.deepEqual(track.burnIn, { available: true, reason: null })
  }
  assert.deepEqual([byIndex.get(3)!.language, byIndex.get(4)!.language], ['en', 'pt'])
  assert.equal(byIndex.get(5)!.codec, 'subrip')
  assert.ok(byIndex.get(5)!.url)
  assert.equal(byIndex.get(5)!.burnIn, null)
  assert.equal(await supFiles(), 0, 'nothing is extracted until a track is chosen')

  const a = await open({ mode: 'auto', burnInSubtitleTrack: 3 })
  const b = await open({ mode: 'auto', burnInSubtitleTrack: 4 }, undefined, true)
  assert.equal(a.burnInSubtitleTrack, 3)
  assert.equal(b.burnInSubtitleTrack, 4)
  assert.equal(a.duration, off.duration)
  assert.deepEqual(a.levels, off.levels)
  assert.equal(a.subtitles.find((s) => s.index === 3)!.url, null)

  // Track A: an image reused after an erase within its epoch, palette updates.
  const [a0early, a0on] = await frames(await segment(a, 360, 0), 640, 360, [24, 96])
  assert.equal(colour(a0early(A_FIRST[0], A_FIRST[1])), 'none', '1.0 s: before the first cue')
  assert.equal(colour(a0on(A_FIRST[0], A_FIRST[1])), 'red', '4.0 s: cue shown')
  assert.equal(colour(a0on(A_FIRST[0], 293)), 'none', 'placement: above the image')
  assert.equal(colour(a0on(247, A_FIRST[1])), 'none', 'placement: right of the image')
  assert.equal(colour(a0on(43, 303)), 'red', 'placement: image corner')
  const a1 = await segment(a, 360, 1)
  assert.equal(await frameCount(a1), 192, 'the whole chunk is present')
  const [a1start, a1held, a1erased] = await frames(a1, 640, 360, [0, 117, 132])
  assert.equal(colour(a1start(A_FIRST[0], A_FIRST[1])), 'red', '8.0 s: cue began 6 s earlier')
  assert.equal(colour(a1held(A_FIRST[0], A_FIRST[1])), 'red', '12.9 s: still held')
  assert.equal(colour(a1erased(A_FIRST[0], A_FIRST[1])), 'none', '13.5 s: erased')
  const [a2gap, a2reused, a2palette] = await frames(
    await segment(a, 360, 2),
    640,
    360,
    [12, 48, 144],
  )
  assert.equal(colour(a2gap(A_SECOND[0], A_SECOND[1])), 'none', '16.5 s: nothing shown')
  assert.equal(colour(a2reused(A_SECOND[0], A_SECOND[1])), 'green', '18 s: image from 2 s reused')
  assert.equal(colour(a2reused(A_FIRST[0], A_FIRST[1])), 'none')
  assert.equal(colour(a2palette(A_SECOND[0], A_SECOND[1])), 'blue', '22 s: palette-only update')
  const [a3held, a3erased] = await frames(await segment(a, 360, 3), 640, 360, [12, 84])
  assert.equal(colour(a3held(A_SECOND[0], A_SECOND[1])), 'blue', '24.5 s: held over the boundary')
  assert.equal(colour(a3erased(A_SECOND[0], A_SECOND[1])), 'none', '27.5 s: erased')

  // Track B: two images (one fragmented), a later epoch never erased.
  const [b1] = await frames(await segment(b, 360, 1), 640, 360, [12])
  assert.equal(colour(b1(B_TEXT[0], B_TEXT[1])), 'yellow', '8.5 s: B began at 6 s')
  assert.equal(colour(b1(B_SQUARE[0], B_SQUARE[1])), 'magenta')
  assert.equal(colour(b1(A_FIRST[0], A_FIRST[1])), 'none', 'track A is not mixed in')
  const [b2both, b2erased, b2later] = await frames(
    await segment(b, 360, 2),
    640,
    360,
    [24, 96, 180],
  )
  assert.equal(colour(b2both(B_SQUARE[0], B_SQUARE[1])), 'magenta')
  assert.equal(colour(b2erased(B_TEXT[0], B_TEXT[1])), 'none', '20 s: erased at 18.5 s')
  assert.equal(colour(b2later(B_LATER[0], B_LATER[1])), 'yellow', '23.5 s: new epoch')
  assert.equal(colour(b2later(B_TEXT[0], B_TEXT[1])), 'none')
  const [b3] = await frames(await segment(b, 360, 3), 640, 360, [120])
  assert.equal(colour(b3(B_LATER[0], B_LATER[1])), 'yellow', '29 s: never erased')

  // Off renders the same chunk without captions.
  const [offStart] = await frames(await segment(off, 360, 1), 640, 360, [0])
  for (const [x, y] of [A_FIRST, B_TEXT, B_SQUARE]) assert.equal(colour(offStart(x, y)), 'none')
  assert.equal(await supFiles(), 2, 'each chosen track was extracted once')
  assert.equal(await sha(film), before, 'the original file is byte-identical')
})

test('burned renditions keep caps, scaled placement, the selected audio and media-relative timing', async (t) => {
  const { open, segment } = await fixture(t)
  const off = await open({ mode: 'auto', audioTrack: 2, cap: 240 })
  const a = await open({ mode: 'auto', audioTrack: 2, cap: 240, burnInSubtitleTrack: 3 })
  assert.equal(a.selectedAudio, 2)
  assert.deepEqual(
    a.levels.map((l) => [l.height, l.width, l.videoHeight]),
    [
      [144, 256, 144],
      [240, 426, 240],
    ],
  )
  for (const level of a.levels) {
    const sx = level.width / 640,
      sy = level.videoHeight / 360
    const chunk = await segment(a, level.height, 1)
    const [start] = await frames(chunk, level.width, level.videoHeight, [0])
    assert.equal(colour(start(A_FIRST[0] * sx, A_FIRST[1] * sy)), 'red', `${level.height}p cue`)
    assert.equal(colour(start(A_FIRST[0] * sx, 280 * sy)), 'none', `${level.height}p above`)
    assert.equal(colour(start(270 * sx, A_FIRST[1] * sy)), 'none', `${level.height}p right`)
    assert.ok(Math.abs((await tone(chunk)) - 1320) < 30, 'selected Portuguese audio is kept')
    const offChunk = await segment(off, level.height, 1)
    const [plain] = await frames(offChunk, level.width, level.videoHeight, [0])
    assert.equal(colour(plain(A_FIRST[0] * sx, A_FIRST[1] * sy)), 'none')
  }
  // Every chunk keeps the existing media-relative timeline (start + 1.4 s).
  for (const index of [1, 2]) {
    const probe = await pipe(
      ['-select_streams', 'v:0', '-show_entries', 'stream=start_time', '-of', 'csv=p=0', 'pipe:0'],
      await segment(a, 240, index),
      'ffprobe',
    )
    assert.ok(
      Math.abs(Number(probe.toString().trim().split('\n')[0]) - (index * 8 + 1.4)) < 0.05,
      `chunk ${index}`,
    )
  }
})

test('cache identity isolates Off, track A and track B for concurrent viewers and reuses hits', async (t) => {
  const { store, open, segment, device, call, ownerId, supFiles } = await fixture(t)
  const second = await device()
  const offFirst = await open({ mode: 'auto' })
  const aFirst = await open({ mode: 'auto', burnInSubtitleTrack: 3 })
  const bSecond = await open({ mode: 'auto', burnInSubtitleTrack: 4 }, second)
  const aSecond = await open({ mode: 'auto', burnInSubtitleTrack: 3 }, second, true)
  const before = playbackStats(store)
  const [off, a, b, a2] = await Promise.all([
    segment(offFirst, 360, 1),
    segment(aFirst, 360, 1),
    segment(bSecond, 360, 1, second),
    segment(aSecond, 360, 1, second),
  ])
  const rendered = playbackStats(store)
  assert.equal(rendered.renders - before.renders, 3, 'A is shared; Off, A and B are separate')
  assert.ok(a.equals(a2))
  assert.equal(off.equals(a) || off.equals(b) || a.equals(b), false)
  const [offPixel] = await frames(off, 640, 360, [0]),
    [aPixel] = await frames(a, 640, 360, [0]),
    [bPixel] = await frames(b, 640, 360, [12])
  assert.equal(colour(offPixel(A_FIRST[0], A_FIRST[1])), 'none')
  assert.equal(colour(aPixel(A_FIRST[0], A_FIRST[1])), 'red')
  assert.equal(colour(aPixel(B_TEXT[0], B_TEXT[1])), 'none')
  assert.equal(colour(bPixel(B_TEXT[0], B_TEXT[1])), 'yellow')
  assert.equal(colour(bPixel(A_FIRST[0], A_FIRST[1])), 'none')
  // Later requests are cache hits with the same bytes, including Off after A.
  const again = await call(`playback/${aFirst.id}/segment/360/1.ts?profile=${ownerId}`)
  assert.equal(again.headers.get('X-Lantern-Cache'), 'derived')
  assert.ok(Buffer.from(await again.arrayBuffer()).equals(a))
  assert.ok((await segment(offFirst, 360, 1)).equals(off))
  const after = playbackStats(store)
  assert.equal(after.renders, rendered.renders)
  assert.equal(after.hits - rendered.hits, 2)
  assert.equal(await supFiles(), 2)
  assert.equal(after.active, 0)
  assert.equal(after.queued, 0)
})

test('burn-in selections are validated against the exact probed file and mode before output', async (t) => {
  const { store, call, status, owner, first, ownerId, supFiles } = await fixture(t)
  for (const route of ['versions', 'legacy'] as const) {
    const cases: [Record<string, unknown>, number, RegExp][] = [
      [{ burnInSubtitleTrack: 99 }, 400, /Choose a caption track in this file/],
      [{ burnInSubtitleTrack: 5 }, 400, /shown as text/],
      [{ burnInSubtitleTrack: 0 }, 400, /Choose a caption track in this file/],
      [{ burnInSubtitleTrack: 1 }, 400, /Choose a caption track in this file/],
      [{ burnInSubtitleTrack: 3, mode: 'direct' }, 409, /need Auto/],
      [{ burnInSubtitleTrack: 3, mode: 'remux' }, 409, /need Auto/],
      [{ burnInSubtitleTrack: '3' }, 400, /./],
      [{ burnInSubtitleTrack: -1 }, 400, /./],
      [{ burnInSubtitleTrack: 3.5 }, 400, /./],
    ]
    for (const [body, code, message] of cases) {
      const result = await status({ mode: 'auto', ...body }, route)
      assert.equal(result.status, code, `${route} ${JSON.stringify(body)}`)
      assert.match(result.message, message)
    }
  }
  // Explicit null is the same as no burn-in.
  assert.equal(
    (await status({ mode: 'direct', burnInSubtitleTrack: null }, 'versions')).status,
    200,
  )
  // Direct calls are validated too, before probing.
  await assert.rejects(
    startPlayback(store, owner(), first.token, {
      fileId: 'film-pgs',
      mode: 'remux',
      burnInSubtitleTrack: 3,
    }),
    /need Auto/,
  )
  await assert.rejects(
    startPlayback(store, owner(), first.token, {
      fileId: 'film-pgs',
      mode: 'auto',
      burnInSubtitleTrack: Number.NaN,
    }),
    /Choose a caption track/,
  )
  // Indices belong to one exact file: the text-only version has no stream 3.
  const other = await call('media-versions/film/playback', 'POST', {
    episodeId: null,
    fileId: 'film-text',
    mode: 'auto',
    burnInSubtitleTrack: 3,
  })
  assert.equal(other.status, 400)
  // Episodes: the right item works, a wrong item or title is refused.
  const episode = await call('media-versions/show/playback', 'POST', {
    episodeId: 'show-1',
    fileId: 'show-1-pgs',
    mode: 'auto',
    burnInSubtitleTrack: 4,
  })
  assert.equal(episode.status, 200)
  assert.equal(((await episode.json()) as PlaybackSession).burnInSubtitleTrack, 4)
  for (const [path, episodeId] of [
    ['media-versions/show/playback', 'show-2'],
    ['media-versions/other/playback', null],
  ] as const) {
    const wrong = await call(path, 'POST', {
      episodeId,
      fileId: 'show-1-pgs',
      mode: 'auto',
      burnInSubtitleTrack: 4,
    })
    assert.equal(wrong.status, 404)
  }
  // An age-restricted profile cannot open the title at all.
  await selectProfile(store, first.token, 'teen')
  store.run("UPDATE titles SET age_rating=16 WHERE id='film'")
  const mismatch = await call('media-versions/film/playback', 'POST', {
    episodeId: null,
    fileId: 'film-pgs',
    mode: 'auto',
    burnInSubtitleTrack: 3,
  })
  assert.equal(mismatch.status, 409, 'the request profile no longer matches the active profile')
  await assert.rejects(
    startVersionPlayback(store, active(store, first.token), first.token, 'film', {
      episodeId: null,
      fileId: 'film-pgs',
      mode: 'auto',
      burnInSubtitleTrack: 3,
    }),
    /not available/,
  )
  await selectProfile(store, first.token, ownerId)
  assert.equal(await supFiles(), 1, 'only the accepted episode track was extracted')
})

test('unsupported formats and geometry show truthful reasons and are refused', async (t) => {
  const { store, media, owner, first } = await fixture(t)
  const add = async (fileId: string, path: string) => {
    store.run(
      'INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES (?,?,?,?,?,?)',
      fileId,
      'other',
      path,
      'video/x-matroska',
      10,
      '360p',
    )
    const session = await startPlayback(store, owner(), first.token, { fileId, mode: 'auto' })
    return {
      session,
      burn: () =>
        startPlayback(store, owner(), first.token, {
          fileId,
          mode: 'auto',
          burnInSubtitleTrack: 3,
        }),
    }
  }
  const short: PgsDisplaySet[][] = [
    [
      {
        at: 1,
        state: 'epoch',
        palette: [[1, 63, 240, 102, 255]],
        define: [{ id: 1, width: 40, height: 20, color: 1 }],
        show: [{ id: 1, x: 10, y: 10 }],
      },
      { at: 3, state: 'normal', show: [] },
    ],
  ]
  const anamorphic = await add(
    'sar',
    await pgsVideo(join(media, 'other', 'sar.mkv'), { seconds: 4, tracks: short, sar: '4/3' }),
  )
  assert.deepEqual(anamorphic.session.subtitles[0].burnIn, {
    available: false,
    reason: 'Burned-in captions are not available for non-square pixels yet.',
  })
  await assert.rejects(anamorphic.burn(), /non-square pixels/)
  const canvas = await add(
    'canvas',
    await pgsVideo(join(media, 'other', 'canvas.mkv'), {
      seconds: 4,
      tracks: short,
      plane: { width: 640, height: 480 },
    }),
  )
  assert.equal(canvas.session.subtitles[0].burnIn?.available, true)
  await assert.rejects(canvas.burn(), /canvas does not match/)
  // HDR (PQ) source and a DVD bitmap track.
  const hdrPath = join(media, 'other', 'hdr.mkv')
  await run('ffmpeg', [
    '-v',
    'error',
    '-i',
    await pgsVideo(join(media, 'other', 'sdr.mkv'), { seconds: 4, tracks: short }),
    '-map',
    '0',
    '-c',
    'copy',
    '-bsf:v',
    'h264_metadata=transfer_characteristics=16:colour_primaries=9:matrix_coefficients=9',
    '-y',
    hdrPath,
  ])
  const hdr = await add('hdr', hdrPath)
  assert.equal(hdr.session.hdr, true)
  assert.match(hdr.session.subtitles[0].burnIn!.reason!, /HDR/)
  await assert.rejects(hdr.burn(), /HDR/)
  const dvb = await dvbWholeSource(join(media, 'other', 'dvb.ts'), {
    origin: 1.5,
    transport: true,
    seconds: 4,
    size: { width: 640, height: 360 },
    tracks: [
      {
        cues: [
          {
            ticks: 90000,
            display: { width: 640, height: 360 },
            boxes: [{ region: 1, x: 10, y: 10, width: 40, height: 20, color: 'red', depth: 8 }],
          },
          { ticks: 3 * 90000, boxes: [] },
        ],
      },
    ],
  })
  assert.deepEqual(dvb.dvb, [3])
  // Since docs/dvb-bitmap-captions.md they are offered and burned (never as text).
  const dvd = await add('dvb', dvb.path)
  assert.equal(dvd.session.subtitles[0].codec, 'dvb_subtitle')
  assert.equal(dvd.session.subtitles[0].url, null)
  assert.deepEqual(dvd.session.subtitles[0].burnIn, { available: true, reason: null })
  assert.equal((await dvd.burn()).burnInSubtitleTrack, 3)
})

test('open burned sessions stop on profile, age, rebinding and replacement, including late extraction', async (t) => {
  const { store, film, call, open, segment, owner, first, ownerId, supFiles } = await fixture(t)
  const a = await open({ mode: 'auto', burnInSubtitleTrack: 3 })
  await segment(a, 144, 0)
  const resource = () => call(`playback/${a.id}/segment/144/1.ts?profile=${ownerId}`)
  store.run("UPDATE files SET title_id='other' WHERE id='film-pgs'")
  // The version route bound the session to its title: a mismatch reveals nothing.
  assert.equal((await resource()).status, 404, 'rebinding ends the session')
  store.run("UPDATE files SET title_id='film' WHERE id='film-pgs'")
  // Profile age: a teen session dies when the rating rises.
  await selectProfile(store, first.token, 'teen')
  const teen = await startPlayback(store, active(store, first.token), first.token, {
    fileId: 'film-pgs',
    mode: 'auto',
    burnInSubtitleTrack: 3,
  })
  const teenRequest = () =>
    playbackResource(
      store,
      active(store, first.token),
      first.token,
      teen.id,
      'segment/144/2.ts',
      new Request('http://lantern.local/'),
    )
  assert.equal((await teenRequest()).status, 200)
  store.run("UPDATE titles SET age_rating=16 WHERE id='film'")
  await assert.rejects(teenRequest(), /not available/)
  store.run("UPDATE titles SET age_rating=12 WHERE id='film'")
  await selectProfile(store, first.token, ownerId)
  // A profile switch while extraction is pending fails the start afterwards.
  const pending = startPlayback(store, owner(), first.token, {
    fileId: 'film-pgs',
    mode: 'auto',
    burnInSubtitleTrack: 4,
  })
  await selectProfile(store, first.token, 'teen')
  await assert.rejects(pending, /active profile changed/)
  await selectProfile(store, first.token, ownerId)
  // Replacing the source (new physical fingerprint) ends sessions; a new one
  // extracts again instead of reusing the old file's captions.
  const extracted = await supFiles()
  const now = new Date()
  await utimes(film, now, new Date(now.getTime() + 5000))
  assert.equal((await call(`playback/${a.id}/segment/144/1.ts?profile=${ownerId}`)).status, 409)
  const fresh = await open({ mode: 'auto', burnInSubtitleTrack: 3 })
  await segment(fresh, 144, 1)
  assert.equal(await supFiles(), extracted + 1)
})

const box = (at: number, x: number): PgsDisplaySet => ({
  at,
  state: 'epoch',
  palette: [[1, 63, 240, 102, 255]],
  define: [{ id: 1, width: 64, height: 16, color: 1 }],
  show: [{ id: 1, x, y: 10 }],
})
async function addOther(store: Store, media: string, fileId: string, tracks: PgsDisplaySet[][]) {
  const path = await pgsVideo(join(media, 'other', `${fileId}.mkv`), { seconds: 20, tracks })
  store.run(
    'INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES (?,?,?,?,?,?)',
    fileId,
    'other',
    path,
    'video/x-matroska',
    20,
    '360p',
  )
}

test('a track beyond the extraction allowance is refused visibly with no partial output', async (t) => {
  const { store, media, owner, first, root } = await fixture(t, { cacheBytes: 4 * 65536 })
  // ~3000 full epochs exceed this cache's quarter allowance (64 KiB).
  await addOther(store, media, 'large', [
    Array.from({ length: 3000 }, (_, i) => box(i * 0.003, (i % 8) * 70)),
  ])
  await assert.rejects(
    startPlayback(store, owner(), first.token, {
      fileId: 'large',
      mode: 'auto',
      burnInSubtitleTrack: 3,
    }),
    /caption track is too large/,
  )
  const names = await readdir(join(root, 'cache'))
  assert.deepEqual(
    names.filter((n) => n.startsWith('.part-') || n.endsWith('.sup')),
    [],
  )
  const stats = playbackStats(store)
  assert.equal(stats.active, 0)
  assert.ok(stats.bytes <= stats.maximum)
})

test('over-dense chunks fail visibly instead of dropping cues, and cancelled renders are not cached', async (t) => {
  const { store, media, owner, first, root, call, ownerId } = await fixture(t)
  // 60 distinct screens inside the first chunk exceed the per-chunk bound.
  await addOther(store, media, 'dense', [
    [
      ...Array.from({ length: 60 }, (_, i) => box(0.1 + i * 0.1, (i % 8) * 70)),
      { at: 7, state: 'normal', show: [] },
      box(9, 300),
      { at: 12, state: 'normal', show: [] },
    ],
  ])
  const dense = await startPlayback(store, owner(), first.token, {
    fileId: 'dense',
    mode: 'auto',
    burnInSubtitleTrack: 3,
  })
  const get = (level: number, index: number, signal?: AbortSignal) =>
    call(
      `playback/${dense.id}/segment/${level}/${index}.ts?profile=${ownerId}`,
      'GET',
      undefined,
      first,
      signal,
    )
  const refused = await get(144, 0)
  assert.equal(refused.status, 503)
  assert.match(((await refused.json()) as { error: string }).error, /change too often/)
  const before = playbackStats(store)
  const controller = new AbortController()
  const cancelled = get(240, 1, controller.signal)
  setTimeout(() => controller.abort(), 20)
  const outcome = await cancelled.then((r) => r.status).catch(() => 499)
  assert.equal(outcome, 499)
  assert.equal(
    playbackStats(store).renders,
    before.renders,
    'nothing cached from the cancelled render',
  )
  const later = await get(240, 1)
  assert.equal(later.status, 200)
  const [shown] = await frames(Buffer.from(await later.arrayBuffer()), 426, 240, [24])
  assert.equal(colour(shown((300 + 32) * (426 / 640), 18 * (240 / 360))), 'red', '9 s cue rendered')
  const names = await readdir(join(root, 'cache'))
  assert.equal(names.filter((n) => n.startsWith('.part-')).length, 0, 'no partial output remains')
  // A chunk without any visible caption is the Off rendition and shares its cache.
  const off = await startPlayback(store, owner(), first.token, { fileId: 'dense', mode: 'auto' })
  const plain = await call(`playback/${off.id}/segment/240/2.ts?profile=${ownerId}`)
  assert.equal(plain.status, 200)
  const rendered = playbackStats(store).renders
  const shared = await get(240, 2)
  assert.ok(Buffer.from(await shared.arrayBuffer()).equals(Buffer.from(await plain.arrayBuffer())))
  assert.equal(playbackStats(store).renders, rendered)
  assert.equal(playbackStats(store).active, 0)
})

test('caption composition waits for a worker and cache hits allocate no bitmap', async (t) => {
  const f = await fixture(t, { concurrency: 1 })
  const originalGet = PlaybackCache.prototype.get
  let cache: PlaybackCache | undefined
  PlaybackCache.prototype.get = function (...args) {
    cache = this
    return originalGet.apply(this, args)
  }
  let a: PlaybackSession
  try {
    a = await f.open({ mode: 'auto', burnInSubtitleTrack: 3 })
  } finally {
    PlaybackCache.prototype.get = originalGet
  }
  let release = await cache!.worker(new AbortController().signal)
  const Native = globalThis.Uint8Array
  let decoded = 0
  globalThis.Uint8Array = new Proxy(Native, {
    construct(target, args, newTarget) {
      if (args.length === 1 && args[0] === 200 * 40) decoded++
      return Reflect.construct(target, args, newTarget)
    },
  })
  let pending: Promise<Response> | undefined
  try {
    pending = f.call(`playback/${a.id}/segment/360/1.ts?profile=${f.ownerId}`)
    for (let i = 0; i < 500 && playbackStats(f.store).queued === 0; i++)
      await new Promise((r) => setTimeout(r, 2))
    assert.equal(playbackStats(f.store).queued, 1)
    assert.equal(decoded, 0, 'waiting requests must not allocate decoded bitmaps')
    release()
    release = () => {}
    const response = await pending
    assert.equal(response.status, 200)
    await response.arrayBuffer()
    assert.equal(decoded, 1)
    const hit = await f.call(`playback/${a.id}/segment/360/1.ts?profile=${f.ownerId}`)
    assert.equal(hit.status, 200)
    await hit.arrayBuffer()
    assert.equal(decoded, 1, 'cached frames must not decode another bitmap')
  } finally {
    globalThis.Uint8Array = Native
    release()
    if (pending) await pending.then((r) => r.body?.cancel()).catch(() => {})
  }
})

test('PGS indexing resolves epochs once and rejects malformed or unsupported structures', () => {
  const plane = { width: 640, height: 360 }
  const track = indexPgs(encodeSup(PGS_TRACK_A, plane))
  assert.deepEqual(
    track.screens.map((s) => [s.at, s.objects.length]),
    [
      [0, 0],
      [2, 1],
      [13, 0],
      [17, 1],
      [21, 1],
      [27, 0],
    ],
  )
  // The 17 s screen reuses the 2 s object definition with a newer palette.
  assert.equal(track.screens[3].objects[0].object, track.screens[1].objects[0].object)
  assert.notEqual(track.screens[3].palette, track.screens[1].palette)
  // A chunk that starts inside a held cue begins with it; erased chunks are empty.
  assert.deepEqual(
    chunkCaptions(track, 8, 8)!.overlays.map((o) => [o.from, o.to, o.x, o.y]),
    [[0, 5, 40, 300]],
  )
  assert.equal(chunkCaptions(track, 13, 4), null)
  assert.equal(chunkCaptions(indexPgs(encodeSup(PGS_TRACK_B, plane)), 26, 4)!.overlays[0].to, 4)
  // Negative (pre-start) timestamps are kept negative, not wrapped forward.
  const early = encodeSup(PGS_TRACK_A, plane)
  early.writeUInt32BE(2 ** 32 - 9000, 2)
  assert.equal(indexPgs(early).screens[0].at, -0.1)
  const refuse = (sets: PgsDisplaySet[], message: RegExp, mutate?: (b: Buffer) => void) => {
    const data = encodeSup(sets, plane)
    mutate?.(data)
    assert.throws(() => indexPgs(data), message)
  }
  const show = { id: 1, x: 0, y: 0 }
  refuse([{ at: 1, state: 'epoch', palette: [[1, 1, 1, 1, 1]], show: [show] }], /missing image/)
  refuse(
    [{ at: 1, state: 'epoch', define: [{ id: 1, width: 4, height: 4, color: 1 }], show: [show] }],
    /missing palette/,
  )
  refuse(
    [
      { at: 2, state: 'epoch', show: [] },
      { at: 1, state: 'normal', show: [] },
    ],
    /backwards/,
  )
  refuse([{ at: 1, state: 'epoch', show: [show, show, show] }], /too many images/)
  // A cropping flag without its required rectangle is malformed.
  // Set that flag on the first image reference of the second PCS.
  refuse(PGS_TRACK_A.slice(0, 1), /cropped/, (b) => {
    for (let offset = 0, n = 0; offset < b.length; offset += 13 + b.readUInt16BE(offset + 11))
      if (b[offset + 10] === 0x16 && n++ === 1) {
        b[offset + 13 + 11 + 3] = 0x80
        break
      }
  })
  assert.throws(() => indexPgs(Buffer.from('PGnot a stream')), /malformed|truncated/)
  assert.ok(PGS_LIMITS.trackBytes > 0)
})
