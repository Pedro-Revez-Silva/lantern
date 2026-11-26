/**
 * Media shapes of reviewed multipart episodes through production routes:
 * eight mixed-cadence members (large/nonzero origins, audio lead and tail, an
 * MPEG-TS member, a join off the 8-second grid), geometry normalisation
 * without cropping, and VFR / rate-capped members compared picture-for-picture
 * with the production whole-file Auto rendition of identical bytes.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import {
  crossings,
  cut,
  frameIds,
  frameTimes,
  partsFixture,
  partsVideo,
  playlist,
  type PartsFixture,
} from './helpers/episode-parts.ts'
import { sha256 } from './helpers/file-bindings.ts'

const shuffled = (n: number) => {
  const order = Array.from({ length: n }, (_, i) => i)
  let seed = 7
  for (let i = n - 1; i > 0; i--) {
    seed = (seed * 1103515245 + 12345) % 2147483648
    const j = seed % (i + 1)
    ;[order[i], order[j]] = [order[j], order[i]]
  }
  return order
}
async function decodeAll(f: PartsFixture, session: any, level: string, dir: string) {
  const durations = await playlist(f, session, level)
  const ids: number[][] = [],
    times: number[][] = [],
    paths: string[] = []
  for (const i of shuffled(durations.length)) {
    paths[i] = await cut(f, session, level, i, dir)
    ids[i] = await frameIds(paths[i])
    times[i] = await frameTimes(paths[i])
  }
  return { durations, ids, times, paths }
}

test('eight mixed members: exact pictures, strict PTS, exact joins (one off the 8 s grid), own audio at source time', async (t) => {
  const f = await partsFixture(t)
  const shapes = [
    { frames: 36, rate: '12' },
    { frames: 51, rate: '24000/1001', origin: 600, lead: 0.021, tail: 0.5 },
    { frames: 212, rate: '25' }, // 8.48 s: the next join is off the 8-second grid
    { frames: 29, rate: '30000/1001', origin: 1.5, tail: 1.25 },
    { frames: 24, rate: '15', lead: 0.5 },
    { frames: 61, rate: '60000/1001', transport: true, origin: 10 },
    { frames: 30, rate: '24' },
    { frames: 13, rate: '10', tail: 0.3 },
  ]
  const videos = []
  for (const [i, s] of shapes.entries())
    videos.push(
      await partsVideo(join(f.shows, `m${i}`, 'Gamma S01E03.mp4'), {
        ...s,
        base: i * 1000,
        audio: [400 + i * 100],
      }),
    )
  await f.rescan()
  const rows = videos.map((v) => f.episodeOf(v.path))
  const { title_id: titleId, episode_id: episodeId } = rows[0]
  // Reviewed order is explicit and need not be catalogue order.
  const order = [0, 1, 2, 3, 4, 5, 6, 7]
  const reg = await f.register(
    titleId,
    episodeId,
    order.map((i) => rows[i].id),
    {
      audio: [{ members: order.map(() => 1) }],
    },
  )
  assert.equal(reg.review.members.length, 8)
  const version = (await f.versions(titleId, episodeId)).versions[0]
  const session = await f.open(titleId, episodeId, version)
  const level = session.levels[0].id
  const dir = join(f.root, 'eight')
  await mkdir(dir, { recursive: true })
  const { durations, ids, times, paths } = await decodeAll(f, session, level, dir)
  const members = session.parts.members
  // Map cuts to members by their exact episode start.
  let cursor = 0
  let last = -Infinity,
    pictures = 0
  for (const [p, m] of members.entries()) {
    const own: number[] = []
    const startTick = Math.round(m.start * 90000)
    let first = true
    while (cursor < durations.length) {
      const cutStart = Math.round(
        durations.slice(0, cursor).reduce((x: number, y: number) => x + y, 0) * 90000,
      )
      if (cutStart >= Math.round((m.start + m.duration) * 90000) - 1) break
      if (first) {
        // A join is exact: the member's first picture is at its episode start
        // plus only its own reviewed phase (an audio lead or container offset).
        const delta = times[cursor][0] - (startTick + 126000)
        assert.ok(delta >= -2 && delta <= 0.55 * 90000, `join ${p} at ${delta} ticks`)
        if (!shapes[p].lead && !shapes[p].transport && !shapes[p].origin)
          assert.ok(Math.abs(delta) <= 2, `join ${p} exactly on its start`)
        first = false
      }
      own.push(...ids[cursor])
      for (const at of times[cursor]) {
        assert.ok(at > last, 'strict episode PTS across every cut and join')
        last = at
      }
      cursor++
    }
    const s = shapes[p]
    assert.deepEqual(
      own.slice(0, s.frames),
      Array.from({ length: s.frames }, (_, i) => p * 1000 + i),
      `member ${p + 1}: every original picture once, in order`,
    )
    assert.ok(
      own.slice(s.frames).every((id) => id === p * 1000 + s.frames - 1),
      'tails hold their own last picture',
    )
    pictures += own.length
  }
  assert.equal(cursor, durations.length)
  // The join after member 3 is off the 8 s grid: member 4 begins inside no cut of member 3.
  assert.ok(Math.abs(members[3].start % 8) > 0.01)
  // Each member's own audio track at its own source time.
  for (const [p, m] of members.entries()) {
    if (m.duration < 1.2) continue
    const index = durations.findIndex(
      (_: number, i: number) =>
        Math.abs(durations.slice(0, i).reduce((x: number, y: number) => x + y, 0) - m.start) < 1e-6,
    )
    const c = await crossings(paths[index], 0.2 + (shapes[p].lead ?? 0), 0.5)
    const f0 = 400 + p * 100
    assert.ok(
      Math.abs(c.count - (f0 + 20 * 0.45) / 2) < 14,
      `member ${p + 1} chirp ${c.count} vs ${(f0 + 9) / 2}`,
    )
  }
  for (const v of videos) assert.equal(await sha256(v.path), v.hash)
  console.log(
    JSON.stringify({
      episodePartsEight: true,
      cuts: durations.length,
      pictures,
      duration: session.duration,
    }),
  )
})

test('different picture shapes are fitted whole (no crop) inside one episode picture; review states it', async (t) => {
  const f = await partsFixture(t)
  const a = await partsVideo(join(f.shows, 'a', 'Gamma S01E03.mp4'), {
    frames: 24,
    rate: '12',
    base: 0,
    size: '160x120',
  })
  const b = await partsVideo(join(f.shows, 'b', 'Gamma S01E03.mp4'), {
    frames: 24,
    rate: '12',
    base: 3000,
    size: '320x180',
  })
  await f.rescan()
  const rows = [a, b].map((v) => f.episodeOf(v.path))
  const reg = await f.register(
    rows[0].title_id,
    rows[0].episode_id,
    rows.map((r) => r.id),
    { audio: [{ members: [1, 1] }] },
  )
  assert.equal(reg.review.normalization.length, 1)
  assert.match(reg.review.normalization[0], /File 1 \(160×120\).*320×180.*nothing is cropped/)
  const version = (await f.versions(rows[0].title_id, rows[0].episode_id)).versions[0]
  const session = await f.open(rows[0].title_id, rows[0].episode_id, version)
  assert.equal(session.width, 320)
  assert.equal(session.height, 180)
  const level = session.levels.at(-1)
  assert.equal(level.videoHeight, 180)
  const dir = join(f.root, 'fit')
  await mkdir(dir, { recursive: true })
  const first = await cut(f, session, level.id, 0, dir),
    second = await cut(f, session, level.id, 1, dir)
  assert.deepEqual(
    await frameIds(first, { width: 240, height: 180, x: 40, y: 0 }),
    Array.from({ length: 24 }, (_, i) => i),
  )
  assert.deepEqual(
    await frameIds(second),
    Array.from({ length: 24 }, (_, i) => 3000 + i),
  )
  const { pipe } = await import('./helpers/pgs-fixture.ts')
  const { readFile } = await import('node:fs/promises')
  const raw = await pipe(
    [
      '-f',
      'mpegts',
      '-i',
      'pipe:0',
      '-frames:v',
      '1',
      '-vf',
      'format=gray',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    await readFile(first),
  )
  const bar = [...raw.subarray(0, 320 * 180)].filter((_, i) => i % 320 < 36)
  assert.ok(
    bar.every((v) => v < 24),
    'black pillarbox bars, not cropped or stretched pictures',
  )
})

test('VFR and 120 fps members play exactly the pictures whole-file Auto plays for the same bytes', async (t) => {
  const f = await partsFixture(t)
  const vfr = await partsVideo(join(f.shows, 'a', 'Gamma S01E03.mkv'), {
    frames: 30,
    rate: '12',
    base: 0,
    vfr: 3,
  })
  const fast = await partsVideo(join(f.shows, 'b', 'Gamma S01E03.mp4'), {
    frames: 150,
    rate: '120',
    base: 5000,
  })
  // Identical bytes as two unrelated films: the production whole-file Auto reference.
  await copyFile(vfr.path, join(f.films, 'Vfr Reference (2001).mkv'))
  await copyFile(fast.path, join(f.films, 'Fast Reference (2002).mp4'))
  await f.rescan()
  const rows = [vfr, fast].map((v) => f.episodeOf(v.path))
  const reg = await f.register(
    rows[0].title_id,
    rows[0].episode_id,
    rows.map((r) => r.id),
    { audio: [{ members: [1, 1] }] },
  )
  assert.equal(
    reg.review.members[1].frameRate,
    '60/1',
    'the 60 fps cap is part of the reviewed shape',
  )
  const version = (await f.versions(rows[0].title_id, rows[0].episode_id)).versions[0]
  const session = await f.open(rows[0].title_id, rows[0].episode_id, version)
  const dir = join(f.root, 'vfr')
  await mkdir(dir, { recursive: true })
  const level = session.levels[0].id
  const { ids } = await decodeAll(f, session, level, dir)
  const reference = async (name: string) => {
    const film = f.store.one('SELECT * FROM files WHERE path=?', join(f.films, name))!
    const start = await f.call(`media-versions/${film.title_id}/playback`, 'POST', {
      episodeId: null,
      fileId: film.id,
      mode: 'auto',
    })
    assert.equal(start.status, 200, start.text)
    const owned = await f.call(`playback/${start.body.id}/ownership`, 'POST', {})
    const whole = await decodeAll(f, owned.body, owned.body.levels[0].id, dir)
    return whole.ids.flat()
  }
  const expected = [
    ...(await reference('Vfr Reference (2001).mkv')),
    ...(await reference('Fast Reference (2002).mp4')),
  ]
  assert.deepEqual(ids.flat(), expected)
  assert.ok(
    ids.flat().filter((id) => id >= 5000).length < 150,
    '120 fps was capped to the reviewed 60 fps',
  )
  console.log(JSON.stringify({ episodePartsVfrCapped: true, pictures: ids.flat().length }))
})

test('a member whose first cut would carry no picture is refused at review with an explicit reason', async (t) => {
  const f = await partsFixture(t)
  const a = await partsVideo(join(f.shows, 'a', 'Gamma S01E03.mp4'), {
    frames: 12,
    rate: '12',
    base: 0,
    lead: 9,
  })
  const b = await partsVideo(join(f.shows, 'b', 'Gamma S01E03.mp4'), {
    frames: 12,
    rate: '12',
    base: 2000,
  })
  await f.rescan()
  const rows = [a, b].map((v) => f.episodeOf(v.path))
  const inspected = await f.call('manage/episode-parts/inspect', 'POST', {
    titleId: rows[0].title_id,
    episodeId: rows[0].episode_id,
    fileIds: rows.map((r) => r.id),
  })
  assert.equal(inspected.status, 200, inspected.text)
  assert.match(inspected.body.refusal, /picture in its first eight seconds/)
  const review = await f.call('manage/episode-parts/reviews', 'POST', {
    titleId: rows[0].title_id,
    episodeId: rows[0].episode_id,
    fileIds: rows.map((r) => r.id),
    audio: [{ members: [1, 1] }],
    captions: [],
  })
  assert.equal(review.status, 409)
  assert.match(review.body.error, /picture in its first eight seconds/)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM episode_part_reviews')!.n, 0)
})

test('the publication gate runs inside the build slot: no deadlock at processing concurrency one', async (t) => {
  const f = await partsFixture(t, { playbackConcurrency: 1 })
  const a = await partsVideo(join(f.shows, 'a', 'Gamma S01E03.mp4'), {
    frames: 24,
    rate: '12',
    base: 0,
  })
  const b = await partsVideo(join(f.shows, 'b', 'Gamma S01E03.mp4'), {
    frames: 24,
    rate: '12',
    base: 2000,
  })
  await f.rescan()
  const rows = [a, b].map((v) => f.episodeOf(v.path))
  await f.register(
    rows[0].title_id,
    rows[0].episode_id,
    rows.map((r) => r.id),
    { audio: [{ members: [1, 1] }] },
  )
  const version = (await f.versions(rows[0].title_id, rows[0].episode_id)).versions[0]
  const session = await f.open(rows[0].title_id, rows[0].episode_id, version)
  const dir = join(f.root, 'single-slot')
  await mkdir(dir, { recursive: true })
  const level = session.levels[0].id
  const paths = await Promise.all([0, 1].map((i) => cut(f, session, level, i, dir)))
  assert.deepEqual(
    [...(await frameIds(paths[0])), ...(await frameIds(paths[1]))],
    [...Array.from({ length: 24 }, (_, i) => i), ...Array.from({ length: 24 }, (_, i) => 2000 + i)],
  )
})
