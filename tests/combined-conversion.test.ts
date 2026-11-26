/**
 * Reviewed conversion of an ALREADY CATALOGUED whole episode file into
 * reviewed episode ranges (docs/existing-file-range-conversion.md).
 * Production HTTP handler, file-backed SQLite and generated media only. Every
 * source starts from an ordinary library scan (catalogue row, probe, immutable
 * observation, sidecars), then real label/correction APIs add provenance; no
 * registration, conversion or history row is seeded.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { link, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { scanLibrary } from '../src/server/library.ts'
import { selectProfile } from '../src/server/domain.ts'
import type { PlaybackSession, Title } from '../src/lib/types.ts'
import type { MediaVersionList } from '../src/lib/media-versions.ts'
import type { CombinedTitleRegistrations } from '../src/lib/combined-episodes.ts'
import type { FileBindingPreview } from '../src/lib/file-bindings.ts'
import type { CombinedConversionReceipt } from '../src/lib/combined-conversion.ts'
import {
  FPS,
  MULTI_PARTS,
  api,
  chunks,
  decodeAudio,
  decodeFrames,
  fetchChunk,
  open,
  sha256,
  startTimes,
  tone,
} from './helpers/combined-episodes.ts'
import { databaseState, stateChanges } from './helpers/segment-storage.ts'
import {
  BASE,
  FILE,
  confirmBody,
  convert,
  conversionFixture,
  conversionToken,
  entryOf,
  fourRanges,
  inspect,
  physical,
  reviewConversion,
  segmentOf,
} from './helpers/combined-conversion.ts'

/** Tables a conversion confirmation may write; everything else must be byte-identical. */
const CONFIRM_WRITES = [
  'combined_episode_conversions',
  'combined_episode_sets',
  'combined_episode_staging',
  'episode_file_segments',
  'files',
]

test('an ordinarily scanned, labelled and corrected whole file converts to four ranges keeping its record and provenance', async (t) => {
  const f = await conversionFixture(t)
  const physicalBefore = await physical(f.source.path)
  // Real provenance through production APIs: a version label and a reviewed correction.
  const labelled = await f.request('POST', `media-versions/show/labels/${f.fileId}`, {
    label: 'Broadcast master',
    edition: null,
    note: 'Fixture label',
    expectedRevision: 0,
  })
  assert.equal(labelled.status, 200, JSON.stringify(labelled.data))
  const correction = await f.json<FileBindingPreview>(
    'POST',
    'manage/file-bindings/previews',
    {
      fileId: f.fileId,
      expectedRevision: 0,
      targetTitleId: 'show',
      targetEpisodeId: 'show-e2',
      note: 'Fixture correction',
    },
    201,
  )
  await f.json(
    'POST',
    `manage/file-bindings/previews/${correction.id}/confirm`,
    confirmBody(correction),
  )
  await scanLibrary(f.store) // The reviewed binding is kept by an ordinary rescan.
  const record = f.store.one('SELECT rowid AS file_rowid,* FROM files WHERE id=?', f.fileId)!
  assert.deepEqual(
    [record.title_id, record.episode_id, record.file_rowid],
    ['show', 'show-e2', f.fileRowid],
  )
  const provenanceCounts = () =>
    [
      'catalogued_file_identities',
      'file_binding_corrections',
      'file_episode_sources',
      'media_version_events',
      'subtitles',
    ].map((table) => f.count(`${table} WHERE file_id='${f.fileId}'`))
  const counts = provenanceCounts()
  assert.ok(
    counts.every((n) => n > 0),
    JSON.stringify(counts),
  )
  assert.equal(f.count(`library_probes WHERE path='${f.source.path}'`), 1)

  // The never-catalogued registration contract is unchanged: no registration
  // token, and the conversion token is refused by every registration route.
  const entry = await entryOf(f)
  assert.deepEqual([entry.status, entry.token], ['catalogued', null])
  assert.match(entry.reason!, /previously uncatalogued/)
  const token = entry.conversionToken!
  assert.equal((await f.request('GET', `manage/combined-episodes/candidates/${token}`)).status, 404)
  const viaRegistration = await f.request('POST', 'manage/combined-episodes/previews', {
    candidateId: token,
    titleId: 'show',
    ranges: fourRanges(),
  })
  assert.equal(viaRegistration.status, 404)

  // Facts: the old binding, retained provenance and the probed timeline.
  const facts = await inspect(f, token)
  assert.deepEqual(facts.binding, {
    titleId: 'show',
    titleName: 'Show',
    episodeId: 'show-e2',
    season: 1,
    number: 2,
    episodeName: 'Second',
  })
  assert.equal(facts.fileId, f.fileId)
  assert.deepEqual(
    [
      facts.retained.scanned,
      facts.retained.corrections,
      facts.retained.label,
      facts.retained.sidecars,
    ],
    [true, 1, 'Broadcast master', 2],
  )
  assert.ok(facts.retained.observations >= 1 && facts.retained.numbering >= 1)
  assert.equal(facts.frames, 444)
  assert.equal(JSON.stringify(facts).includes(f.root), false, 'no filesystem path is exposed')

  const beforeReview = databaseState(f.store.db)
  const preview = await reviewConversion(f, {}, token)
  assert.deepEqual(stateChanges(beforeReview, databaseState(f.store.db)), {
    tables: ['combined_episode_staging'],
    schema: [],
  })
  assert.deepEqual(preview.conversion.before, facts.binding)
  assert.deepEqual(preview.conversion.after, { titleId: 'show', titleName: 'Show' })
  assert.equal(preview.conversion.formerChosen, true)
  assert.deepEqual(
    preview.ranges.map((r) => [r.episodeId, r.effective.firstFrame, r.effective.endFrame]),
    [
      ['show-e1', 18, 90],
      ['show-e2', 117, 211],
      ['show-e4', 211, 322],
      ['show-e5', 346, 420],
    ],
  )
  assert.deepEqual(
    preview.excluded.map((x) => [x.kind, x.after, x.firstFrame, x.endFrame]),
    [
      ['head', null, 0, 18],
      ['gap', 1, 90, 117],
      ['gap', 3, 322, 346],
      ['tail', 4, 420, 444],
    ],
  )
  // A wrong digest or a missing acknowledgement writes nothing.
  const pending = databaseState(f.store.db)
  assert.equal(
    (
      await f.request('POST', `${BASE}/${preview.id}/confirm`, {
        digest: '0'.repeat(64),
        acknowledge: true,
      })
    ).status,
    409,
  )
  assert.equal(
    (await f.request('POST', `${BASE}/${preview.id}/confirm`, { digest: preview.digest })).status,
    400,
  )
  // The registration confirmation route never confirms a conversion review.
  assert.equal(
    (
      await f.request(
        'POST',
        `manage/combined-episodes/previews/${preview.id}/confirm`,
        confirmBody(preview),
      )
    ).status,
    404,
  )
  assert.deepEqual(stateChanges(pending, databaseState(f.store.db)).tables, [])

  const receipt = await f.json<CombinedConversionReceipt>(
    'POST',
    `${BASE}/${preview.id}/confirm`,
    confirmBody(preview),
  )
  const after = databaseState(f.store.db)
  assert.deepEqual(stateChanges(pending, after), { tables: CONFIRM_WRITES, schema: [] })
  assert.equal(receipt.fileId, f.fileId, 'the same catalogue file id')
  assert.equal(receipt.replayed, false)
  assert.equal(receipt.available, true)
  assert.deepEqual(receipt.before, facts.binding)
  assert.deepEqual(
    receipt.segments.map((s) => [s.ordinal, s.episodeId]),
    [
      [1, 'show-e1'],
      [2, 'show-e2'],
      [3, 'show-e4'],
      [4, 'show-e5'],
    ],
  )
  // Same row, same rowid, only the binding changed (series container, no episode).
  const converted = f.store.one('SELECT rowid AS file_rowid,* FROM files WHERE id=?', f.fileId)!
  assert.deepEqual(
    { ...converted, title_id: record.title_id, episode_id: record.episode_id },
    { ...record },
  )
  assert.deepEqual([converted.title_id, converted.episode_id], ['show', null])
  assert.deepEqual(provenanceCounts(), counts)
  // The immutable before/after record of the conversion.
  const audit = f.store.one('SELECT * FROM combined_episode_conversions')!
  assert.deepEqual(
    [audit.file_id, audit.file_rowid, audit.from_episode_id, audit.to_title_id, audit.set_id],
    [f.fileId, f.fileRowid, 'show-e2', 'show', receipt.setId],
  )
  const before = JSON.parse(audit.before)
  assert.equal(before.provenance.file.episode_id, 'show-e2')
  assert.equal(before.provenance.corrections.length, 1)
  assert.equal(before.provenance.label.label, 'Broadcast master')
  assert.equal(JSON.parse(audit.after).file.episode_id, null)
  assert.throws(() => f.store.run('UPDATE combined_episode_conversions SET at=0'), /immutable/)
  assert.throws(() => f.store.run('DELETE FROM combined_episode_conversions'), /immutable/)
  const set = f.store.one('SELECT * FROM combined_episode_sets')!
  assert.equal(set.file_id, f.fileId)
  assert.equal(JSON.parse(set.eligibility).previouslyCatalogued, true)

  // Replay: the original outcome with current state, written at most once.
  const replay = await f.json<CombinedConversionReceipt>(
    'POST',
    `${BASE}/${preview.id}/confirm`,
    confirmBody(preview),
  )
  assert.deepEqual({ ...replay, replayed: false }, receipt)
  assert.equal(replay.replayed, true)
  assert.deepEqual(stateChanges(after, databaseState(f.store.db)).tables, [])

  // Every source byte and stat field is unchanged.
  assert.equal(await sha256(f.source.path), f.hashes.source)
  assert.equal(await sha256(f.source.srtPath), f.hashes.srt)
  assert.equal(await sha256(f.source.vttPath), f.hashes.vtt)
  assert.deepEqual(await physical(f.source.path), physicalBefore)

  // A rescan recognises the registration before filename, source or correction
  // matching: the earlier reviewed binding cannot take precedence again, and
  // the original probe, observations and sidecars are retained.
  const probe = f.store.one('SELECT * FROM library_probes WHERE path=?', f.source.path)
  const rescanned = await scanLibrary(f.store)
  assert.equal(rescanned.libraries[0].state, 'ready')
  assert.deepEqual(
    f.store.one('SELECT rowid AS file_rowid,* FROM files WHERE id=?', f.fileId),
    converted,
  )
  assert.deepEqual(f.store.one('SELECT * FROM library_probes WHERE path=?', f.source.path), probe)
  assert.deepEqual(provenanceCounts(), counts)
  assert.deepEqual(
    stateChanges(after, databaseState(f.store.db)).tables.filter(
      (name) => !['library_sources', 'settings'].includes(name),
    ),
    [],
  )
  // The directory now lists it as registered; neither flow offers it again.
  const listed = await entryOf(f)
  assert.deepEqual(
    [listed.status, listed.token, listed.conversionToken],
    ['registered', null, null],
  )
  const again = await f.request('POST', BASE, {
    candidateId: token,
    titleId: 'show',
    ranges: fourRanges(['show-e5', 'show-e6', 'show-e7', 'show-e8']),
  })
  assert.equal(again.status, 409)
  assert.match(String((again.data as { error: string }).error), /Already registered/)

  // Versions: each episode plays its own range; the former whole episode is gone.
  for (const e of ['show-e1', 'show-e2', 'show-e4', 'show-e5']) {
    const list = await f.json<MediaVersionList>('GET', `media-versions/show?episode=${e}`)
    assert.deepEqual(
      list.versions.map((v) => [v.sourceKind, v.segmentId, v.fileId]),
      [['segment', segmentOf(receipt, e), f.fileId]],
      e,
    )
    assert.deepEqual(list.versions[0].allowedModes, ['auto'])
    assert.equal(list.versions[0].resume.basis, 'none')
    assert.equal(list.versions[0].label, 'Broadcast master')
    assert.equal(list.versions[0].displayName, 'Broadcast master')
  }
  const registrations = await f.json<CombinedTitleRegistrations>(
    'GET',
    'manage/combined-episodes/titles/show',
  )
  assert.deepEqual(registrations.registrations[0].conversion?.from, {
    titleName: 'Show',
    season: 1,
    number: 2,
    name: 'Second',
  })
  assert.equal((await readFile(f.source.path)).length > 0, true)
  void FILE
  void conversionToken
})

/** Decoded frames, audio and timestamps of one chunk, with nothing from outside its range. */
function assertChunk(
  file: string,
  expected: { first: number; end: number; part: string; track?: 0 | 1; start: number },
) {
  const own = MULTI_PARTS.find((p) => p.name === expected.part)!,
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
  'every chunk of the converted ranges decodes to exactly its own frames and samples; raw and whole-file access stay refused',
  { timeout: 300000 },
  async (t) => {
    const f = await conversionFixture(t)
    // Before conversion the whole file streams as an ordinary episode version.
    assert.equal(
      (await f.request('GET', `stream/${f.fileId}`, undefined, { Range: 'bytes=0-9' })).status,
      206,
    )
    const { receipt } = await convert(f)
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
      const r = MULTI_PARTS.find((p) => p.name === range.part)!
      assert.deepEqual(
        [
          session.fileId,
          session.segmentId,
          session.versionKey,
          session.timeline,
          session.startTime,
        ],
        [f.fileId, segmentId, `segment:${segmentId}`, 'episode-relative', 0],
      )
      assert.deepEqual(session.allowedModes, ['auto'])
      assert.ok(Math.abs(session.duration - (r.end - r.first) / FPS) < 1e-9)
      assert.ok(Math.abs(session.sourceRange!.start - (0.25 + r.first / FPS)) < 1e-9)
      const playlist = await chunks(f, session, '180')
      assert.equal(playlist.durations.length, range.durations.length)
      for (const [i, d] of range.durations.entries())
        assert.ok(Math.abs(playlist.durations[i] - d) < 1e-5, `${range.part} chunk ${i}`)
      for (let i = range.chunks.length - 1; i >= 0; i--) {
        const [first, end, start] = range.chunks[i]
        assertChunk((await fetchChunk(f, session, playlist.uris[i])).path, {
          first,
          end,
          part: range.part,
          start,
        })
      }
      for (const bad of [String(range.chunks.length), '-1'])
        assert.equal(
          (await f.request('GET', `playback/${session.id}/segment/180/${bad}.ts`)).status,
          404,
        )
    }
    // The other quality level and the second audio track of the adjacent range C.
    const c = sessions.get('show-e4')!
    const low = await chunks(f, c, '144')
    assertChunk((await fetchChunk(f, c, low.uris[0])).path, {
      first: 211,
      end: 307,
      part: 'C',
      start: 0,
    })
    const c2 = await open(f, 'show-e4', segmentOf(receipt, 'show-e4'), { audioTrack: 2 })
    const p2 = await chunks(f, c2, '180')
    assertChunk((await fetchChunk(f, c2, p2.uris[1])).path, {
      first: 307,
      end: 322,
      part: 'C',
      track: 1,
      start: 8,
    })
    // Cached chunks are re-authorized; another profile cannot reuse the session.
    const cached = await fetchChunk(f, c, low.uris[0])
    assert.equal(cached.headers.get('X-Lantern-Cache'), 'derived')
    await selectProfile(f.store, f.device, f.guestId)
    assert.notEqual((await f.request('GET', `playback/${c.id}/${low.uris[0]}`)).status, 200)
    await selectProfile(f.store, f.device, f.ownerId)

    // Clipped captions from the file's retained sidecar rows and embedded track.
    const cues = async (url: string) => {
      const result = await f.request('GET', api(url))
      assert.equal(result.status, 200)
      return [
        ...(result.data as Buffer)
          .toString()
          .matchAll(/(\d\d:\d\d:\d\d\.\d{3}) --> (\d\d:\d\d:\d\d\.\d{3})[^\n]*\n([^\n]+)/g),
      ].map((m) => [m[1], m[2], m[3]])
    }
    assert.deepEqual(await cues(c.sidecars!.find((s) => s.language === 'en')!.url), [
      ['00:00:00.000', '00:00:00.250', 'SIDE-B-TO-C'],
      ['00:00:00.250', '00:00:00.750', 'SIDE-C-INSIDE'],
      ['00:00:09.000', '00:00:09.250', 'SIDE-C-TO-GAP2'],
    ])
    const d = sessions.get('show-e5')!
    assert.deepEqual(await cues(d.sidecars!.find((s) => s.language === 'pt-PT')!.url), [
      ['00:00:00.000', '00:00:00.250', 'VTT-GAP2-TO-D'],
      ['00:00:00.250', '00:00:00.750', 'VTT-D-INSIDE'],
      ['00:00:05.917', '00:00:06.167', 'VTT-D-TO-TAIL'],
    ])
    assert.deepEqual(
      (await cues(c.subtitles.find((s) => s.index === 3)!.url!)).map((x) => x[2]),
      ['B-TO-C', 'C-INSIDE', 'C-TO-GAP2'],
    )
    // Stream 3 is mov_text: a text track is never burned in, before rendering
    // (range PGS itself: range-pgs-captions.test.ts).
    const text = await f.request('POST', 'media-versions/show/playback', {
      episodeId: 'show-e4',
      fileId: f.fileId,
      segmentId: segmentOf(receipt, 'show-e4'),
      mode: 'auto',
      burnInSubtitleTrack: 3,
    })
    assert.equal(text.status, 400)
    assert.match((text.data as { error: string }).error, /shown as text/)

    // Raw bytes, sidecars, legacy and whole-file routes of the SAME file id are refused now.
    for (const [method, headers] of [
      ['GET', {}],
      ['HEAD', {}],
      ['GET', { Range: 'bytes=0-99' }],
    ] as const)
      assert.equal((await f.request(method, `stream/${f.fileId}`, undefined, headers)).status, 404)
    for (const sub of f.store.all('SELECT id FROM subtitles WHERE file_id=?', f.fileId))
      assert.equal((await f.request('GET', `subtitles/${sub.id}`)).status, 404)
    assert.equal((await f.request('POST', 'playback', { fileId: f.fileId })).status, 404)
    for (const mode of ['direct', 'remux'])
      assert.notEqual(
        (
          await f.request('POST', 'media-versions/show/playback', {
            episodeId: 'show-e1',
            fileId: f.fileId,
            segmentId: segmentOf(receipt, 'show-e1'),
            mode,
          })
        ).status,
        200,
      )
    for (const resource of ['original', 'remux.mp4'])
      for (const method of ['GET', 'HEAD'])
        assert.equal((await f.request(method, `playback/${c.id}/${resource}`)).status, 404)
    // The former whole-episode identity no longer opens the file in any form.
    for (const body of [
      { episodeId: 'show-e1', fileId: f.fileId, mode: 'auto' },
      { episodeId: 'show-e1', fileId: f.fileId, segmentId: null, mode: 'auto' },
      {
        episodeId: 'show-e2',
        fileId: f.fileId,
        segmentId: segmentOf(receipt, 'show-e1'),
        mode: 'auto',
      },
    ])
      assert.equal((await f.request('POST', 'media-versions/show/playback', body)).status, 404)
    // A hard link created afterwards, and an alias row at it, never stream.
    const alias = join(f.media, 'Show', 'Show.S01E07.mov')
    await link(f.source.path, alias)
    f.store.run(
      "INSERT INTO files (id,title_id,episode_id,path,mime,library_id) VALUES ('alias-row','show','show-e7',?,'video/quicktime','shows')",
      alias,
    )
    assert.equal((await f.request('GET', 'stream/alias-row')).status, 404)
    assert.equal((await f.request('POST', 'playback', { fileId: 'alias-row' })).status, 404)
    f.store.run("DELETE FROM files WHERE id='alias-row'")
    await rm(alias)
    assert.equal(await sha256(f.source.path), f.hashes.source)
  },
)

test('converted ranges keep separate clocks, resume and history per profile; nothing is recorded for the whole file', async (t) => {
  const f = await conversionFixture(t)
  const { receipt } = await convert(f)
  const ids = Object.fromEntries(
    ['show-e1', 'show-e2', 'show-e4', 'show-e5'].map((e) => [e, segmentOf(receipt, e)]),
  )
  const sessions: Record<string, PlaybackSession> = {}
  for (const e of Object.keys(ids)) sessions[e] = await open(f, e, ids[e])
  const save = (episode: string, body: Record<string, unknown> = {}) =>
    f.request('POST', 'media-versions/show/progress', {
      itemId: episode,
      fileId: f.fileId,
      segmentId: ids[episode],
      grant: sessions[episode].progressGrant,
      duration: sessions[episode].duration,
      completed: false,
      ...body,
    })
  assert.equal(
    (await save('show-e1', { position: 2.5, sessionKey: 'conv-e1-owner-00001' })).status,
    200,
  )
  assert.equal(
    (await save('show-e4', { position: 4, sessionKey: 'conv-e4-owner-00001' })).status,
    200,
  )
  // Another range's grant or episode never records here; early completion is refused.
  assert.notEqual(
    (
      await save('show-e1', {
        position: 1,
        sessionKey: 'conv-cross-00000001',
        segmentId: ids['show-e4'],
      })
    ).status,
    200,
  )
  assert.equal(
    (await save('show-e5', { position: 3, completed: true, sessionKey: 'conv-early-0000001' }))
      .status,
    400,
  )
  // The legacy whole-item progress route refuses episodes that now have ranges.
  assert.notEqual(
    (
      await f.request('POST', 'progress/show', {
        itemId: 'show-e1',
        position: 10,
        duration: 30,
        completed: false,
      })
    ).status,
    200,
  )
  await selectProfile(f.store, f.device, f.guestId)
  const guest = await open(f, 'show-e4', ids['show-e4'])
  assert.equal(
    (
      await f.request('POST', 'media-versions/show/progress', {
        itemId: 'show-e4',
        fileId: f.fileId,
        segmentId: ids['show-e4'],
        grant: guest.progressGrant,
        position: 3,
        duration: guest.duration,
        completed: false,
        sessionKey: 'conv-e4-guest-00001',
      })
    ).status,
    200,
  )
  await selectProfile(f.store, f.device, f.ownerId)
  assert.deepEqual(
    f.store
      .all(
        'SELECT profile_id,item_id,segment_id,position FROM episode_segment_progress ORDER BY profile_id=?,item_id',
        f.ownerId,
      )
      .map((r) => [
        r.profile_id === f.ownerId ? 'owner' : 'guest',
        r.item_id,
        r.segment_id === ids[r.item_id],
        r.position,
      ]),
    [
      ['guest', 'show-e4', true, 3],
      ['owner', 'show-e1', true, 2.5],
      ['owner', 'show-e4', true, 4],
    ],
  )
  // Item progress is episode-relative; nothing exists for the whole file.
  assert.deepEqual(
    f.store
      .all(
        'SELECT item_id,position,duration FROM progress WHERE profile_id=? ORDER BY item_id',
        f.ownerId,
      )
      .map((r) => [r.item_id, r.position, Math.round(r.duration * 1e6) / 1e6]),
    [
      ['show-e1', 2.5, 6],
      ['show-e4', 4, Math.round((111 / FPS) * 1e6) / 1e6],
    ],
  )
  assert.equal(f.count(`media_version_progress WHERE file_id='${f.fileId}'`), 0)
  const resume = async (e: string) =>
    (await f.json<MediaVersionList>('GET', `media-versions/show?episode=${e}`)).versions[0].resume
  assert.deepEqual(
    [
      (await resume('show-e1')).position,
      (await resume('show-e4')).position,
      (await resume('show-e2')).basis,
    ],
    [2.5, 4, 'none'],
  )
  // Title DTO: ranges are the playables; the version-unaware fileId stays null.
  const title = await f.json<Title>('GET', 'titles/show')
  const episodes = title.episodes
  const e1 = episodes.find((e) => e.id === 'show-e1')!
  assert.equal(e1.fileId, null)
  assert.deepEqual([e1.playable?.kind, e1.playable?.segmentId], ['segment', ids['show-e1']])
  assert.ok(episodes.find((e) => e.id === 'show-e3')!.fileId, 'the ordinary e3 file is unaffected')
})
