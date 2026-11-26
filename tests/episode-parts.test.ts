/**
 * Reviewed multipart episodes through production routes (docs/episode-parts.md).
 * Ordinary scanned files → browse → inspect → review → confirm → ONE version →
 * checked session → every cut decoded out of order → progress and denials.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, link, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { sha256 } from './helpers/file-bindings.ts'
import {
  audioSamples,
  crossings,
  cut,
  frameIds,
  frameTimes,
  partsFixture,
  partsVideo,
  playlist,
  sha,
} from './helpers/episode-parts.ts'

const PERSONAL = [
  'progress',
  'viewing_sessions',
  'media_version_progress',
  'episode_segment_progress',
  'playback_metrics',
]

test('two scanned files of one episode become one reviewed 96-picture episode with one clock, grant and history', async (t) => {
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
    audio: [660],
  })
  await f.rescan()
  const first = f.episodeOf(a.path),
    second = f.episodeOf(b.path)
  assert.equal(first.episode_id, second.episode_id)
  const titleId = first.title_id,
    episodeId = first.episode_id
  // Baseline: two ALTERNATIVE versions before any review.
  const before = await f.versions(titleId, episodeId)
  assert.equal(before.versions.length, 2)
  assert.ok(before.versions.every((v: any) => v.sourceKind === 'file'))
  const filesBefore = JSON.stringify(f.store.all('SELECT rowid,* FROM files ORDER BY rowid'))
  const observationsBefore = JSON.stringify(
    f.store.all('SELECT rowid,* FROM catalogued_file_identities ORDER BY rowid'),
  )
  const probesBefore = JSON.stringify(
    f.store.all('SELECT rowid,* FROM library_probes ORDER BY rowid'),
  )

  // No preselection or inference: an order and a mapping must be chosen explicitly.
  const missing = await f.call('manage/episode-parts/reviews', 'POST', {
    titleId,
    episodeId,
    fileIds: [first.id],
    audio: [],
    captions: [],
  })
  assert.equal(missing.status, 400)
  const reg = await f.register(titleId, episodeId, [first.id, second.id], {
    audio: [{ members: [1, 1] }],
  })
  assert.equal(reg.review.members.length, 2)
  assert.deepEqual(reg.review.joins, [3])
  assert.equal(reg.review.duration, 8)
  assert.deepEqual(reg.review.normalization, [])
  assert.equal(reg.receipt.replayed, false)
  assert.equal(reg.receipt.count, 2)
  // A repeated confirmation is the original outcome, never a second write.
  const replay = await f.call(`manage/episode-parts/reviews/${reg.review.id}/confirm`, 'POST', {
    digest: reg.review.digest,
    acknowledged: true,
  })
  assert.equal(replay.status, 200)
  assert.equal(replay.body.replayed, true)
  assert.equal(replay.body.partsId, reg.receipt.partsId)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM episode_part_sets')!.n, 1)

  // Overlay only: every catalogue row, rowid, observation and scan record is unchanged.
  assert.equal(JSON.stringify(f.store.all('SELECT rowid,* FROM files ORDER BY rowid')), filesBefore)
  assert.equal(
    JSON.stringify(f.store.all('SELECT rowid,* FROM catalogued_file_identities ORDER BY rowid')),
    observationsBefore,
  )
  assert.equal(
    JSON.stringify(f.store.all('SELECT rowid,* FROM library_probes ORDER BY rowid')),
    probesBefore,
  )

  // ONE logical version; members never appear as whole-file versions.
  const listed = await f.versions(titleId, episodeId)
  assert.equal(listed.versions.length, 1)
  const version = listed.versions[0]
  assert.equal(version.sourceKind, 'parts')
  assert.equal(version.versionKey, `parts:${reg.receipt.partsId}`)
  assert.deepEqual(version.allowedModes, ['auto'])
  assert.equal(version.parts.contract, 1)
  assert.equal(version.parts.count, 2)
  assert.equal(version.duration, 8)
  assert.equal(version.subtitles.length, 0)
  assert.equal(listed.selectedVersionKey, version.versionKey)
  assert.equal(listed.selectedFileId, null)
  const title = await f.call(`titles/${titleId}`)
  const episode = title.body.episodes.find((e: any) => e.id === episodeId)
  assert.equal(episode.fileId, null, 'no whole member file stands in for the episode')
  assert.equal(episode.playable.kind, 'parts')
  assert.equal(episode.playable.partsId, reg.receipt.partsId)
  assert.equal(episode.duration, 8)

  // Older/unchecked starts never open a member or fall back to a whole file.
  for (const body of [
    { episodeId, fileId: first.id, mode: 'auto' },
    { episodeId, fileId: second.id, mode: 'direct' },
    { episodeId, fileId: first.id, partsId: reg.receipt.partsId, mode: 'auto' },
    {
      episodeId,
      fileId: first.id,
      partsId: reg.receipt.partsId,
      partsContract: null,
      mode: 'auto',
    },
    { episodeId, fileId: first.id, partsId: reg.receipt.partsId, partsContract: 2, mode: 'auto' },
    { episodeId, fileId: first.id, partsId: reg.receipt.partsId, partsContract: 1, mode: 'direct' },
    { episodeId, fileId: second.id, partsId: reg.receipt.partsId, partsContract: 1, mode: 'auto' },
  ]) {
    const r = await f.call(`media-versions/${titleId}/playback`, 'POST', body)
    assert.ok([404, 409].includes(r.status), JSON.stringify(body) + ' ' + r.text)
  }
  for (const fileId of [first.id, second.id]) {
    const legacy = await f.call('playback', 'POST', { fileId, mode: 'auto' })
    assert.equal(legacy.status, 404)
    const raw = await f.fetchBytes(`/api/stream/${fileId}`)
    assert.equal(raw.status, 404)
    const ranged = await f.fetchBytes(`/api/stream/${fileId}`, { Range: 'bytes=0-99' })
    assert.equal(ranged.status, 404)
  }
  const smuggled = await f.call('playback', 'POST', {
    fileId: first.id,
    mode: 'auto',
    partsId: reg.receipt.partsId,
  })
  assert.equal(smuggled.status, 400)

  const session = await f.open(titleId, episodeId, version)
  assert.equal(session.sourceKind, 'parts')
  assert.equal(session.partsId, reg.receipt.partsId)
  assert.equal(session.timeline, 'episode-parts')
  assert.equal(session.parts.contract, 1)
  assert.equal(session.parts.count, 2)
  assert.deepEqual(
    session.parts.members.map((m: any) => [m.ordinal, m.start, m.duration]),
    [
      [1, 0, 3],
      [2, 3, 5],
    ],
  )
  assert.equal(session.duration, 8)
  assert.equal(session.startTime, 0)
  assert.match(session.progressGrant, /^[a-f0-9]{48}$/)
  assert.equal(session.mediaOwnership.state, 'tracked')
  assert.equal(session.audio.length, 1)
  for (const resource of ['original', 'remux.mp4', 'sidecar/x.vtt'])
    assert.equal(
      (await f.fetchBytes(`/api/playback/${session.id}/${resource}?profile=${f.ownerId}`)).status,
      404,
    )
  const level = session.levels.at(-1).id
  const durations = await playlist(f, session, level)
  assert.equal(durations.length, 2)
  assert.ok(Math.abs(durations.reduce((x: number, y: number) => x + y, 0) - 8) < 1e-6)
  const dir = join(f.root, 'served')
  await mkdir(dir, { recursive: true })
  const ids: number[][] = [],
    times: number[][] = []
  for (let i = durations.length - 1; i >= 0; i--) {
    const path = await cut(f, session, level, i, dir)
    ids[i] = await frameIds(path)
    times[i] = await frameTimes(path)
    assert.equal((await audioSamples(path)) >= Math.round(durations[i] * 48000) - 1024, true)
  }
  assert.deepEqual(ids.flat(), [
    ...Array.from({ length: 36 }, (_, i) => i),
    ...Array.from({ length: 60 }, (_, i) => 2000 + i),
  ])
  const all = times.flat()
  for (let i = 1; i < all.length; i++) assert.ok(all[i] > all[i - 1], 'strict episode PTS')
  assert.equal(all[0], 126000)
  assert.equal(all[36], 126000 + 3 * 90000, 'the join belongs to the second file at exactly 3 s')
  // Selected audio is each file's own chirp at its own source time (440 Hz vs 660 Hz base).
  const one = await crossings(join(dir, `cut-${session.id.slice(0, 6)}-${level}-0.ts`), 0.2, 0.5),
    two = await crossings(join(dir, `cut-${session.id.slice(0, 6)}-${level}-1.ts`), 0.2, 0.5)
  assert.ok(Math.abs(one.count - (440 + 20 * 0.45) / 2) < 12, `first file chirp ${one.count}`)
  assert.ok(Math.abs(two.count - (660 + 20 * 0.45) / 2) < 12, `second file chirp ${two.count}`)
  // A second request is a cache hit of the same verified output.
  const again = await f.fetchBytes(
    `/api/playback/${session.id}/segment/${level}/1.ts?profile=${f.ownerId}`,
  )
  assert.equal(again.response.headers.get('X-Lantern-Cache'), 'derived')
  assert.equal(
    sha(again.bytes),
    sha(await readFile(join(dir, `cut-${session.id.slice(0, 6)}-${level}-1.ts`))),
  )

  // Progress belongs to the complete source; completion only at its end.
  const key = 'parts-session-key-0001'
  const save = (position: number, completed: boolean, extra: Record<string, unknown> = {}) =>
    f.call(`media-versions/${titleId}/progress`, 'POST', {
      itemId: episodeId,
      fileId: first.id,
      partsId: reg.receipt.partsId,
      grant: session.progressGrant,
      position,
      duration: 8,
      completed,
      sessionKey: key,
      ...extra,
    })
  assert.equal((await save(4.5, false)).status, 200)
  assert.equal((await save(4.9, true)).status, 400, 'not complete before the logical end')
  assert.equal(
    (await save(5, false, { duration: 5 })).status,
    400,
    'a member duration is not the episode',
  )
  assert.equal((await save(5, false, { grant: 'f'.repeat(48) })).status, 409)
  const bare = await f.call(`media-versions/${titleId}/progress`, 'POST', {
    itemId: episodeId,
    fileId: first.id,
    position: 2,
    duration: 3,
    completed: true,
  })
  assert.equal(bare.status, 409, 'anchor-file progress cannot stand in for the episode')
  const legacy = await f.call(`progress/${titleId}`, 'POST', {
    itemId: episodeId,
    position: 2,
    duration: 3,
    completed: true,
  })
  assert.equal(legacy.status, 409, legacy.text)
  const resumed = await f.versions(titleId, episodeId)
  assert.equal(resumed.versions[0].resume.basis, 'version')
  assert.equal(resumed.versions[0].resume.position, 4.5)
  assert.equal(resumed.versions[0].resume.duration, 8)
  assert.equal((await save(7.9, true)).status, 200)
  const row = f.store.one('SELECT * FROM progress WHERE item_id=?', episodeId)!
  assert.equal(row.completed, 1)
  assert.equal(row.duration, 8)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM episode_part_viewings')!.n, 1)
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM media_version_progress WHERE item_id=?', episodeId)!.n,
    0,
  )

  assert.equal((await f.call(`playback/${session.id}/stop`, 'POST', {})).status, 200)
  // A rescan never undoes membership and never re-catalogues a member as a version.
  await f.rescan()
  const after = await f.versions(titleId, episodeId)
  assert.equal(after.versions.length, 1)
  assert.equal(after.versions[0].sourceKind, 'parts')
  assert.deepEqual([await sha256(a.path), await sha256(b.path)], [a.hash, b.hash])
  // A hard link or symlink of a member is never a whole-file version or raw stream.
  await link(a.path, join(f.shows, 'Gamma S01E04.mp4'))
  await symlink(b.path, join(f.shows, 'Gamma S01E05.mp4'))
  await f.rescan()
  for (const name of ['Gamma S01E04.mp4', 'Gamma S01E05.mp4']) {
    const alias = f.store.one('SELECT * FROM files WHERE path=?', join(f.shows, name))
    if (!alias) continue
    const r = await f.call(`media-versions/${titleId}?episode=${alias.episode_id}`)
    if (r.status === 200)
      assert.equal(r.body.versions.filter((v: any) => v.fileId === alias.id).length, 0)
    assert.equal((await f.fetchBytes(`/api/stream/${alias.id}`)).status, 404)
  }
  // Eligibility never repeats for the same files.
  const again2 = await f.call(`manage/episode-parts?title=${titleId}&episode=${episodeId}`)
  assert.ok(again2.body.candidates.every((c: any) => c.refusal))
  assert.equal(again2.body.registered.partsId, reg.receipt.partsId)
  for (const table of PERSONAL) void table
  console.log(
    JSON.stringify({
      episodePartsJourney: true,
      decodedPictures: ids.flat().length,
      cuts: durations.length,
      joinTicks: all[36] - 126000,
      progressCompletedAtEnd: true,
    }),
  )
})

test('history in any profile (including disabled ones) refuses review; nothing is deleted', async (t) => {
  const f = await partsFixture(t)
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
  const first = f.episodeOf(a.path),
    second = f.episodeOf(b.path)
  f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.guestId)
  f.store.run(
    'INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed) VALUES (?,?,?,0,0,0)',
    f.guestId,
    first.episode_id,
    first.title_id,
  )
  const listed = await f.call(
    `manage/episode-parts?title=${first.title_id}&episode=${first.episode_id}`,
  )
  assert.equal(listed.status, 200)
  assert.match(listed.body.refusal, /viewing history/)
  assert.ok(!/Guest|binding-guest/.test(listed.text), 'aggregate refusal names no profile')
  const review = await f.call('manage/episode-parts/reviews', 'POST', {
    titleId: first.title_id,
    episodeId: first.episode_id,
    fileIds: [first.id, second.id],
    audio: [{ members: [1, 1] }],
    captions: [],
  })
  assert.equal(review.status, 409)
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM progress WHERE item_id=?', first.episode_id)!.n,
    1,
  )
  // Per-file metrics of a member are history too.
  f.store.run('DELETE FROM progress WHERE profile_id=?', f.guestId)
  f.store.run(
    "INSERT INTO playback_metrics (session_id,profile_id,title_id,file_id,mode,stalls,bandwidth,buffer_seconds,quality,dropped_frames,position) VALUES ('m1',?,?,?,'direct',0,0,0,0,0,1)",
    f.guestId,
    first.title_id,
    second.id,
  )
  const again = await f.call('manage/episode-parts/reviews', 'POST', {
    titleId: first.title_id,
    episodeId: first.episode_id,
    fileIds: [first.id, second.id],
    audio: [{ members: [1, 1] }],
    captions: [],
  })
  assert.equal(again.status, 409)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM episode_part_sets')!.n, 0)
})

test('expired, stale, cancelled and foreign reviews never apply; a replay reports current availability', async (t) => {
  const f = await partsFixture(t)
  const a = await partsVideo(join(f.shows, 'a', 'Gamma S01E03.mp4'), {
    frames: 12,
    rate: '12',
    base: 0,
  })
  const b = await partsVideo(join(f.shows, 'b', 'Gamma S01E03.mp4'), {
    frames: 12,
    rate: '12',
    base: 2000,
  })
  await f.rescan()
  const rows = [a, b].map((v) => f.episodeOf(v.path))
  const body = {
    titleId: rows[0].title_id,
    episodeId: rows[0].episode_id,
    fileIds: rows.map((r) => r.id),
    audio: [{ members: [1, 1] }],
    captions: [],
  }
  const review = async () => {
    const r = await f.call('manage/episode-parts/reviews', 'POST', body)
    assert.equal(r.status, 200, r.text)
    return r.body
  }
  const confirm = (r: { id: string; digest: string }, extra: Record<string, unknown> = {}) =>
    f.call(`manage/episode-parts/reviews/${r.id}/confirm`, 'POST', {
      digest: r.digest,
      acknowledged: true,
      ...extra,
    })
  // Expired.
  const old = await review()
  f.store.run('UPDATE episode_part_reviews SET expires_at=? WHERE id=?', Date.now() - 1, old.id)
  const expired = await confirm(old)
  assert.equal(expired.status, 409)
  assert.match(expired.body.error, /expired/)
  assert.equal((await f.call(`manage/episode-parts/reviews/${old.id}`)).body.state, 'expired')
  // Stale digest, missing acknowledgement, unknown id.
  const fresh = await review()
  assert.equal((await confirm({ ...fresh, digest: '0'.repeat(64) })).status, 409)
  assert.equal(
    (
      await f.call(`manage/episode-parts/reviews/${fresh.id}/confirm`, 'POST', {
        digest: fresh.digest,
      })
    ).status,
    400,
  )
  assert.equal((await confirm({ id: 'f'.repeat(32), digest: fresh.digest })).status, 404)
  // Another administrator profile cannot confirm this profile's review.
  const { selectProfile } = await import('../src/server/domain.ts')
  await selectProfile(f.store, f.device, 'deputy')
  const foreign = await f.request(`manage/episode-parts/reviews/${fresh.id}/confirm`, {
    method: 'POST',
    body: { digest: fresh.digest, acknowledged: true },
    headers: { 'X-Lantern-Profile': 'deputy' },
  })
  assert.ok([403, 404].includes(foreign.status))
  await selectProfile(f.store, f.device, f.ownerId)
  // Cancelled.
  assert.equal(
    (await f.call(`manage/episode-parts/reviews/${fresh.id}/cancel`, 'POST', {})).status,
    200,
  )
  assert.equal((await confirm(fresh)).status, 409)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM episode_part_sets')!.n, 0)
  // Applied once; a replay after a member went offline reports it unavailable.
  const good = await review()
  assert.equal((await confirm(good)).status, 200)
  const { rename } = await import('node:fs/promises')
  await rename(b.path, b.path + '.away')
  const replay = await confirm(good)
  assert.equal(replay.status, 200)
  assert.equal(replay.body.replayed, true)
  assert.equal(replay.body.available, false)
  await rename(b.path + '.away', b.path)
})
