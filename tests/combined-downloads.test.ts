/**
 * Reviewed import of one completed combined-episode download file
 * (docs/combined-download-review.md): production handler, on-disk SQLite,
 * generated media and loopback Prowlarr/qBittorrent only.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { link, lstat, rm, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import type { PlaybackSession, Title } from '../src/lib/types.ts'
import type {
  CombinedDownloadReview,
  CombinedDownloadStatus,
} from '../src/lib/combined-downloads.ts'
import {
  MULTI_PARTS,
  MULTI_RANGES,
  RANGE_A,
  RANGE_B,
  decodeAudio,
  decodeFrames,
  plainEpisode,
  sha256,
  startTimes,
  tone,
} from './helpers/combined-episodes.ts'
import {
  COMBINED,
  PACK,
  PATH,
  TITLE,
  api,
  chunkFile,
  downloadFixture,
  playlist,
  type DownloadFixture,
} from './helpers/combined-downloads.ts'

const four = (episodes = ['pack-e1', 'pack-e2', 'pack-e3', 'pack-e4']) =>
  (['A', 'B', 'C', 'D'] as const).map((name, i) => ({
    episodeId: episodes[i],
    ...MULTI_RANGES[name],
  }))
/** Downloader calls that could mutate a torrent or dispatch/search anything. */
const mutations = (f: DownloadFixture) =>
  f.state.calls.filter(
    (c) =>
      !['/qb/api/v2/torrents/info', '/qb/api/v2/torrents/files', '/qb/api/v2/auth/login'].includes(
        c,
      ) && !c.startsWith('/qb/api/v2/app/'),
  )

test('two ranges: one completed file is reviewed and imported atomically; the payload and downloader are untouched', async (t) => {
  const f = await downloadFixture(t)
  const before = { calls: mutations(f).length, stat: await lstat(f.combined, { bigint: true }) }
  const facts = await f.inspect()
  assert.equal(facts.jobId, f.job.id)
  assert.equal(facts.fileIndex, f.index)
  assert.equal(facts.name, COMBINED)
  assert.equal(facts.frames, 367)
  assert.equal(facts.audioProof, 'tags')
  assert.deepEqual(facts.seasons, [1])
  assert.deepEqual(
    facts.episodes.map((e) => e.episodeId),
    ['pack-e1', 'pack-e2', 'pack-e3', 'pack-e4', 'pack-e5', 'pack-e6'],
  )
  assert.equal(facts.otherFiles, 1)
  assert.ok(!JSON.stringify(facts).includes(f.downloads), 'no server path reaches the client')
  const review = await f.review([
    { episodeId: 'pack-e1', ...RANGE_A },
    { episodeId: 'pack-e2', ...RANGE_B },
  ])
  assert.deepEqual(
    review.ranges.map((r) => [r.episodeId, r.effective.firstFrame, r.effective.endFrame]),
    [
      ['pack-e1', 21, 180],
      ['pack-e2', 210, 331],
    ],
  )
  assert.deepEqual(
    review.excluded.map((p) => [p.kind, p.firstFrame, p.endFrame]),
    [
      ['head', 0, 21],
      ['gap', 180, 210],
      ['tail', 331, 367],
    ],
  )
  const receipt = await f.confirm(review)
  assert.equal(receipt.replayed, false)
  assert.equal(receipt.available, true)
  assert.equal(receipt.jobState, 'validating', 'the other payload file still needs review')
  assert.equal(receipt.segments.length, 2)
  const again = await f.confirm(review)
  assert.equal(again.replayed, true)
  assert.equal(again.setId, receipt.setId)
  const file = f.store.one('SELECT * FROM files WHERE id=?', receipt.fileId)!
  assert.deepEqual(
    [file.source, file.library_id, file.episode_id, file.title_id, file.path],
    ['download', null, null, TITLE, f.combined],
  )
  assert.deepEqual(
    f.store
      .all('SELECT file_index FROM download_files WHERE job_id=?', f.job.id)
      .map((r) => r.file_index),
    [f.index],
  )
  assert.equal(f.count('combined_download_imports'), 1)
  assert.match(
    f.store.one('SELECT library_id FROM combined_episode_sets')!.library_id,
    /^download-origin:/,
  )
  const details = await f.json<{ files: { index: number; imported: boolean }[] }>(
    'GET',
    `downloads/${f.job.id}`,
  )
  assert.deepEqual(
    details.files.map((x) => [x.index, x.imported]).sort(),
    [
      [f.index, true],
      [f.otherIndex, false],
    ].sort(),
  )
  // Bytes, path and stat are unchanged; nothing was sent to the downloader.
  const after = await lstat(f.combined, { bigint: true })
  assert.deepEqual(
    [after.ino, after.mtimeNs, after.size, after.nlink],
    [before.stat.ino, before.stat.mtimeNs, before.stat.size, before.stat.nlink],
  )
  assert.equal(await sha256(f.combined), f.hashes.combined)
  assert.equal(await sha256(f.other), f.hashes.other)
  assert.equal(mutations(f).length, before.calls)
  assert.equal(f.state.adds.length, 1)
  const title = await f.json<Title>('GET', `titles/${TITLE}`)
  const ep = (id: string) => title.episodes.find((e) => e.id === id)!
  assert.equal(ep('pack-e1').playable?.kind, 'segment')
  assert.equal(ep('pack-e2').playable?.kind, 'segment')
  assert.equal(ep('pack-e1').fileId, null)
  assert.equal(ep('pack-e3').playable ?? null, null)
  const status = await f.json<CombinedDownloadStatus>('GET', `${PATH}/reviews/${review.id}`)
  assert.equal(status.state, 'confirmed')
  assert.equal(status.receipt!.setId, receipt.setId)
})

const FPS = 12
const part = (name: string) => MULTI_PARTS.find((p) => p.name === name)!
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
  'four ranges: every chunk decodes to its own frames and samples; captions, progress and history stay per range; raw and alias access refuse',
  { timeout: 300000 },
  async (t) => {
    const f = await downloadFixture(t, { parts: MULTI_PARTS })
    const review = await f.review(four())
    assert.deepEqual(
      review.excluded.map((p) => [p.kind, p.after, p.firstFrame, p.endFrame]),
      [
        ['head', null, 0, 18],
        ['gap', 1, 90, 117],
        ['gap', 3, 322, 346],
        ['tail', 4, 420, 444],
      ],
      'no gap between the adjacent ranges B and C',
    )
    const receipt = await f.confirm(review)
    const plan = [
      { episode: 'pack-e1', part: 'A', chunks: [[18, 90, 0]], durations: [6] },
      { episode: 'pack-e2', part: 'B', chunks: [[117, 211, 0]], durations: [94 / FPS] },
      {
        episode: 'pack-e3',
        part: 'C',
        chunks: [
          [211, 307, 0],
          [307, 322, 8],
        ],
        durations: [8, 15 / FPS],
      },
      { episode: 'pack-e4', part: 'D', chunks: [[346, 420, 0]], durations: [74 / FPS] },
    ] as const
    const sessions = new Map<string, PlaybackSession>()
    for (const range of plan) {
      const session = await f.open(range.episode, receipt)
      sessions.set(range.episode, session)
      const r = part(range.part)
      assert.deepEqual(session.allowedModes, ['auto'])
      assert.equal(session.timeline, 'episode-relative')
      assert.ok(Math.abs(session.duration - (r.end - r.first) / FPS) < 1e-9)
      assert.ok(Math.abs(session.sourceRange!.start - (0.25 + r.first / FPS)) < 1e-9)
      const list = await playlist(f, session, '180')
      assert.equal(list.durations.length, range.durations.length)
      for (const [i, d] of range.durations.entries())
        assert.ok(Math.abs(list.durations[i] - d) < 1e-5, `${range.part} chunk ${i}`)
      for (let i = range.chunks.length - 1; i >= 0; i--) {
        const [first, end, start] = range.chunks[i]
        assertChunk((await chunkFile(f, session, list.uris[i])).path, {
          first,
          end,
          part: range.part,
          start,
        })
      }
    }
    // Second audio track of the adjacent range C, final shortened chunk.
    const c2 = await f.open('pack-e3', receipt, { audioTrack: 2 })
    const p2 = await playlist(f, c2, '180')
    assertChunk((await chunkFile(f, c2, p2.uris[1])).path, {
      first: 307,
      end: 322,
      part: 'C',
      track: 1,
      start: 8,
    })
    // Cache hits re-authorize; another profile cannot use this session.
    const c = sessions.get('pack-e3')!
    const list = await playlist(f, c, '180')
    const cached = await chunkFile(f, c, list.uris[0])
    assert.equal(cached.headers.get('X-Lantern-Cache'), 'derived')
    const viewer = f.viewer('Viewer')
    await f.switchTo(viewer.id)
    assert.notEqual(
      (await f.request('GET', `playback/${c.id}/${list.uris[0]}`, undefined, {}, viewer.id)).status,
      200,
    )
    // The viewer's own range session and history are independent.
    const guest = await f.json<PlaybackSession>(
      'POST',
      `media-versions/${TITLE}/playback`,
      {
        episodeId: 'pack-e3',
        fileId: receipt.fileId,
        segmentId: receipt.segments.find((s) => s.episodeId === 'pack-e3')!.segmentId,
        mode: 'auto',
      },
      200,
      viewer.id,
    )
    const ids = Object.fromEntries(receipt.segments.map((s) => [s.episodeId, s.segmentId]))
    const save = (
      session: PlaybackSession,
      episode: string,
      body: Record<string, unknown>,
      profile = f.ownerId,
    ) =>
      f.request(
        'POST',
        `media-versions/${TITLE}/progress`,
        {
          itemId: episode,
          fileId: receipt.fileId,
          segmentId: ids[episode],
          grant: session.progressGrant,
          duration: session.duration,
          completed: false,
          ...body,
        },
        {},
        profile,
      )
    assert.equal(
      (await save(guest, 'pack-e3', { position: 3, sessionKey: 'dl-guest-e3-00001' }, viewer.id))
        .status,
      200,
    )
    await f.switchTo(f.ownerId)
    for (const [episode, position] of [
      ['pack-e1', 2.5],
      ['pack-e3', 4],
      ['pack-e4', 1.5],
    ] as const)
      assert.equal(
        (
          await save(sessions.get(episode)!, episode, {
            position,
            sessionKey: `dl-owner-${episode}-01`,
          })
        ).status,
        200,
      )
    // Another range's grant never records here; completion only at the relative end.
    assert.notEqual(
      (
        await save(sessions.get('pack-e1')!, 'pack-e1', {
          position: 1,
          segmentId: ids['pack-e3'],
          sessionKey: 'dl-cross-range-01',
        })
      ).status,
      200,
    )
    assert.equal(
      (
        await save(sessions.get('pack-e4')!, 'pack-e4', {
          position: 3,
          completed: true,
          sessionKey: 'dl-early-end-001',
        })
      ).status,
      400,
    )
    assert.deepEqual(
      f.store
        .all(
          'SELECT profile_id,item_id,position FROM episode_segment_progress ORDER BY profile_id=?,item_id',
          f.ownerId,
        )
        .map((r) => [r.profile_id === f.ownerId ? 'owner' : 'viewer', r.item_id, r.position]),
      [
        ['viewer', 'pack-e3', 3],
        ['owner', 'pack-e1', 2.5],
        ['owner', 'pack-e3', 4],
        ['owner', 'pack-e4', 1.5],
      ],
    )
    assert.equal(f.count(`media_version_progress WHERE file_id='${receipt.fileId}'`), 0)
    // Embedded text captions are clipped to the range and shifted to its clock.
    const cues = async (url: string) => {
      const result = await f.request('GET', api(url))
      assert.equal(result.status, 200)
      return [
        ...(result.data as Buffer)
          .toString()
          .matchAll(/(\d\d:\d\d:\d\d\.\d{3}) --> (\d\d:\d\d:\d\d\.\d{3})[^\n]*\n([^\n]+)/g),
      ].map((m) => m[3])
    }
    assert.deepEqual(await cues(c.subtitles.find((s) => s.index === 3)!.url!), [
      'B-TO-C',
      'C-INSIDE',
      'C-TO-GAP2',
    ])
    assert.equal(c.sidecars?.length ?? 0, 0, 'no sidecar is attached to a download range')
    // Raw bytes, legacy playback/progress and whole-file resources refuse.
    for (const [method, headers] of [
      ['GET', {}],
      ['HEAD', {}],
      ['GET', { Range: 'bytes=0-99' }],
    ] as const)
      assert.equal(
        (await f.request(method, `stream/${receipt.fileId}`, undefined, headers)).status,
        404,
      )
    assert.equal((await f.request('POST', 'playback', { fileId: receipt.fileId })).status, 404)
    for (const resource of ['original', 'remux.mp4'])
      for (const method of ['GET', 'HEAD'])
        assert.equal((await f.request(method, `playback/${c.id}/${resource}`)).status, 404)
    for (const mode of ['direct', 'remux'])
      assert.notEqual(
        (
          await f.request('POST', `media-versions/${TITLE}/playback`, {
            episodeId: 'pack-e1',
            fileId: receipt.fileId,
            segmentId: ids['pack-e1'],
            mode,
          })
        ).status,
        200,
      )
    assert.notEqual(
      (
        await f.request('POST', `progress/${TITLE}`, {
          itemId: 'pack-e2',
          position: 1,
          duration: 7,
        })
      ).status,
      200,
    )
    // A hard link and a catalogue alias of the same bytes never stream.
    const alias = join(f.downloads, PACK, 'alias.mov')
    await link(f.combined, alias)
    f.store.run(
      "INSERT INTO files (id,title_id,episode_id,path,mime,source) VALUES ('alias-row','pack','pack-e6',?,'video/quicktime','download')",
      alias,
    )
    assert.equal((await f.request('GET', 'stream/alias-row')).status, 404)
    assert.equal((await f.request('POST', 'playback', { fileId: 'alias-row' })).status, 404)
    f.store.run("DELETE FROM files WHERE id='alias-row'")
    await rm(alias)
    // The same file cannot also be imported ordinarily; the other file can.
    const ordinary = await f.request('POST', `downloads/${f.job.id}/import`, {
      files: [{ index: f.index, episodeId: 'pack-e5', audioEvidence: '' }],
    })
    assert.equal(ordinary.status, 409, JSON.stringify(ordinary.data))
    const rest = await f.request('POST', `downloads/${f.job.id}/import`, {
      files: [
        { index: f.otherIndex, episodeId: 'pack-e5', audioEvidence: 'Listened: English audio.' },
      ],
    })
    assert.equal(rest.status, 200, JSON.stringify(rest.data))
    assert.equal(rest.data.state, 'imported')
    assert.equal(await sha256(f.combined), f.hashes.combined)
    assert.equal(await sha256(f.other), f.hashes.other)
    assert.equal(f.state.adds.length, 1)
  },
)

const two = [
  { episodeId: 'pack-e1', ...RANGE_A },
  { episodeId: 'pack-e2', ...RANGE_B },
]
const nothingImported = (f: DownloadFixture) => {
  for (const table of ['combined_download_imports', 'combined_episode_sets', 'download_files'])
    assert.equal(f.count(table), 0, table)
  assert.equal(f.count(`files WHERE path='${f.combined}'`), 0)
}

test('strict bodies, cross-flow tokens, digest, acknowledgement and actor binding', async (t) => {
  const f = await downloadFixture(t)
  const facts = await f.inspect()
  const body = (extra: Record<string, unknown>) => ({
    candidateId: facts.candidateId,
    ranges: two,
    evidence: 'Checked every boundary by eye.',
    ...extra,
  })
  for (const bad of [
    body({ path: f.combined }),
    body({ titleId: TITLE }),
    body({ ranges: [two[0]] }),
    body({
      ranges: Array.from({ length: 9 }, (_, i) => ({ episodeId: `x${i}`, start: i, end: i + 0.5 })),
    }),
    body({ ranges: [{ ...two[0], path: '/x' }, two[1]] }),
    body({ evidence: 'short' }),
    { candidateId: facts.candidateId, ranges: two },
    body({ ranges: [two[0], { ...two[1], episodeId: 'pack-e1' }] }),
    body({ ranges: [two[0], { ...two[1], episodeId: 'pack-s2e1' }] }),
    body({ ranges: [two[1], two[0]] }),
  ])
    assert.equal((await f.request('POST', `${PATH}/reviews`, bad)).status, 400, JSON.stringify(bad))
  assert.equal(
    (
      await f.request(
        'POST',
        `${PATH}/reviews`,
        body({ ranges: [two[0], { ...two[1], episodeId: 'nope' }] }),
      )
    ).status,
    404,
  )
  for (const path of [
    `${PATH}/jobs/${f.job.id}/candidates/abc`,
    `${PATH}/jobs/${f.job.id}/candidates/99`,
    `${PATH}/jobs/unknown-job/candidates/0`,
  ])
    assert.equal((await f.request('GET', path)).status, 404, path)
  const review = await f.json<CombinedDownloadReview>('POST', `${PATH}/reviews`, body({}), 201)
  // Other flows never accept this review, and this flow never accepts their tokens.
  for (const path of [
    `manage/combined-episodes/previews/${review.id}/confirm`,
    `manage/combined-episodes/conversions/${review.id}/confirm`,
    `manage/episode-parts/reviews/${review.id}/confirm`,
  ])
    assert.notEqual(
      (
        await f.request('POST', path, {
          digest: review.digest,
          acknowledge: true,
          acknowledged: true,
        })
      ).status,
      200,
      path,
    )
  assert.equal(
    (
      await f.request('POST', `${PATH}/reviews/${facts.candidateId}/confirm`, {
        digest: review.digest,
        acknowledge: true,
      })
    ).status,
    404,
    'a candidate token is not a review',
  )
  const confirm = `${PATH}/reviews/${review.id}/confirm`
  assert.equal((await f.request('POST', confirm, { digest: review.digest })).status, 400)
  assert.equal(
    (await f.request('POST', confirm, { digest: review.digest, acknowledge: false })).status,
    400,
  )
  assert.equal(
    (await f.request('POST', confirm, { digest: review.digest, acknowledge: true, path: '/x' }))
      .status,
    400,
  )
  assert.equal(
    (await f.request('POST', confirm, { digest: '0'.repeat(64), acknowledge: true })).status,
    409,
  )
  // A non-manager viewer, a second manager and a demo/age-restricted actor refuse.
  const viewer = f.viewer('Viewer')
  await f.switchTo(viewer.id)
  for (const [method, path, input] of [
    ['GET', `${PATH}/jobs/${f.job.id}/candidates/${f.index}`, undefined],
    ['POST', confirm, { digest: review.digest, acknowledge: true }],
    ['GET', `${PATH}/reviews/${review.id}`, undefined],
  ] as const)
    assert.equal((await f.request(method, path, input, {}, viewer.id)).status, 403, path)
  f.store.run('UPDATE profiles SET is_manager=1 WHERE id=?', viewer.id)
  assert.equal(
    (await f.request('POST', confirm, { digest: review.digest, acknowledge: true }, {}, viewer.id))
      .status,
    404,
    "another administrator profile cannot confirm this profile's review",
  )
  const foreign = await f.json<CombinedDownloadStatus>(
    'GET',
    `${PATH}/reviews/${review.id}`,
    undefined,
    200,
    viewer.id,
  )
  assert.equal(foreign.state, 'absent')
  await f.switchTo(f.ownerId)
  const { inspectCombinedDownload } = await import('../src/server/combined-downloads.ts')
  await assert.rejects(
    inspectCombinedDownload(
      f.store,
      () => ({ ...f.owner(), accountId: 'demo-household' }),
      f.job.id,
      String(f.index),
    ),
    (e: { status?: number }) => e.status === 403,
  )
  f.store.run('UPDATE profiles SET age_limit=6 WHERE id=?', f.ownerId)
  assert.equal(
    (await f.request('GET', `${PATH}/jobs/${f.job.id}/candidates/${f.index}`)).status,
    404,
  )
  assert.equal(
    (await f.request('POST', confirm, { digest: review.digest, acknowledge: true })).status,
    404,
  )
  f.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', f.ownerId)
  nothingImported(f)
  // Cancel discards only this pending review; it then never applies.
  assert.equal((await f.request('POST', `${PATH}/reviews/${review.id}/cancel`, {})).status, 200)
  assert.equal(
    (await f.json<CombinedDownloadStatus>('GET', `${PATH}/reviews/${review.id}`)).state,
    'absent',
  )
  assert.equal(
    (await f.request('POST', confirm, { digest: review.digest, acknowledge: true })).status,
    404,
  )
  nothingImported(f)
})

test('a PT-PT indexer change refuses ranges reviewed under the previous indexer', async (t) => {
  const f = await downloadFixture(t, { ptPt: true })
  const review = await f.review([
    { episodeId: 'pack-e1', ...RANGE_A },
    { episodeId: 'pack-e2', ...RANGE_B },
  ])
  const settings = { ptPtIndexerId: 7, ptPtIndexerName: 'RegionalDub' }
  const refused =
    'The acquisition policy changed. Review this download against the new policy before importing.'
  for (const change of [
    { ptPtIndexerName: 'Other' },
    { ptPtIndexerName: undefined },
    { ptPtIndexerId: 8 },
    { ptPtIndexerId: undefined },
  ]) {
    Object.assign(f.store.options, settings, change)
    const label = JSON.stringify(change)
    const inspected = await f.request('GET', `${PATH}/jobs/${f.job.id}/candidates/${f.index}`)
    assert.deepEqual([inspected.status, inspected.data.error], [409, refused], label)
    const confirmed = await f.request('POST', `${PATH}/reviews/${review.id}/confirm`, {
      digest: review.digest,
      acknowledge: true,
    })
    assert.deepEqual([confirmed.status, confirmed.data.error], [409, refused], label)
  }
  assert.equal(f.count('combined_download_imports'), 0)
  assert.equal(f.count('download_files'), 0)
  Object.assign(f.store.options, settings, { ptPtIndexerName: 'régional dub' })
  const receipt = await f.confirm(review)
  assert.equal(receipt.segments.length, 2)
  assert.equal(f.count('combined_download_imports'), 1)
})

test('eligibility: history in any profile, playback, completion, identity, endpoint, mapping, links, policy, expiry and a changed file refuse with no writes', async (t) => {
  const f = await downloadFixture(t)
  const inspectWhy = async () =>
    String((await f.request('GET', `${PATH}/jobs/${f.job.id}/candidates/${f.index}`)).data.error)
  const why = async (r: CombinedDownloadReview) => {
    const result = await f.request('POST', `${PATH}/reviews/${r.id}/confirm`, {
      digest: r.digest,
      acknowledge: true,
    })
    assert.equal(result.status, 409, JSON.stringify(result.data))
    return String(result.data.error)
  }
  // History of a chosen episode in a disabled profile (a reset-to-zero row).
  const dormant = f.viewer('Dormant')
  f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', dormant.id)
  f.store.run(
    "INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed) VALUES (?,'pack-e2','pack',0,0,0)",
    dormant.id,
  )
  const facts = await f.inspect()
  const reviewBody = {
    candidateId: facts.candidateId,
    ranges: two,
    evidence: 'Checked every boundary by eye.',
  }
  const refused = await f.request('POST', `${PATH}/reviews`, reviewBody)
  assert.equal(refused.status, 409)
  assert.match(refused.data.error, /viewing history/)
  assert.ok(!JSON.stringify(refused.data).includes('Dormant'))
  f.store.run("DELETE FROM progress WHERE item_id='pack-e2'")
  // A manual viewing entry recorded after the review refuses at confirmation.
  let review = await f.json<CombinedDownloadReview>('POST', `${PATH}/reviews`, reviewBody, 201)
  f.store.run(
    "INSERT INTO viewing_sessions (id,profile_id,title_id,item_id,session_key,source,position,duration,completed) VALUES ('manual-1',?,'pack','pack-e1','manual-key-0001','manual',0,0,1)",
    dormant.id,
  )
  assert.match(await why(review), /viewing history/)
  f.store.run("DELETE FROM viewing_sessions WHERE id='manual-1'")
  nothingImported(f)
  // Stale completion: the downloader no longer reports this payload complete.
  const torrent = f.state.torrents[0]
  Object.assign(torrent, { progress: 0.5, amount_left: 10, state: 'downloading' })
  assert.match(await inspectWhy(), /verified completion/)
  assert.match(await why(review), /verified completion/)
  Object.assign(torrent, { progress: 1, amount_left: 0, state: 'uploading' })
  // Endpoint drift: another downloader endpoint never confirms this job's review.
  const url = f.store.options.qbittorrentUrl!
  f.store.options.qbittorrentUrl = url.replace('127.0.0.1', 'localhost')
  assert.match(await inspectWhy(), /different downloader configuration/)
  assert.match(await why(review), /different downloader configuration/)
  f.store.options.qbittorrentUrl = url
  // Mapping drift: the downloader-side path no longer maps to this root.
  f.store.options.downloadClientPath = '/elsewhere'
  assert.match(await inspectWhy(), /save path does not match/)
  assert.match(await why(review), /save path does not match/)
  f.store.options.downloadClientPath = '/downloads'
  // Unknown identity: an incomplete v1-only identity may hide a v2 hash.
  const identity = f.store.one(
    'SELECT * FROM acquisition_torrent_identities WHERE job_id=?',
    f.job.id,
  )!
  f.store.run('UPDATE acquisition_torrent_identities SET complete=0 WHERE job_id=?', f.job.id)
  assert.match(await inspectWhy(), /full torrent identity/)
  assert.match(await why(review), /full torrent identity/)
  f.store.run(
    'UPDATE acquisition_torrent_identities SET complete=? WHERE job_id=?',
    identity.complete,
    f.job.id,
  )
  // A hard link makes the file ambiguous.
  const alias = join(f.downloads, 'alias.mov')
  await link(f.combined, alias)
  assert.match(await inspectWhy(), /another hard link/)
  assert.match(await why(review), /another hard link/)
  await rm(alias)
  // The acquisition policy changed.
  const { updateAcquisitionPolicy } = await import('../src/server/acquisition-policy.ts')
  const policy = (minHeight: number) =>
    updateAcquisitionPolicy(f.store, f.store.one('SELECT * FROM titles WHERE id=?', TITLE)!, {
      audioMode: 'auto',
      originalLanguage: 'en',
      minHeight,
      maxHeight: null,
      note: '',
    })
  policy(144)
  assert.match(await inspectWhy(), /policy changed/)
  assert.match(await why(review), /policy changed/)
  policy(0)
  // Expiry: a review past its deadline never applies, even if otherwise valid.
  // Still valid now: every earlier refusal was its own cause, not a leftover.
  const status = await f.request('GET', `${PATH}/reviews/${review.id}`)
  assert.equal(status.data.state, 'pending')
  f.store.run(
    'UPDATE combined_download_staging SET expires_at=? WHERE id=?',
    Date.now() - 1,
    review.id,
  )
  assert.match(await why(review), /expired/)
  assert.equal(
    (await f.json<CombinedDownloadStatus>('GET', `${PATH}/reviews/${review.id}`)).state,
    'pending',
    'within the grace period an earlier confirmation could still be committing',
  )
  f.store.run(
    'UPDATE combined_download_staging SET expires_at=? WHERE id=?',
    Date.now() - 120000,
    review.id,
  )
  assert.equal(
    (await f.json<CombinedDownloadStatus>('GET', `${PATH}/reviews/${review.id}`)).state,
    'expired',
  )
  nothingImported(f)
  // The bytes changed on disk after the review (same size, new mtime).
  review = await f.review(two)
  const when = new Date(Date.now() + 5000)
  await utimes(f.combined, when, when)
  assert.match(await why(review), /changed since you opened it/)
  nothingImported(f)
  // Open playback of a chosen episode (another version) refuses.
  const plain = join(f.media, 'pack-e6.mp4')
  await plainEpisode(plain)
  f.store.run(
    "INSERT INTO files (id,title_id,episode_id,path,mime,duration,source) VALUES ('e6-file','pack','pack-e6',?,'video/mp4',6,'library')",
    plain,
  )
  const session = await f.request('POST', 'playback', { fileId: 'e6-file' })
  assert.equal(session.status, 200, JSON.stringify(session.data))
  const facts2 = await f.inspect()
  const playing = await f.request('POST', `${PATH}/reviews`, {
    candidateId: facts2.candidateId,
    ranges: [two[0], { ...two[1], episodeId: 'pack-e6' }],
    evidence: 'Checked every boundary by eye.',
  })
  assert.equal(playing.status, 409)
  assert.match(playing.data.error, /played now/)
  // An ordinary import of this file first makes it ineligible here.
  const ordinary = await f.request('POST', `downloads/${f.job.id}/import`, {
    files: [{ index: f.index, episodeId: 'pack-e5', audioEvidence: '' }],
  })
  assert.equal(ordinary.status, 200, JSON.stringify(ordinary.data))
  assert.match(await inspectWhy(), /already imported or catalogued/)
  assert.equal(f.count('combined_download_imports'), 0)
  assert.equal(f.count('combined_episode_sets'), 0)
  assert.equal(f.state.adds.length, 1)
})
