/**
 * More than two reviewed episode ranges in one file
 * (docs/combined-episode-segments.md): strict 2–8 bounds, ordered
 * nonoverlapping exact-frame review of every cut, head, gap and tail,
 * confirmation and replay, decoded isolation of every chunk of four disjoint
 * ranges (two of them adjacent), independent progress and history, clipped
 * captions, raw/alias denial, stale/restricted/profile/race refusals and
 * backup/restore of an eight-range registration. Production HTTP handler,
 * file-backed SQLite and generated media only (`MULTI_PARTS`).
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { link } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/server/store.ts'
import { active, selectProfile } from '../src/server/domain.ts'
import { confirmCombined } from '../src/server/combined-episodes.ts'
import { segmentSchemaVersion } from '../src/server/episode-segments.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import type { MediaVersionList } from '../src/lib/media-versions.ts'
import type {
  CombinedPreview,
  CombinedReceipt,
  CombinedTitleRegistrations,
} from '../src/lib/combined-episodes.ts'
import type { PlaybackSession, Title } from '../src/lib/types.ts'
import {
  MULTI_PARTS,
  MULTI_RANGES,
  api,
  candidate,
  chunks,
  combinedFixture,
  decodeAudio,
  decodeFrames,
  fetchChunk,
  open,
  sha256,
  startTimes,
  tone,
  type Fixture,
} from './helpers/combined-episodes.ts'
import {
  LEGACY_V1,
  databaseState,
  segmentObjects,
  stateChanges,
} from './helpers/segment-storage.ts'

const FILE = 'Show.S01E01-E04.mov'
const FPS = 12
/** Source-clock time of frame k, never above the exact value (see effectiveFrames). */
const at = (k: number) => Math.floor((0.25 + k / FPS) * 1e6) / 1e6
const part = (name: string) => MULTI_PARTS.find((p) => p.name === name)!

async function multiFixture(t: TestContext) {
  const f = await combinedFixture(t, { parts: MULTI_PARTS, name: 'Show.S01E01-E04' })
  f.store.run(
    `INSERT INTO episodes VALUES ('show-e5','show',1,5,'Fifth'),('show-e6','show',1,6,'Sixth'),
     ('show-e7','show',1,7,'Seventh'),('show-e8','show',1,8,'Eighth'),('show-e9','show',1,9,'Ninth')`,
  )
  return f
}
async function token(f: Fixture) {
  const page = await candidate(f)
  const video = page.entries.find((e) => e.kind === 'video' && e.name === FILE)
  assert.ok(video && video.kind === 'video' && video.token, JSON.stringify(page.entries))
  return video.token
}
/** Four ranges A–D on the given episodes (default e1, e2, e4, e5; e3 has an ordinary file). */
const four = (episodes = ['show-e1', 'show-e2', 'show-e4', 'show-e5']) =>
  (['A', 'B', 'C', 'D'] as const).map((name, i) => ({
    episodeId: episodes[i],
    ...MULTI_RANGES[name],
  }))
async function reviewFour(f: Fixture, episodes?: string[]) {
  return f.json<CombinedPreview>(
    'POST',
    'manage/combined-episodes/previews',
    { candidateId: await token(f), titleId: 'show', ranges: four(episodes) },
    201,
  )
}
async function registerFour(f: Fixture, episodes?: string[]) {
  const preview = await reviewFour(f, episodes)
  const receipt = await f.json<CombinedReceipt>(
    'POST',
    `manage/combined-episodes/previews/${preview.id}/confirm`,
    { digest: preview.digest, acknowledge: true },
  )
  return { preview, receipt }
}
const segmentOf = (receipt: CombinedReceipt, episodeId: string) =>
  receipt.segments.find((s) => s.episodeId === episodeId)!.segmentId

test('2–8 ranges: strict bodies, every cut, gap, head and tail reviewed, confirmation and replay', async (t) => {
  const f = await multiFixture(t)
  const candidateId = await token(f)
  const body = { candidateId, titleId: 'show', ranges: four() }
  const nine = Array.from({ length: 9 }, (_, i) => ({
    episodeId: `show-e${i + 1}`,
    start: at(18 + i * 40),
    end: at(18 + i * 40 + 30),
  }))
  const [A, B, C, D] = body.ranges
  for (const [label, wrong, status] of [
    ['one range', { ...body, ranges: [A] }, 400],
    ['nine ranges (above the bound)', { ...body, ranges: nine }, 400],
    ['no ranges', { ...body, ranges: [] }, 400],
    ['ranges not an array', { ...body, ranges: { 0: A, 1: B, 2: C } }, 400],
    ['duplicate episode', { ...body, ranges: [A, B, { ...C, episodeId: A.episodeId }] }, 400],
    ['overlap', { ...body, ranges: [A, { ...B, start: 7.5 }, C] }, 400],
    ['out of order', { ...body, ranges: [A, C, B] }, 400],
    ['empty range', { ...body, ranges: [A, B, { ...C, end: C.start }] }, 400],
    ['no whole frame', { ...body, ranges: [A, B, { ...C, start: 20.01, end: 20.05 }] }, 400],
    ['after the last frame', { ...body, ranges: [A, B, C, { ...D, end: 40 }] }, 400],
    ['negative start', { ...body, ranges: [{ ...A, start: -1 }, B, C] }, 400],
    ['unknown key in a range', { ...body, ranges: [A, B, { ...C, frames: [1, 2] }] }, 400],
    [
      'episode of another series',
      { ...body, ranges: [A, B, { ...C, episodeId: 'other-e1' }] },
      404,
    ],
  ] as const) {
    const result = await f.request('POST', 'manage/combined-episodes/previews', wrong)
    assert.equal(result.status, status, `${label}: ${JSON.stringify(result.data)}`)
  }
  assert.equal(f.count("combined_episode_staging WHERE kind='preview'"), 0)

  const preview = await f.json<CombinedPreview>(
    'POST',
    'manage/combined-episodes/previews',
    body,
    201,
  )
  assert.deepEqual(
    preview.ranges.map((r) => [
      r.ordinal,
      r.episodeId,
      r.effective.firstFrame,
      r.effective.endFrame,
    ]),
    [
      [1, 'show-e1', 18, 90],
      [2, 'show-e2', 117, 211],
      [3, 'show-e4', 211, 322],
      [4, 'show-e5', 346, 420],
    ],
  )
  for (const [i, frames] of [72, 94, 111, 74].entries())
    assert.ok(Math.abs(preview.ranges[i].duration - frames / FPS) < 1e-9)
  // Head, the gap after range 1, NO gap between adjacent ranges 2 and 3, the gap after 3, tail.
  assert.deepEqual(
    preview.excluded.map((x) => [x.kind, x.after, x.firstFrame, x.endFrame]),
    [
      ['head', null, 0, 18],
      ['gap', 1, 90, 117],
      ['gap', 3, 322, 346],
      ['tail', 4, 420, 444],
    ],
  )
  for (const x of preview.excluded) {
    assert.ok(Math.abs(x.start - (0.25 + x.firstFrame / FPS)) < 1e-9)
    assert.ok(Math.abs(x.end - (0.25 + x.endFrame / FPS)) < 1e-9)
  }

  // Confirmation needs the exact digest and acknowledgement.
  for (const [bad, status] of [
    [{ digest: preview.digest, acknowledge: false }, 400],
    [{ digest: 'a'.repeat(64), acknowledge: true }, 409],
  ] as const)
    assert.equal(
      (await f.request('POST', `manage/combined-episodes/previews/${preview.id}/confirm`, bad))
        .status,
      status,
    )
  const before = databaseState(f.store.db)
  const receipt = await f.json<CombinedReceipt>(
    'POST',
    `manage/combined-episodes/previews/${preview.id}/confirm`,
    { digest: preview.digest, acknowledge: true },
  )
  assert.equal(receipt.replayed, false)
  assert.deepEqual(
    receipt.segments.map((s) => [s.ordinal, s.episodeId]),
    [
      [1, 'show-e1'],
      [2, 'show-e2'],
      [3, 'show-e4'],
      [4, 'show-e5'],
    ],
  )
  assert.equal(new Set(receipt.segments.map((s) => s.segmentId)).size, 4)
  // Exactly the registration was written: no other table changed.
  assert.deepEqual(stateChanges(before, databaseState(f.store.db)).tables, [
    'combined_episode_sets',
    'combined_episode_staging',
    'episode_file_segments',
    'files',
    'subtitles',
  ])
  assert.deepEqual(
    f.store
      .all(
        'SELECT ordinal,episode_id,first_frame,end_frame FROM episode_file_segments ORDER BY ordinal',
      )
      .map((r) => [r.ordinal, r.episode_id, r.first_frame, r.end_frame]),
    [
      [1, 'show-e1', 18, 90],
      [2, 'show-e2', 117, 211],
      [3, 'show-e4', 211, 322],
      [4, 'show-e5', 346, 420],
    ],
  )
  assert.equal(
    f.store.one('SELECT episode_id FROM files WHERE id=?', receipt.fileId)!.episode_id,
    null,
  )
  assert.equal(f.count(`subtitles WHERE file_id='${receipt.fileId}'`), 2)
  // Lost reply: the same review replays the original outcome; nothing more is written.
  const settled = databaseState(f.store.db)
  const replay = await f.json<CombinedReceipt>(
    'POST',
    `manage/combined-episodes/previews/${preview.id}/confirm`,
    { digest: preview.digest, acknowledge: true },
  )
  assert.equal(replay.replayed, true)
  assert.deepEqual(replay.segments, receipt.segments)
  assert.deepEqual(stateChanges(settled, databaseState(f.store.db)).tables, [])
  // Every range is listed read-only; the file is no longer a candidate.
  const listing = await f.json<CombinedTitleRegistrations>(
    'GET',
    'manage/combined-episodes/titles/show',
  )
  assert.deepEqual(
    listing.registrations[0].segments.map((s) => [s.ordinal, s.episodeId]),
    receipt.segments.map((s) => [s.ordinal, s.episodeId]),
  )
  const page = await candidate(f)
  const listed = page.entries.find((e) => e.name === FILE)!
  assert.ok(listed.kind === 'video' && listed.status === 'registered' && !listed.token)
  // Storage enforces the bound and immutability for registrations of any size.
  f.store.db.exec('BEGIN')
  try {
    assert.throws(
      () =>
        f.store.run(
          "INSERT INTO episode_file_segments VALUES ('x9',?,9,'show','show-e9',430,440,0,1,'{}')",
          receipt.setId,
        ),
      /CHECK/,
    )
  } finally {
    f.store.db.exec('ROLLBACK')
  }
  assert.throws(() => f.store.run('DELETE FROM episode_file_segments WHERE ordinal=3'), /immutable/)
  assert.equal(await sha256(f.source.path), f.hashes.source)
  assert.equal(await sha256(f.source.srtPath), f.hashes.srt)
  assert.equal(await sha256(f.source.vttPath), f.hashes.vtt)
})

test('the maximum of eight ranges registers, plays by version and survives backup and restore', async (t) => {
  const f = await multiFixture(t)
  const cuts = [
    [18, 40],
    [40, 60],
    [60, 90],
    [117, 150],
    [150, 211],
    [211, 280],
    [280, 322],
    [346, 420],
  ]
  const preview = await f.json<CombinedPreview>(
    'POST',
    'manage/combined-episodes/previews',
    {
      candidateId: await token(f),
      titleId: 'show',
      ranges: cuts.map(([a, b], i) => ({
        episodeId: `show-e${i + 1}`,
        start: at(a),
        end: at(b),
      })),
    },
    201,
  )
  assert.deepEqual(
    preview.ranges.map((r) => [r.effective.firstFrame, r.effective.endFrame]),
    cuts,
  )
  assert.deepEqual(
    preview.excluded.map((x) => [x.kind, x.after]),
    [
      ['head', null],
      ['gap', 3],
      ['gap', 7],
      ['tail', 8],
    ],
  )
  const receipt = await f.json<CombinedReceipt>(
    'POST',
    `manage/combined-episodes/previews/${preview.id}/confirm`,
    { digest: preview.digest, acknowledge: true },
  )
  assert.deepEqual(
    receipt.segments.map((s) => s.ordinal),
    [1, 2, 3, 4, 5, 6, 7, 8],
  )
  const title = await f.json<Title>('GET', 'titles/show')
  for (let i = 1; i <= 8; i++) {
    const episode = title.episodes.find((e) => e.id === `show-e${i}`)!
    assert.ok(episode.playable, `show-e${i} playable`)
  }
  // e3 keeps its ordinary whole file first (catalogue order) and gains a range version.
  const e3 = await f.json<MediaVersionList>('GET', 'media-versions/show?episode=show-e3')
  assert.deepEqual(
    e3.versions.map((v) => v.sourceKind),
    ['file', 'segment'],
  )
  const e8 = await f.json<MediaVersionList>('GET', 'media-versions/show?episode=show-e8')
  assert.equal(e8.versions[0].segmentId, segmentOf(receipt, 'show-e8'))
  assert.ok(Math.abs(e8.versions[0].duration! - 74 / FPS) < 1e-9)
  // The last range opens on its own clock.
  const session = await open(f, 'show-e8', segmentOf(receipt, 'show-e8'))
  assert.ok(Math.abs(session.duration - 74 / FPS) < 1e-9)
  assert.equal(session.segmentId, segmentOf(receipt, 'show-e8'))
  await f.request('POST', `playback/${session.id}/stop`, {})

  f.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const backup = join(f.root, 'backup'),
    restored = join(f.root, 'restored')
  await createBackup({ database: f.database, destination: backup })
  const result = await restoreBackup({ source: backup, destination: restored })
  const original = databaseState(f.store.db)
  const db = new DatabaseSync(result.database, { readOnly: true })
  try {
    const copy = databaseState(db)
    for (const table of ['combined_episode_sets', 'episode_file_segments', 'files', 'subtitles'])
      assert.deepEqual(copy.tables[table], original.tables[table], table)
    const objects = segmentObjects(db)
    for (const key of [
      'index:episode_file_segments_episode',
      'trigger:episode_file_segments_no_delete',
      'trigger:episode_file_segments_no_update',
    ] as const)
      assert.equal(objects[key], LEGACY_V1[key])
  } finally {
    db.close()
  }
  const back = new Store(result.database, f.store.options)
  t.after(() => back.close())
  assert.equal(segmentSchemaVersion(back), 2)
  assert.equal(back.one('SELECT COUNT(*) n FROM episode_file_segments')!.n, 8)
})

/** Decoded frames, audio and timestamps of one chunk, with nothing from outside the range. */
function assertChunk(
  file: string,
  expected: { first: number; end: number; part: string; track?: 0 | 1; start: number },
) {
  const own = part(expected.part),
    track = expected.track ?? 0
  const forbidden = MULTI_PARTS.filter((p) => p.name !== own.name).map((p) => p.tones[track])
  const frames = decodeFrames(file)
  assert.deepEqual(
    [frames.length, frames[0].index, frames.at(-1)!.index],
    [expected.end - expected.first, expected.first, expected.end - 1],
    `frames of ${expected.part} ${expected.first}–${expected.end}`,
  )
  assert.ok(
    frames.every((x, i) => x.index === expected.first + i && Math.abs(x.luma - own.luma) < 12),
    `every frame of ${expected.part} is its own`,
  )
  const times = startTimes(file)
  assert.ok(Math.abs(times.video - (expected.start + 1.4)) < 0.002, `video start ${times.video}`)
  // A chunk carries only the selected audio track.
  const audio = decodeAudio(file)
  const body = audio.subarray(
    1024,
    1024 + Math.round(((expected.end - expected.first) / FPS) * 48000),
  )
  assert.ok(tone(body, own.tones[track]) > 0.2, `tone ${own.tones[track]}`)
  for (const edge of [body.subarray(0, 1200), body.subarray(body.length - 1200)]) {
    assert.ok(tone(edge, own.tones[track]) > 0.15, 'own tone reaches both chunk edges')
    for (const other of forbidden)
      assert.ok(tone(edge, other) < 0.02, `no ${other} Hz at a chunk edge: ${tone(edge, other)}`)
  }
  for (const other of forbidden) assert.ok(tone(audio, other) < 0.01, `no ${other} Hz`)
}

test(
  'every chunk of four disjoint ranges (two adjacent) decodes to exactly its own frames and samples',
  { timeout: 300000 },
  async (t) => {
    const f = await multiFixture(t)
    const { receipt } = await registerFour(f)
    const plan = [
      { episode: 'show-e1', part: 'A', chunks: [[18, 90, 0]], durations: [6] },
      { episode: 'show-e2', part: 'B', chunks: [[117, 211, 0]], durations: [94 / FPS] },
      {
        episode: 'show-e4',
        part: 'C',
        chunks: [
          [211, 307, 0],
          [307, 322, 8],
        ],
        durations: [8, 15 / FPS],
      },
      { episode: 'show-e5', part: 'D', chunks: [[346, 420, 0]], durations: [74 / FPS] },
    ] as const
    const sessions = new Map<string, PlaybackSession>()
    for (const range of plan) {
      const segmentId = segmentOf(receipt, range.episode)
      const session = await open(f, range.episode, segmentId)
      sessions.set(range.episode, session)
      const r = part(range.part)
      assert.deepEqual(
        [session.segmentId, session.versionKey, session.timeline, session.startTime],
        [segmentId, `segment:${segmentId}`, 'episode-relative', 0],
      )
      assert.deepEqual(session.allowedModes, ['auto'])
      assert.ok(Math.abs(session.duration - (r.end - r.first) / FPS) < 1e-9)
      assert.ok(Math.abs(session.sourceRange!.start - (0.25 + r.first / FPS)) < 1e-9)
      assert.ok(Math.abs(session.sourceRange!.end - (0.25 + r.end / FPS)) < 1e-9)
      const playlist = await chunks(f, session, '180')
      assert.equal(playlist.durations.length, range.durations.length)
      for (const [i, d] of range.durations.entries())
        assert.ok(Math.abs(playlist.durations[i] - d) < 1e-5, `${range.part} chunk ${i}`)
      // Render in reverse (seek) order: independent renders still partition exactly.
      for (let i = range.chunks.length - 1; i >= 0; i--) {
        const [first, end, start] = range.chunks[i]
        const chunk = await fetchChunk(f, session, playlist.uris[i])
        assertChunk(chunk.path, { first, end, part: range.part, start })
      }
      for (const bad of [String(range.chunks.length), '-1', '1.5'])
        assert.equal(
          (await f.request('GET', `playback/${session.id}/segment/180/${bad}.ts`)).status,
          404,
        )
    }
    // The other level and the second audio track of the adjacent range C.
    const c = sessions.get('show-e4')!
    const low = await chunks(f, c, '144')
    assertChunk((await fetchChunk(f, c, low.uris[0])).path, {
      first: 211,
      end: 307,
      part: 'C',
      start: 0,
    })
    const c2 = await open(f, 'show-e4', segmentOf(receipt, 'show-e4'), { audioTrack: 2 })
    assert.equal(c2.selectedAudio, 2)
    const p2 = await chunks(f, c2, '180')
    assertChunk((await fetchChunk(f, c2, p2.uris[1])).path, {
      first: 307,
      end: 322,
      part: 'C',
      track: 1,
      start: 8,
    })
    // Negative control: a naive -ss/-t cut of C's first chunk (keyframe seek
    // across the adjacent B/C cut) fails the same decoded checks.
    const naive = join(f.root, 'naive-c.ts')
    const { execFileSync } = await import('node:child_process')
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-ss',
      String(0.25 + 211 / FPS),
      '-t',
      '8',
      '-i',
      f.source.path,
      '-map',
      '0:v',
      '-map',
      '0:a:0',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-c:a',
      'aac',
      '-f',
      'mpegts',
      '-y',
      naive,
    ])
    assert.throws(
      () => assertChunk(naive, { first: 211, end: 307, part: 'C', start: 0 }),
      assert.AssertionError,
    )
    // A cached chunk is re-authorized on every request.
    const cached = await fetchChunk(f, c, low.uris[0])
    assert.equal(cached.headers.get('X-Lantern-Cache'), 'derived')
    await selectProfile(f.store, f.device, f.guestId)
    assert.notEqual((await f.request('GET', `playback/${c.id}/${low.uris[0]}`)).status, 200)
    await selectProfile(f.store, f.device, f.ownerId)
    assert.equal(await sha256(f.source.path), f.hashes.source)
  },
)

test('progress, history and captions stay per range; raw, alias and cross-range requests are refused', async (t) => {
  const f = await multiFixture(t)
  const { receipt } = await registerFour(f)
  const ids = Object.fromEntries(
    ['show-e1', 'show-e2', 'show-e4', 'show-e5'].map((e) => [e, segmentOf(receipt, e)]),
  )
  const sessions: Record<string, PlaybackSession> = {}
  for (const e of Object.keys(ids)) sessions[e] = await open(f, e, ids[e])
  const save = (episode: string, body: Record<string, unknown> = {}) =>
    f.request('POST', 'media-versions/show/progress', {
      itemId: episode,
      fileId: receipt.fileId,
      segmentId: ids[episode],
      grant: sessions[episode].progressGrant,
      duration: sessions[episode].duration,
      completed: false,
      ...body,
    })
  const registration = databaseState(f.store.db)
  const positions = { 'show-e1': 2.5, 'show-e4': 4, 'show-e5': 1.5 } as Record<string, number>
  for (const [e, position] of Object.entries(positions))
    assert.equal((await save(e, { position, sessionKey: `multi-${e}-owner-0001` })).status, 200)
  assert.equal(
    (
      await save('show-e2', {
        position: sessions['show-e2'].duration,
        completed: true,
        sessionKey: 'multi-show-e2-owner-0001',
      })
    ).status,
    200,
  )
  // Another range's grant, segment or episode never records here.
  for (const wrong of [
    { itemId: 'show-e4', segmentId: ids['show-e4'] },
    { segmentId: ids['show-e4'] },
    { itemId: 'show-e4' },
  ])
    assert.notEqual(
      (await save('show-e1', { position: 1, sessionKey: 'multi-cross-range-0001', ...wrong }))
        .status,
      200,
      JSON.stringify(wrong),
    )
  // Completion is only at the range's own relative end.
  assert.equal(
    (await save('show-e5', { position: 3, completed: true, sessionKey: 'multi-early-end-0001' }))
      .status,
    400,
  )
  await selectProfile(f.store, f.device, f.guestId)
  const guest = await open(f, 'show-e4', ids['show-e4'])
  assert.equal(
    (
      await f.request('POST', 'media-versions/show/progress', {
        itemId: 'show-e4',
        fileId: receipt.fileId,
        segmentId: ids['show-e4'],
        grant: guest.progressGrant,
        position: 3,
        duration: guest.duration,
        completed: false,
        sessionKey: 'multi-show-e4-guest-0001',
      })
    ).status,
    200,
  )
  await selectProfile(f.store, f.device, f.ownerId)
  assert.deepEqual(
    f.store
      .all(
        'SELECT profile_id,item_id,segment_id,position,completed FROM episode_segment_progress ORDER BY profile_id=?,item_id',
        f.ownerId,
      )
      .map((r) => [
        r.profile_id === f.ownerId ? 'owner' : 'guest',
        r.item_id,
        r.segment_id === ids[r.item_id],
        r.position,
        r.completed,
      ]),
    [
      ['guest', 'show-e4', true, 3, 0],
      ['owner', 'show-e1', true, 2.5, 0],
      ['owner', 'show-e2', true, sessions['show-e2'].duration, 1],
      ['owner', 'show-e4', true, 4, 0],
      ['owner', 'show-e5', true, 1.5, 0],
    ],
  )
  // Ordinary item progress/history is episode-relative; nothing for the whole file.
  assert.deepEqual(
    f.store
      .all(
        'SELECT item_id,position,duration FROM progress WHERE profile_id=? ORDER BY item_id',
        f.ownerId,
      )
      .map((r) => [r.item_id, r.position, Math.round(r.duration * 1e6) / 1e6]),
    [
      ['show-e1', 2.5, 6],
      ['show-e2', sessions['show-e2'].duration, Math.round((94 / FPS) * 1e6) / 1e6],
      ['show-e4', 4, Math.round((111 / FPS) * 1e6) / 1e6],
      ['show-e5', 1.5, Math.round((74 / FPS) * 1e6) / 1e6],
    ],
  )
  assert.equal(f.count(`media_version_progress WHERE file_id='${receipt.fileId}'`), 0)
  assert.equal(f.count('episode_segment_viewings'), 5)
  // The registration itself is untouched by playback and progress.
  const later = databaseState(f.store.db)
  for (const table of [
    'combined_episode_sets',
    'episode_file_segments',
    'files',
    'subtitles',
    'episodes',
  ])
    assert.deepEqual(later.tables[table], registration.tables[table], table)
  const resume = async (e: string) =>
    (await f.json<MediaVersionList>('GET', `media-versions/show?episode=${e}`)).versions[0].resume
  assert.deepEqual(
    [
      (await resume('show-e1')).position,
      (await resume('show-e4')).position,
      (await resume('show-e5')).position,
    ],
    [2.5, 4, 1.5],
  )
  assert.equal((await resume('show-e2')).completed, true)

  // Captions: each range gets only its own clipped, shifted cues.
  const cues = async (url: string) => {
    const result = await f.request('GET', api(url))
    assert.equal(result.status, 200)
    return [
      ...(result.data as Buffer)
        .toString()
        .matchAll(/(\d\d:\d\d:\d\d\.\d{3}) --> (\d\d:\d\d:\d\d\.\d{3})[^\n]*\n([^\n]+)/g),
    ].map((m) => [m[1], m[2], m[3]])
  }
  const c = sessions['show-e4']
  assert.deepEqual(await cues(c.sidecars!.find((s) => s.language === 'en')!.url), [
    ['00:00:00.000', '00:00:00.250', 'SIDE-B-TO-C'],
    ['00:00:00.250', '00:00:00.750', 'SIDE-C-INSIDE'],
    ['00:00:09.000', '00:00:09.250', 'SIDE-C-TO-GAP2'],
  ])
  const d = sessions['show-e5']
  assert.deepEqual(await cues(d.sidecars!.find((s) => s.language === 'pt-PT')!.url), [
    ['00:00:00.000', '00:00:00.250', 'VTT-GAP2-TO-D'],
    ['00:00:00.250', '00:00:00.750', 'VTT-D-INSIDE'],
    ['00:00:05.917', '00:00:06.167', 'VTT-D-TO-TAIL'],
  ])
  const embedded = (await cues(c.subtitles.find((s) => s.index === 3)!.url!)).map((x) => x[2])
  assert.deepEqual(embedded, ['B-TO-C', 'C-INSIDE', 'C-TO-GAP2'])

  // Raw bytes, sidecars, legacy playback and whole-file resources are refused.
  for (const [method, headers] of [
    ['GET', {}],
    ['HEAD', {}],
    ['GET', { Range: 'bytes=0-99' }],
  ] as const)
    assert.equal(
      (await f.request(method, `stream/${receipt.fileId}`, undefined, headers)).status,
      404,
    )
  const sub = f.store.one('SELECT id FROM subtitles WHERE file_id=?', receipt.fileId)!.id
  assert.equal((await f.request('GET', `subtitles/${sub}`)).status, 404)
  assert.equal((await f.request('POST', 'playback', { fileId: receipt.fileId })).status, 404)
  for (const resource of ['original', 'remux.mp4'])
    for (const method of ['GET', 'HEAD'])
      assert.equal((await f.request(method, `playback/${c.id}/${resource}`)).status, 404)
  for (const wrong of [
    { episodeId: 'show-e4', segmentId: ids['show-e5'] },
    { episodeId: 'show-e5', segmentId: ids['show-e4'] },
    { episodeId: 'show-e4', segmentId: null },
  ])
    assert.equal(
      (
        await f.request('POST', 'media-versions/show/playback', {
          fileId: receipt.fileId,
          mode: 'auto',
          ...wrong,
        })
      ).status,
      404,
      JSON.stringify(wrong),
    )
  // A hard link is recognised by identity and never becomes a candidate or a stream.
  const alias = join(f.media, 'Show', 'Show.S01E06.mov')
  await link(f.source.path, alias)
  const page = await candidate(f)
  const linked = page.entries.find((e) => e.name === 'Show.S01E06.mov')!
  assert.ok(linked.kind === 'video' && linked.status === 'registered' && !linked.token)
  f.store.run(
    "INSERT INTO files (id,title_id,episode_id,path,mime,library_id) VALUES ('alias-row','show','show-e6',?,'video/quicktime','shows')",
    alias,
  )
  assert.equal((await f.request('GET', 'stream/alias-row')).status, 404)
  assert.equal((await f.request('POST', 'playback', { fileId: 'alias-row' })).status, 404)
  f.store.run("DELETE FROM files WHERE id='alias-row'")
  const { rm } = await import('node:fs/promises')
  await rm(alias)
  assert.equal(await sha256(f.source.path), f.hashes.source)
})

test('confirmation of more than two ranges refuses stale, watched, playing, restricted and raced reviews', async (t) => {
  const f = await multiFixture(t)
  const episodes = ['show-e1', 'show-e2', 'show-e3', 'show-e4']
  const confirm = (preview: CombinedPreview, headers: Record<string, string> = {}) =>
    f.request(
      'POST',
      `manage/combined-episodes/previews/${preview.id}/confirm`,
      { digest: preview.digest, acknowledge: true },
      headers,
    )
  const nothing = () => assert.equal(f.count('combined_episode_sets'), 0)
  // History of the fourth episode in a disabled profile, recorded after the review.
  let preview = await reviewFour(f, episodes)
  f.store.run(
    "INSERT INTO viewing_sessions (id,profile_id,title_id,item_id,session_key,source,position,duration,completed) VALUES ('late','dormant','show','show-e4','manual-key-0000000000','manual',0,0,1)",
  )
  const watched = await confirm(preview)
  assert.equal(watched.status, 409)
  assert.match(String((watched.data as { error: string }).error), /viewing history/)
  assert.equal(String((watched.data as { error: string }).error).includes('Dormant'), false)
  nothing()
  f.store.run("DELETE FROM viewing_sessions WHERE id='late'")
  // An open ordinary playback of the third episode's other file.
  preview = await reviewFour(f, episodes)
  const plain = f.store.one("SELECT id FROM files WHERE episode_id='show-e3'")!.id
  const playing = await f.json<PlaybackSession>('POST', 'playback', { fileId: plain })
  const busy = await confirm(preview)
  assert.equal(busy.status, 409, JSON.stringify(busy.data))
  nothing()
  await f.request('POST', `playback/${playing.id}/stop`, {})
  // An episode renamed since the review.
  f.store.run("UPDATE episodes SET name='Renamed' WHERE id='show-e4'")
  assert.equal((await confirm(preview)).status, 409)
  nothing()
  f.store.run("UPDATE episodes SET name='Fourth' WHERE id='show-e4'")
  // An expired review.
  preview = await reviewFour(f, episodes)
  assert.throws(
    () =>
      confirmCombined(
        f.store,
        () => active(f.store, f.device),
        preview.id,
        { digest: preview.digest, acknowledge: true },
        Date.now() + 11 * 60000,
      ),
    /expired/,
  )
  nothing()
  // A stale profile header, a restricted profile and a non-administrator.
  assert.equal((await confirm(preview, { 'X-Lantern-Profile': f.guestId })).status, 409)
  await selectProfile(f.store, f.device, 'child')
  assert.notEqual((await confirm(preview)).status, 200)
  assert.equal((await f.request('GET', 'titles/show')).status, 404)
  await selectProfile(f.store, f.device, f.guestId)
  assert.equal((await confirm(preview)).status, 403)
  assert.equal((await f.request('GET', 'manage/combined-episodes/libraries')).status, 403)
  await selectProfile(f.store, f.device, f.ownerId)
  nothing()
  // A candidate token issued before the registration goes stale with it.
  const stale = await token(f)
  // Two connections confirming the same review: one registration of four ranges.
  const other = new Store(f.database, f.store.options)
  t.after(() => other.close())
  const first = confirmCombined(other, () => active(other, f.device), preview.id, {
    digest: preview.digest,
    acknowledge: true,
  })
  const second = confirmCombined(f.store, () => active(f.store, f.device), preview.id, {
    digest: preview.digest,
    acknowledge: true,
  })
  assert.deepEqual([first.replayed, second.replayed, second.setId], [false, true, first.setId])
  assert.equal(f.count('combined_episode_sets'), 1)
  assert.equal(f.count('episode_file_segments'), 4)
  // The same file cannot be reviewed again with any ranges.
  const again = await f.request('POST', 'manage/combined-episodes/previews', {
    candidateId: stale,
    titleId: 'show',
    ranges: four(['show-e5', 'show-e6', 'show-e7', 'show-e8']),
  })
  assert.equal(again.status, 409, JSON.stringify(again.data))
  assert.match(String((again.data as { error: string }).error), /Already registered/)
  assert.equal(f.count('episode_file_segments'), 4)
})
