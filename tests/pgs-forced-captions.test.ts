import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, id, digest } from '../src/server/store.ts'
import { active, attachAccount, createAccount, selectProfile } from '../src/server/domain.ts'
import { playbackStats, startPlayback } from '../src/server/playback.ts'
import { ensureMediaVersionsSchema, startVersionPlayback } from '../src/server/media-versions.ts'
import { PlaybackCache } from '../src/server/playback-cache.ts'
import { ensureLibrarySchema } from '../src/server/library-sources.ts'
import {
  chunkCaptions,
  chunkHasCaptions,
  indexPgs,
  PGS_LIMITS,
} from '../src/server/pgs-captions.ts'
import { negotiatedProblem } from '../src/lib/playback-capabilities.ts'
import { burnInModeProblem, burnInRequest } from '../src/lib/burn-in.ts'
import type { PlaybackSession } from '../src/lib/types.ts'
import { versionVideo, versionedHandler } from './helpers/media-versions.ts'
import {
  PGS_COLORS,
  colour,
  encodeSup,
  frames,
  pgsVideo,
  pgsForcedTrack as timeline,
  pipe,
  tone,
  type PgsDisplaySet,
} from './helpers/pgs-fixture.ts'

/**
 * Forced-object-only PGS display (docs/pgs-forced-captions.md). The PCS
 * composition `forced_on_flag` (0x40) is per object and display set. All stays
 * the default and its output is unchanged; Forced filters composition objects.
 */
const sha = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
type Name = keyof typeof PGS_COLORS
const entry = (
  index: number,
  name: Name,
  alpha = 255,
): [number, number, number, number, number] => [index, ...PGS_COLORS[name], alpha]
const PLANE = { width: 640, height: 360 }
// Source-plane probe points.
const A = [140, 320],
  B = [460, 55],
  C = [130, 115],
  C_OUT = [175, 115],
  D_LEFT = [320, 220],
  D_RIGHT = [375, 220]
type Expect = Partial<Record<'A' | 'B' | 'C' | 'C_OUT' | 'D_LEFT' | 'D_RIGHT', Name | 'none'>>
const POINTS = { A, B, C, C_OUT, D_LEFT, D_RIGHT }
/** Media-relative time → expected colours for the mixed track, by mode. */
const EXPECTED: { at: number; all: Expect; forced: Expect }[] = [
  { at: 1, all: { A: 'none', B: 'none' }, forced: { A: 'none', B: 'none' } },
  { at: 3, all: { A: 'red', B: 'green' }, forced: { A: 'none', B: 'green' } },
  { at: 5.875, all: { A: 'red', B: 'green' }, forced: { A: 'none', B: 'green' } },
  { at: 6.125, all: { A: 'red', B: 'green' }, forced: { A: 'red', B: 'none' } },
  { at: 8, all: { A: 'red', B: 'green' }, forced: { A: 'red', B: 'none' } },
  { at: 11, all: { A: 'none', B: 'none', C: 'none' }, forced: { A: 'none', C: 'none' } },
  {
    at: 13,
    all: { A: 'red', C: 'green', C_OUT: 'none', B: 'none' },
    forced: { A: 'none', C: 'green', C_OUT: 'none' },
  },
  { at: 15, all: { A: 'red', C: 'blue' }, forced: { A: 'none', C: 'blue' } },
  { at: 16.5, all: { A: 'red', C: 'blue' }, forced: { A: 'none', C: 'blue' } },
  { at: 21, all: { A: 'none', C: 'none' }, forced: { C: 'none' } },
  {
    at: 23,
    all: { D_LEFT: 'yellow', D_RIGHT: 'magenta' },
    forced: { D_LEFT: 'yellow', D_RIGHT: 'none' },
  },
  {
    at: 25,
    all: { D_LEFT: 'yellow', D_RIGHT: 'magenta' },
    forced: { D_LEFT: 'yellow', D_RIGHT: 'none' },
  },
  { at: 27, all: { D_LEFT: 'none', D_RIGHT: 'none' }, forced: { D_LEFT: 'none' } },
  { at: 34, all: { A: 'red' }, forced: { A: 'none' } },
]

test('the PCS forced flag is kept per composition object, independent of crop, and All output is unchanged', () => {
  const marked = indexPgs(encodeSup(timeline('mixed'), PLANE)),
    plain = indexPgs(encodeSup(timeline('none'), PLANE)),
    every = indexPgs(encodeSup(timeline('all'), PLANE))
  // Flags live on composition objects of each display set, not on images or the track.
  const flags = (track: typeof marked) =>
    track.screens.map((s) => s.objects.map((o) => Object.hasOwn(o, 'forced')))
  assert.deepEqual(flags(marked), [
    [],
    [false, true],
    [true, false],
    [],
    [false, true],
    [false, true],
    [],
    [false, true],
    [],
    [false],
    [],
  ])
  assert.equal(
    flags(plain).flat().some(Boolean),
    false,
    'unmarked objects keep their exact old shape (no forced key)',
  )
  assert.deepEqual(Object.keys(plain.screens[4].objects[1]), ['object', 'x', 'y', 'crop'])
  assert.deepEqual(
    marked.screens[4].objects[1],
    { object: 1, x: 100, y: 100, crop: { x: 0, y: 0, width: 60, height: 30 }, forced: true },
    'crop+forced (0xC0) keeps both',
  )
  assert.equal(marked.screens[1].objects[1].object, marked.screens[2].objects[1].object)
  assert.deepEqual([plain.forcedObjects, marked.forcedObjects, every.forcedObjects], [0, 5, 11])
  // Retained forced metadata is charged before allocation: 16 bytes per mark.
  assert.equal(marked.bytes - plain.bytes, 16 * 5)
  const markedBytes = encodeSup(timeline('mixed'), PLANE)
  assert.throws(() => indexPgs(markedBytes, marked.bytes - 1), /index exceeds its memory budget/)
  assert.equal(indexPgs(markedBytes, marked.bytes).bytes, marked.bytes)

  for (const [start, length] of [
    [0, 8],
    [8, 8],
    [16, 8],
    [24, 8],
    [32, 8],
    [5.5, 1],
  ]) {
    // All: byte-identical to the same track without any marks (and to the default).
    assert.deepEqual(
      chunkCaptions(marked, start, length, 'all'),
      chunkCaptions(plain, start, length),
    )
    assert.deepEqual(chunkCaptions(marked, start, length), chunkCaptions(plain, start, length))
    // An all-forced track draws exactly the same in Forced.
    assert.deepEqual(
      chunkCaptions(every, start, length, 'forced-only'),
      chunkCaptions(plain, start, length),
    )
    // Nothing in an unmarked track is ever selected.
    assert.equal(chunkHasCaptions(plain, start, length, 'forced-only'), false)
    assert.equal(chunkCaptions(plain, start, length, 'forced-only'), null)
  }
  // The flag-only change at 6 s still merges for All: one screen 2..8.
  assert.deepEqual(
    chunkCaptions(marked, 0, 8, 'all')!.overlays.map((o) => [o.from, o.to]),
    [[2, 8]],
  )
  // Forced: it is a real visibility change.
  const early = chunkCaptions(marked, 0, 8, 'forced-only')!
  assert.deepEqual(
    early.overlays.map((o) => [o.from, o.to, o.x, o.y, o.width, o.height]),
    [
      [2, 6, 400, 40, 120, 30],
      [6, 8, 40, 300, 200, 40],
    ],
    'each forced screen is laid out from its forced objects only',
  )
  const plane = early.width * early.height
  const pixel = (r: ReturnType<typeof chunkCaptions>, screen: number, x: number, y: number) => {
    const o = r!.overlays[screen],
      at = (o.row + y - o.y) * r!.width + x - o.x
    return [r!.atlas[at], r!.atlas[plane * 3 + at]]
  }
  assert.deepEqual(pixel(early, 0, 460, 55), [PGS_COLORS.green[0], 255])
  assert.deepEqual(pixel(early, 1, 140, 320), [PGS_COLORS.red[0], 255])
  // Palette-only recolour and crop+forced: exact crop edge, unforced image absent.
  const crop = chunkCaptions(marked, 12, 4, 'forced-only')!
  assert.deepEqual(
    crop.overlays.map((o) => [o.from, o.to, o.x, o.y, o.width, o.height]),
    [
      [0, 2, 100, 100, 60, 30],
      [2, 4, 100, 100, 60, 30],
    ],
  )
  const cropPlane = crop.width * crop.height
  assert.equal(crop.atlas[0], PGS_COLORS.green[0])
  assert.equal(crop.atlas[30 * crop.width], PGS_COLORS.blue[0], 'palette-only update recolours')
  assert.equal(crop.atlas[cropPlane * 3 + 59], 255)
  // Transparency: the forced image's transparent half shows nothing under it in Forced.
  const halfAll = chunkCaptions(marked, 22, 1, 'all')!,
    halfForced = chunkCaptions(marked, 22, 1, 'forced-only')!
  assert.deepEqual(
    [halfForced.overlays[0].width, halfForced.overlays[0].height],
    [96, 40],
    'unselected images do not widen the forced atlas',
  )
  const alpha = (r: typeof halfAll, x: number) =>
    r.atlas[r.width * r.height * 3 + 10 * r.width + x - r.overlays[0].x]
  assert.deepEqual([alpha(halfAll, 310), alpha(halfAll, 375)], [255, 255])
  assert.deepEqual([alpha(halfForced, 310), alpha(halfForced, 375)], [255, 0])
  // Erase and held cues across chunk seeks.
  assert.equal(chunkHasCaptions(marked, 10, 2, 'forced-only'), false)
  assert.deepEqual(
    chunkCaptions(marked, 16, 8, 'forced-only')!.overlays.map((o) => [o.from, o.to]),
    [
      [0, 4],
      [6, 8],
    ],
  )
  // A later unmarked-only cue leaves Forced empty there: legitimately blank, not proof.
  assert.equal(chunkHasCaptions(marked, 32, 8, 'forced-only'), false)
  assert.equal(chunkHasCaptions(marked, 32, 8, 'all'), true)
})

test('flag-only changes still merge for All, while Forced visibility changes obey the screen bound', () => {
  const object = { id: 1, width: 64, height: 16, color: 1 }
  // 100 display sets inside one chunk alternate only the mark of one shown image.
  const toggles: PgsDisplaySet[] = [
    {
      at: 0.05,
      state: 'epoch',
      palette: [entry(1, 'red')],
      define: [object],
      show: [{ id: 1, x: 10, y: 10 }],
    },
    ...Array.from({ length: 99 }, (_, i) => ({
      at: 0.1 + i * 0.07,
      state: 'normal' as const,
      show: [{ id: 1, x: 10, y: 10, forced: i % 2 === 0 }],
    })),
  ]
  const track = indexPgs(encodeSup(toggles, PLANE))
  assert.equal(track.screens.length, 101)
  const all = chunkCaptions(track, 0, 8, 'all')!
  assert.equal(all.overlays.length, 1, 'the previous renderer ignored the bit; so does All')
  const unmarked = indexPgs(
    encodeSup(
      toggles.map((s) => ({ ...s, show: s.show.map(({ forced: _f, ...p }) => p) })),
      PLANE,
    ),
  )
  assert.deepEqual(all, chunkCaptions(unmarked, 0, 8))
  assert.throws(() => chunkHasCaptions(track, 0, 8, 'forced-only'), /change too often/)
  assert.throws(() => chunkCaptions(track, 0, 8, 'forced-only'), /change too often/)
  // Fewer real changes fit: 40 forced appearances in one chunk are admitted.
  assert.equal(chunkCaptions(track, 0, 0.1 + 79 * 0.07, 'forced-only')!.overlays.length, 40)

  // Unmarked images that change constantly never consume Forced screen slots.
  const busy: PgsDisplaySet[] = [
    {
      at: 0.05,
      state: 'epoch',
      palette: [entry(1, 'red'), entry(2, 'green')],
      define: [object, { id: 2, width: 32, height: 16, color: 2 }],
      show: [{ id: 1, x: 10, y: 10, forced: true }],
    },
    ...Array.from({ length: 60 }, (_, i) => ({
      at: 0.1 + i * 0.1,
      state: 'normal' as const,
      show: [
        { id: 1, x: 10, y: 10, forced: true },
        { id: 2, x: 100 + (i % 5) * 40, y: 100 },
      ],
    })),
  ]
  const noisy = indexPgs(encodeSup(busy, PLANE))
  assert.throws(() => chunkCaptions(noisy, 0, 8, 'all'), /change too often/)
  const steady = chunkCaptions(noisy, 0, 8, 'forced-only')!
  assert.deepEqual(
    steady.overlays.map((o) => [o.from, o.to, o.x, o.y, o.width, o.height]),
    [[0.05, 8, 10, 10, 64, 16]],
  )
})

test('Forced selection filters before decoding and atlas packing, but never before parser bounds', () => {
  const plane = { width: 4096, height: 2160 }
  // A full-size unmarked image plus a small forced one: only the selection is decoded.
  const large: PgsDisplaySet[] = [
    {
      at: 0,
      state: 'epoch',
      palette: [entry(1, 'red'), entry(2, 'green')],
      define: [
        { id: 1, width: 2048, height: 2048, color: 1 },
        { id: 2, width: 64, height: 16, color: 2 },
      ],
      show: [
        { id: 1, x: 0, y: 0 },
        { id: 2, x: 2100, y: 100, forced: true },
      ],
    },
  ]
  const track = indexPgs(encodeSup(large, plane))
  assert.throws(() => chunkCaptions(track, 0, 1, 'all'), /decoded image memory budget/)
  const Native = globalThis.Uint8Array
  const sizes: number[] = []
  globalThis.Uint8Array = new Proxy(Native, {
    construct(target, args, newTarget) {
      if (args.length === 1 && typeof args[0] === 'number') sizes.push(args[0])
      return Reflect.construct(target, args, newTarget)
    },
  })
  let forced
  try {
    forced = chunkCaptions(track, 0, 1, 'forced-only')!
  } finally {
    globalThis.Uint8Array = Native
  }
  assert.deepEqual(sizes, [64 * 16], 'the unselected 4 Mi pixel raster is never decoded')
  assert.deepEqual(
    [forced.width, forced.height, forced.overlays[0].x, forced.overlays[0].y],
    [64, 16, 2100, 100],
  )
  // A tiny forced crop still charges its full raster before decoding.
  const tiny = indexPgs(
    encodeSup(
      [
        {
          at: 0,
          state: 'epoch',
          palette: [entry(1, 'red')],
          define: [{ id: 1, width: 4096, height: 2160, color: 1 }],
          show: [{ id: 1, x: 0, y: 0, crop: { x: 0, y: 0, width: 2, height: 2 }, forced: true }],
        },
      ],
      plane,
    ),
  )
  assert.equal(chunkHasCaptions(tiny, 0, 1, 'forced-only'), true)
  assert.throws(() => chunkCaptions(tiny, 0, 1, 'forced-only'), /decoded image memory budget/)
  // Atlas: one decoded 2048x1024 image on three screens. Two forced screens fill
  // exactly 4 Mi atlas pixels; the unmarked third takes no atlas space in Forced.
  const screens = (marks: boolean[]) =>
    indexPgs(
      encodeSup(
        marks.map((forced, n) => ({
          at: n,
          state: n ? ('normal' as const) : ('epoch' as const),
          ...(n
            ? {}
            : {
                palette: [entry(1, 'red')],
                define: [{ id: 1, width: 2048, height: 1024, color: 1 }],
              }),
          show: [{ id: 1, x: n * 2, y: 0, forced }],
        })),
        plane,
      ),
    )
  assert.equal(PGS_LIMITS.chunkPixels, 4 * 1048576)
  const two = screens([true, true, false])
  assert.throws(() => chunkCaptions(two, 0, 3, 'all'), /too large for the bounded renderer/)
  assert.deepEqual(
    [
      chunkCaptions(two, 0, 3, 'forced-only')!.width,
      chunkCaptions(two, 0, 3, 'forced-only')!.height,
    ],
    [2048, 2048],
  )
  assert.throws(
    () => chunkCaptions(screens([true, true, true]), 0, 3, 'forced-only'),
    /too large for the bounded renderer/,
  )
  // Malformed unselected objects are still refused by the shared parser.
  const bad = encodeSup(
    [
      {
        at: 0,
        state: 'epoch',
        palette: [entry(1, 'red')],
        define: [
          { id: 1, width: 8, height: 2, color: 1 },
          { id: 2, width: 8, height: 2, color: 1 },
        ],
        show: [
          { id: 1, x: 0, y: 0 },
          { id: 2, x: 20, y: 0, forced: true },
        ],
      },
    ],
    { width: 64, height: 16 },
  )
  // Corrupt the first (unmarked) object's run so a row overruns its width.
  const ods = bad.indexOf(Buffer.from([0x00, 0x01, 0x00, 0xc0]))
  assert.ok(ods > 0)
  bad[ods + 11 + 1] = 0x80 | 9
  assert.throws(() => indexPgs(bad), /malformed row|malformed RLE/)
  // A mark on an object outside its canvas is refused like any other.
  assert.throws(
    () =>
      indexPgs(
        encodeSup(
          [
            {
              at: 0,
              state: 'epoch',
              palette: [entry(1, 'red')],
              define: [{ id: 1, width: 8, height: 8, color: 1 }],
              show: [{ id: 1, x: 60, y: 0, forced: true }],
            },
          ],
          { width: 64, height: 16 },
        ),
      ),
    /outside its canvas/,
  )
})

async function fixture(t: TestContext, options: { concurrency?: number } = {}) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'pgs-forced-'))
  const media = join(root, 'media')
  await mkdir(join(media, 'show'), { recursive: true })
  const store = new Store(':memory:', {
    mediaRoot: media,
    playbackCacheRoot: join(root, 'cache'),
    playbackCacheBytes: 256 * 1048576,
    playbackConcurrency: options.concurrency ?? 2,
  })
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const account = await createAccount(
    store,
    'pgs-forced-owner',
    'public-pgs-forced-fixture',
    'Owner',
  )
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('teen',?,'Teen','blue',12)",
    account,
  )
  const ownerId = store.one('SELECT id FROM profiles WHERE account_id=? AND is_manager=1', account)!
    .id as string
  store.run(
    'UPDATE profiles SET preferences=? WHERE id=?',
    JSON.stringify({ subtitleLanguage: 'en', audioLanguage: 'en' }),
    ownerId,
  )
  const device = async () => {
    const raw = id() + id(),
      token = digest(raw)
    store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', token, Date.now() + 86400000)
    attachAccount(store, token, account)
    await selectProfile(store, token, ownerId)
    return { raw, token }
  }
  store.run(
    `INSERT INTO titles (id,name,kind,age_rating,year) VALUES
     ('film','Forced film','movie',12,2026),('show','Forced show','series',12,2026),('other','Other','movie',12,2026)`,
  )
  store.run("INSERT INTO episodes VALUES ('show-1','show',1,1,'One'),('show-2','show',1,2,'Two')")
  // Streams: 0 video, 1/2 audio (440/1320 Hz), 3 mixed marks, 4 unmarked, 5 all marked, 6 SubRip.
  const film = await pgsVideo(join(media, 'film', 'forced.mkv'), {
    seconds: 40,
    text: true,
    tracks: [timeline('mixed'), timeline('none'), timeline('all')],
  })
  const episode = join(media, 'show', 'one.mkv')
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
      40,
      '360p',
    )
  file('film-pgs', 'film', null, film)
  file('film-text', 'film', null, alternate)
  file('show-1-pgs', 'show', 'show-1', episode)
  const first = await device()
  const handle = versionedHandler(store)
  const call = (path: string, method = 'GET', body?: unknown, who = first) =>
    handle(
      new Request(`http://lantern.local/api/${path}`, {
        method,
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
  const status = async (
    body: Record<string, unknown>,
    route: 'versions' | 'legacy',
    who = first,
  ) => {
    const response =
      route === 'legacy'
        ? await call('playback', 'POST', { fileId: 'film-pgs', ...body }, who)
        : await call(
            'media-versions/film/playback',
            'POST',
            {
              episodeId: null,
              fileId: 'film-pgs',
              ...body,
            },
            who,
          )
    const data = (await response.json()) as PlaybackSession & { error?: string }
    return { status: response.status, message: data.error ?? '', data }
  }
  const open = async (
    body: Record<string, unknown>,
    route: 'versions' | 'legacy' = 'versions',
    who = first,
  ) => {
    const response =
      route === 'legacy'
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
  const fetchSegment = (session: PlaybackSession, level: number, index: number, who = first) =>
    call(
      `playback/${session.id}/segment/${level}/${index}.ts?profile=${ownerId}`,
      'GET',
      undefined,
      who,
    )
  const segment = async (session: PlaybackSession, level: number, index: number, who = first) => {
    const response = await fetchSegment(session, level, index, who)
    assert.equal(response.status, 200, await response.clone().text())
    return {
      bytes: Buffer.from(await response.arrayBuffer()),
      cache: response.headers.get('X-Lantern-Cache'),
    }
  }
  const supFiles = async () =>
    (await readdir(join(root, 'cache'))).filter((n) => n.endsWith('.sup')).length
  return {
    store,
    root,
    media,
    film,
    ownerId,
    first,
    device,
    call,
    status,
    open,
    segment,
    fetchSegment,
    supFiles,
  }
}
const GEOMETRY: Record<number, [number, number]> = {
  144: [256, 144],
  240: [426, 240],
  360: [640, 360],
}
/** Decodes the frames at media-relative `times` of one chunk and checks the expectations. */
async function check(
  bytes: Buffer,
  height: number,
  chunk: number,
  rows: { at: number; expect: Expect }[],
  what: string,
) {
  const [width, h] = GEOMETRY[height]
  const decoded = await frames(
    bytes,
    width,
    h,
    rows.map((r) => Math.round((r.at - chunk * 8) * 24)),
  )
  rows.forEach((row, i) => {
    for (const [name, wanted] of Object.entries(row.expect)) {
      const [x, y] = POINTS[name as keyof typeof POINTS]
      assert.equal(
        colour(decoded[i]((x * width) / 640, (y * h) / 360)),
        wanted,
        `${what} ${height}p at ${row.at}s ${name}`,
      )
    }
  })
}
const rowsFor = (chunk: number, mode: 'all' | 'forced') =>
  EXPECTED.filter((e) => e.at >= chunk * 8 && e.at < chunk * 8 + 8).map((e) => ({
    at: e.at,
    expect: e[mode],
  }))
const offRows = (chunk: number) =>
  rowsFor(chunk, 'all').map((r) => ({
    at: r.at,
    expect: Object.fromEntries(Object.keys(r.expect).map((k) => [k, 'none'])) as Expect,
  }))

test('both playback routes burn All, Forced only and Off from one track with exact frames, timing, audio and caps', async (t) => {
  const f = await fixture(t)
  ensureLibrarySchema(f.store)
  ensureMediaVersionsSchema(f.store)
  const hash = await sha(f.film)
  const state = () =>
    JSON.stringify([
      f.store.all('SELECT * FROM files ORDER BY id'),
      f.store.all('SELECT * FROM progress ORDER BY profile_id,title_id'),
      f.store.all('SELECT * FROM viewing_sessions ORDER BY id'),
      f.store.all('SELECT * FROM media_version_progress ORDER BY profile_id,file_id'),
    ])
  const before = state()
  // At most four sessions per device: Off, each route, and later checks use their own.
  const offViewer = await f.device()
  const off = await f.open({ mode: 'auto', audioTrack: 2 }, 'versions', offViewer)
  assert.equal(off.burnInSubtitleTrack, null)
  assert.equal(off.burnInSubtitleMode, null, 'no mode without burn-in')
  for (const route of ['versions', 'legacy'] as const) {
    const who = await f.device()
    const all = await f.open({ mode: 'auto', audioTrack: 2, burnInSubtitleTrack: 3 }, route, who)
    const forced = await f.open(
      { mode: 'auto', audioTrack: 2, burnInSubtitleTrack: 3, burnInSubtitleMode: 'forced-only' },
      route,
      who,
    )
    assert.deepEqual([all.burnInSubtitleTrack, all.burnInSubtitleMode], [3, 'all'])
    assert.deepEqual([forced.burnInSubtitleTrack, forced.burnInSubtitleMode], [3, 'forced-only'])
    assert.deepEqual(forced.levels, all.levels)
    assert.deepEqual(forced.audio, all.audio)
    assert.equal(forced.selectedAudio, 2)
    assert.equal(forced.duration, all.duration)
    // Output-scoped capability binding: Forced is distinct; All and Off keep theirs.
    assert.equal(forced.capabilities?.output, 'adaptive')
    const binding = (s: PlaybackSession) =>
      s.capabilities?.output === 'adaptive' ? s.capabilities.binding : undefined
    assert.notEqual(binding(forced), binding(all))
    assert.notEqual(binding(all), binding(off))
    // Chunks out of order; the selected audio and media-relative timeline are kept.
    for (const chunk of [2, 0, 3, 1]) {
      const a = await f.segment(all, 360, chunk, who),
        b = await f.segment(forced, 360, chunk, who)
      assert.equal(a.bytes.equals(b.bytes), false, `chunk ${chunk}: All and Forced differ`)
      await check(a.bytes, 360, chunk, rowsFor(chunk, 'all'), `${route} All`)
      await check(b.bytes, 360, chunk, rowsFor(chunk, 'forced'), `${route} Forced`)
    }
    const timed = (await f.segment(forced, 360, 1, who)).bytes
    assert.ok(Math.abs((await tone(timed)) - 1320) < 30, 'selected Portuguese audio is kept')
    const probe = await pipe(
      ['-select_streams', 'v:0', '-show_entries', 'stream=start_time', '-of', 'csv=p=0', 'pipe:0'],
      timed,
      'ffprobe',
    )
    assert.ok(Math.abs(Number(probe.toString().trim().split('\n')[0]) - 9.4) < 0.05)
    // A later chunk with only unmarked captions: Forced is exactly the Off rendition.
    const offLate = await f.segment(off, 360, 4, offViewer)
    const forcedLate = await f.segment(forced, 360, 4, who)
    assert.ok(forcedLate.bytes.equals(offLate.bytes), 'blank Forced chunk is the Off bytes')
    assert.equal(forcedLate.cache, 'derived', 'and shares the Off cache entry')
    await check(
      (await f.segment(all, 360, 4, who)).bytes,
      360,
      4,
      rowsFor(4, 'all'),
      `${route} All late`,
    )
  }
  for (const chunk of [0, 1, 2, 3, 4])
    await check(
      (await f.segment(off, 360, chunk, offViewer)).bytes,
      360,
      chunk,
      offRows(chunk),
      'Off',
    )
  // Caps: both rungs of a 240p cap place the forced captions with the picture.
  const later = await f.device()
  const capped = await f.open(
    { mode: 'auto', cap: 240, burnInSubtitleTrack: 3, burnInSubtitleMode: 'forced-only' },
    'versions',
    later,
  )
  assert.deepEqual(
    capped.levels.map((l) => l.height),
    [144, 240],
  )
  for (const height of [144, 240])
    for (const chunk of [1, 0])
      await check(
        (await f.segment(capped, height, chunk, later)).bytes,
        height,
        chunk,
        rowsFor(chunk, 'forced'),
        'capped Forced',
      )
  // All on a marked track equals All on the same track without marks.
  const unmarked = await f.open(
    { mode: 'auto', audioTrack: 2, burnInSubtitleTrack: 4 },
    'versions',
    later,
  )
  const marked = await f.open(
    { mode: 'auto', audioTrack: 2, burnInSubtitleTrack: 3 },
    'versions',
    later,
  )
  for (const chunk of [0, 1]) {
    const [x, y] = [
      await f.segment(marked, 360, chunk, later),
      await f.segment(unmarked, 360, chunk, later),
    ]
    const decode = (bytes: Buffer) =>
      pipe(
        [
          '-f',
          'mpegts',
          '-i',
          'pipe:0',
          '-map',
          '0:v:0',
          '-f',
          'rawvideo',
          '-pix_fmt',
          'yuv420p',
          'pipe:1',
        ],
        bytes,
      )
    assert.ok(
      (await decode(x.bytes)).equals(await decode(y.bytes)),
      `chunk ${chunk}: All ignores marks`,
    )
  }
  // An all-marked track looks the same in Forced as in All.
  const everyForced = await f.open(
    { mode: 'auto', burnInSubtitleTrack: 5, burnInSubtitleMode: 'forced-only' },
    'versions',
    later,
  )
  await check(
    (await f.segment(everyForced, 360, 2, later)).bytes,
    360,
    2,
    rowsFor(2, 'all'),
    'all-marked Forced',
  )
  // An unmarked track refuses Forced before any output, with a specific reason.
  const renders = playbackStats(f.store).renders
  for (const route of ['versions', 'legacy'] as const) {
    const refused = await f.status(
      { mode: 'auto', burnInSubtitleTrack: 4, burnInSubtitleMode: 'forced-only' },
      route,
    )
    assert.equal(refused.status, 409)
    assert.match(
      refused.message,
      /marks none of its captions as forced.*All captions or turn captions off/,
    )
  }
  assert.equal(playbackStats(f.store).renders, renders, 'no output for the refusal')
  assert.equal(await f.supFiles(), 3, 'each track was extracted once and shared by its modes')
  assert.equal(await sha(f.film), hash, 'the original file is byte-identical')
  assert.equal(state(), before, 'files, progress, per-version progress and history unchanged')
  const stats = playbackStats(f.store)
  assert.equal(stats.active, 0)
  assert.equal(stats.queued, 0)
})

test('cache identity separates Off, All and Forced for concurrent viewers and reuses only exact hits', async (t) => {
  const f = await fixture(t)
  const second = await f.device()
  const off = await f.open({ mode: 'auto' })
  const all = await f.open({ mode: 'auto', burnInSubtitleTrack: 3 })
  const forcedA = await f.open({
    mode: 'auto',
    burnInSubtitleTrack: 3,
    burnInSubtitleMode: 'forced-only',
  })
  const forcedB = await f.open(
    { mode: 'auto', burnInSubtitleTrack: 3, burnInSubtitleMode: 'forced-only' },
    'legacy',
    second,
  )
  const forcedOther = await f.open(
    { mode: 'auto', burnInSubtitleTrack: 5, burnInSubtitleMode: 'forced-only' },
    'versions',
    second,
  )
  const before = playbackStats(f.store)
  const [o, a, x, y, z] = await Promise.all([
    f.segment(off, 360, 1),
    f.segment(all, 360, 1),
    f.segment(forcedA, 360, 1),
    f.segment(forcedB, 360, 1, second),
    f.segment(forcedOther, 360, 1, second),
  ])
  const rendered = playbackStats(f.store)
  assert.equal(
    rendered.renders - before.renders,
    4,
    'Off, All, Forced(3) and Forced(5) are separate',
  )
  assert.ok(x.bytes.equals(y.bytes), 'the same track and mode are shared across viewers and routes')
  for (const [p, q] of [
    [o, a],
    [o, x],
    [a, x],
    [x, z],
  ])
    assert.equal(p.bytes.equals(q.bytes), false)
  await check(x.bytes, 360, 1, rowsFor(1, 'forced'), 'concurrent Forced')
  await check(a.bytes, 360, 1, rowsFor(1, 'all'), 'concurrent All')
  await check(o.bytes, 360, 1, offRows(1), 'concurrent Off')
  for (const [session, bytes] of [
    [forcedA, x.bytes],
    [all, a.bytes],
    [off, o.bytes],
  ] as const) {
    const hit = await f.segment(session, 360, 1)
    assert.equal(hit.cache, 'derived')
    assert.ok(hit.bytes.equals(bytes))
  }
  assert.equal(playbackStats(f.store).renders, rendered.renders)
  assert.equal(await f.supFiles(), 2, 'raw track 3 is extracted once for both modes')
})

test('the mode is strictly validated on both routes and direct calls, against the exact probed file and access', async (t) => {
  const f = await fixture(t)
  const owner = () => active(f.store, f.first.token)
  for (const route of ['versions', 'legacy'] as const) {
    // Starts are rate limited per device; each route uses its own.
    const who = await f.device()
    const cases: [Record<string, unknown>, number, RegExp][] = [
      [{ burnInSubtitleMode: 'forced-only' }, 400, /burned-in caption track before/],
      [{ burnInSubtitleMode: 'all' }, 400, /burned-in caption track before/],
      [
        { burnInSubtitleTrack: null, burnInSubtitleMode: 'forced-only' },
        400,
        /burned-in caption track before/,
      ],
      [{ burnInSubtitleTrack: 3, burnInSubtitleMode: 'forced' }, 400, /./],
      [{ burnInSubtitleTrack: 3, burnInSubtitleMode: 'FORCED-ONLY' }, 400, /./],
      [{ burnInSubtitleTrack: 3, burnInSubtitleMode: true }, 400, /./],
      [{ burnInSubtitleTrack: 3, burnInSubtitleMode: ['forced-only'] }, 400, /./],
      [
        { burnInSubtitleTrack: 3, burnInSubtitleMode: 'forced-only', mode: 'direct' },
        409,
        /need Auto/,
      ],
      [
        { burnInSubtitleTrack: 3, burnInSubtitleMode: 'forced-only', mode: 'remux' },
        409,
        /need Auto/,
      ],
      [{ burnInSubtitleTrack: 6, burnInSubtitleMode: 'forced-only' }, 400, /shown as text/],
      [
        { burnInSubtitleTrack: 99, burnInSubtitleMode: 'forced-only' },
        400,
        /Choose a caption track/,
      ],
      [
        { burnInSubtitleTrack: 1, burnInSubtitleMode: 'forced-only' },
        400,
        /Choose a caption track/,
      ],
      [
        { burnInSubtitleTrack: 4, burnInSubtitleMode: 'forced-only' },
        409,
        /marks none of its captions as forced/,
      ],
    ]
    for (const [body, code, message] of cases) {
      const result = await f.status({ mode: 'auto', ...body }, route, who)
      assert.equal(result.status, code, `${route} ${JSON.stringify(body)}: ${result.message}`)
      assert.match(result.message, message)
    }
    // Explicit null keeps All for a chosen track and nothing without one.
    const explicit = await f.status(
      { mode: 'auto', burnInSubtitleTrack: 3, burnInSubtitleMode: null },
      route,
      who,
    )
    assert.deepEqual([explicit.status, explicit.data.burnInSubtitleMode], [200, 'all'])
    const none = await f.status(
      { mode: 'direct', burnInSubtitleTrack: null, burnInSubtitleMode: null },
      route,
      who,
    )
    assert.deepEqual([none.status, none.data.burnInSubtitleMode], [200, null])
  }
  // Direct calls validate the same way.
  for (const value of ['bogus', 1, 'Forced-only'])
    await assert.rejects(
      startPlayback(f.store, owner(), f.first.token, {
        fileId: 'film-pgs',
        mode: 'auto',
        burnInSubtitleTrack: 3,
        burnInSubtitleMode: value as never,
      }),
      /Choose All captions or Forced captions only/,
    )
  await assert.rejects(
    startPlayback(f.store, owner(), f.first.token, {
      fileId: 'film-pgs',
      mode: 'auto',
      burnInSubtitleMode: 'forced-only',
    }),
    /burned-in caption track before/,
  )
  const direct = await startVersionPlayback(f.store, owner(), f.first.token, 'film', {
    episodeId: null,
    fileId: 'film-pgs',
    mode: 'auto',
    burnInSubtitleTrack: 3,
    burnInSubtitleMode: 'forced-only',
  })
  assert.equal(direct.burnInSubtitleMode, 'forced-only', 'the version route forwards the mode')
  // The strict version schema still refuses unknown fields next to the mode.
  const extra = await f.call('media-versions/film/playback', 'POST', {
    episodeId: null,
    fileId: 'film-pgs',
    mode: 'auto',
    burnInSubtitleTrack: 3,
    burnInSubtitleMode: 'forced-only',
    forced: true,
  })
  assert.equal(extra.status, 400)
  // Exact file, version and episode identity.
  const wrongFile = await f.call('media-versions/film/playback', 'POST', {
    episodeId: null,
    fileId: 'film-text',
    mode: 'auto',
    burnInSubtitleTrack: 3,
    burnInSubtitleMode: 'forced-only',
  })
  assert.equal(wrongFile.status, 400)
  const episode = await f.call('media-versions/show/playback', 'POST', {
    episodeId: 'show-1',
    fileId: 'show-1-pgs',
    mode: 'auto',
    burnInSubtitleTrack: 3,
    burnInSubtitleMode: 'forced-only',
  })
  assert.equal(episode.status, 200)
  assert.equal(((await episode.json()) as PlaybackSession).burnInSubtitleMode, 'forced-only')
  for (const [path, episodeId] of [
    ['media-versions/show/playback', 'show-2'],
    ['media-versions/other/playback', null],
  ] as const) {
    const wrong = await f.call(path, 'POST', {
      episodeId,
      fileId: 'show-1-pgs',
      mode: 'auto',
      burnInSubtitleTrack: 3,
      burnInSubtitleMode: 'forced-only',
    })
    assert.equal(wrong.status, 404)
  }
  // Age and profile.
  await selectProfile(f.store, f.first.token, 'teen')
  f.store.run("UPDATE titles SET age_rating=16 WHERE id='film'")
  await assert.rejects(
    startVersionPlayback(f.store, active(f.store, f.first.token), f.first.token, 'film', {
      episodeId: null,
      fileId: 'film-pgs',
      mode: 'auto',
      burnInSubtitleTrack: 3,
      burnInSubtitleMode: 'forced-only',
    }),
    /not available/,
  )
  f.store.run("UPDATE titles SET age_rating=12 WHERE id='film'")
  await selectProfile(f.store, f.first.token, f.ownerId)
  // Access loss while waiting for extraction of a not-yet-indexed track (5).
  const pending = startPlayback(f.store, owner(), f.first.token, {
    fileId: 'film-pgs',
    mode: 'auto',
    burnInSubtitleTrack: 5,
    burnInSubtitleMode: 'forced-only',
  })
  await selectProfile(f.store, f.first.token, 'teen')
  await assert.rejects(pending, /active profile changed/)
  await selectProfile(f.store, f.first.token, f.ownerId)

  // Negotiation: the mode is part of the checked identity and survives the answer.
  const forced = await f.open({
    mode: 'auto',
    burnInSubtitleTrack: 3,
    burnInSubtitleMode: 'forced-only',
  })
  assert.ok(forced.capabilities?.output === 'adaptive')
  const evidence = {
    contract: forced.capabilities.contract,
    source: 'not-checked',
    reason: 'no-api',
    levels: forced.capabilities.levels.map((l) => ({ id: l.id, decode: 'unknown', smooth: null })),
  }
  const response = await f.call(`playback/${forced.id}/capabilities`, 'POST', evidence)
  assert.equal(response.status, 200, await response.clone().text())
  const answer = (await response.json()) as PlaybackSession
  assert.equal(answer.burnInSubtitleMode, 'forced-only')
  assert.equal(negotiatedProblem(forced, evidence as never, answer), null)
  assert.equal(
    negotiatedProblem(forced, evidence as never, { ...answer, burnInSubtitleMode: 'all' }),
    'burnInSubtitleMode',
  )
  assert.equal(
    negotiatedProblem(forced, evidence as never, { ...answer, burnInSubtitleMode: undefined }),
    'burnInSubtitleMode',
  )
  // The negotiated Forced session still renders only forced captions.
  await check(
    (await f.segment(answer, 360, 0)).bytes,
    360,
    0,
    rowsFor(0, 'forced'),
    'negotiated Forced',
  )
})

test('client echo helpers accept older All sessions but never a missing or different Forced echo', () => {
  assert.deepEqual(burnInRequest(null, 'forced-only'), {})
  assert.deepEqual(burnInRequest(3, 'all'), { burnInSubtitleTrack: 3 }, 'All keeps the older shape')
  assert.deepEqual(burnInRequest(3, 'forced-only'), {
    burnInSubtitleTrack: 3,
    burnInSubtitleMode: 'forced-only',
  })
  assert.equal(burnInModeProblem(3, 'all', {}), null, 'an older server can serve All')
  assert.equal(burnInModeProblem(3, 'all', { burnInSubtitleMode: 'all' }), null)
  assert.match(
    burnInModeProblem(3, 'all', { burnInSubtitleMode: 'forced-only' })!,
    /different caption display/,
  )
  assert.match(
    burnInModeProblem(3, 'all', { burnInSubtitleMode: null })!,
    /different caption display/,
  )
  assert.match(burnInModeProblem(3, 'forced-only', {})!, /did not confirm Forced captions only/)
  assert.match(
    burnInModeProblem(3, 'forced-only', { burnInSubtitleMode: 'all' })!,
    /did not confirm/,
  )
  assert.match(
    burnInModeProblem(3, 'forced-only', { burnInSubtitleMode: 'forced' as never })!,
    /did not confirm/,
  )
  assert.equal(burnInModeProblem(3, 'forced-only', { burnInSubtitleMode: 'forced-only' }), null)
  assert.equal(burnInModeProblem(null, 'all', {}), null)
  assert.equal(burnInModeProblem(null, 'all', { burnInSubtitleMode: null }), null)
  assert.match(burnInModeProblem(null, 'all', { burnInSubtitleMode: 'all' })!, /different/)
})

test('Forced composition waits for an admitted worker, decodes only selected images, and rechecks access', async (t) => {
  const f = await fixture(t, { concurrency: 1 })
  const originalGet = PlaybackCache.prototype.get
  let cache: PlaybackCache | undefined
  PlaybackCache.prototype.get = function (...args) {
    cache = this
    return originalGet.apply(this, args)
  }
  let forced: PlaybackSession, all: PlaybackSession
  try {
    forced = await f.open({
      mode: 'auto',
      burnInSubtitleTrack: 3,
      burnInSubtitleMode: 'forced-only',
    })
    all = await f.open({ mode: 'auto', burnInSubtitleTrack: 3 })
  } finally {
    PlaybackCache.prototype.get = originalGet
  }
  const Native = globalThis.Uint8Array
  const sizes: number[] = []
  globalThis.Uint8Array = new Proxy(Native, {
    construct(target, args, newTarget) {
      // Decoded rasters of chunk 3: the forced 96x40 image and the unmarked 100x40 one.
      if (args.length === 1 && (args[0] === 96 * 40 || args[0] === 100 * 40)) sizes.push(args[0])
      return Reflect.construct(target, args, newTarget)
    },
  })
  let release = await cache!.worker(new AbortController().signal)
  let pending: Promise<Response> | undefined
  try {
    pending = f.fetchSegment(forced, 360, 3)
    for (let i = 0; i < 500 && playbackStats(f.store).queued === 0; i++)
      await new Promise((r) => setTimeout(r, 2))
    assert.equal(playbackStats(f.store).queued, 1)
    assert.deepEqual(sizes, [], 'waiting requests allocate no decoded bitmap')
    release()
    release = () => {}
    const response = await pending
    assert.equal(response.status, 200)
    await response.arrayBuffer()
    assert.deepEqual(sizes, [96 * 40], 'only the selected image is decoded')
    const hit = await f.fetchSegment(forced, 360, 3)
    assert.equal(hit.headers.get('X-Lantern-Cache'), 'derived')
    await hit.arrayBuffer()
    assert.deepEqual(sizes, [96 * 40], 'a cache hit decodes nothing')
    const normal = await f.fetchSegment(all, 360, 3)
    await normal.arrayBuffer()
    assert.deepEqual(sizes.sort(), [96 * 40, 96 * 40, 100 * 40].sort(), 'All decodes both')

    // Access loss while a Forced render waits for its worker: nothing is produced.
    const renders = playbackStats(f.store).renders
    release = await cache!.worker(new AbortController().signal)
    pending = f.fetchSegment(forced, 240, 2)
    for (let i = 0; i < 500 && playbackStats(f.store).queued === 0; i++)
      await new Promise((r) => setTimeout(r, 2))
    f.store.run("UPDATE files SET title_id='other' WHERE id='film-pgs'")
    release()
    release = () => {}
    const lost = await pending
    assert.ok([404, 409].includes(lost.status), `lost access: ${lost.status}`)
    await lost.arrayBuffer()
    assert.equal(playbackStats(f.store).renders, renders, 'no render after access loss')
    // A cache hit is rechecked too.
    const cachedHit = await f.fetchSegment(forced, 360, 3)
    assert.ok([404, 409].includes(cachedHit.status))
    await cachedHit.arrayBuffer()
    f.store.run("UPDATE files SET title_id='film' WHERE id='film-pgs'")
  } finally {
    globalThis.Uint8Array = Native
    release()
    if (pending) await pending.then((r) => r.body?.cancel()).catch(() => {})
  }
})
